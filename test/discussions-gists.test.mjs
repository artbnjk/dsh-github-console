/**
 * The two F-12 tools (docs/decisions/0002 §8, 0003 §1.13).
 *
 * Nine claims are pinned here, each one a place where the feature could silently
 * do the wrong thing:
 *
 *   1. **A discussion read is a read.** `list` and `detail` go through `call()` with
 *      `kind: 'query'`, so `readOnly: true` does not refuse them and no audit row
 *      appears — the thing that made `POST /graphql` a write for a whole round.
 *   2. **The answer echoes the previous one.** `previousAnswerId` is where an undo
 *      starts, and only the write action can record it.
 *   3. **An integer comment id is looked up, never guessed.** A number that is not
 *      in the first page of comments is `NOT_FOUND`, not "mark something".
 *   4. **Gists refuse an App installation before sending anything.** `/gists` needs
 *      a user identity; the call must say `PAT_REQUIRED` and leave `calls` empty.
 *   5. **A gist update reads the old state first**, because that echo is the whole
 *      argument for calling the write `C` instead of `A`.
 *   6. **`create` resolves a category name itself** and refuses an unknown name with
 *      the names that would have worked — the caller never has to know a `DC_…` id.
 *   7. **`delete` reads the title before it deletes**, and a call without
 *      `confirm: true` sends nothing: what it removes cannot be restored.
 *   8. **A mutation names its repository.** `/graphql` carries no repository, so
 *      `call()` refuses a mutation without `scope` instead of guessing an install.
 *   9. **HTTP 200 + `errors[]` is a failure**, so a rejected mutation leaves no
 *      `ok: true` audit row.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createGithub } from '../index.js'
import { createApprovalGate } from '../lib/approval.mjs'
import { readAudit } from '../lib/gh.mjs'
import { closeDiscussion, createDiscussion, deleteDiscussion, discussionDetail, listDiscussions, markAnswer } from '../lib/discussions.mjs'
import { deleteGist, updateGist } from '../lib/gists.mjs'
import { createTools } from '../lib/tools.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = { owner: 'me', name: 'plugin' }

function github(script, config = {}) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat', ...config }), fake)
  return { fake, gh }
}

/** The whole tool surface, wrapped exactly as `index.js` registers it. */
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
  return { fake, gh, host, tool: (name) => tools.find((item) => item.name === name) }
}

// `times: 1` on purpose: every entry matches `/graphql`, so without a cap the first
// one would answer every call in the test and the sequence under test would never
// run (the fake picks the first *unused* match, which is what makes "state read,
// then comments read, then mutation" expressible at all).
const graphql = (data, times = 1) => ({ method: 'POST', match: '/graphql', times, reply: { body: { data } } })

test('a discussion list is a read: readOnly allows it, no audit row, cursor echoed in place', async () => {
  const { fake, gh } = github(
    [
      graphql({
        repository: {
          discussions: {
            totalCount: 7,
            pageInfo: { endCursor: 'CUR2', hasNextPage: true },
            nodes: [
              {
                id: 'D_1',
                number: 3,
                title: 'How do I publish?',
                closed: false,
                createdAt: '2026-01-01T00:00:00Z',
                updatedAt: '2026-01-02T00:00:00Z',
                url: 'https://github.com/me/plugin/discussions/3',
                author: { login: 'me' },
                answer: null,
                category: { name: 'Q&A' },
                comments: { totalCount: 2 },
              },
            ],
          },
        },
      }),
    ],
    { readOnly: true },
  )
  const page = await listDiscussions(gh, REPO.owner, REPO.name, { limit: 5, cursor: 'CUR1', answered: false })
  assert.equal(page.totalCount, 7)
  assert.equal(page.returned, 1)
  assert.equal(page.pageInfo.cursor, 'CUR2')
  assert.equal(page.pageInfo.hasNextPage, true)
  assert.deepEqual(page.items[0], {
    id: 'D_1',
    number: 3,
    title: 'How do I publish?',
    closed: false,
    answered: false,
    author: 'me',
    category: 'Q&A',
    commentCount: 2,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    url: 'https://github.com/me/plugin/discussions/3',
  })
  // The variables that reached GitHub: cursor-based paging, not a page number.
  const sent = fake.bodies('POST', '/graphql')[0]
  assert.equal(sent.variables.after, 'CUR1')
  assert.equal(sent.variables.first, 5)
  assert.equal(sent.variables.answered, false)
  assert.deepEqual(await readAudit({ action: 'discussions', limit: 10 }), [])
  assert.equal(page.pageInfo.hasNextPage, true)
})

