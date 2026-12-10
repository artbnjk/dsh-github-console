/**
 * The two reads F-06 added (`gh_issues#detail`, review threads inside
 * `gh_pulls#detail`) and the two writes that go with them.
 *
 * The judgement under test is the interesting part, not the plumbing:
 *
 *   - **`thread-resolve` is `C`, not `A`.** GitHub ships the undo as
 *     `unresolveReviewThread`, so the act is reversible and an approval card on
 *     top of `confirm` would train blind approval. The test asserts both halves:
 *     the table says `C`, and the real gate returns `allow` with no marker — i.e.
 *     no card is ever opened.
 *   - **A GraphQL rejection is not a success.** GitHub answers those with HTTP
 *     200 and an `errors` array; a caller that only looked at the status would
 *     report a resolve that never happened.
 *   - **`detail` stays a single action.** The threads arrive inside it, so there
 *     is no second thing called "detail" to choose between.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createGithub } from '../index.js'
import { createApprovalGate } from '../lib/approval.mjs'
import { levelOf, rowFor } from '../lib/destructive.mjs'
import { readAudit } from '../lib/gh.mjs'
import { createTools } from '../lib/tools.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'

function toolsOver(script) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } }, approval: 'allowed-once' })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)
  const tools = createTools({
    gh,
    cfg: testConfig({ authMode: 'pat' }),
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
  const gate = createApprovalGate(host.ctx)
  return { fake, gate, host, tool: (name) => tools.find((item) => item.name === name) }
}

const THREAD_NODE = {
  id: 'PRRT_kwDO1',
  isResolved: false,
  isOutdated: false,
  path: 'src/app.js',
  line: 12,
  comments: {
    nodes: [
      { id: 'PRRC_a', databaseId: 901, body: 'please rename', path: 'src/app.js', author: { login: 'rev' }, createdAt: '2026-01-01T00:00:00Z' },
      { id: 'PRRC_b', databaseId: 902, body: 'done', path: 'src/app.js', author: { login: 'me' }, createdAt: '2026-01-02T00:00:00Z' },
    ],
  },
}

const threadsAnswer = (nodes = [THREAD_NODE]) => ({ body: { data: { repository: { pullRequest: { reviewThreads: { nodes } } } } } })

/* ---------------- gh_issues#detail ---------------- */

test('an issue detail carries the timeline and the comments inside it', async () => {
  const { fake, tool } = toolsOver([
    {
      method: 'GET',
      match: `${REPO}/issues/7`,
      reply: {
        body: {
          number: 7,
          title: 'Crash on start',
          state: 'open',
          state_reason: 'reopened',
          user: { login: 'reporter' },
          labels: [{ name: 'bug' }, 'triage'],
          assignees: [{ login: 'me' }],
          milestone: { title: '0.11' },
          comments: 1,
          body: 'it dies',
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-02T00:00:00Z',
          html_url: 'https://github.com/me/plugin/issues/7',
        },
      },
    },
    {
      method: 'GET',
      match: `${REPO}/issues/7/timeline`,
      reply: {
        body: [
          { event: 'labeled', actor: { login: 'me' }, created_at: '2026-01-01T01:00:00Z', label: { name: 'bug' } },
          { event: 'commented', user: { login: 'rev' }, created_at: '2026-01-01T02:00:00Z', body: 'reproduced', html_url: 'u1' },
          { event: 'cross-referenced', actor: { login: 'me' }, created_at: '2026-01-01T03:00:00Z', commit_id: 'abc123' },
        ],
      },
    },
  ])
  const detail = await tool('gh_issues').execute({ action: 'detail', owner: 'me', name: 'plugin', number: 7 })
  assert.equal(detail.title, 'Crash on start')
  assert.equal(detail.commentCount, 1)
  assert.deepEqual(detail.labels, ['bug', 'triage'])
  assert.deepEqual(detail.assignees, ['me'])
  assert.equal(detail.milestone, '0.11')
  assert.equal(detail.stateReason, 'reopened')
  assert.deepEqual(detail.timeline.map((item) => item.event), ['labeled', 'commented', 'cross-referenced'])
  assert.equal(detail.timeline[1].body, 'reproduced')
  // An event that carries no body must not read like an empty comment.
  assert.equal(detail.timeline[0].body, '')
  assert.equal(detail.timeline[0].label, 'bug')
  assert.equal(detail.timelineReturned, 3)
  assert.deepEqual(fake.unscripted, [])
  // A read: no audit row is written for it.
  assert.deepEqual(fake.calls.filter((call) => call.method !== 'GET'), [])
})

