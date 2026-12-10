/**
 * The proposal ledger (docs/decisions/0004).
 *
 * The assertions here are the ones a state machine cannot make for itself:
 * the ledger must survive a torn line, must **block** when it cannot write, must
 * never hand a nonce to a reader, and must not write anything just because
 * somebody looked at an expired proposal.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { appendAudit, readAudit } from '../lib/gh.mjs'
import { EXECUTE_WINDOW_MS, LEGAL_TRANSITIONS, PROPOSAL_STATES, PROPOSAL_TTL_MS, ProposalError, connectionSnapshot, createProposals } from '../lib/proposals.mjs'

async function tempFile(name = 'proposals.ndjson') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dgc-proposals-'))
  return path.join(dir, name)
}

const SPEC = {
  tool: 'gh_pulls',
  action: 'merge',
  args: { owner: 'me', name: 'plugin', number: 7, confirm: true, action: 'merge' },
  intent: { reason: 'merge pull request me/plugin#7', displayReason: '合并 PR me/plugin#7' },
}

test('a created proposal is one event line, and the nonce leaves only once', async () => {
  const file = await tempFile()
  const audited = []
  const ledger = createProposals({ path: file, appendAudit: async (entry) => audited.push(entry) })
  const created = await ledger.create(SPEC)

  assert.equal(created.deduped, false)
  assert.equal(created.state, 'pending')
  assert.match(created.nonce, /^[0-9a-f]{32}$/)

  const lines = (await fs.readFile(file, 'utf8')).trim().split('\n')
  assert.equal(lines.length, 1)
  const event = JSON.parse(lines[0])
  assert.equal(event.ev, 'created')
  assert.equal(event.v, 1)
  assert.equal(event.id, created.id)
  // The ledger stores the hash of the nonce, never the nonce itself.
  assert.match(event.delta.nonceHash, /^[0-9a-f]{64}$/)
  assert.ok(!JSON.stringify(event).includes(created.nonce), 'the plaintext nonce reached the ledger')
  // `confirm` / `action` / `op` are not part of the action snapshot.
  assert.deepEqual(event.delta.args, { owner: 'me', name: 'plugin', number: 7 })
  // The audit trail gets its own row (0004 §5.1), with the proposal id.
  assert.deepEqual(audited, [{ action: 'proposal.created', detail: 'gh_pulls#merge', proposal: created.id, ok: true }])

  const listed = await ledger.list()
  assert.equal(listed.returned, 1)
  const item = listed.items[0]
  assert.equal(item.state, 'pending')
  assert.equal(item.tool, 'gh_pulls')
  assert.equal(item.action, 'merge')
  assert.deepEqual(item.args, { owner: 'me', name: 'plugin', number: 7 })
  // 0004 §3.1: an agent that can read the nonce can approve its own proposal.
  assert.ok(!('nonce' in item) && !('nonceHash' in item), 'the list leaked a nonce')
  assert.ok(!JSON.stringify(listed).includes(created.nonce))
})

test('the same intent while pending is deduped, and a terminal one is not', async () => {
  const file = await tempFile()
  const ledger = createProposals({ path: file })
  const first = await ledger.create(SPEC)
  // Key order must not matter: canonical() sorts it before hashing.
  const again = await ledger.create({ ...SPEC, args: { number: 7, name: 'plugin', owner: 'me', confirm: true, action: 'merge' } })
  assert.equal(again.deduped, true)
  assert.equal(again.id, first.id)
  assert.equal(again.nonce, '', 'a dedupe hit must not re-issue a nonce')
  assert.equal((await ledger.list()).returned, 1)

  // A different action is a different proposal.
  const other = await ledger.create({ ...SPEC, action: 'dispatch', tool: 'gh_actions' })
  assert.equal(other.deduped, false)
  assert.equal((await ledger.list()).returned, 2)
})

test('a failed append blocks and leaves memory untouched', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dgc-proposals-'))
  // A regular file where the ledger's directory should be: mkdir cannot succeed.
  const blocker = path.join(dir, 'blocker')
  await fs.writeFile(blocker, 'not a directory', 'utf8')
  const ledger = createProposals({ path: path.join(blocker, 'proposals.ndjson') })

  await assert.rejects(
    () => ledger.create(SPEC),
    (error) => {
      assert.ok(error instanceof ProposalError)
      assert.equal(error.code, 'LEDGER_WRITE_FAILED')
      assert.equal(error.status, 500)
      return true
    },
  )
  // Nothing was recorded, so nothing can be approved later.
  assert.equal((await ledger.list()).returned, 0)
  assert.equal(ledger.record('nope'), null)
})

test('a torn line costs that line and the fold keeps the last event per id', async () => {
  const file = await tempFile()
  const ledger = createProposals({ path: file })
  const created = await ledger.create(SPEC)
  const text = await fs.readFile(file, 'utf8')
  // One complete later event, one torn line after it.
  const approved = JSON.stringify({
    at: new Date().toISOString(),
    id: created.id,
    v: 1,
    ev: 'approved',
    delta: { state: 'approved', nonceHash: '', decidedBy: 'panel', executeBy: new Date(Date.now() + 60000).toISOString() },
  })
  await fs.appendFile(file, `${approved}\n{"at":"2026-01-01T00:00:00.000Z","id":"${created.id}","ev":"done","del`, 'utf8')

  const reloaded = createProposals({ path: file })
  const listed = await reloaded.list()
  assert.equal(listed.returned, 1)
  assert.equal(listed.items[0].state, 'approved')
  assert.equal(listed.items[0].decidedBy, 'panel')
  assert.equal(text.trim().split('\n').length, 1)
})

test('expiry is judged lazily and never written', async () => {
  const file = await tempFile()
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  const ledger = createProposals({ path: file, now: () => clock })
  const created = await ledger.create(SPEC)
  const before = await fs.readFile(file, 'utf8')

  clock += PROPOSAL_TTL_MS + 1
  const listed = await ledger.list()
  assert.equal(listed.items[0].state, 'expired', 'an expired proposal must be shown as expired')
  assert.equal(await fs.readFile(file, 'utf8'), before, 'looking at it must not write anything')
  assert.equal(created.state, 'pending')
})

test('the ledger rotates at the configured size and keeps one previous file', async () => {
  const file = await tempFile()
  const ledger = createProposals({ path: file, rotateBytes: 1 })
  await ledger.create(SPEC)
  await ledger.create({ ...SPEC, tool: 'gh_actions', action: 'dispatch' })
  const previous = await fs.readFile(`${file}.1`, 'utf8')
  assert.equal(previous.trim().split('\n').length, 1)
  assert.equal((await fs.readFile(file, 'utf8')).trim().split('\n').length, 1)
})

test('the connection snapshot is what a later approval is compared against', async () => {
  assert.deepEqual(connectionSnapshot({ kind: 'pat', token: 'ghp_x', fingerprint: '****_x' }), {
    kind: 'pat',
    fingerprint: '****_x',
    account: '',
  })
  // An App connection has no token, so the installation id is its fingerprint.
  assert.deepEqual(connectionSnapshot({ kind: 'app', installationId: 42, account: 'me' }), {
    kind: 'app',
    fingerprint: '42',
    account: 'me',
  })
  assert.deepEqual(connectionSnapshot(null), { kind: 'none', fingerprint: '', account: '' })
})

/* ---------------- the state machine ---------------- */

