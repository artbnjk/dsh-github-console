/**
 * Discussions (F-12): the repository forum, read and written through GraphQL.
 *
 * **Why GraphQL and nothing else.** GitHub publishes no REST endpoint for
 * Discussions at all — list, detail, comment, answer, close, create and delete exist
 * only as `Repository.discussions` / `Repository.discussion(number:)` and six mutations.
 * So this is the bundle's second (and last) module that names GraphQL, after
 * `lib/threads.mjs`, and it follows the same exception (`0002` §8.3): every request
 * leaves through `gh.call()`, so the read-only fence, the capability check and the
 * audit row are unchanged and `scripts/gates.mjs` gains no second entry point.
 *
 * **The surface is `action`, never a query string** (`0006` §2.1). Each action maps
 * to one constant document below; nothing here takes text from the caller. That is
 * what keeps the judgement table able to see the action (`0003` §1.13) and the audit
 * row able to name it.
 *
 * **Two facts decide the shape of every answer.** `kind: 'query'` keeps the reads
 * reads (no audit row, no capability, not refused under `readOnly`), and `scope`
 * picks the installation — `/graphql` names no repository, so without it the token
 * comes from the pinned installation, i.e. the wrong token on a second install.
 */
import { GhError } from './http.mjs'

function repoPath(owner, name) {
  const o = String(owner || '').trim()
  const n = String(name || '').trim()
  if (!o || !n) throw new Error('需要 owner 和 name')
  return { owner: o, name: n }
}

const discussionNumber = (value) => {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error('需要 number：讨论编号（正整数）')
  return Math.trunc(parsed)
}

/** `first` is GraphQL's page size; 50 is what the 24 KB output budget leaves room for. */
const pageSize = (value, fallback) => {
  const parsed = Number(value)
  return !Number.isFinite(parsed) || parsed <= 0 ? fallback : Math.min(50, Math.trunc(parsed))
}

/** The GraphQL exit for this module; `options` carries `kind`/`scope` (0006 §2.2/§2.4). */
async function graphql(gh, document, variables, label, capability, options = {}) {
  const answer = await gh.call('/graphql', { method: 'POST', body: { query: document, variables }, label, capability, kind: options.kind || 'mutation', scope: options.scope })
  return (answer && answer.data) || {}
}

const readOptions = (repo) => ({ kind: 'query', scope: { owner: repo.owner, repo: repo.name } })
const writeOptions = (repo) => ({ scope: { owner: repo.owner, repo: repo.name } })

const LIST_QUERY = `query($owner: String!, $name: String!, $first: Int!, $after: String, $categoryId: ID, $answered: Boolean) {
  repository(owner: $owner, name: $name) {
    discussions(first: $first, after: $after, categoryId: $categoryId, answered: $answered, orderBy: {field: UPDATED_AT, direction: DESC}) {
      totalCount
      pageInfo { endCursor hasNextPage }
      nodes { id number title closed createdAt updatedAt url author { login } answer { id } category { name } comments { totalCount } }
    }
  }
}`

const DETAIL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $first: Int!) {
  repository(owner: $owner, name: $name) {
    discussion(number: $number) {
      id number title body closed closedAt stateReason createdAt updatedAt url
      author { login }
      answer { id databaseId }
      category { id name isAnswerable }
      comments(first: $first) {
        totalCount
        pageInfo { endCursor hasNextPage }
        nodes { id databaseId body isAnswer createdAt url replyTo { id } author { login } }
      }
    }
  }
}`

/** The two facts every mutation needs first: the node id, and what the state is now. */
const STATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    discussion(number: $number) { id number title closed answer { id databaseId } }
  }
}`

const COMMENTS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    discussion(number: $number) { comments(first: 100) { nodes { id databaseId } } }
  }
}`

const ADD_COMMENT = `mutation($discussionId: ID!, $body: String!, $replyToId: ID) {
  addDiscussionComment(input: { discussionId: $discussionId, body: $body, replyToId: $replyToId }) {
    comment { id databaseId url }
  }
}`

const MARK_ANSWER = `mutation($id: ID!) {
  markDiscussionCommentAsAnswer(input: { id: $id }) { discussion { id number answer { id databaseId } } }
}`

const CLOSE_MUTATION = `mutation($id: ID!, $reason: DiscussionCloseReason) {
  closeDiscussion(input: { discussionId: $id, reason: $reason }) {
    discussion { id number closed closedAt stateReason }
  }
}`

/** `Repository.id` plus the categories a create input must name: one request, both facts. */
const CATEGORIES_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { id discussionCategories(first: 25) { nodes { id name } } }
}`

