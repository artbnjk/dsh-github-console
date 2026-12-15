/**
 * D-12 · destructive tools go through the host's approval seam.
 *
 * Two layers are tested here, and the boundary between them is stated on purpose:
 *
 *   - **What this bundle controls.** The `tools/pre-execute` decision (ask or
 *     allow), the degrade when the composition mounted no ApprovalService, and
 *     the `approval` field the write audit row carries. All of it is asserted
 *     against the shipped modules.
 *   - **What the host controls.** Turning `ask` into an approval card and mapping
 *     `rejected` / `cancelled` / `unavailable` to `APPROVAL_*` happens inside the
 *     installed `dsh-tools` pipeline (`pipeline.js:386-397`, `:618-639`). A plugin
 *     cannot import that pipeline (it needs a live Tools service and an agent), so
 *     `hostPrepare()` below is a faithful, explicitly labelled replica of that
 *     mapping. The real approval card is the manual step in docs/SELF-TEST.md.
 *
 * The point of the replica is the assertion the plan asks for: when the seam says
 * no, the tool body never runs, so `fakeTransport.calls` is empty — no GitHub
 * request is sent and no write audit row is written.
 *
 * After 0002 the judgement moved from "which tool" to "which tool × which
 * action": `gh_pulls#merge` is destructive while `gh_pulls#list` is a read, and
 * both are the same registered name. So the `confirm` assertions are made
 * per action at the `execute` layer instead of against one `required` array —
 * a tool that carries `confirm` in its schema cannot require it for its reads.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createGithub } from '../index.js'
import { createApprovalGate, usingApproval } from '../lib/approval.mjs'
import { readAudit } from '../lib/gh.mjs'
import { createTools } from '../lib/tools.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'
const SNAPSHOT = path.join(import.meta.dirname, 'fixtures', 'tools.snapshot.json')
const mergeArgs = (number = 7) => ({ action: 'merge', owner: 'me', name: 'plugin', number, confirm: true, confirmName: 'me/plugin', method: 'squash' })

/** The tool surface as the running module registers it (D-03 snapshot). */
function registeredTools() {
  return JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8').replace(/^\uFEFF/, '')).tools
}

function toolByName(name) {
  const found = registeredTools().find((tool) => tool.name === name)
  assert.ok(found, `${name} is not registered any more`)
  return found
}

/** A `gh` stub for the tool bodies: no sockets, no credentials. */
function stubGh(overrides = {}) {
  return {
    resolveAuth: async () => ({ kind: 'pat', token: 'test-token' }),
    capabilitiesOf: () => ({ repoWrite: true, issueWrite: true, pullWrite: true, workflowsWrite: true }),
    updateIssue: async () => ({ number: 1, state: 'open', title: 't', labels: [], assignees: [], htmlUrl: '' }),
    call: async () => {
      throw new Error('this stub never talks to GitHub')
    },
    ...overrides,
  }
}

function toolsFor(gh, approval) {
  return createTools({
    gh,
    cfg: testConfig(),
    jobs: {},
    compat: () => ({}),
    app: { ui: {} },
    resolveDir: (dir) => dir,
    discover: async () => ({}),
    transport: {},
    approval,
    proposalsOf: () => null,
    // Every repo tool now resolves owner/name through the workspace (F-02a). The
    // tests below always pass both explicitly, so an unbound workspace is the
    // honest fixture: it would refuse rather than invent a repository.
    workspace: { read: async () => ({ owner: '', name: '', source: '', boundAt: '', gitRoot: '' }), resolve: async (args) => ({ args, owner: args.owner, name: args.name, source: 'args' }) },
    bridgeStatus: () => ({}),
    webOrigin: () => '',
    attachIndexToMarket: async () => ({}),
  })
}

/** A real createGithub over the fake transport, wired to a PAT. */
function liveGithub(script, options = {}) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } }, ...options })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)
  return { fake, host, gh }
}

/**
 * A replica of the host's `prepare()` → `serviceAsk()` mapping
 * (dsh-tools/lib/pipeline.js:386-397, :618-639), reduced to what the plugin layer
 * can observe: only `allowed-once` lets the tool body run.
 */