const CONNECTION = { kind: 'pat', fingerprint: '****oken', account: '' }

function ledgerAt(file, extra = {}) {
  return createProposals({
    path: file,
    resolveConnection: async () => CONNECTION,
    ...extra,
  })
}

test('the table declares 8 states and exactly 9 legal transitions', () => {
  assert.equal(PROPOSAL_STATES.length, 8)
  assert.equal(LEGAL_TRANSITIONS.length, 9)
  assert.deepEqual([...PROPOSAL_STATES].sort(), ['approved', 'done', 'executing', 'expired', 'failed', 'pending', 'rejected', 'voided'])
})

test('pending → approved → executing → done is the happy path, and the nonce is single use', async () => {
  const file = await tempFile()
  const ledger = ledgerAt(file)
  const { id, nonce } = await ledger.create(SPEC)

  const approved = await ledger.approve(id, { nonce, reason: '看起来没问题' })
  assert.equal(approved.state, 'approved')
  // The nonce is consumed: the record keeps no hash to compare against.
  assert.equal(ledger.record(id).nonceHash, '')

  const done = await ledger.execute(id, async () => ({ merged: true, sha: 'abc' }))
  assert.deepEqual(done, { id, state: 'done', result: { merged: true, sha: 'abc' } })
  assert.equal(ledger.record(id).state, 'done')
  assert.deepEqual(ledger.record(id).result, { merged: true, sha: 'abc' })

  // A replay of the same click cannot approve it twice.
  await assert.rejects(() => ledger.approve(id, { nonce }), (error) => error.code === 'PROPOSAL_TERMINAL')
})