const CREATE_MUTATION = `mutation($repositoryId: ID!, $categoryId: ID!, $title: String!, $body: String!) {
  createDiscussion(input: { repositoryId: $repositoryId, categoryId: $categoryId, title: $title, body: $body }) {
    discussion { id number title url category { id name } }
  }
}`

const DELETE_MUTATION = `mutation($id: ID!) {
  deleteDiscussion(input: { id: $id }) { discussion { id number title } }
}`

const REASONS = ['RESOLVED', 'OUTDATED', 'DUPLICATE']

/**
 * One discussion as the list shows it.
 *
 * `answered` is derived from `answer { id }` rather than read off `isAnswered`: the
 * connection argument exists, but the current `Discussion` reference no longer
 * lists the field (`0002` §8.8), and the chosen comment answers the same question
 * with a field the schema certainly has.
 */
function projectDiscussion(node) {
  return {
    id: node.id,
    number: node.number,
    title: node.title || '',
    closed: Boolean(node.closed),
    answered: Boolean(node.answer && node.answer.id),
    author: node.author ? node.author.login : '',
    category: node.category ? node.category.name : '',
    commentCount: node.comments ? Number(node.comments.totalCount || 0) : 0,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    url: node.url || '',
  }
}

/** `Repository.discussions` — one page, cursor-paged, never an unbounded sweep. */
export async function listDiscussions(gh, owner, name, options = {}) {
  const repo = repoPath(owner, name)
  const data = await graphql(
    gh,
    LIST_QUERY,
    {
      owner: repo.owner,
      name: repo.name,
      first: pageSize(options.limit, 20),
      after: String(options.cursor || '').trim() || null,
      categoryId: String(options.categoryId || '').trim() || null,
      answered: typeof options.answered === 'boolean' ? options.answered : null,
    },
    'graphql discussions',
    '',
    readOptions(repo),
  )
  const connection = data.repository && data.repository.discussions
  if (!connection) throw new GhError(404, 'NOT_FOUND', `${repo.owner}/${repo.name} 的讨论不可读：仓库可能没有启用 Discussions`)
  const nodes = connection.nodes || []
  return {
    owner: repo.owner,
    name: repo.name,
    totalCount: Number(connection.totalCount || 0),
    returned: nodes.length,
    pageInfo: {
      cursor: (connection.pageInfo && connection.pageInfo.endCursor) || '',
      hasNextPage: Boolean(connection.pageInfo && connection.pageInfo.hasNextPage),
    },
    items: nodes.map(projectDiscussion),
  }
}

/**
 * `Repository.discussion(number:)` plus one page of comments.
 *
 * The answer carries `answerId` (GraphQL node id) *and* `answerCommentId` (the
 * numeric id the web page shows), because the two are used by different readers.
 */
export async function discussionDetail(gh, owner, name, value, options = {}) {
  const repo = repoPath(owner, name)
  const n = discussionNumber(value)
  const data = await graphql(
    gh,
    DETAIL_QUERY,
    { owner: repo.owner, name: repo.name, number: n, first: pageSize(options.limit, 50) },
    'graphql discussion',
    '',
    readOptions(repo),
  )
  const item = data.repository && data.repository.discussion
  if (!item) throw new GhError(404, 'NOT_FOUND', `${repo.owner}/${repo.name} 没有讨论 #${n}`)
  const connection = item.comments || {}
  const nodes = connection.nodes || []
  return {
    id: item.id,
    number: item.number,
    title: item.title || '',
    body: item.body || '',
    closed: Boolean(item.closed),
    closedAt: item.closedAt || null,
    stateReason: item.stateReason || '',
    answered: Boolean(item.answer && item.answer.id),
    answerId: item.answer ? item.answer.id : '',
    answerCommentId: item.answer ? item.answer.databaseId : null,
    category: item.category ? { id: item.category.id, name: item.category.name, isAnswerable: Boolean(item.category.isAnswerable) } : null,
    author: item.author ? item.author.login : '',
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    url: item.url || '',
    commentCount: Number(connection.totalCount || 0),
    returned: nodes.length,
    comments: nodes.map((comment) => ({
      id: comment.id,
      databaseId: comment.databaseId,
      author: comment.author ? comment.author.login : '',
      body: comment.body || '',
      isAnswer: Boolean(comment.isAnswer),
      replyToId: comment.replyTo ? comment.replyTo.id : '',
      createdAt: comment.createdAt,
      url: comment.url || '',
    })),
    pageInfo: {
      cursor: (connection.pageInfo && connection.pageInfo.endCursor) || '',
      hasNextPage: Boolean(connection.pageInfo && connection.pageInfo.hasNextPage),
    },
  }
}

