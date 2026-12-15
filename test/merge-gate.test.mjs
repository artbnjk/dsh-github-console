/**
 * F-08: the merge gate — one verdict, and the three writes around it.
 *
 * The judgement is the part under test, not the plumbing:
 *
 *   - **Checks are three states, and one sentence.** `mergeVerdict()` is pure, so
 *     success / failure / pending are asserted directly, including the empty case
 *     (no checks is not evidence of success) and the fact that the answer is a
 *     sentence rather than the raw check-run JSON.
 *   - **`update-branch` is `A`.** It merges base into head: a real merge commit on
 *     a branch someone approved, and nothing in this bundle points a ref back at
 *     an old sha, so there is no undo to fall back on.
 *   - **`revert` is `A` for a different reason**: the commit it writes cannot be
 *     undone — reverting a revert is a revert of a revert, not the previous tree.
 *     It is also refused once base has moved past the merge, because the
 *     whole-tree restore would silently drop everything after it.
 *   - **`draft` / ready is `C`**: the two GraphQL mutations are each other's undo.
 *     Both directions go through the one GraphQL exit, so the audit row names the
 *     mutation instead of saying `POST /graphql`.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createGithub } from '../index.js'
import { createApprovalGate } from '../lib/approval.mjs'
import { levelOf, rowFor } from '../lib/destructive.mjs'
import { readAudit } from '../lib/gh.mjs'
import { mergeVerdict } from '../lib/pure.mjs'
import { createTools } from '../lib/tools.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'
const SHA = 'a'.repeat(40)

function toolsOver(script) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } }, approval: 'allowed-once' })
  const cfg = testConfig({ authMode: 'pat' })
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
  return { fake, host, gate: createApprovalGate(host.ctx), tool: (name) => tools.find((item) => item.name === name) }
}

const pull = (over = {}) => ({
  number: 7,
  title: 'Add labels',
  state: 'open',
  draft: false,
  merged: false,
  mergeable: true,
  mergeable_state: 'clean',
  node_id: 'PR_kwDO1',
  head: { ref: 'feat/labels', sha: SHA },
  base: { ref: 'main', sha: 'b'.repeat(40) },
  ...over,
})

const run = (over = {}) => ({ name: 'build', status: 'completed', conclusion: 'success', ...over })
const answer = (checkRuns = [], statuses = []) => ({ check_runs: checkRuns })
const statusOf = (state, contexts = []) => ({ state, statuses: contexts })

/* ---------------- the pure verdict: three states ---------------- */

test('checks success is one sentence and a mergeable pull is canMerge', () => {
  const verdict = mergeVerdict({
    pull: pull(),
    checkRuns: answer([run(), run({ name: 'test' })]),
    status: statusOf('success'),
  })
  assert.equal(verdict.checks.state, 'success')
  assert.equal(verdict.checks.total, 2)
  assert.equal(verdict.checks.passed, 2)
  assert.equal(verdict.checks.summary, '2 项检查全部通过')
  assert.deepEqual(verdict.blockers, [])
  assert.equal(verdict.canMerge, true)
  assert.match(verdict.advice, /action=merge/)
})

test('a failed check names itself, blocks the merge and points at the fix', () => {
  const verdict = mergeVerdict({
    pull: pull(),
    checkRuns: answer([run(), run({ name: 'test', conclusion: 'failure' })]),
    status: statusOf('failure', [{ context: 'ci/legacy', state: 'failure' }]),
  })
  assert.equal(verdict.checks.state, 'failure')
  assert.deepEqual(verdict.checks.failed, ['test', 'ci/legacy'])
  assert.equal(verdict.checks.total, 3)
  assert.match(verdict.checks.summary, /2\/3 项检查失败/)
  assert.match(verdict.checks.summary, /test/)
  assert.equal(verdict.canMerge, false)
  assert.ok(verdict.blockers.some((line) => /失败/.test(line)))
  assert.match(verdict.advice, /修复/)
})

test('an unfinished check is pending, and so is having no checks at all', () => {
  const pending = mergeVerdict({
    pull: pull(),
    checkRuns: answer([run({ name: 'test', status: 'in_progress', conclusion: null })]),
    status: statusOf('pending'),
  })
  assert.equal(pending.checks.state, 'pending')
  assert.deepEqual(pending.checks.pending, ['test'])
  assert.equal(pending.canMerge, false)
  assert.match(pending.checks.summary, /还没完成/)

  // An empty list is not a pass: nothing was verified, so the verdict says so
  // instead of reporting success.
  const none = mergeVerdict({ pull: pull(), checkRuns: answer([]), status: statusOf('') })
  assert.equal(none.checks.state, 'pending')
  assert.equal(none.checks.total, 0)
  assert.match(none.checks.summary, /没有任何检查项/)
  assert.equal(none.canMerge, false)
})

test('a conflict outranks the checks, because nobody can merge it anyway', () => {
  const verdict = mergeVerdict({ pull: pull({ mergeable: false, mergeable_state: 'dirty' }), checkRuns: answer([run()]), status: statusOf('success') })
  assert.equal(verdict.canMerge, false)
  assert.match(verdict.blockers[0], /冲突/)
  assert.match(verdict.advice, /update-branch/)
})