test('an agent may not execute a proposal it created', async () => {
  const file = await tempFile()
  const ledger = ledgerAt(file)
  const { id } = await ledger.create(SPEC)
  let ran = false
  await assert.rejects(
    () => ledger.execute(id, async () => {
      ran = true
    }),
    (error) => {
      assert.equal(error.code, 'PROPOSAL_NOT_APPROVED')
      assert.equal(error.status, 403)
      return true
    },
  )
  assert.equal(ran, false, 'the action ran without an approval')
  assert.equal(ledger.record(id).state, 'pending', 'a refused transition must not move the ledger')
})

test('every illegal transition is refused without touching the ledger', async () => {
  const file = await tempFile()
  const ledger = ledgerAt(file)

  // One proposal per starting state, built through the legal path only.
  const pending = (await ledger.create(SPEC)).id
  const rejected = (await ledger.create({ ...SPEC, tool: 'gh_actions', action: 'dispatch' })).id
  await ledger.reject(rejected, { reason: '不要' })
  const toApprove = await ledger.create({ ...SPEC, tool: 'gh_releases', action: 'create' })
  const approved = toApprove.id
  await ledger.approve(approved, { nonce: toApprove.nonce })

  const before = await fs.readFile(file, 'utf8')
  const cases = [
    // [label, call, expected code]
    ['pending → executing', () => ledger.execute(pending, async () => 1), 'PROPOSAL_NOT_APPROVED'],
    ['rejected → approved', () => ledger.approve(rejected, { nonce: 'x'.repeat(32) }), 'PROPOSAL_TERMINAL'],
    ['rejected → executing', () => ledger.execute(rejected, async () => 1), 'PROPOSAL_TERMINAL'],
    ['approved → approved', () => ledger.approve(approved, { nonce: 'x'.repeat(32) }), 'PROPOSAL_TERMINAL'],
    ['unknown id approve', () => ledger.approve('nope', { nonce: 'x'.repeat(32) }), 'PROPOSAL_NOT_FOUND'],
    ['unknown id execute', () => ledger.execute('nope', async () => 1), 'PROPOSAL_NOT_FOUND'],
    ['unknown id reject', () => ledger.reject('nope'), 'PROPOSAL_NOT_FOUND'],
  ]
  for (const [label, call, code] of cases) {
    await assert.rejects(call, (error) => {
      assert.equal(error.code, code, `${label} answered ${error.code}`)
      return true
    })
  }
  // Nothing was written: a refused transition leaves no trace in the ledger.
  assert.equal(await fs.readFile(file, 'utf8'), before)
  assert.equal(ledger.record(pending).state, 'pending')
  assert.equal(ledger.record(approved).state, 'approved')
})

test('a second execution of the same id is refused as busy', async () => {
  const file = await tempFile()
  const ledger = ledgerAt(file)
  const { id, nonce } = await ledger.create(SPEC)
  await ledger.approve(id, { nonce })
  let release = () => {}
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const running = ledger.execute(id, async () => {
    await gate
    return { ok: true }
  })
  await assert.rejects(() => ledger.execute(id, async () => 1), (error) => error.code === 'PROPOSAL_BUSY')
  release()
  assert.equal((await running).state, 'done')
})

test('a failed execution is returned, not thrown, and the remote result is kept', async () => {
  const file = await tempFile()
  const ledger = ledgerAt(file)
  const { id, nonce } = await ledger.create(SPEC)
  await ledger.approve(id, { nonce })
  const failed = await ledger.execute(id, async () => {
    throw new Error('GitHub said 502')
  })
  assert.equal(failed.state, 'failed')
  assert.match(failed.error, /502/)
  assert.equal(ledger.record(id).state, 'failed')
})

