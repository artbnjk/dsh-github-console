/**
 * F-11: the label and milestone taxonomy on `gh_issues`.
 *
 * What is under test, in the order the judgement matters:
 *
 *   - **A label delete is `A`, and the tool proves why.** GitHub answers 204 and
 *     keeps no record of who carried the label, so the affected issues are read
 *     *before* the delete and returned — the test scripts `/issues?labels=bug` and
 *     then shows the same issue answering without the label. Without that read the
 *     answer would be "recreate it", which restores a name, not the tagging.
 *   - **A milestone delete is `A` for the same reason plus one more**: GitHub
 *     detaches it from every issue and never reuses the number.
 *   - **The four taxonomy writes that *are* reversible stay `C`** — a colour, a
 *     name, a title and a due date can all be typed back, so an approval card on
 *     top of `confirm` would train blind approval.
 *   - **Progress is computed here, not left to the caller**: `0/0` is 0%, not NaN.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createGithub } from '../index.js'
import { createApprovalGate } from '../lib/approval.mjs'
import { levelOf, rowFor } from '../lib/destructive.mjs'
import { createTools } from '../lib/tools.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'

function toolsOver(script, overrides = {}) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } }, approval: 'allowed-once' })
  const cfg = testConfig({ authMode: 'pat', ...overrides })
  const gh = createGithub(host.ctx, cfg, fake)
  const tools = createTools({
    gh,
    cfg,
    jobs: {},
    compat: () => ({}),
    app: { ui: {} },
    resolveDir: (dir) => dir,
    discover: async () => ({}),
    transport: {},
    approval: createApprovalGate(host.ctx),
    proposalsOf: () => null,
    workspace: {
      read: async () => ({ owner: '', name: '', source: '', boundAt: '', gitRoot: '' }),
      resolve: async (args) => ({ args, owner: args.owner, name: args.name, source: 'args' }),
    },
    bridgeStatus: () => ({}),
    webOrigin: () => '',
    attachIndexToMarket: async () => ({}),
  })
  return { fake, gh, host, gate: createApprovalGate(host.ctx), tool: (name) => tools.find((item) => item.name === name) }
}

const label = (over = {}) => ({ name: 'bug', color: 'd7000f', description: 'broken', ...over })
const milestone = (over = {}) => ({ number: 1, title: '0.11', state: 'open', due_on: '2026-12-31T00:00:00Z', open_issues: 3, closed_issues: 1, html_url: 'h', ...over })

/* ---------------- labels ---------------- */

test('label-create posts the normalised colour and returns the label it made', async () => {
  const { fake, tool } = toolsOver([{ method: 'POST', match: `${REPO}/labels`, reply: { body: label({ color: 'd7000f' }) } }])
  const made = await tool('gh_issues').execute({ action: 'label-create', owner: 'me', name: 'plugin', label: 'bug', color: '#D7000F', description: 'broken', confirm: true })
  assert.deepEqual(fake.bodies('POST', `${REPO}/labels`)[0], { name: 'bug', color: 'd7000f', description: 'broken' })
  assert.deepEqual(made, {
    label: 'bug',
    color: '#d7000f',
    description: 'broken',
    created: true,
    resolved: { owner: 'me', name: 'plugin', source: 'args' },
  })
})

test('a colour that is not six hex digits is refused before any request', async () => {
  const { fake, tool } = toolsOver([])
  await assert.rejects(
    () => tool('gh_issues').execute({ action: 'label-create', owner: 'me', name: 'plugin', label: 'bug', color: 'red', confirm: true }),
    /color/,
  )
  assert.deepEqual(fake.calls, [])
})

test('label-update renames in one PATCH and says which name it replaced', async () => {
  const { fake, tool } = toolsOver([{ method: 'PATCH', match: `${REPO}/labels/bug`, reply: { body: label({ name: 'defect' }) } }])
  const made = await tool('gh_issues').execute({ action: 'label-update', owner: 'me', name: 'plugin', label: 'bug', rename: 'defect', confirm: true })
  assert.deepEqual(fake.bodies('PATCH', `${REPO}/labels/bug`)[0], { new_name: 'defect' })
  assert.equal(made.previous, 'bug')
  assert.equal(made.renamed, true)
  assert.equal(made.label, 'defect')
})