test('a discussion detail carries the answer ids, the category and one page of comments', async () => {
  const { fake, gh } = github([
    graphql({
      repository: {
        discussion: {
          id: 'D_1',
          number: 3,
          title: 'How do I publish?',
          body: 'Question body',
          closed: false,
          closedAt: null,
          stateReason: null,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-02T00:00:00Z',
          url: 'https://github.com/me/plugin/discussions/3',
          author: { login: 'me' },
          answer: { id: 'DC_9', databaseId: 9 },
          category: { id: 'DIC_1', name: 'Q&A', isAnswerable: true },
          comments: {
            totalCount: 2,
            pageInfo: { endCursor: 'C2', hasNextPage: false },
            nodes: [
              { id: 'DC_9', databaseId: 9, body: 'the answer', isAnswer: true, createdAt: '2026-01-01T01:00:00Z', url: 'u9', replyTo: null, author: { login: 'other' } },
              { id: 'DC_10', databaseId: 10, body: 'thanks', isAnswer: false, createdAt: '2026-01-01T02:00:00Z', url: 'u10', replyTo: { id: 'DC_9' }, author: { login: 'me' } },
            ],
          },
        },
      },
    }),
  ])
  const detail = await discussionDetail(gh, REPO.owner, REPO.name, 3)
  assert.equal(detail.answered, true)
  assert.equal(detail.answerId, 'DC_9')
  assert.equal(detail.answerCommentId, 9)
  assert.deepEqual(detail.category, { id: 'DIC_1', name: 'Q&A', isAnswerable: true })
  assert.equal(detail.comments.length, 2)
  assert.equal(detail.comments[1].replyToId, 'DC_9')
  assert.equal(detail.pageInfo.hasNextPage, false)
  assert.deepEqual(fake.unscripted, [])
})

