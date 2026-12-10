/**
 * The conversation half of one issue or pull request (F-06): an issue with its
 * timeline, and the review threads of a pull request — read, reply, resolve.
 *
 * **Why review-thread resolution needs GraphQL.** GitHub has no REST endpoint for
 * it at all; the only way to resolve or unresolve a thread is the GraphQL
 * `resolveReviewThread` / `unresolveReviewThread` mutation, and the id it takes
 * (`PRRT_…`) is a GraphQL node id that REST never returns. So even *finding* the
 * thread a REST review comment belongs to is a GraphQL read. Both facts are
 * confined to this module: `lib/gh.mjs` stays "REST through `call()`", and every
 * request here still leaves through `gh.call()` — the read-only fence, the
 * capability check and the audit row are unchanged, because `/graphql` is a
 * normal path as far as `call()` is concerned. What `call()` gained is the two
 * options this one endpoint needs: `capability` (a `/graphql` POST cannot be
 * classified by its path) and `label` (the audit row must name the mutation, not
 * just "POST /graphql").
 *
 * **Two things are deliberately not promised.** The thread list is one page of
 * 100 threads and 50 comments per thread — GitHub pages GraphQL by cursor and a
 * thread whose first 50 comments do not contain the one you asked about answers
 * "not found" rather than paging. And an App installation with several
 * installations cannot be routed by the path (`/graphql` names no repository), so
 * the pinned installation answers — the same limitation every path-less call has.
 */
import { GhError } from './http.mjs'

const enc = (value) => encodeURIComponent(String(value))

function repoPath(owner, name) {
  const o = String(owner || '').trim()
  const n = String(name || '').trim()
  if (!o || !n) throw new Error('需要 owner 和 name')
  return `/repos/${enc(o)}/${enc(n)}`
}

/** The one GraphQL exit. `options` carries the two things the URL cannot say — `kind` and `scope` (`0006` §2.2/§2.4, `0002` §8.3); a 200 carrying `errors` is already a refusal inside `call()`. */
async function graphql(gh, document, variables, label, capability, options = {}) {
  const answer = await gh.call('/graphql', { method: 'POST', body: { query: document, variables }, label, capability, kind: options.kind || 'mutation', scope: options.scope })
  return (answer && answer.data) || {}
}

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line
          comments(first: 50) { nodes { id databaseId body path author { login } createdAt } }
        }
      }
    }
  }
}`

const RESOLVE_MUTATION = `mutation($id: ID!) {
  resolveReviewThread(input: { threadId: $id }) { thread { id isResolved } }
}`

const UNRESOLVE_MUTATION = `mutation($id: ID!) {
  unresolveReviewThread(input: { threadId: $id }) { thread { id isResolved } }
}`

/**
 * One issue with its timeline (`GET /issues/{n}` plus `/timeline`).
 *
 * The timeline is where the discussion lives: GitHub reports every comment as a
 * `commented` event carrying the same `body`, so a second request to `/comments`
 * would return the same text through a different shape. `commentCount` is the
 * issue's own counter, which is what tells a caller whether the timeline was cut
 * at its 100-event page.
 */
export async function issueDetail(gh, owner, name, number) {
  const repo = repoPath(owner, name)
  const issue = await gh.call(`${repo}/issues/${Number(number)}`)
  const timeline = await gh.call(`${repo}/issues/${Number(number)}/timeline?per_page=100`)
  const events = (Array.isArray(timeline) ? timeline : []).map((item) => ({
    event: item.event || 'unknown',
    actor: item.actor ? item.actor.login : item.user ? item.user.login : '',
    createdAt: item.created_at,
    // Only `commented` carries a body; keeping the field on every event would
    // make an empty string look like a comment with no text.
    body: typeof item.body === 'string' ? item.body : '',
    label: item.label ? item.label.name : '',
    assignee: item.assignee ? item.assignee.login : '',
    commitId: item.commit_id || '',
    htmlUrl: item.html_url || '',
  }))
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    stateReason: issue.state_reason || '',
    user: issue.user ? issue.user.login : '',
    labels: (issue.labels || []).map((label) => (typeof label === 'string' ? label : label.name)),
    assignees: (issue.assignees || []).map((item) => item.login),
    milestone: issue.milestone ? issue.milestone.title : '',
    commentCount: Number(issue.comments || 0),
    body: issue.body || '',
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    htmlUrl: issue.html_url,
    timeline: events,
    timelineReturned: events.length,
  }
}

/** The review threads of one pull request, each with the REST ids of its comments. */
export async function reviewThreads(gh, owner, name, number) {
  const data = await graphql(gh, THREADS_QUERY, { owner, name, number: Number(number) }, 'graphql reviewThreads', '', { kind: 'query', scope: { owner, repo: name } })
  const pull = data.repository && data.repository.pullRequest
  if (!pull) throw new GhError(404, 'NOT_FOUND', `${owner}/${name}#${number} 不是可读的 pull request`)
  const nodes = (pull.reviewThreads && pull.reviewThreads.nodes) || []
  return nodes.map((node) => ({
    // `id` is the PRRT_… the resolve mutation needs; `commentIds` are the REST
    // integers `gh_pulls#comment` and the replies endpoint speak.
    id: node.id,
    resolved: Boolean(node.isResolved),
    outdated: Boolean(node.isOutdated),
    path: node.path || '',
    line: node.line || null,
    commentIds: ((node.comments && node.comments.nodes) || []).map((item) => item.databaseId).filter(Boolean),
    comments: ((node.comments && node.comments.nodes) || []).map((item) => ({
      id: item.databaseId,
      author: item.author ? item.author.login : '',
      path: item.path || '',
      createdAt: item.createdAt,
      body: item.body || '',
    })),
  }))
}