async function hostPrepare({ decision, outcome, run }) {
  if (decision.kind !== 'ask') return run()
  if (outcome === 'allowed-once') return run()
  return { denied: `APPROVAL_${String(outcome).toUpperCase()}` }
}

test('the pre-execute gate asks the host for a destructive call and allows the rest', () => {
  const host = fakeCtx({ approval: 'allowed-once' })
  const gate = createApprovalGate(host.ctx)

  const merge = gate.decide({ name: 'gh_pulls', arguments: mergeArgs(7) })
  assert.equal(merge.kind, 'ask')
  // The reason is what the audit page and the approval card read.
  assert.match(merge.reason, /merge pull request me\/plugin#7/)
  assert.match(merge.displayReason, /合并 PR me\/plugin#7/)
  assert.equal(host.approvalRequests.length, 0, 'the plugin must not call approval.request() itself')

  // The action inside one tool decides: the same name reads without a card.
  assert.equal(gate.decide({ name: 'gh_pulls', arguments: { action: 'list', owner: 'me', name: 'plugin' } }).kind, 'allow')
  assert.equal(gate.decide({ name: 'gh_pulls', arguments: { action: 'detail', owner: 'me', name: 'plugin', number: 7 } }).kind, 'allow')
  // F1 (0010 §3): without the expected confirmName the gate defers to the tool
  // entry (which rejects before any request), so no approval card is opened.
  assert.equal(gate.decide({ name: 'gh_pulls', arguments: { ...mergeArgs(7), confirmName: '' } }).kind, 'allow')
  // gh_batch: only a confirmed run with the target phrase is a real execution.
  assert.equal(gate.decide({ name: 'gh_batch', arguments: { op: 'close', targets: [{ owner: 'me', name: 'p' }], confirm: true, confirmName: 'me/p' } }).kind, 'ask')
  assert.equal(gate.decide({ name: 'gh_batch', arguments: { op: 'close', targets: [{ owner: 'me', name: 'p' }], confirm: true } }).kind, 'allow')
  assert.equal(gate.decide({ name: 'gh_batch', arguments: { op: 'close', targets: [] } }).kind, 'allow')
  // gh_issues#update: closing asks with confirmName; reopening and a label edit are C rows.
  assert.equal(gate.decide({ name: 'gh_issues', arguments: { action: 'update', owner: 'me', name: 'plugin', number: 1, state: 'closed', confirmName: 'me/plugin' } }).kind, 'ask')
  assert.equal(gate.decide({ name: 'gh_issues', arguments: { action: 'update', owner: 'me', name: 'plugin', number: 1, state: 'open' } }).kind, 'allow')
  assert.equal(gate.decide({ name: 'gh_issues', arguments: { action: 'update', owner: 'me', name: 'plugin', number: 1, labels: ['bug'] } }).kind, 'allow')
  // 0003 §1.14: the two new A rows ask on a real run with confirmName and stay quiet otherwise.
  assert.equal(gate.decide({ name: 'gh_projects', arguments: { action: 'remove', owner: 'me', name: 'plugin', project: 4, itemId: 'PVTI_x', confirm: true, confirmName: 'me/plugin' } }).kind, 'ask')
  assert.equal(gate.decide({ name: 'gh_projects', arguments: { action: 'remove', owner: 'me', name: 'plugin', project: 4, itemId: 'PVTI_x' } }).kind, 'allow')
  assert.equal(gate.decide({ name: 'gh_discussions', arguments: { action: 'delete', owner: 'me', name: 'plugin', number: 9, confirm: true, confirmName: 'me/plugin' } }).kind, 'ask')
  // ...while the appended / read-back halves of the same two tools do not.
  assert.equal(gate.decide({ name: 'gh_projects', arguments: { action: 'add', owner: 'me', name: 'plugin', project: 4, content: { number: 1 } } }).kind, 'allow')
  assert.equal(gate.decide({ name: 'gh_projects', arguments: { action: 'set-field', owner: 'me', name: 'plugin', project: 4, itemId: 'PVTI_x', field: 'Status', value: { text: 'x' } } }).kind, 'allow')
  assert.equal(gate.decide({ name: 'gh_discussions', arguments: { action: 'create', owner: 'me', name: 'plugin', title: 't' } }).kind, 'allow')
  // The plugin tools ask when they are confirmed with the repository phrase.
  assert.equal(gate.decide({ name: 'plugin_publish', arguments: { action: 'publish', dir: 'x', owner: 'me', repo: 'plugin', confirm: true, confirmName: 'me/plugin' } }).kind, 'ask')
  assert.equal(gate.decide({ name: 'plugin_release', arguments: { action: 'asset', dir: 'x', owner: 'me', repo: 'plugin' } }).kind, 'allow')
  // F1: a preview never opens an approval card, even with confirm and confirmName.
  assert.equal(gate.decide({ name: 'gh_pulls', arguments: { ...mergeArgs(7), preview: true } }).kind, 'allow')
  assert.equal(gate.decide({ name: 'gh_pulls', arguments: { ...mergeArgs(7), dryRun: true } }).kind, 'allow')
  assert.match(gate.decide({ name: 'gh_pulls', arguments: mergeArgs(7) }).displayReason, /确认名：me\/plugin/)
  // Everything else is not this gate's business: reads, one create and the
  // protected-branch row 0003 §1.2 keeps out of the gate.
  for (const call of [
    { name: 'gh_status', arguments: {} },
    { name: 'gh_repos', arguments: { action: 'list' } },
    { name: 'gh_repos', arguments: { action: 'tree', owner: 'me', name: 'plugin' } },
    { name: 'gh_files', arguments: { action: 'read', owner: 'me', name: 'plugin', path: 'a.txt' } },
    { name: 'gh_files', arguments: { action: 'write', owner: 'me', name: 'plugin', path: 'a.txt', confirm: true } },
    { name: 'gh_commits', arguments: { action: 'list', owner: 'me', name: 'plugin' } },
    { name: 'gh_issues', arguments: { action: 'create', owner: 'me', name: 'plugin', title: 't' } },
    { name: 'plugin_publish', arguments: { action: 'preflight', dir: 'x' } },
    { name: 'plugin_market', arguments: { action: 'probe', name: 'p' } },
  ]) {
    assert.equal(gate.decide(call).kind, 'allow', `${call.name}#${call.arguments.action || ''} must not ask`)
  }
  // A waterfall listener that does not own the decision returns next().
  let nexted = 0
  gate.handler({ name: 'gh_issues', arguments: {} }, () => {
    nexted += 1
    return { kind: 'allow' }
  })
  assert.equal(nexted, 1)

  // The model has to be told what a refusal looks like: the three host codes are
  // in every destructive tool's description. gh_files is not on this list — it is
  // a C row that refuses with BRANCH_PROTECTED and never opens a card.
  for (const name of ['gh_issues', 'gh_pulls', 'gh_actions', 'gh_releases', 'gh_batch', 'gh_discussions', 'gh_gists', 'plugin_publish', 'plugin_release']) {
    const description = toolByName(name).description
    assert.match(description, /APPROVAL_REJECTED/, `${name} does not mention APPROVAL_REJECTED`)
    assert.match(description, /APPROVAL_UNAVAILABLE/, `${name} does not mention APPROVAL_UNAVAILABLE`)
  }
})

test('status() reports a table-generated asksFor in the documented format', () => {
  const host = fakeCtx({ approval: 'allowed-once' })
  const gate = createApprovalGate(host.ctx)
  const status = gate.status(registeredTools())

  assert.equal(status.asksForFormat, '<tool>[#<action>][:<key>=<value>]')
  // The three fields that existed before the table keep their meaning.
  assert.equal(status.available, true)
  assert.equal(status.degraded, false)
  assert.equal(status.reason, '')

  // Every entry names a tool this bundle really registers — the failure this
  // change exists to prevent was a list of names the agent could not call.
  const registered = new Set(registeredTools().map((tool) => tool.name))
  for (const entry of status.asksFor) {
    // The action segment allows `-` because that is how this surface spells a
    // two-word action (`thread-resolve`, `default-branch`, and now the A rows
    // `label-delete`, `milestone-delete`, `update-branch`). The class was written
    // when no A action happened to need it; widening it to the identifier
    // characters the actions really use changes nothing else about the check.
    assert.match(entry, /^(?:gh|plugin)_[a-z_]+(?:#[a-z_-]+)?(?::[a-z_]+=[A-Za-z_]+)?$/)
    assert.ok(registered.has(entry.split(/[#:]/)[0]), `${entry} names a tool that is not registered`)
  }
  // The condition travels with the entry: a batch reopen is not on the list,
  // closing an issue is listed *as* the close.
  assert.ok(status.asksFor.includes('gh_batch:op=close'))
  assert.ok(status.asksFor.includes('gh_batch:op=rerun'))
  assert.ok(!status.asksFor.some((entry) => entry.includes('reopen')))
  assert.ok(status.asksFor.includes('gh_issues#update:state=closed'))
  // No entry may be a plain tool name that carries an action dimension any more.
  assert.ok(!status.asksFor.includes('gh_batch'), 'the whole-tool entry is what caused the misjudgement')
  // The whole list is 0003 §3.2, and nothing the 41-tool surface used to ask for
  // survives under its old name.
  assert.deepEqual(status.asksFor, [
    'gh_actions#dispatch',
    'gh_actions#rerun',
    'gh_batch:op=close',
    'gh_batch:op=rerun',
    // F-12: `reopenDiscussion` exists but is not exposed, so a close cannot be
    // undone here; a deleted gist has no restore endpoint at all.
    'gh_discussions#close',
    // A deleted discussion takes every reply with it and GitHub has no restore
    // endpoint, so the delete asks (0003 §1.14).
    'gh_discussions#delete',
    'gh_gists#delete',
    // F-11/F-08: four more A rows whose undo is incomplete or absent.
    'gh_issues#label-delete',
    'gh_issues#milestone-delete',
    'gh_issues#update:state=closed',
    // A removed project item loses the field values nothing can list afterwards;
    // the issue or pull request itself stays (0003 §1.14).
    'gh_projects#remove',
    'gh_pulls#merge',
    'gh_pulls#revert',
    'gh_pulls#update-branch',
    'gh_releases#asset',
    'gh_releases#create',
    // F-03: deleting a repository is the thirteenth A row.
    'gh_repos#delete',
    // F-07: a deleted secret cannot be restored — GitHub never returns the value
    // and this build cannot write one.
    'gh_repos#secret-delete',
    // F-07b: overwriting an existing secret destroys a value nobody can read
    // back, so the card appears exactly when the caller says `overwrite: true`.
    'gh_repos#secret-set:overwrite=true',
    'plugin_publish#publish',
    'plugin_publish#resume',
    'plugin_release#asset',
    'plugin_release#npm_publish',
  ])
  // An unknown registry reports nothing instead of guessing.
  assert.deepEqual(gate.status().asksFor, [])
})

test('without an approval service the gate degrades, the tool still needs confirm, and the audit says unavailable', async () => {
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } }, approvalAvailable: false })
  const gate = createApprovalGate(host.ctx)
  // Degraded, not locked: `ask` here would be denied fail-closed by the host.
  assert.equal(gate.available(), false)
  assert.equal(gate.decide({ name: 'gh_pulls', arguments: mergeArgs(3) }).kind, 'allow')
  assert.equal(gate.markerFor('gh_pulls', mergeArgs(3)), 'unavailable')
  assert.equal(gate.status().degraded, true)
  assert.match(gate.status().reason, /confirm: true/)

  // The tool bodies still refuse without confirm: that is the fallback the plan
  // asks for. After 0002 `confirm` is a per-action requirement, so it is asserted
  // where it is enforced — in `execute`, before any network call — rather than in
  // one `required` array that the reads of the same tool would also have to obey.
  assert.ok(toolByName('gh_batch').parameters.required.includes('confirm'), 'gh_batch runs every op, so confirm is unconditional')
  for (const name of ['gh_issues', 'gh_pulls', 'gh_actions', 'gh_files', 'gh_releases', 'plugin_publish', 'plugin_release']) {
    const tool = toolByName(name)
    assert.ok(tool.parameters.properties.confirm, `${name} lost its confirm parameter`)
    assert.ok(!tool.parameters.required.includes('confirm'), `${name} must not require confirm for its reads`)
  }

  const tools = toolsFor(stubGh(), gate)
  const confirmCases = [
    ['gh_pulls', { action: 'merge', owner: 'me', name: 'plugin', number: 7 }],
    ['gh_pulls', { action: 'review', owner: 'me', name: 'plugin', number: 7, event: 'APPROVE' }],
    ['gh_actions', { action: 'rerun', owner: 'me', name: 'plugin', runId: 1 }],
    ['gh_actions', { action: 'dispatch', owner: 'me', name: 'plugin', workflow: 'publish.yml' }],
    ['gh_batch', { op: 'close', targets: [{ owner: 'me', name: 'plugin' }] }],
    // 0003 §1.3: every update needs confirm, not only a close.
    ['gh_issues', { action: 'update', owner: 'me', name: 'plugin', number: 1, state: 'open' }],
    ['gh_issues', { action: 'update', owner: 'me', name: 'plugin', number: 1, labels: ['bug'] }],
    ['gh_files', { action: 'write', owner: 'me', name: 'plugin', path: 'a.txt', text: 'hi', message: 'm' }],
    ['gh_releases', { action: 'create', owner: 'me', name: 'plugin', tag: 'v1.0.0' }],
    ['gh_releases', { action: 'asset', owner: 'me', name: 'plugin', version: '1.0.0', file: 'x.tgz' }],
    ['plugin_publish', { action: 'publish', dir: 'x', owner: 'me', repo: 'plugin' }],
    ['plugin_publish', { action: 'resume', dir: 'x', owner: 'me', repo: 'plugin', resumeFrom: 'abc' }],
    ['plugin_release', { action: 'asset', dir: 'x', owner: 'me', repo: 'plugin' }],
    ['plugin_release', { action: 'npm_publish', dir: 'x', owner: 'me', repo: 'plugin' }],
  ]
  for (const [name, args] of confirmCases) {
    const tool = tools.find((entry) => entry.name === name)
    await assert.rejects(() => tool.execute(args), /confirm: true/, `${name}#${args.action || args.op} ran without confirm`)
  }

  // The marker reaches the audit row through the one write exit.
  const fake = fakeTransport([{ method: 'PUT', match: `${REPO}/pulls/3/merge`, reply: { body: { merged: true, sha: 'abc' } } }])
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)
  await usingApproval(gate.markerFor('gh_pulls', mergeArgs(3)), () => gh.mergePull('me', 'plugin', 3, 'squash'))
  const rows = await readAudit({ limit: 200, action: 'pulls/3/merge' })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, true)
  assert.equal(rows[0].approval, 'unavailable')

  // And the closing path refuses without confirm before it reaches the network.
  const issues = tools.find((tool) => tool.name === 'gh_issues')
  await assert.rejects(() => issues.execute({ action: 'update', owner: 'me', name: 'plugin', number: 1, state: 'closed' }), /confirm: true/)
  // A confirmed reopen is a C row: it reaches the write path without a card.
  const reopened = await issues.execute({ action: 'update', owner: 'me', name: 'plugin', number: 1, state: 'open', confirm: true })
  assert.equal(reopened.state, 'open')
})

test('a rejected approval never reaches the tool, so nothing is sent', async () => {
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } }, approval: 'rejected' })
  const gate = createApprovalGate(host.ctx)
  const fake = fakeTransport([{ method: 'PUT', match: `${REPO}/pulls/9/merge`, reply: { body: { merged: true } } }])
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)

  const decision = gate.decide({ name: 'gh_pulls', arguments: mergeArgs(9) })
  assert.equal(decision.kind, 'ask')
  // The seam answers 'rejected' → the host denies before execute runs.
  const result = await hostPrepare({
    decision,
    outcome: 'rejected',
    run: () => gate.run('gh_pulls', mergeArgs(9), () => gh.mergePull('me', 'plugin', 9, 'squash')),
  })
  assert.deepEqual(result, { denied: 'APPROVAL_REJECTED' })
  assert.equal(fake.calls.length, 0, 'a denied merge sent a request')
  assert.deepEqual(fake.unscripted, [], 'a denied merge reached an unscripted request')
  assert.deepEqual(await readAudit({ limit: 200, action: 'pulls/9/merge' }), [])
})