/* ---------------- the gate action ---------------- */

test('gate asks three questions and answers with the verdict, not the payloads', async () => {
  const { fake, tool } = toolsOver([
    { method: 'GET', match: `${REPO}/pulls/7`, reply: { body: pull() } },
    { method: 'GET', match: `${REPO}/commits/${SHA}/check-runs`, reply: { body: answer([run({ name: 'build' })]) } },
    { method: 'GET', match: `${REPO}/commits/${SHA}/status`, reply: { body: statusOf('success') } },
  ])
  const verdict = await tool('gh_pulls').execute({ action: 'gate', owner: 'me', name: 'plugin', number: 7 })
  assert.deepEqual(fake.sequence(), [
    'GET /repos/me/plugin/pulls/7',
    `GET /repos/me/plugin/commits/${SHA}/check-runs`,
    `GET /repos/me/plugin/commits/${SHA}/status`,
  ])
  assert.equal(verdict.canMerge, true)
  assert.equal(verdict.checks.summary, '1 项检查全部通过')
  assert.equal(verdict.draft, false)
  // The raw check-run list must not be handed on: the verdict is the answer.
  assert.equal(verdict.checkRuns, undefined)
})

/* ---------------- update-branch: A ---------------- */

test('update-branch is A: the card opens, and the request is the one GitHub documents', async () => {
  assert.equal(levelOf('gh_pulls', { action: 'update-branch', confirm: true }), 'A')
  assert.equal(rowFor('gh_pulls', { action: 'update-branch', confirm: true }).gate, true)

  const { fake, gate, tool } = toolsOver([
    { method: 'PUT', match: `${REPO}/pulls/7/update-branch`, reply: { status: 202, body: { message: 'Updating pull request branch.' } } },
  ])
  const args = { action: 'update-branch', owner: 'me', name: 'plugin', number: 7, expectedHeadSha: SHA, confirm: true, confirmName: 'me/plugin' }
  const decision = gate.decide({ name: 'gh_pulls', arguments: args })
  assert.equal(decision.kind, 'ask')
  assert.match(decision.displayReason, /head/)
  assert.equal(gate.markerFor('gh_pulls', args), 'allowed-once')

  const updated = await tool('gh_pulls').execute(args)
  assert.equal(updated.updated, true)
  assert.equal(updated.message, 'Updating pull request branch.')
  // `expected_head_sha` is the optimistic lock: a head that moved answers 422
  // instead of being updated under the caller.
  assert.deepEqual(fake.bodies('PUT', `${REPO}/pulls/7/update-branch`)[0], { expected_head_sha: SHA })
  const rows = await readAudit({ action: 'update-branch', limit: 10 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, true)
  assert.equal(rows[0].approval, 'allowed-once')
})

test('update-branch without confirm sends nothing, even though the card would ask', async () => {
  assert.equal(levelOf('gh_pulls', { action: 'update-branch' }), '', 'a dry run is not a destructive execution')
  const { fake, tool } = toolsOver([])
  await assert.rejects(() => tool('gh_pulls').execute({ action: 'update-branch', owner: 'me', name: 'plugin', number: 7 }), /confirm/)
  assert.deepEqual(fake.calls, [])
})

/* ---------------- draft / ready: C, GraphQL pair ---------------- */

test('draft and ready are C, and each mutation names itself in the audit row', async () => {
  assert.equal(levelOf('gh_pulls', { action: 'draft', confirm: true }), 'C')
  assert.equal(rowFor('gh_pulls', { action: 'draft', confirm: true }).gate, false)

  const { fake, gate, tool } = toolsOver([
    { method: 'GET', match: `${REPO}/pulls/7`, reply: { body: pull() } },
    {
      method: 'POST',
      match: '/graphql',
      reply: { body: { data: { convertPullRequestToDraft: { pullRequest: { id: 'PR_kwDO1', isDraft: true } } } } },
    },
  ])
  const args = { action: 'draft', owner: 'me', name: 'plugin', number: 7, draft: true, confirm: true }
  // Reversible, so no card — but `confirm` is still required (C).
  assert.equal(gate.decide({ name: 'gh_pulls', arguments: args }).kind, 'allow')
  assert.equal(gate.markerFor('gh_pulls', args), '')

  const made = await tool('gh_pulls').execute(args)
  assert.equal(made.isDraft, true)
  const sent = fake.bodies('POST', '/graphql')[0]
  assert.match(sent.query, /convertPullRequestToDraft/)
  assert.deepEqual(sent.variables, { id: 'PR_kwDO1' })
  const rows = await readAudit({ action: 'graphql convertPullRequestToDraft', limit: 10 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, true)
})

test('draft: false is the other half of the pair, and it needs the flag to be explicit', async () => {
  const { fake, tool } = toolsOver([
    { method: 'GET', match: `${REPO}/pulls/7`, reply: { body: pull({ draft: true }) } },
    {
      method: 'POST',
      match: '/graphql',
      reply: { body: { data: { markPullRequestReadyForReview: { pullRequest: { id: 'PR_kwDO1', isDraft: false } } } } },
    },
  ])
  const made = await tool('gh_pulls').execute({ action: 'draft', owner: 'me', name: 'plugin', number: 7, draft: false, confirm: true })
  assert.equal(made.isDraft, false)
  assert.match(fake.bodies('POST', '/graphql')[0].query, /markPullRequestReadyForReview/)

  const missing = toolsOver([])
  await assert.rejects(
    () => missing.tool('gh_pulls').execute({ action: 'draft', owner: 'me', name: 'plugin', number: 7, confirm: true }),
    /draft/,
  )
  assert.deepEqual(missing.fake.calls, [])
})

/* ---------------- revert: A, and guarded ---------------- */

const MERGED = 'c'.repeat(40)
const FIRST_PARENT = 'd'.repeat(40)

test('revert is A: it writes a commit nobody can undo, so the card opens', async () => {
  assert.equal(levelOf('gh_pulls', { action: 'revert', confirm: true }), 'A')
  assert.equal(rowFor('gh_pulls', { action: 'revert', confirm: true }).gate, true)
  const { gate } = toolsOver([])
  const decision = gate.decide({ name: 'gh_pulls', arguments: { action: 'revert', owner: 'me', name: 'plugin', number: 7, confirm: true, confirmName: 'me/plugin' } })
  assert.equal(decision.kind, 'ask')
  assert.match(decision.displayReason, /回退/)
})

test('revert builds the reverse commit from the first parent and stops at the branch', async () => {
  const { fake, tool } = toolsOver([
    { method: 'GET', match: `${REPO}/pulls/7`, reply: { body: pull({ merged: true, merge_commit_sha: MERGED }) } },
    { method: 'GET', match: `${REPO}/git/ref/heads/main`, reply: { body: { ref: 'refs/heads/main', object: { sha: MERGED } } } },
    { method: 'GET', match: `${REPO}/commits/${MERGED}`, reply: { body: { sha: MERGED, parents: [{ sha: FIRST_PARENT }], commit: { tree: { sha: 'treeOfMerge' } } } } },
    { method: 'GET', match: `${REPO}/commits/${FIRST_PARENT}`, reply: { body: { sha: FIRST_PARENT, commit: { tree: { sha: 'treeOfFirstParent' } } } } },
    { method: 'POST', match: `${REPO}/git/commits`, reply: { body: { sha: 'revertSha' } } },
    { method: 'POST', match: `${REPO}/git/refs`, reply: { body: { ref: 'refs/heads/revert-7' } } },
  ])
  const made = await tool('gh_pulls').execute({ action: 'revert', owner: 'me', name: 'plugin', number: 7, confirm: true, confirmName: 'me/plugin' })
  assert.equal(made.branch, 'revert-7')
  assert.equal(made.sha, 'revertSha')
  // `git revert -m 1` == parent is the merge, tree is the *first parent's* tree.
  assert.deepEqual(fake.bodies('POST', `${REPO}/git/commits`)[0], { message: 'Revert "#7"', tree: 'treeOfFirstParent', parents: [MERGED] })
  assert.deepEqual(fake.bodies('POST', `${REPO}/git/refs`)[0], { ref: 'refs/heads/revert-7', sha: 'revertSha' })
  // Nothing was merged: the branch is for the caller to open a pull request from.
  assert.equal(fake.count('PUT'), 0)
  assert.match(made.next, /action=create/)
})

test('revert refuses an unmerged pull request, and refuses to silently drop later commits', async () => {
  const unmerged = toolsOver([{ method: 'GET', match: `${REPO}/pulls/7`, reply: { body: pull() } }])
  await assert.rejects(
    () => unmerged.tool('gh_pulls').execute({ action: 'revert', owner: 'me', name: 'plugin', number: 7, confirm: true, confirmName: 'me/plugin' }),
    (error) => error.code === 'INVALID',
  )
  assert.equal(unmerged.fake.count('POST'), 0)

  // base has moved on: restoring the first parent's whole tree would drop the
  // commits merged after #7, so the answer is a refusal that says where to go.
  const moved = toolsOver([
    { method: 'GET', match: `${REPO}/pulls/7`, reply: { body: pull({ merged: true, merge_commit_sha: MERGED }) } },
    { method: 'GET', match: `${REPO}/git/ref/heads/main`, reply: { body: { object: { sha: 'e'.repeat(40) } } } },
  ])
  await assert.rejects(
    () => moved.tool('gh_pulls').execute({ action: 'revert', owner: 'me', name: 'plugin', number: 7, confirm: true, confirmName: 'me/plugin' }),
    (error) => {
      assert.equal(error.code, 'REF_CONFLICT')
      assert.match(String(error.message), /gh_files#commit/)
      return true
    },
  )
  assert.equal(moved.fake.count('POST'), 0)
})

test('revert without confirm writes no commit', async () => {
  const { fake, tool } = toolsOver([])
  await assert.rejects(() => tool('gh_pulls').execute({ action: 'revert', owner: 'me', name: 'plugin', number: 7 }), /confirm/)
  assert.deepEqual(fake.calls, [])
})