test('label-update with nothing to change is refused instead of sending an empty PATCH', async () => {
  const { fake, tool } = toolsOver([])
  await assert.rejects(
    () => tool('gh_issues').execute({ action: 'label-update', owner: 'me', name: 'plugin', label: 'bug', confirm: true }),
    /rename/,
  )
  assert.deepEqual(fake.calls, [])
})

/**
 * The impact the `A` judgement is about: the delete itself is one request, and the
 * tagging it destroys is only visible in the list read before it.
 */
test('label-delete is A, and the issues that lose the label are read before it goes', async () => {
  assert.equal(levelOf('gh_issues', { action: 'label-delete', confirm: true }), 'A')
  assert.equal(rowFor('gh_issues', { action: 'label-delete', confirm: true }).gate, true)

  const { fake, gate, tool } = toolsOver([
    // `match` sees the pathname; the label filter is asserted on the recorded url below.
    { method: 'GET', match: `${REPO}/issues`, reply: { body: [{ number: 7 }, { number: 8 }] } },
    { method: 'DELETE', match: `${REPO}/labels/bug`, reply: { status: 204, body: null } },
    // The same issue after the delete: the label is gone from it, and nothing in
    // the answer put it back.
    { method: 'GET', match: `${REPO}/issues/7`, reply: { body: { number: 7, labels: [], title: 't', state: 'open' } } },
  ])
  const args = { action: 'label-delete', owner: 'me', name: 'plugin', label: 'bug', confirm: true, confirmName: 'me/plugin' }

  // The card: a delete whose undo cannot restore the tagging is asked about.
  const decision = gate.decide({ name: 'gh_issues', arguments: args })
  assert.equal(decision.kind, 'ask')
  assert.match(decision.displayReason, /标签/)

  const gone = await tool('gh_issues').execute(args)
  assert.match(fake.calls[0].url, /\/issues\?labels=bug&state=all&per_page=100$/)
  assert.deepEqual(gone.affectedIssues, [7, 8])
  assert.equal(gone.deleted, true)
  assert.match(gone.lostTagging, /7|8|失去/)
  // Read first, then delete: a delete that ran before the read could not name them.
  assert.deepEqual(fake.sequence(), ['GET /repos/me/plugin/issues', 'DELETE /repos/me/plugin/labels/bug'])
  // And the tool does not try to put the label back on the issues it just listed —
  // that would be a partial, silent repair of a state GitHub already changed.
  assert.equal(fake.count('PATCH'), 0)
})

test('a label write without confirm, or in read-only mode, sends nothing', async () => {
  const args = { action: 'label-create', owner: 'me', name: 'plugin', label: 'bug', color: 'd7000f' }
  const first = toolsOver([])
  await assert.rejects(() => first.tool('gh_issues').execute(args), /confirm/)
  assert.deepEqual(first.fake.calls, [])

  const second = toolsOver([], { readOnly: true })
  await assert.rejects(() => second.tool('gh_issues').execute({ ...args, confirm: true }), /只读/)
  assert.deepEqual(second.fake.calls, [])
})

/* ---------------- milestones ---------------- */

test('milestones reads a list with progress, and 0/0 is 0% rather than NaN', async () => {
  const { fake, tool } = toolsOver([
    {
      method: 'GET',
      match: `${REPO}/milestones`,
      reply: { body: [milestone(), milestone({ number: 2, title: 'empty', open_issues: 0, closed_issues: 0 })] },
    },
  ])
  const list = await tool('gh_issues').execute({ action: 'milestones', owner: 'me', name: 'plugin' })
  assert.equal(list.returned, 2)
  assert.equal(list.items[0].progress, 25)
  assert.equal(list.items[0].progressText, '1/4 已关闭（25%）')
  assert.equal(list.items[1].progress, 0)
  assert.match(list.items[1].progressText, /还没有/)
  assert.equal(fake.count('GET', `${REPO}/milestones`), 1)
  assert.match(fake.calls[0].url, /\/milestones\?state=open&per_page=100$/)
})