test('allowed-once runs the merge exactly once and records the channel', async () => {
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } }, approval: 'allowed-once' })
  const gate = createApprovalGate(host.ctx)
  const fake = fakeTransport([{ method: 'PUT', match: `${REPO}/pulls/7/merge`, reply: { body: { merged: true, sha: 'abc123' } } }])
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)

  const decision = gate.decide({ name: 'gh_pulls', arguments: mergeArgs(7) })
  const merged = await hostPrepare({
    decision,
    outcome: 'allowed-once',
    run: () => gate.run('gh_pulls', mergeArgs(7), () => gh.mergePull('me', 'plugin', 7, 'squash')),
  })
  assert.equal(merged.merged, true)
  // Exactly one merge request, and it is the endpoint GitHub documents.
  assert.equal(fake.count('PUT', `${REPO}/pulls/7/merge`), 1)
  const rows = await readAudit({ limit: 200, action: 'pulls/7/merge' })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].approval, 'allowed-once')
  assert.equal(rows[0].ok, true)
})

test('a file write onto a protected branch is refused by the tool, never by the gate', async () => {
  const host = fakeCtx({ approval: 'allowed-once' })
  const gate = createApprovalGate(host.ctx)
  const args = { action: 'write', owner: 'me', name: 'plugin', path: 'a.txt', text: 'hi', message: 'm', confirm: true }

  // 0003 §1.2: the gate only sees `exec.arguments`, and "is the branch
  // protected?" needs a GitHub request — so the gate stays out of it entirely.
  assert.equal(gate.decide({ name: 'gh_files', arguments: args }).kind, 'allow')
  assert.equal(gate.markerFor('gh_files', args), '')

  const unprotected = stubGh({
    call: async (pathname) => {
      if (pathname.endsWith('/protection')) {
        const error = new Error('Not Found')
        error.status = 404
        throw error
      }
      return { default_branch: 'main' }
    },
    writeFile: async () => ({ path: 'a.txt', sha: 'sha', commit: 'c' }),
  })
  const open = toolsFor(unprotected, gate).find((tool) => tool.name === 'gh_files')
  // 0007 §4.1 rule 7: the answer echoes which repository was actually used, so a
  // defaulted call stays verifiable. Here both were passed, hence source: 'args'.
  assert.deepEqual(await open.execute(args), {
    path: 'a.txt',
    sha: 'sha',
    commit: 'c',
    resolved: { owner: 'me', name: 'plugin', source: 'args' },
  })

  let wrote = false
  const protectedGh = stubGh({
    call: async (pathname) => (pathname.endsWith('/protection') ? { required_status_checks: {} } : { default_branch: 'main' }),
    writeFile: async () => {
      wrote = true
      return {}
    },
  })
  const guarded = toolsFor(protectedGh, gate).find((tool) => tool.name === 'gh_files')
  await assert.rejects(
    () => guarded.execute(args),
    (error) => {
      assert.equal(error.code, 'BRANCH_PROTECTED')
      assert.equal(error.status, 409)
      return true
    },
  )
  assert.equal(wrote, false, 'the write went through on a protected branch')

  // An explicit branch is asked about directly instead of resolving the default.
  const seen = []
  const explicit = stubGh({
    call: async (pathname) => {
      seen.push(pathname)
      if (pathname.endsWith('/protection')) {
        const error = new Error('Not Found')
        error.status = 404
        throw error
      }
      return { default_branch: 'main' }
    },
    writeFile: async () => ({}),
  })
  await toolsFor(explicit, gate)
    .find((tool) => tool.name === 'gh_files')
    .execute({ ...args, ref: 'release' })
  assert.ok(seen.some((pathname) => pathname.includes('/branches/release/protection')), seen.join(' '))
})