/**
 * Resolve or unresolve one review thread.
 *
 * `unresolveReviewThread` is the undo, which is why this action is `C` in the
 * judgement table (0003 §1) and not `A`: the same thread id flips the flag back
 * and the discussion is intact — nothing is deleted, and a resolved thread is not
 * even hidden.
 *
 * `commentId` is accepted as an alternative to `threadId` because REST is how a
 * caller meets these comments: the thread list above is then searched for the
 * thread that contains that comment.
 */
export async function resolveThread(gh, owner, name, number, options = {}) {
  const resolved = options.resolve !== false
  let threadId = String(options.threadId || '').trim()
  if (!threadId) {
    const commentId = Number(options.commentId || 0)
    if (!commentId) throw new Error('需要 threadId，或者一条 review 评论的 commentId')
    const threads = await reviewThreads(gh, owner, name, number)
    const found = threads.find((thread) => thread.commentIds.includes(commentId))
    if (!found) throw new GhError(404, 'NOT_FOUND', `评论 ${commentId} 不在 #${number} 的任何 review thread 里`)
    threadId = found.id
  }
  const document = resolved ? RESOLVE_MUTATION : UNRESOLVE_MUTATION
  const label = `graphql ${resolved ? 'resolveReviewThread' : 'unresolveReviewThread'}`
  const data = await graphql(gh, document, { id: threadId }, label, 'pullWrite', { scope: { owner, repo: name } })
  const thread = resolved ? data.resolveReviewThread && data.resolveReviewThread.thread : data.unresolveReviewThread && data.unresolveReviewThread.thread
  // `isResolved`, not `resolved`: an F-02a scoped tool result already owns the
  // key `resolved` for the workspace echo (0007 §4.1 rule 7), and the wrapper
  // would overwrite this answer with {owner, name, source}.
  return { threadId, isResolved: thread ? Boolean(thread.isResolved) : resolved }
}

/** Reply inside one review thread — REST, `POST /pulls/{n}/comments/{id}/replies`. */
export async function replyThread(gh, owner, name, number, commentId, body) {
  if (!String(body || '').trim()) throw new Error('回复内容不能为空')
  const id = Number(commentId || 0)
  if (!id) throw new Error('需要 inReplyTo：要回复的那条 review 评论 id')
  const json = await gh.call(`${repoPath(owner, name)}/pulls/${Number(number)}/comments/${id}/replies`, {
    method: 'POST',
    body: { body },
  })
  return { id: json && json.id, inReplyTo: id, htmlUrl: json && json.html_url, inline: true }
}

const TO_DRAFT = `mutation($id: ID!) {
  convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { id isDraft } }
}`

const TO_READY = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { id isDraft } }
}`

/**
 * Flip one pull request between draft and ready for review (F-08).
 *
 * REST cannot do this: `draft` is a create-time field only, and "Update a pull
 * request" does not accept it. The two GraphQL mutations are the whole feature,
 * and they are each other's undo — which is why the row in the judgement table is
 * `C` and not `A` (0003 §1.11). Both go through the same `graphql()` exit as the
 * thread mutations, so the audit row names the mutation instead of saying
 * `POST /graphql`, and a 200 carrying `errors[]` is still a refusal.
 */
export async function setPullDraft(gh, owner, name, number, draft) {
  const pull = await gh.call(`${repoPath(owner, name)}/pulls/${Number(number)}`)
  const id = pull && pull.node_id ? String(pull.node_id) : ''
  if (!id) throw new GhError(404, 'NOT_FOUND', `${owner}/${name}#${number} 不是可读的 pull request`)
  const label = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview'
  const data = await graphql(gh, draft ? TO_DRAFT : TO_READY, { id }, `graphql ${label}`, 'pullWrite', { scope: { owner, repo: name } })
  const answer = (draft ? data.convertPullRequestToDraft : data.markPullRequestReadyForReview) || {}
  const after = answer.pullRequest || {}
  return { number: Number(number), isDraft: after.isDraft === undefined ? Boolean(draft) : Boolean(after.isDraft) }
}