/** The node id and the current state — what every mutation below needs first. */
async function discussionState(gh, owner, name, value) {
  const repo = repoPath(owner, name)
  const n = discussionNumber(value)
  const data = await graphql(gh, STATE_QUERY, { owner: repo.owner, name: repo.name, number: n }, 'graphql discussion', '', readOptions(repo))
  const item = data.repository && data.repository.discussion
  if (!item) throw new GhError(404, 'NOT_FOUND', `${repo.owner}/${repo.name} 没有讨论 #${n}`)
  return {
    repo,
    nodeId: item.id,
    number: item.number,
    title: item.title || '',
    closed: Boolean(item.closed),
    answerId: item.answer ? item.answer.id : '',
  }
}

/**
 * A comment id as GraphQL needs it.
 *
 * `DC_…` passes through untouched. An integer is the id the web page shows, and it
 * is looked up in the discussion's first 100 comments; **not found is an error**,
 * because guessing which comment to mark as the answer is worse than refusing.
 */
async function resolveCommentId(gh, repo, n, value) {
  const raw = String(value === undefined || value === null ? '' : value).trim()
  if (!raw) throw new Error('需要 commentId：要标为答案的评论（DC_… 节点 id 或页面上的数字 id）')
  if (!/^\d+$/.test(raw)) return raw
  const data = await graphql(gh, COMMENTS_QUERY, { owner: repo.owner, name: repo.name, number: n }, 'graphql discussion', '', readOptions(repo))
  const nodes = (data.repository && data.repository.discussion && data.repository.discussion.comments && data.repository.discussion.comments.nodes) || []
  const hit = nodes.find((node) => Number(node.databaseId) === Number(raw))
  if (!hit) throw new GhError(404, 'NOT_FOUND', `评论 ${raw} 不在讨论 #${n} 的首 100 条评论里`)
  return hit.id
}

/** `addDiscussionComment` — append-only, so the judgement table has no row for it. */
export async function addDiscussionComment(gh, owner, name, value, body, options = {}) {
  const text = String(body || '').trim()
  if (!text) throw new Error('评论内容不能为空')
  const state = await discussionState(gh, owner, name, value)
  const replyToId =
    options.replyToId === undefined || options.replyToId === null || !String(options.replyToId).trim()
      ? null
      : await resolveCommentId(gh, state.repo, state.number, options.replyToId)
  const data = await graphql(gh, ADD_COMMENT, { discussionId: state.nodeId, body: text, replyToId }, 'graphql addDiscussionComment', 'repoWrite', writeOptions(state.repo))
  const comment = data.addDiscussionComment && data.addDiscussionComment.comment
  return {
    discussionId: state.nodeId,
    commentId: comment ? comment.id : '',
    databaseId: comment ? comment.databaseId : null,
    url: comment ? comment.url : '',
    replyToId: replyToId || '',
  }
}

/**
 * `markDiscussionCommentAsAnswer` — `C` in the judgement table (`0003` §1.13).
 *
 * The answer echoes `previousAnswerId`, because that is where an undo starts and a
 * write action is the only place that can record it honestly.
 */
export async function markAnswer(gh, owner, name, value, commentId) {
  const state = await discussionState(gh, owner, name, value)
  const id = await resolveCommentId(gh, state.repo, state.number, commentId)
  const data = await graphql(gh, MARK_ANSWER, { id }, 'graphql markDiscussionCommentAsAnswer', 'repoWrite', writeOptions(state.repo))
  const item = data.markDiscussionCommentAsAnswer && data.markDiscussionCommentAsAnswer.discussion
  return {
    number: state.number,
    commentId: id,
    answered: Boolean(item && item.answer && item.answer.id),
    answerId: item && item.answer ? item.answer.id : id,
    previousAnswerId: state.answerId || '',
  }
}