test('a wrong nonce keeps the proposal pending, and five failures void it', async () => {
  const file = await tempFile()
  const ledger = ledgerAt(file)
  const { id } = await ledger.create(SPEC)

  for (let attempt = 1; attempt <= 4; attempt++) {
    await assert.rejects(() => ledger.approve(id, { nonce: 'f'.repeat(32) }), (error) => {
      assert.equal(error.code, 'NONCE_MISMATCH')
      assert.equal(error.status, 401)
      return true
    })
    // Not consumed, not voided: the first failure may only be the wrong id.
    assert.equal(ledger.record(id).state, 'pending')
    assert.equal(ledger.record(id).nonceFailures, attempt)
  }
  await assert.rejects(() => ledger.approve(id, { nonce: 'f'.repeat(32) }), (error) => error.code === 'PROPOSAL_VOIDED')
  assert.equal(ledger.record(id).state, 'voided')
  // A missing nonce is a mismatch too, never an empty-string match.
  await assert.rejects(() => ledger.approve(id, { nonce: '' }), (error) => error.code === 'PROPOSAL_TERMINAL')
})

test('approving an expired proposal writes the expiry first, then refuses', async () => {
  const file = await tempFile()
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  const ledger = ledgerAt(file, { now: () => clock })
  const { id, nonce } = await ledger.create(SPEC)
  clock += PROPOSAL_TTL_MS + 1
  await assert.rejects(() => ledger.approve(id, { nonce }), (error) => {
    assert.equal(error.code, 'PROPOSAL_EXPIRED')
    assert.equal(error.status, 410)
    return true
  })
  // The audit has to be able to answer "why did my click fail?".
  assert.equal(ledger.record(id).state, 'expired')
  const events = (await fs.readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line).ev)
  assert.deepEqual(events, ['created', 'expired'])
})

test('an approved proposal expires when it is not executed inside the window', async () => {
  const file = await tempFile()
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  const ledger = ledgerAt(file, { now: () => clock })
  const { id, nonce } = await ledger.create(SPEC)
  await ledger.approve(id, { nonce })
  clock += EXECUTE_WINDOW_MS + 1
  await assert.rejects(() => ledger.execute(id, async () => 1), (error) => error.code === 'PROPOSAL_EXPIRED')
  assert.equal(ledger.record(id).state, 'expired')
})

test('a changed connection voids the proposal instead of migrating it', async () => {
  const file = await tempFile()
  let connection = CONNECTION
  const ledger = createProposals({ path: file, resolveConnection: async () => connection })
  const { id, nonce } = await ledger.create(SPEC)
  // Created while the old connection is still active: the snapshot is the old one.
  const second = await ledger.create({ ...SPEC, tool: 'gh_actions', action: 'dispatch' })
  await ledger.approve(id, { nonce })
  connection = { kind: 'pat', fingerprint: '****ther', account: '' }
  await assert.rejects(() => ledger.execute(id, async () => 1), (error) => error.code === 'CONNECTION_CHANGED')
  assert.equal(ledger.record(id).state, 'voided')

  // The same rule applies before the approval, not only before the execution.
  await assert.rejects(() => ledger.approve(second.id, { nonce: second.nonce }), (error) => error.code === 'CONNECTION_CHANGED')
  assert.equal(ledger.record(second.id).state, 'voided')
})

test('the audit rows of a lifecycle carry the proposal id', async () => {
  const file = await tempFile()
  const audited = []
  const ledger = createProposals({
    path: file,
    resolveConnection: async () => CONNECTION,
    appendAudit: async (entry) => audited.push(entry),
  })
  const { id, nonce } = await ledger.create(SPEC)
  await ledger.approve(id, { nonce, reason: 'ok' })
  await ledger.execute(id, async () => ({ merged: true }))
  assert.deepEqual(
    audited.map((entry) => [entry.action, entry.proposal, entry.ok]),
    [
      ['proposal.created', id, true],
      ['proposal.approved', id, true],
      ['proposal.done', id, true],
    ],
  )
})

