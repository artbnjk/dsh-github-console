/**
 * The conversation face of an issue and a pull request: list, open, comment,
 * merge, review, edit, and the read-only board.
 *
 * Split out of lib/gh.mjs, which had reached 1,679/1,680 with this cluster, the
 * repository and file reads, Actions, notifications, search and the batch /
 * undo paths in one closure. The seam is the one lib/threads.mjs already uses:
 * this module builds paths and shapes answers and every request still leaves
 * through `call()`, so the read-only gate, the capability matrix and the audit
 * row are unchanged. It holds no credential, no record and no `cfg` — `call` and
 * `repoPath` are injected by `createGithub`, which keeps the returned object's
 * shape and order exactly as it was.
 *
 * `board()` is here because it asks the same four endpoints these functions ask,
 * only answered as columns; it is not a second responsibility.
 */
import { mergeVerdict } from './pure.mjs'

const enc = (value) => encodeURIComponent(String(value))

/** An item untouched for this many days counts as stale on the board. */
const STALE_DAYS = 14

export function createConversation({ call, repoPath }) {
  async function listIssues(owner, name, state, options = {}) {
    const repo = repoPath(owner, name)
    const query = new URLSearchParams({
      state: state || 'open',
      per_page: String(Math.min(100, options.limit || 30)),
    })
    if (options.assignee) query.set('assignee', String(options.assignee))
    if (Array.isArray(options.labels) && options.labels.length) query.set('labels', options.labels.map(String).join(','))
    const json = await call(`${repo}/issues?${query.toString()}`)
    const items = (Array.isArray(json) ? json : []).map((item) => ({
      number: item.number,
      title: item.title,
      state: item.state,
      user: item.user ? item.user.login : '',
      labels: (item.labels || []).map((label) => (typeof label === 'string' ? label : label.name)),
      isPullRequest: Boolean(item.pull_request),
      comments: item.comments,
      updatedAt: item.updated_at,
      htmlUrl: item.html_url,
    }))
    return { returned: items.length, items }
  }

  async function createIssue(owner, name, title, body) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/issues`, { method: 'POST', body: { title, body: body || '' } })
    return { number: json.number, title: json.title, htmlUrl: json.html_url }
  }

  async function commentIssue(owner, name, number, body) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/issues/${number}/comments`, { method: 'POST', body: { body } })
    return { id: json.id, htmlUrl: json.html_url }
  }

  async function listPulls(owner, name, state, options = {}) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/pulls?state=${state || 'open'}&per_page=${Math.min(100, options.limit || 30)}`)
    const items = (Array.isArray(json) ? json : []).map((item) => ({
      number: item.number,
      title: item.title,
      state: item.state,
      draft: Boolean(item.draft),
      user: item.user ? item.user.login : '',
      head: item.head ? item.head.ref : '',
      base: item.base ? item.base.ref : '',
      mergeableState: item.mergeable_state || '',
      updatedAt: item.updated_at,
      htmlUrl: item.html_url,
    }))
    return { returned: items.length, items }
  }

  async function createPull(owner, name, head, base, title, body) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/pulls`, { method: 'POST', body: { head, base, title, body: body || '' } })
    return { number: json.number, htmlUrl: json.html_url, state: json.state }
  }

  async function mergePull(owner, name, number, method) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/pulls/${number}/merge`, {
      method: 'PUT',
      body: { merge_method: method || 'squash' },
    })
    return { merged: Boolean(json.merged), message: json.message || '', sha: json.sha || null }
  }

  /** Read-only overview: four columns plus counts, stale items and top authors. */
  async function board(owner, name) {
    const repo = repoPath(owner, name)
    const [openIssues, closedIssues, openPulls, closedPulls] = await Promise.all([
      call(`${repo}/issues?state=open&per_page=100`),
      call(`${repo}/issues?state=closed&per_page=30`),
      call(`${repo}/pulls?state=open&per_page=100`),
      call(`${repo}/pulls?state=closed&per_page=30`),
    ])
    const shape = (item, kind) => ({
      kind,
      number: item.number,
      title: item.title,
      user: item.user ? item.user.login : '',
      labels: (item.labels || []).map((label) => (typeof label === 'string' ? label : label.name)),
      updatedAt: item.updated_at,
      htmlUrl: item.html_url,
      draft: Boolean(item.draft),
    })
    const issuesOf = (list) => (Array.isArray(list) ? list.filter((item) => !item.pull_request) : [])
    const columns = [
      { id: 'openIssues', items: issuesOf(openIssues).map((item) => shape(item, 'issue')) },
      { id: 'openPulls', items: (Array.isArray(openPulls) ? openPulls : []).map((item) => shape(item, 'pull')) },
      { id: 'closed', items: issuesOf(closedIssues).map((item) => shape(item, 'issue')) },
      { id: 'merged', items: (Array.isArray(closedPulls) ? closedPulls : []).map((item) => shape(item, 'pull')) },
    ]
    const cutoff = Date.now() - STALE_DAYS * 24 * 60 * 60 * 1000
    const openItems = [...columns[0].items, ...columns[1].items]
    const stale = openItems.filter((item) => {
      const at = Date.parse(item.updatedAt || '')
      return Number.isFinite(at) && at < cutoff
    })
    const authors = {}
    for (const item of openItems) {
      if (!item.user) continue
      authors[item.user] = (authors[item.user] || 0) + 1
    }
    return {
      columns,
      stats: {
        openIssues: columns[0].items.length,
        openPulls: columns[1].items.length,
        closedIssues: columns[2].items.length,
        mergedPulls: columns[3].items.length,
        staleDays: STALE_DAYS,
        stale: stale.length,
        authors: Object.entries(authors)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([user, count]) => ({ user, count })),
      },
    }
  }

  async function pullDetail(owner, name, number) {
    const repo = repoPath(owner, name)
    const [pull, files] = await Promise.all([
      call(`${repo}/pulls/${number}`),
      call(`${repo}/pulls/${number}/files?per_page=100`),
    ])
    return {
      number: pull.number,
      title: pull.title,
      state: pull.state,
      draft: Boolean(pull.draft),
      user: pull.user ? pull.user.login : '',
      head: pull.head ? pull.head.ref : '',
      base: pull.base ? pull.base.ref : '',
      mergeable: pull.mergeable,
      mergeableState: pull.mergeable_state || '',
      additions: pull.additions,
      deletions: pull.deletions,
      changedFiles: pull.changed_files,
      body: pull.body || '',
      htmlUrl: pull.html_url,
      updatedAt: pull.updated_at,
      files: (Array.isArray(files) ? files : []).map((file) => ({
        path: file.filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch ? String(file.patch).slice(0, 6000) : '',
      })),
    }
  }

  async function addPullComment(owner, name, number, body, line) {
    const repo = repoPath(owner, name)
    if (!body || !String(body).trim()) throw new Error('评论内容不能为空')
    if (line && line.path) {
      const json = await call(`${repo}/pulls/${number}/comments`, {
        method: 'POST',
        body: { body, path: line.path, line: Number(line.number), side: line.side || 'RIGHT' },
      })
      return { id: json.id, inline: true, htmlUrl: json.html_url }
    }
    const json = await call(`${repo}/issues/${number}/comments`, { method: 'POST', body: { body } })
    return { id: json.id, inline: false, htmlUrl: json.html_url }
  }

  async function submitReview(owner, name, number, event, body) {
    const allowed = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT']
    if (!allowed.includes(event)) throw new Error(`event 必须是 ${allowed.join(' / ')}`)
    if (event === 'REQUEST_CHANGES' && !String(body || '').trim()) {
      throw new Error('请求修改必须写理由')
    }
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/pulls/${number}/reviews`, { method: 'POST', body: { event, body: body || '' } })
    return { id: json.id, state: json.state, htmlUrl: json.html_url }
  }

  async function updateIssue(owner, name, number, patch) {
    const repo = repoPath(owner, name)
    const body = {}
    for (const key of ['title', 'body', 'state', 'state_reason', 'milestone']) {
      if (patch[key] !== undefined) body[key] = patch[key]
    }
    if (Array.isArray(patch.labels)) body.labels = patch.labels
    if (Array.isArray(patch.assignees)) body.assignees = patch.assignees
    if (Object.keys(body).length === 0) throw new Error('没有要修改的字段')
    const json = await call(`${repo}/issues/${number}`, { method: 'PATCH', body })
    return {
      number: json.number,
      title: json.title,
      state: json.state,
      labels: (json.labels || []).map((label) => (typeof label === 'string' ? label : label.name)),
      assignees: (json.assignees || []).map((item) => item.login),
      htmlUrl: json.html_url,
    }
  }

  /**
   * F-08: the merge gate's one read. The pull, its check runs and its legacy
   * commit statuses are three answers to one question, so they are asked together
   * and answered once by `mergeVerdict()` — the tool never hands the raw JSON on.
   *
   * The branch is read from `head.sha` rather than from the ref name: a check run
   * is attached to a commit, and a branch that moved since the last push would
   * report the wrong one.
   */
  async function mergeGate(owner, name, number) {
    const repo = repoPath(owner, name)
    const pull = await call(`${repo}/pulls/${Number(number)}`)
    const sha = pull && pull.head ? pull.head.sha : ''
    const [checkRuns, status] = sha
      ? await Promise.all([call(`${repo}/commits/${enc(sha)}/check-runs?per_page=100`), call(`${repo}/commits/${enc(sha)}/status`)])
      : [{}, {}]
    return mergeVerdict({ pull, checkRuns, status })
  }

  /**
   * Update the head branch from base (`PUT /pulls/{n}/update-branch`).
   *
   * This is a merge write: base is merged *into* head, so head gains a merge
   * commit and every reviewer's "approved this diff" is now about a different
   * tree. `expectedHeadSha` is passed through when the caller has it, which is
   * GitHub's own optimistic lock — a head that moved answers 422 instead of being
   * updated under the caller's feet.
   */
  async function updateBranch(owner, name, number, expectedHeadSha) {
    const repo = repoPath(owner, name)
    const body = expectedHeadSha ? { expected_head_sha: String(expectedHeadSha) } : {}
    const json = await call(`${repo}/pulls/${Number(number)}/update-branch`, { method: 'PUT', body })
    return { number: Number(number), updated: true, message: (json && json.message) || '' }
  }

  return {
    listIssues,
    createIssue,
    commentIssue,
    listPulls,
    createPull,
    mergePull,
    board,
    pullDetail,
    addPullComment,
    submitReview,
    updateIssue,
    mergeGate,
    updateBranch,
  }
}