test('marking an answer resolves a numeric comment id and echoes the previous answer', async () => {
  const { fake, gh } = github([
    // 1. the state read: node id plus the answer that is chosen right now
    graphql({ repository: { discussion: { id: 'D_1', number: 3, closed: false, answer: { id: 'DC_7', databaseId: 7 } } } }),
    // 2. the comments read, because the caller gave the number the page shows
    graphql({ repository: { discussion: { comments: { nodes: [{ id: 'DC_9', databaseId: 9 }] } } } }),
    // 3. the mutation
    graphql({ markDiscussionCommentAsAnswer: { discussion: { id: 'D_1', number: 3, answer: { id: 'DC_9', databaseId: 9 } } } }),
  ])
  const result = await markAnswer(gh, REPO.owner, REPO.name, 3, '9')
  assert.equal(result.commentId, 'DC_9')
  assert.equal(result.answered, true)
  assert.equal(result.previousAnswerId, 'DC_7')
  const bodies = fake.bodies('POST', '/graphql')
  assert.equal(bodies.length, 3)
  assert.match(bodies[2].query, /markDiscussionCommentAsAnswer/)
  assert.deepEqual(bodies[2].variables, { id: 'DC_9' })
  // The mutation is audited under the operation's own name.
  const rows = await readAudit({ action: 'graphql markDiscussionCommentAsAnswer', limit: 10 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, true)
  assert.equal(rows[0].action, 'POST graphql markDiscussionCommentAsAnswer')
})

test('a numeric comment id that is not on the first page is refused, not guessed', async () => {
  const { fake, gh } = github([
    graphql({ repository: { discussion: { id: 'D_1', number: 3, closed: false, answer: null } } }),
    graphql({ repository: { discussion: { comments: { nodes: [{ id: 'DC_9', databaseId: 9 }] } } } }),
  ])
  await assert.rejects(
    () => markAnswer(gh, REPO.owner, REPO.name, 3, '404'),
    (error) => error.code === 'NOT_FOUND' && /首 100 条/.test(error.message),
  )
  // Two reads and no mutation.
  assert.equal(fake.bodies('POST', '/graphql').filter((body) => /mutation/.test(body.query)).length, 0)
})

test('closing a discussion sends the reason and reports the previous state', async () => {
  const { fake, gh } = github([
    graphql({ repository: { discussion: { id: 'D_1', number: 3, closed: false, answer: null } } }),
    graphql({ closeDiscussion: { discussion: { id: 'D_1', number: 3, closed: true, closedAt: '2026-01-03T00:00:00Z', stateReason: 'RESOLVED' } } }),
  ])
  const result = await closeDiscussion(gh, REPO.owner, REPO.name, 3, 'resolved')
  assert.equal(result.closed, true)
  assert.equal(result.stateReason, 'RESOLVED')
  assert.equal(result.previousState, 'open')
  const mutation = fake.bodies('POST', '/graphql').find((body) => /closeDiscussion/.test(body.query))
  assert.deepEqual(mutation.variables, { id: 'D_1', reason: 'RESOLVED' })
  // An unknown reason is refused before the mutation is sent.
  await assert.rejects(() => closeDiscussion(gh, REPO.owner, REPO.name, 3, 'bored'), /reason/)
})

test('gists refuse an App installation before a request is sent', async () => {
  const { fake, gh } = github([])
  gh.resolveAuth = async () => ({ kind: 'app' })
  await assert.rejects(() => deleteGist(gh, 'abc123'), (error) => error.code === 'PAT_REQUIRED' && /PAT/.test(error.message))
  assert.deepEqual(fake.calls, [])
})

test('a gist update reads the old state first and echoes it as previous', async () => {
  const { fake, gh } = github([
    { method: 'GET', match: '/gists/abc123', reply: { body: { id: 'abc123', description: 'old', public: false, files: { 'a.txt': { filename: 'a.txt', size: 5, content: 'old-a' } } } } },
    { method: 'PATCH', match: '/gists/abc123', reply: { body: { id: 'abc123', description: 'new', public: false, files: { 'a.txt': { filename: 'a.txt', size: 5, content: 'new-a' } } } } },
  ])
  const result = await updateGist(gh, 'abc123', { description: 'new', files: { 'a.txt': { content: 'new-a' } } })
  assert.equal(result.description, 'new')
  assert.equal(result.files[0].content, 'new-a')
  assert.equal(result.previous.description, 'old')
  assert.equal(result.previous.files[0].content, 'old-a')
  // The write carried the explicit user-level capability, not the path default.
  const rows = await readAudit({ action: 'gists/abc123', limit: 10 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, true)
  // An empty patch is refused rather than sent as an empty PATCH.
  await assert.rejects(() => updateGist(gh, 'abc123', {}), /没有要修改的字段/)
  assert.deepEqual(fake.unscripted, [])
})

/* ---------------- F-12 + the forum's two new writes (0002 §8.1/§8.3) ---------------- */

const CATEGORIES = { id: 'R_1', discussionCategories: { nodes: [{ id: 'DIC_1', name: 'Q&A' }, { id: 'DIC_2', name: 'Ideas' }] } }

test('create resolves a category name to its id, and lists the names when it cannot', async () => {
  const { fake, gh } = github([
    graphql({ repository: CATEGORIES }),
    graphql({ createDiscussion: { discussion: { id: 'D_9', number: 9, title: 'New thread', url: 'u9', category: { id: 'DIC_1', name: 'Q&A' } } } }),
  ])
  const made = await createDiscussion(gh, REPO.owner, REPO.name, { title: 'New thread', body: 'body', category: 'q&a' })
  assert.equal(made.number, 9)
  assert.equal(made.categoryId, 'DIC_1')
  assert.equal(made.category, 'Q&A')
  const sent = fake.bodies('POST', '/graphql').find((body) => /createDiscussion/.test(body.query))
  assert.deepEqual(sent.variables, { repositoryId: 'R_1', categoryId: 'DIC_1', title: 'New thread', body: 'body' })
  // A name that is not there: refused with the usable names, and no mutation sent.
  const miss = github([graphql({ repository: CATEGORIES })])
  await assert.rejects(
    () => createDiscussion(miss.gh, REPO.owner, REPO.name, { title: 't', body: 'b', category: 'Support' }),
    (error) => error.code === 'NOT_FOUND' && /Q&A \/ Ideas/.test(error.message),
  )
  assert.equal(miss.fake.bodies('POST', '/graphql').filter((body) => /mutation/.test(body.query)).length, 0)
  // Two spellings of the same parameter is a refusal, not a coin toss.
  const both = github([])
  await assert.rejects(
    () => createDiscussion(both.gh, REPO.owner, REPO.name, { title: 't', category: 'Q&A', categoryId: 'DC_1' }),
    /只能给一个/,
  )
  assert.deepEqual(both.fake.calls, [])
})

test('create passes a DC_… category id through untouched', async () => {
  const { fake, gh } = github([
    graphql({ repository: CATEGORIES }),
    graphql({ createDiscussion: { discussion: { id: 'D_9', number: 9, title: 't', url: 'u', category: null } } }),
  ])
  const made = await createDiscussion(gh, REPO.owner, REPO.name, { title: 't', categoryId: 'DC_77' })
  assert.equal(made.categoryId, 'DC_77')
  // No body: `body` is optional, so an empty string is what reaches GitHub.
  assert.deepEqual(fake.bodies('POST', '/graphql').find((body) => /createDiscussion/.test(body.query)).variables, {
    repositoryId: 'R_1',
    categoryId: 'DC_77',
    title: 't',
    body: '',
  })
})

test('deleting a discussion reads its title first, then deletes with the node id', async () => {
  const { fake, gh } = github([
    graphql({ repository: { discussion: { id: 'D_1', number: 3, title: 'How do I publish?', closed: false, answer: null } } }),
    graphql({ deleteDiscussion: { discussion: { id: 'D_1', number: 3, title: 'How do I publish?' } } }),
  ])
  // Rows accumulate in one audit file for the whole module, and three tests in it
  // delete a discussion, so the claim is "exactly one more row", not "one row".
  const before = (await readAudit({ action: 'graphql deleteDiscussion', limit: 500 })).length
  const result = await deleteDiscussion(gh, REPO.owner, REPO.name, 3)
  assert.deepEqual(result, { deleted: true, number: 3, title: 'How do I publish?' })
  const bodies = fake.bodies('POST', '/graphql')
  assert.equal(bodies.length, 2)
  assert.match(bodies[0].query, /discussion\(number: \$number\)/)
  assert.match(bodies[1].query, /deleteDiscussion/)
  assert.deepEqual(bodies[1].variables, { id: 'D_1' })
  const rows = await readAudit({ action: 'graphql deleteDiscussion', limit: 500 })
  assert.equal(rows.length, before + 1)
  assert.equal(rows.at(-1).action, 'POST graphql deleteDiscussion')
  assert.equal(rows.at(-1).ok, true)
})

test('the tool surface: seven actions, and a delete without confirm sends nothing', async () => {
  const { fake, tool } = toolsOver([])
  const discussions = tool('gh_discussions')
  assert.deepEqual(discussions.parameters.properties.action.enum, ['list', 'detail', 'comment', 'answer', 'close', 'create', 'delete'])
  await assert.rejects(
    () => discussions.execute({ action: 'delete', owner: 'me', name: 'plugin', number: 3 }),
    /必须显式确认/,
  )
  assert.deepEqual(fake.calls, [])
})

test('create through the tool needs no confirm and answers the new thread', async () => {
  const { fake, tool } = toolsOver([
    graphql({ repository: CATEGORIES }),
    graphql({ createDiscussion: { discussion: { id: 'D_9', number: 9, title: 'New thread', url: 'u9', category: { id: 'DIC_2', name: 'Ideas' } } } }),
  ])
  const before = (await readAudit({ action: 'graphql createDiscussion', limit: 500 })).length
  const made = await tool('gh_discussions').execute({ action: 'create', owner: 'me', name: 'plugin', title: 'New thread', category: 'Ideas' })
  assert.equal(made.number, 9)
  assert.equal(made.category, 'Ideas')
  // `createScoped` merged the workspace resolution back in, so the caller can see
  // which repository it landed in.
  assert.equal(made.resolved.owner, 'me')
  const rows = await readAudit({ action: 'graphql createDiscussion', limit: 500 })
  assert.equal(rows.length, before + 1)
  assert.equal(rows.at(-1).ok, true)
  assert.deepEqual(fake.unscripted, [])
})

test('create reuses the ledger: one idempotencyKey opens one thread', async () => {
  const { fake, tool } = toolsOver([
    graphql({ repository: CATEGORIES }),
    graphql({ createDiscussion: { discussion: { id: 'D_9', number: 9, title: 'Twice', url: 'u9', category: { id: 'DIC_2', name: 'Ideas' } } } }),
  ])
  const args = { action: 'create', owner: 'me', name: 'plugin', title: 'Twice', category: 'Ideas', idempotencyKey: 'disc-create-once' }
  const first = await tool('gh_discussions').execute(args)
  const second = await tool('gh_discussions').execute(args)
  assert.equal(first.number, 9)
  assert.equal(second.deduped, true)
  assert.equal(second.result.number, 9)
  // The second call is answered by the ledger, so the mutation went out once.
  assert.equal(fake.bodies('POST', '/graphql').filter((body) => /createDiscussion/.test(body.query)).length, 1)
})

test('a GraphQL mutation carries the explicit repository scope call() demands', async () => {
  const { fake, gh } = github([
    graphql({ repository: { discussion: { id: 'D_1', number: 3, title: 't', closed: false, answer: null } } }),
    graphql({ deleteDiscussion: { discussion: { id: 'D_1', number: 3, title: 't' } } }),
  ])
  const seen = []
  const spy = { call: (pathname, options) => (seen.push({ pathname, ...options }), gh.call(pathname, options)) }
  await deleteDiscussion(spy, REPO.owner, REPO.name, 3)
  const mutation = seen.find((entry) => /deleteDiscussion/.test(entry.label || ''))
  assert.deepEqual(mutation.scope, { owner: 'me', repo: 'plugin' })
  assert.equal(mutation.kind, 'mutation')
  assert.equal(mutation.capability, 'repoWrite')
  assert.equal(mutation.method, 'POST')
  // The state read is declared as a read; that is what keeps it out of readOnly's way.
  assert.equal(seen[0].kind, 'query')
  // Without a scope the call is refused before it reaches the network.
  const unscoped = { call: (pathname, options) => gh.call(pathname, { ...options, scope: undefined }) }
  await assert.rejects(() => deleteDiscussion(unscoped, REPO.owner, REPO.name, 3), /scope/)
  assert.equal(fake.count('POST', '/graphql'), 2)
})

test('a GraphQL 200 with errors[] is a failure: no success audit row', async () => {
  const { gh } = github([
    graphql({ repository: { discussion: { id: 'D_1', number: 3, title: 't', closed: false, answer: null } } }),
    { method: 'POST', match: '/graphql', times: 1, reply: { body: { data: { deleteDiscussion: null }, errors: [{ message: 'Could not resolve to a node' }] } } },
  ])
  const before = await readAudit({ action: 'graphql deleteDiscussion', limit: 500 })
  await assert.rejects(
    () => deleteDiscussion(gh, REPO.owner, REPO.name, 3),
    (error) => error.code === 'INVALID' && /Could not resolve to a node/.test(error.message),
  )
  const rows = await readAudit({ action: 'graphql deleteDiscussion', limit: 500 })
  assert.equal(rows.length, before.length + 1)
  assert.equal(rows.at(-1).ok, false)
  assert.match(rows.at(-1).detail || '', /graphql errors/)
  // And no success row crept in for this call: the count of `ok: true` is unchanged.
  assert.equal(rows.filter((row) => row.ok).length, before.filter((row) => row.ok).length)
})