test('an issue detail without a number is refused before any request', async () => {
  const { fake, tool } = toolsOver([])
  await assert.rejects(() => tool('gh_issues').execute({ action: 'detail', owner: 'me', name: 'plugin' }), /number/)
  assert.deepEqual(fake.calls, [])
})

/* ---------------- gh_pulls#detail keeps its one name ---------------- */

test('pull detail carries the review threads, so there is still only one detail', async () => {
  const { fake, tool } = toolsOver([
    { method: 'GET', match: `${REPO}/pulls/7`, reply: { body: { number: 7, title: 't', state: 'open', head: { ref: 'x' }, base: { ref: 'main' }, files: [] } } },
    { method: 'GET', match: `${REPO}/pulls/7/files`, reply: { body: [{ filename: 'src/app.js', status: 'modified', additions: 1, deletions: 1, patch: '@@' }] } },
    { method: 'POST', match: '/graphql', reply: threadsAnswer() },
  ])
  const detail = await tool('gh_pulls').execute({ action: 'detail', owner: 'me', name: 'plugin', number: 7 })
  assert.equal(detail.files.length, 1)
  assert.equal(detail.threadsReturned, 1)
  assert.equal(detail.reviewThreads[0].id, 'PRRT_kwDO1')
  assert.equal(detail.reviewThreads[0].resolved, false)
  // The REST ids are what a caller needs to reply, the PRRT_ id is what it needs
  // to resolve: both come from the same answer.
  assert.deepEqual(detail.reviewThreads[0].commentIds, [901, 902])
  assert.equal(detail.reviewThreads[0].comments[1].body, 'done')
  const sent = fake.bodies('POST', '/graphql')[0]
  assert.match(sent.query, /reviewThreads/)
  assert.deepEqual(sent.variables, { owner: 'me', name: 'plugin', number: 7 })
})

/* ---------------- the two writes ---------------- */

test('a thread reply posts to the reply endpoint, not to the parent comment', async () => {
  const { fake, tool } = toolsOver([
    { method: 'POST', match: `${REPO}/pulls/7/comments/901/replies`, reply: { body: { id: 903, html_url: 'h' } } },
  ])
  const reply = await tool('gh_pulls').execute({
    action: 'thread-reply',
    owner: 'me',
    name: 'plugin',
    number: 7,
    inReplyTo: 901,
    body: 'fixed in abc123',
  })
  assert.equal(reply.id, 903)
  assert.equal(reply.inReplyTo, 901)
  assert.deepEqual(fake.bodies('POST', `${REPO}/pulls/7/comments/901/replies`)[0], { body: 'fixed in abc123' })
  // Replying through the parent endpoint would create a new conversation
  // comment instead of a threaded answer — the suffix is the whole point.
  assert.equal(fake.count('POST', `${REPO}/pulls/7/comments`), 0)
})