/**
 * `closeDiscussion` — `A` in the judgement table: `reopenDiscussion` exists on
 * GitHub but is deliberately not exposed as an action (`0003` §1.13).
 */
export async function closeDiscussion(gh, owner, name, value, reason) {
  // Validated before the state read: a typo in `reason` must not cost a request.
  const wanted = String(reason || 'RESOLVED').trim().toUpperCase()
  if (!REASONS.includes(wanted)) throw new Error(`reason 只能是 ${REASONS.join(' / ')}（收到 ${wanted || '(空)'}）`)
  const state = await discussionState(gh, owner, name, value)
  const data = await graphql(gh, CLOSE_MUTATION, { id: state.nodeId, reason: wanted }, 'graphql closeDiscussion', 'repoWrite', writeOptions(state.repo))
  const item = data.closeDiscussion && data.closeDiscussion.discussion
  return {
    number: state.number,
    closed: item ? Boolean(item.closed) : true,
    closedAt: item ? item.closedAt || null : null,
    stateReason: item ? item.stateReason || wanted : wanted,
    previousState: state.closed ? 'closed' : 'open',
  }
}

/**
 * `createDiscussion` — append-only, so no judgement row (`0003` §1.14). `body` is
 * optional; the **category is not**, and it is never defaulted: it decides who sees
 * the thread, so "the first one" would answer a question the caller owns (`0002`
 * §8.1). A name is matched case-insensitively against the repository's list, an
 * unknown one is refused **with the names that would have worked**, and
 * `categoryId` is the same parameter under its GraphQL name (both = an error).
 */
export async function createDiscussion(gh, owner, name, input = {}) {
  const repo = repoPath(owner, name)
  const title = String(input.title || '').trim()
  const body = String(input.body || '').trim()
  if (input.category && input.categoryId) throw new Error('category 与 categoryId 是同一个东西的两个拼法，只能给一个')
  const wanted = String(input.category || input.categoryId || '').trim()
  if (!title) throw new Error('需要 title：讨论标题')
  if (!wanted) throw new Error('需要 category：分类名字或 DC_… id（先 list 一次看可用的 category）')
  const data = await graphql(gh, CATEGORIES_QUERY, { owner: repo.owner, name: repo.name }, 'graphql categories', '', readOptions(repo))
  const node = data.repository
  if (!node) throw new GhError(404, 'NOT_FOUND', `${repo.owner}/${repo.name} 的讨论不可读：仓库可能没有启用 Discussions`)
  const categories = (node.discussionCategories && node.discussionCategories.nodes) || []
  const named = categories.find((item) => String(item.name || '').toLowerCase() === wanted.toLowerCase())
  const categoryId = named ? named.id : /^D[A-Za-z]*_/.test(wanted) ? wanted : ''
  const names = categories.map((item) => item.name).join(' / ')
  if (!categoryId) throw new GhError(404, 'NOT_FOUND', `没有分类 ${wanted}；可用分类：${names || '（该仓库没有分类，先在网页建一个）'}`)
  const answer = await graphql(gh, CREATE_MUTATION, { repositoryId: node.id, categoryId, title, body }, 'graphql createDiscussion', 'repoWrite', writeOptions(repo))
  const item = (answer.createDiscussion && answer.createDiscussion.discussion) || null
  return {
    id: (item && item.id) || '',
    number: item ? item.number : null,
    title: (item && item.title) || title,
    url: (item && item.url) || '',
    categoryId,
    category: (item && item.category && item.category.name) || (named && named.name) || '',
  }
}

/**
 * `deleteDiscussion` — `A` (`0003` §1.14): the whole thread, replies included, and
 * GitHub has no restore endpoint. The title is read **before** the delete: it is the
 * one fact that lets a reader check what was destroyed.
 */
export async function deleteDiscussion(gh, owner, name, value) {
  const state = await discussionState(gh, owner, name, value)
  await graphql(gh, DELETE_MUTATION, { id: state.nodeId }, 'graphql deleteDiscussion', 'repoWrite', writeOptions(state.repo))
  return { deleted: true, number: state.number, title: state.title }
}
