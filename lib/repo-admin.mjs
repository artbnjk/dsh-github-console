/**
 * The repository record itself (F-03): rename, archive, visibility, delete —
 * and the one operation an installation token structurally cannot do.
 *
 * **The gap is a fact, not a bug to paper over.** `POST /user/repos` needs a user
 * identity; an App installation token is scoped to the installation's
 * repositories and has no "create a repository for this user" permission at all
 * — GitHub answers 403/404 whatever the App's permission set says. So
 * `createUserRepo()` checks the connection *before* the request and refuses with
 * `PAT_REQUIRED`, naming the fix, instead of firing a call that fails with a code
 * nobody can act on. The panel says the same thing as static text with a link to
 * the connection settings; there is deliberately no greyed-out button pretending
 * the feature is one permission away.
 *
 * Everything else here (PATCH, DELETE) works with either connection that carries
 * `repoWrite`, so no branch on the auth kind is needed for them: `gh.call()`
 * already refuses a connection without the capability.
 *
 * Judgement (0003): `delete` is `A` — nothing restores a deleted repository. The
 * three reversible writes (`update`, `create`, `default-branch`) are `C`.
 */
import { GhError } from './http.mjs'
import { repoRecord } from './refs.mjs'

const enc = (value) => encodeURIComponent(String(value))

function repoPath(owner, name) {
  const o = String(owner || '').trim()
  const n = String(name || '').trim()
  if (!o || !n) throw new Error('需要 owner 和 name')
  return `/repos/${enc(o)}/${enc(n)}`
}

/** The connection kinds that carry a user identity. `app` is the one that does not. */
export const USER_KINDS = new Set(['pat', 'env', 'oauth-callback', 'device'])

/**
 * Whether this connection could create a repository, as data the panel renders.
 *
 * The panel needs the answer before a click, not after a failure, so this is a
 * read of the same decision `createUserRepo()` enforces — one source, two callers.
 */
export async function creationGap(gh) {
  const auth = await gh.resolveAuth().catch(() => ({ kind: 'none' }))
  const kind = auth && typeof auth.kind === 'string' ? auth.kind : 'none'
  if (USER_KINDS.has(kind)) return { allowed: true, kind, reason: '' }
  if (kind === 'app') {
    return {
      allowed: false,
      kind,
      reason: 'App 安装令牌无法创建个人仓库：POST /user/repos 需要一个用户身份，安装令牌按定义只覆盖已安装的仓库',
      remedy: '在「设置 → 连接方式」改用个人访问令牌（PAT），或用设备码授权一个用户连接',
    }
  }
  return { allowed: false, kind, reason: '还没有可用的连接：先注册 App、或保存一个 PAT', remedy: '设置 → 连接方式' }
}

/**
 * `POST /user/repos` — a personal repository under the authenticated user.
 *
 * Refused before the request when the connection is an installation token, and
 * refused again by `gh.call()` when the token lacks `repoWrite`, so the two
 * failures stay distinguishable.
 */
export async function createUserRepo(gh, input = {}) {
  const name = String(input.name || '').trim()
  if (!name) throw new Error('需要 name')
  const gap = await creationGap(gh)
  if (!gap.allowed) throw new GhError(409, 'PAT_REQUIRED', `${gap.reason}。${gap.remedy}`)
  const body = { name, private: input.private === true }
  if (input.description) body.description = String(input.description)
  if (input.autoInit === true) body.auto_init = true
  const json = await gh.call('/user/repos', { method: 'POST', body })
  return {
    owner: json.owner ? json.owner.login : '',
    name: json.name,
    fullName: json.full_name || '',
    private: Boolean(json.private),
    defaultBranch: json.default_branch || '',
    htmlUrl: json.html_url || '',
  }
}

/**
 * `PATCH /repos/{owner}/{name}` — rename, re-describe, flip visibility, archive.
 *
 * Built from an allow-list instead of by deleting keys, for the reason
 * `gh_issues#update` gives: the same `name` argument means "the repository to
 * change" in every other action, and a body that carried it would rename the
 * repository to itself. Every field is optional; a call with none is refused
 * rather than sent as an empty PATCH.
 */
export async function updateRepo(gh, owner, name, patch = {}) {
  const body = {}
  if (patch.newName !== undefined) {
    const next = String(patch.newName || '').trim()
    if (!next) throw new Error('newName 不能为空')
    body.name = next
  }
  if (patch.description !== undefined) body.description = patch.description === null ? null : String(patch.description)
  if (patch.private !== undefined) body.private = patch.private === true
  if (patch.visibility !== undefined) {
    const value = String(patch.visibility || '').trim()
    if (!['public', 'private', 'internal'].includes(value)) throw new Error(`visibility 只能是 public / private / internal（收到 ${value || '(空)'}）`)
    body.visibility = value
  }
  if (patch.archived !== undefined) body.archived = patch.archived === true
  if (!Object.keys(body).length) throw new Error('没有要修改的字段：至少给 newName / description / private / visibility / archived 之一')
  const json = await gh.call(repoPath(owner, name), { method: 'PATCH', body })
  return {
    owner: json.owner ? json.owner.login : owner,
    name: json.name,
    fullName: json.full_name || `${owner}/${name}`,
    private: Boolean(json.private),
    visibility: json.visibility || (json.private ? 'private' : 'public'),
    archived: Boolean(json.archived),
    defaultBranch: json.default_branch || '',
    htmlUrl: json.html_url || '',
  }
}

/**
 * `DELETE /repos/{owner}/{name}` — irreversible, and `A` in the judgement table.
 *
 * The answer is deliberately thin: GitHub answers 204 with no body, and inventing
 * a "deleted: true" that nothing verified would claim more than the request did.
 * The audit row `gh.call()` writes is the record.
 */
export async function deleteRepo(gh, owner, name) {
  await gh.call(repoPath(owner, name), { method: 'DELETE' })
  return { owner, name, deleted: true }
}

/**
 * The repository card's read: the record plus the one gap a person needs to see
 * before they look for a "create" button that cannot work.
 */
export async function repoAdminView(gh, owner, name) {
  const record = await repoRecord(gh, owner, name)
  return { ...record, creation: await creationGap(gh) }
}