test('resolving a thread is C: the gate never opens a card, and the undo is one flag', async () => {
  // 0003 §1.8. The row exists, it is C, and it is not an asksFor entry.
  assert.equal(levelOf('gh_pulls', { action: 'thread-resolve' }), 'C')
  assert.equal(rowFor('gh_pulls', { action: 'thread-resolve' }).gate, false)

  const { fake, gate, tool } = toolsOver([
    { method: 'POST', match: '/graphql', reply: { body: { data: { resolveReviewThread: { thread: { id: 'PRRT_kwDO1', isResolved: true } } } } } },
  ])
  const args = { action: 'thread-resolve', owner: 'me', name: 'plugin', threadId: 'PRRT_kwDO1', confirm: true }
  // The judgement that matters: no approval card is requested.
  assert.equal(gate.decide({ name: 'gh_pulls', arguments: args }).kind, 'allow')
  assert.equal(gate.markerFor('gh_pulls', args), '')

  const result = await tool('gh_pulls').execute(args)
  assert.deepEqual(result, { threadId: 'PRRT_kwDO1', isResolved: true, resolved: { owner: 'me', name: 'plugin', source: 'args' } })
  const sent = fake.bodies('POST', '/graphql')[0]
  assert.match(sent.query, /resolveReviewThread/)
  assert.deepEqual(sent.variables, { id: 'PRRT_kwDO1' })
  // The audit row must name the mutation: "POST /graphql" alone would not say
  // whether a thread was resolved or a comment posted.
  const rows = await readAudit({ action: 'graphql resolveReviewThread', limit: 10 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, true)
})

test('resolve: false is GitHub’s own undo, and it is the same mutation pair', async () => {
  const { fake, tool } = toolsOver([
    { method: 'POST', match: '/graphql', reply: { body: { data: { unresolveReviewThread: { thread: { id: 'PRRT_kwDO1', isResolved: false } } } } } },
  ])
  const result = await tool('gh_pulls').execute({
    action: 'thread-resolve',
    owner: 'me',
    name: 'plugin',
    threadId: 'PRRT_kwDO1',
    resolve: false,
    confirm: true,
  })
  assert.deepEqual({ threadId: result.threadId, isResolved: result.isResolved }, { threadId: 'PRRT_kwDO1', isResolved: false })
  assert.match(fake.bodies('POST', '/graphql')[0].query, /unresolveReviewThread/)
})

test('a thread can be resolved by a REST comment id, without the caller knowing PRRT ids', async () => {
  const { fake, tool } = toolsOver([
    { method: 'POST', match: '/graphql', reply: threadsAnswer() },
    { method: 'POST', match: '/graphql', reply: { body: { data: { resolveReviewThread: { thread: { id: 'PRRT_kwDO1', isResolved: true } } } } } },
  ])
  const result = await tool('gh_pulls').execute({
    action: 'thread-resolve',
    owner: 'me',
    name: 'plugin',
    number: 7,
    commentId: 902,
    confirm: true,
  })
  assert.equal(result.threadId, 'PRRT_kwDO1')
  const queries = fake.bodies('POST', '/graphql').map((body) => body.query)
  assert.equal(queries.length, 2)
  assert.match(queries[0], /reviewThreads/)
  assert.match(queries[1], /resolveReviewThread/)
})

test('a GraphQL 200 carrying errors is a refusal, not a resolve', async () => {
  const { fake, tool } = toolsOver([
    {
      method: 'POST',
      match: '/graphql',
      reply: { body: { data: null, errors: [{ message: 'Could not resolve to a node with the global id of PRRT_nope' }] } },
    },
  ])
  await assert.rejects(
    () =>
      tool('gh_pulls').execute({
        action: 'thread-resolve',
        owner: 'me',
        name: 'plugin',
        threadId: 'PRRT_nope',
        confirm: true,
      }),
    (error) => {
      assert.equal(error.code, 'INVALID')
      assert.match(String(error.message), /Could not resolve to a node/)
      return true
    },
  )
  // Still one request and one audit row: the failure is recorded, not hidden.
  assert.equal(fake.count('POST', '/graphql'), 1)
  const rows = await readAudit({ action: 'graphql resolveReviewThread', ok: false, limit: 10 })
  assert.equal(rows.length, 1)
})

test('a comment id that is in no thread of that pull request is refused', async () => {
  const { fake, tool } = toolsOver([{ method: 'POST', match: '/graphql', reply: threadsAnswer() }])
  await assert.rejects(
    () => tool('gh_pulls').execute({ action: 'thread-resolve', owner: 'me', name: 'plugin', number: 7, commentId: 12345, confirm: true }),
    (error) => {
      assert.equal(error.code, 'NOT_FOUND')
      assert.match(String(error.message), /12345/)
      return true
    },
  )
  // No mutation was attempted: the lookup failed first.
  assert.equal(fake.bodies('POST', '/graphql').filter((body) => /resolveReviewThread/.test(body.query)).length, 0)
})

test('thread-resolve without confirm writes nothing', async () => {
  const { fake, tool } = toolsOver([])
  await assert.rejects(
    () => tool('gh_pulls').execute({ action: 'thread-resolve', owner: 'me', name: 'plugin', threadId: 'PRRT_kwDO1' }),
    /confirm/,
  )
  assert.deepEqual(fake.calls, [])
})