test('the audit trail can be filtered by proposal id', async () => {
  // The real trail, written through the real appendAudit, in a throw-away home.
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dgc-audit-home-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const file = path.join(home, 'proposals.ndjson')
    const ledger = createProposals({
      path: file,
      resolveConnection: async () => CONNECTION,
      appendAudit: (entry) => appendAudit(entry),
    })
    const first = await ledger.create(SPEC)
    await ledger.approve(first.id, { nonce: first.nonce })
    await ledger.execute(first.id, async () => ({ merged: true }))
    await ledger.create({ ...SPEC, tool: 'gh_actions', action: 'dispatch' })
    // A write that has nothing to do with a proposal still lands in the trail.
    await appendAudit({ action: 'PUT /repos/me/plugin/pulls/7/merge', ok: true })

    const rows = await readAudit({ limit: 200, proposal: first.id })
    assert.deepEqual(
      rows.map((row) => row.action),
      ['proposal.created', 'proposal.approved', 'proposal.done'],
    )
    // The id is not part of `action`, so a substring filter cannot stand in.
    assert.deepEqual(await readAudit({ limit: 200, action: first.id }), [])
    // The unfiltered read is unchanged: unknown keys are ignored, not dropped.
    assert.equal((await readAudit({ limit: 200 })).length, 5)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('the panel read hands back the live nonce while the agent read never does', async () => {
  const file = await tempFile()
  const ledger = createProposals({ path: file })
  const created = await ledger.create(SPEC)

  // 0004 §6.3 step 3: `GET /api/proposals` carries the plaintext, otherwise a
  // human could never approve a proposal an agent queued.
  const panel = await ledger.listForPanel()
  assert.equal(panel.returned, 1)
  assert.equal(panel.items[0].nonce, created.nonce)

  // 0004 §3.1: the agent side is a different function and must stay blind.
  const agent = await ledger.list()
  assert.ok(!('nonce' in agent.items[0]))
  assert.ok(!JSON.stringify(agent).includes(created.nonce))

  // Still never on disk.
  assert.ok(!(await fs.readFile(file, 'utf8')).includes(created.nonce), 'the plaintext nonce reached the ledger')
})

test('the panel read stops handing back a nonce the moment the proposal leaves pending', async () => {
  const file = await tempFile()
  const ledger = createProposals({ path: file })
  const created = await ledger.create(SPEC)

  await ledger.reject(created.id, { reason: 'not now', decidedBy: 'panel' })
  const panel = await ledger.listForPanel()
  assert.equal(panel.items[0].state, 'rejected')
  assert.equal(panel.items[0].nonce, '')
  assert.ok(!JSON.stringify(panel).includes(created.nonce))
})

test('after a restart the panel shows no nonce, so an approval has to present one', async () => {
  const file = await tempFile()
  const first = createProposals({ path: file })
  const created = await first.create(SPEC)
  assert.match(created.nonce, /^[0-9a-f]{32}$/)

  // A fresh instance folds the same file. The ledger only ever stored the hash,
  // so the in-memory plaintext is gone: the panel cannot approve by itself, and
  // an empty or guessed nonce is refused.
  const second = createProposals({ path: file })
  const panel = await second.listForPanel()
  assert.equal(panel.items[0].state, 'pending')
  assert.equal(panel.items[0].nonce, '')
  await assert.rejects(() => second.approve(created.id, { nonce: '', decidedBy: 'panel' }), /nonce mismatch/)
  await assert.rejects(() => second.approve(created.id, { nonce: 'deadbeef', decidedBy: 'panel' }), /nonce mismatch/)

  // The hash is what the ledger kept, so the original plaintext still verifies:
  // a caller that kept it is not locked out by a restart.
  const approved = await second.approve(created.id, { nonce: created.nonce, decidedBy: 'panel' })
  assert.equal(approved.state, 'approved')

  // Refusing is always possible, so the queue cannot get stuck.
  const third = createProposals({ path: file })
  const other = await third.create({ ...SPEC, args: { ...SPEC.args, number: 8 } })
  const rejected = await third.reject(other.id, { reason: 'stale', decidedBy: 'panel' })
  assert.equal(rejected.state, 'rejected')
})

test('an approved proposal can be executed, and the nonce is dead afterwards', async () => {
  const file = await tempFile()
  const ledger = createProposals({ path: file })
  const created = await ledger.create(SPEC)

  const approved = await ledger.approve(created.id, { nonce: created.nonce, decidedBy: 'panel' })
  assert.equal(approved.state, 'approved')
  // Single use: the plaintext is dropped the moment the proposal leaves pending.
  const panel = await ledger.listForPanel()
  assert.equal(panel.items[0].nonce, '')
  // A replay is refused before the nonce is even looked at: the transition
  // itself is illegal once the proposal is approved.
  await assert.rejects(() => ledger.approve(created.id, { nonce: created.nonce }), /approved/)
})

/* ---------------- G-06 · the undo window (0004 §7) ---------------- */

const UNDO_SPEC = {
  tool: 'gh_issues',
  action: 'update',
  args: { owner: 'me', name: 'plugin', number: 7, state: 'closed' },
  intent: { reason: 'close me/plugin#7', displayReason: '关闭 issue me/plugin#7' },
}

/** A ledger whose clock the test owns, plus a `runUndo` that records its calls. */
async function undoLedger(file, start = Date.parse('2026-01-01T00:00:00.000Z')) {
  let clock = start
  const undoCalls = []
  const ledger = createProposals({
    path: file,
    now: () => clock,
    runUndo: async (record, row) => {
      undoCalls.push({ id: record.id, undo: row.undo })
      return { reopened: true }
    },
  })
  return { ledger, undoCalls, tick: (ms) => (clock += ms) }
}

/** Create, approve and run one proposal so it lands on `done`. */
async function doneProposal(ledger) {
  const created = await ledger.create(UNDO_SPEC)
  await ledger.approve(created.id, { nonce: created.nonce, decidedBy: 'panel' })
  await ledger.execute(created.id, async () => ({ number: 7, state: 'closed' }))
  return created.id
}

test('undo needs a fresh nonce, and the compensation runs only once it is presented', async () => {
  const file = await tempFile()
  const { ledger, undoCalls } = await undoLedger(file)
  const id = await doneProposal(ledger)

  const authorized = await ledger.undo(id)
  assert.equal(authorized.undo.state, 'authorized')
  assert.match(authorized.nonce, /^[0-9a-f]{32}$/)
  // Segment ① is the permission: nothing was sent to GitHub yet.
  assert.deepEqual(undoCalls, [])

  const settled = await ledger.undo(id, { nonce: authorized.nonce })
  assert.equal(settled.state, 'done', 'undo is not a state transition')
  assert.equal(settled.undo.state, 'undone')
  assert.deepEqual(undoCalls, [{ id, undo: 'issue.reopen' }])
  // The `state` field still says `done`: the remote action really happened.
  assert.equal((await ledger.list()).items[0].state, 'done')
})

test('the window is five minutes from finishedAt, and closing it is written to the ledger', async () => {
  const file = await tempFile()
  const { ledger, tick } = await undoLedger(file)
  const id = await doneProposal(ledger)

  tick(5 * 60 * 1000 - 1)
  const authorized = await ledger.undo(id)
  assert.equal(authorized.undo.state, 'authorized')

  const second = await tempFile('second.ndjson')
  const other = await undoLedger(second)
  const otherId = await doneProposal(other.ledger)
  other.tick(5 * 60 * 1000 + 1)
  await assert.rejects(() => other.ledger.undo(otherId), (error) => error.code === 'UNDO_WINDOW_CLOSED')
  // 0004 §7.4: the refusal is recorded, so the audit can answer "it was already out
  // of window when they clicked".
  assert.match(await fs.readFile(second, 'utf8'), /undo-blocked/)
})

test('a missing finishedAt closes the channel instead of guessing a start', async () => {
  const file = await tempFile()
  const { ledger } = await undoLedger(file)
  const id = await doneProposal(ledger)
  // Tear the `done` line the way a crash would: the fold stops at `executing`.
  const text = await fs.readFile(file, 'utf8')
  const kept = text.split('\n').filter((line) => line && !line.includes('"ev":"done"'))
  await fs.writeFile(file, `${kept.join('\n')}\n`, 'utf8')
  const reloaded = createProposals({ path: file, now: () => Date.parse('2026-01-01T00:01:00.000Z') })
  await assert.rejects(() => reloaded.undo(id), (error) => error.code === 'UNDO_NOT_DONE')
})

test('an undo that is not undoable, or already settled, is refused without touching the ledger', async () => {
  const file = await tempFile()
  const ledger = createProposals({ path: file })
  const created = await ledger.create(SPEC)
  await ledger.approve(created.id, { nonce: created.nonce, decidedBy: 'panel' })
  await ledger.execute(created.id, async () => ({ merged: true }))
  const before = await fs.readFile(file, 'utf8')

  // gh_pulls#merge is row 1 of 0003 §2: "否", and its undo would be A-level.
  await assert.rejects(() => ledger.undo(created.id), (error) => error.code === 'UNDO_NOT_SUPPORTED')
  assert.equal(await fs.readFile(file, 'utf8'), before)

  // A proposal that never ran cannot be undone; refusing it is `reject`.
  const pending = await ledger.create({ ...UNDO_SPEC, args: { ...UNDO_SPEC.args, number: 9 } })
  await assert.rejects(() => ledger.undo(pending.id), (error) => error.code === 'UNDO_NOT_DONE')
})

test('five undo-nonce failures close the channel but never void a done proposal', async () => {
  const file = await tempFile()
  const { ledger } = await undoLedger(file)
  const id = await doneProposal(ledger)
  await ledger.undo(id)

  for (let attempt = 1; attempt < 5; attempt += 1) {
    await assert.rejects(() => ledger.undo(id, { nonce: 'f'.repeat(32) }), (error) => error.code === 'NONCE_MISMATCH')
  }
  // 0004 §7.5: this is the one place the disposition differs from §4.4 — `done` is
  // already terminal, so only the undo channel closes.
  await assert.rejects(() => ledger.undo(id, { nonce: 'f'.repeat(32) }), (error) => error.code === 'UNDO_NONCE_VOIDED')
  assert.equal((await ledger.list()).items[0].state, 'done')
  await assert.rejects(() => ledger.undo(id), (error) => error.code === 'UNDO_TERMINAL')
})

test('a lost undone line is never re-sent, and the panel is told it is unknown', async () => {
  const file = await tempFile()
  const { ledger, undoCalls } = await undoLedger(file)
  const id = await doneProposal(ledger)
  const authorized = await ledger.undo(id)
  await ledger.undo(id, { nonce: authorized.nonce })

  // Simulate the crash: the `undone` line never reached the disk.
  const kept = (await fs.readFile(file, 'utf8')).split('\n').filter((line) => line && !line.includes('"ev":"undone"'))
  await fs.writeFile(file, `${kept.join('\n')}\n`, 'utf8')

  const reloaded = createProposals({ path: file, now: () => Date.parse('2026-01-01T00:01:00.000Z'), runUndo: async () => ({ reopened: true }) })
  // 0004 §7.6: the remote undo already happened, so a retry would undo twice.
  await assert.rejects(() => reloaded.undo(id), (error) => error.code === 'UNDO_RESULT_UNKNOWN')
  const item = (await reloaded.list()).items[0]
  assert.equal(item.undo.state, 'authorized')
  assert.equal(item.undo.unknown, true)
  assert.equal(item.undo.nonce, undefined)
  assert.equal(undoCalls.length, 1)
})

test('a failed compensation is returned, not thrown, so nothing retries it', async () => {
  const file = await tempFile()
  const ledger = createProposals({
    path: file,
    runUndo: async () => {
      throw new Error('GitHub said no')
    },
  })
  const id = await doneProposal(ledger)
  const authorized = await ledger.undo(id)
  const settled = await ledger.undo(id, { nonce: authorized.nonce })
  assert.equal(settled.state, 'done')
  assert.equal(settled.undo.state, 'failed')
  assert.match(settled.undo.error, /GitHub said no/)
})

test('the view never leaks the undo nonce hash, and the panel gets the plaintext', async () => {
  const file = await tempFile()
  const { ledger } = await undoLedger(file)
  const id = await doneProposal(ledger)

  const before = (await ledger.list()).items[0]
  assert.equal(before.undoable, true)
  assert.equal(before.undo.state, '')
  assert.equal(before.undo.nonceHash, undefined)
  assert.match(before.undoBy, /^\d{4}-\d{2}-\d{2}T/)

  const authorized = await ledger.undo(id)
  const panel = await ledger.listForPanel()
  assert.equal(panel.items[0].undo.nonce, authorized.nonce)
  // The agent-facing list must not carry it: an agent holding the nonce could undo
  // a decision a person made.
  assert.equal((await ledger.list()).items[0].undo.nonce, undefined)
})

test('an undoable proposal inside its window survives eviction', async () => {
  const file = await tempFile()
  const { ledger, tick } = await undoLedger(file)
  const id = await doneProposal(ledger)
  tick(1000)
  // Fill the ledger past MAX_PROPOSALS with terminal, non-undoable proposals.
  for (let index = 0; index < 220; index += 1) {
    const created = await ledger.create({ ...SPEC, args: { ...SPEC.args, number: index + 100 } })
    await ledger.approve(created.id, { nonce: created.nonce, decidedBy: 'panel' })
    await ledger.execute(created.id, async () => ({ merged: true }))
  }
  // The undo channel must still be there — evicting it would delete what the user
  // just clicked (0004 §7.3).
  const authorized = await ledger.undo(id)
  assert.equal(authorized.undo.state, 'authorized')
})