test('one milestone is GET /milestones/{n}, the endpoint the progress comes from', async () => {
  const { fake, tool } = toolsOver([{ method: 'GET', match: `${REPO}/milestones/1`, reply: { body: milestone({ open_issues: 5, closed_issues: 5 }) } }])
  const one = await tool('gh_issues').execute({ action: 'milestones', owner: 'me', name: 'plugin', milestone: 1 })
  assert.equal(one.returned, 1)
  assert.equal(one.items[0].progress, 50)
  assert.equal(one.items[0].open, 5)
  assert.equal(one.items[0].closed, 5)
  assert.deepEqual(fake.sequence(), ['GET /repos/me/plugin/milestones/1'])
})

test('milestone-create sends the due date it was given', async () => {
  const { fake, tool } = toolsOver([{ method: 'POST', match: `${REPO}/milestones`, reply: { body: milestone() } }])
  const made = await tool('gh_issues').execute({ action: 'milestone-create', owner: 'me', name: 'plugin', title: '0.11', dueOn: '2026-12-31', confirm: true })
  assert.deepEqual(fake.bodies('POST', `${REPO}/milestones`)[0], { title: '0.11', due_on: '2026-12-31' })
  assert.equal(made.created, true)
})

test('milestone-update re-reads the progress instead of echoing the PATCH', async () => {
  const { fake, tool } = toolsOver([
    { method: 'PATCH', match: `${REPO}/milestones/1`, reply: { body: milestone({ state: 'closed' }) } },
    { method: 'GET', match: `${REPO}/milestones/1`, reply: { body: milestone({ state: 'closed', open_issues: 2, closed_issues: 2 }) } },
  ])
  const made = await tool('gh_issues').execute({ action: 'milestone-update', owner: 'me', name: 'plugin', milestone: 1, state: 'closed', confirm: true })
  assert.deepEqual(fake.bodies('PATCH', `${REPO}/milestones/1`)[0], { state: 'closed' })
  assert.equal(made.state, 'closed')
  // The counters in the PATCH echo are stale by construction; the re-read's are not.
  assert.equal(made.progress, 50)
  assert.deepEqual(fake.sequence(), ['PATCH /repos/me/plugin/milestones/1', 'GET /repos/me/plugin/milestones/1'])
})

test('milestone-update refuses an unknown state, or an empty patch', async () => {
  const { fake, tool } = toolsOver([])
  await assert.rejects(
    () => tool('gh_issues').execute({ action: 'milestone-update', owner: 'me', name: 'plugin', milestone: 1, state: 'all', confirm: true }),
    /state/,
  )
  await assert.rejects(() => tool('gh_issues').execute({ action: 'milestone-update', owner: 'me', name: 'plugin', milestone: 1, confirm: true }), /title/)
  assert.deepEqual(fake.calls, [])
})

test('milestone-delete is A, and it says how many issues were detached', async () => {
  assert.equal(levelOf('gh_issues', { action: 'milestone-delete', confirm: true }), 'A')
  const { fake, gate, tool } = toolsOver([
    { method: 'GET', match: `${REPO}/milestones/1`, reply: { body: milestone({ open_issues: 2, closed_issues: 1 }) } },
    { method: 'DELETE', match: `${REPO}/milestones/1`, reply: { status: 204, body: null } },
  ])
  const args = { action: 'milestone-delete', owner: 'me', name: 'plugin', milestone: 1, confirm: true, confirmName: 'me/plugin' }
  assert.equal(gate.decide({ name: 'gh_issues', arguments: args }).kind, 'ask')

  const gone = await tool('gh_issues').execute(args)
  assert.equal(gone.deleted, true)
  assert.equal(gone.detachedIssues, 3)
  assert.match(gone.lostMembership, /3/)
  assert.deepEqual(fake.sequence(), ['GET /repos/me/plugin/milestones/1', 'DELETE /repos/me/plugin/milestones/1'])
})

test('the four reversible taxonomy writes are C, so they never open a card', async () => {
  for (const action of ['label-create', 'label-update', 'milestone-create', 'milestone-update']) {
    assert.equal(levelOf('gh_issues', { action, confirm: true }), 'C', action)
    assert.equal(rowFor('gh_issues', { action, confirm: true }).gate, false, action)
  }
  const { gate } = toolsOver([])
  for (const action of ['label-create', 'label-update', 'milestone-create', 'milestone-update']) {
    assert.equal(gate.decide({ name: 'gh_issues', arguments: { action, confirm: true } }).kind, 'allow', action)
  }
})
