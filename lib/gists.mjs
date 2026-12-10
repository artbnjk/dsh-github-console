/**
 * Gists (F-12): snippets that belong to the account, rest.
 *
 * **Three things make gist different from every other write in this bundle.**
 *
 * 1. **They are user-scoped, not repository-scoped.** Nothing here takes
 *    `owner`/`name`, so this module is deliberately *not* wrapped in the F-02a
 *    workspace default (`lib/tool-kit.mjs:33`): binding a repository would put an
 *    unused pair into every call and a fake `resolved` into every answer.
 * 2. **An installation token cannot do it.** `POST /gists` needs a user identity
 *    with the `gist` scope; an App installation token is not a user. Every action
 *    therefore asks the connection first and refuses with `PAT_REQUIRED` before a
 *    request is made — the same structural gap, and the same refusal shape, that
 *    `lib/repo-admin.mjs` gives `POST /user/repos` (`0003` §1.5).
 * 3. **`public: false` is not private.** A secret gist is unlisted and unsearchable,
 *    but anyone holding the link can read it. The tool description says so in one
 *    sentence, because this is where a key gets pasted by mistake.
 *
 * Capability is passed explicitly on every write: `capabilityFor('/gists')` falls
 * through to `repoWrite` (`lib/pure.mjs:73`), which would let an App token holding
 * repository write through a gate it should never reach.
 */
import { GhError } from './http.mjs'
import { USER_KINDS } from './repo-admin.mjs'

const enc = (value) => encodeURIComponent(String(value))

const gistId = (value) => {
  const id = String(value || '').trim()
  if (!id) throw new Error('需要 gistId：列表返回的 id')
  if (id.includes('/')) throw new Error(`gistId 不能带斜杠（收到 ${id}）`)
  return id
}

/** The one connection question gists ask, as data so the panel can render it. */
export async function gistsGap(gh) {
  const auth = await gh.resolveAuth().catch(() => ({ kind: 'none' }))
  const kind = auth && typeof auth.kind === 'string' ? auth.kind : 'none'
  if (USER_KINDS.has(kind)) return { allowed: true, kind, reason: '', remedy: '' }
  if (kind === 'app') {
    return {
      allowed: false,
      kind,
      reason: 'App 安装令牌读写不了 gist：gist 属于用户账号，/gists 上的写需要一个带 gist scope 的用户令牌',
      remedy: '在「设置 → 连接方式」改用个人访问令牌（PAT），或用设备码授权一个用户连接',
    }
  }
  return { allowed: false, kind, reason: '还没有可用的连接：先注册 App、或保存一个 PAT', remedy: '设置 → 连接方式' }
}

async function requireUser(gh) {
  const gap = await gistsGap(gh)
  if (!gap.allowed) throw new GhError(409, 'PAT_REQUIRED', `${gap.reason}。${gap.remedy}`)
  return gap
}

function projectFiles(json, withContent) {
  const files = (json && json.files) || {}
  return Object.entries(files).map(([key, file]) => ({
    name: (file && file.filename) || key,
    size: Number((file && file.size) || 0),
    language: (file && file.language) || '',
    truncated: Boolean(file && file.truncated),
    ...(withContent && file && typeof file.content === 'string' ? { content: file.content } : {}),
  }))
}

function projectGist(json, withContent = false) {
  return {
    id: json.id || '',
    description: json.description || '',
    public: Boolean(json.public),
    owner: json.owner ? json.owner.login : '',
    comments: Number(json.comments || 0),
    createdAt: json.created_at || '',
    updatedAt: json.updated_at || '',
    url: json.html_url || '',
    files: projectFiles(json, withContent),
    filesTruncated: Boolean(json.truncated),
  }
}

/**
 * `files` as the REST endpoints take it: `{ name: { content, filename } }`, where
 * `null` deletes that file on an update. A bare string is accepted as shorthand for
 * `{ content }`, because that is what a caller writes first.
 */
function filesBody(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('需要 files：{ 文件名: { content } }，update 可用 null 删掉某个文件')
  const out = {}
  for (const [rawName, value] of Object.entries(files)) {
    const name = String(rawName || '').trim()
    if (!name) throw new Error('files 的文件名不能为空')
    if (value === null) {
      out[name] = null
      continue
    }
    if (typeof value === 'string') {
      out[name] = { content: value }
      continue
    }
    if (!value || typeof value !== 'object') throw new Error(`files[${name}] 需要 { content }、一个字符串，或 null`)
    const entry = {}
    if (value.content !== undefined) entry.content = String(value.content)
    if (value.filename !== undefined) entry.filename = String(value.filename)
    if (!Object.keys(entry).length) throw new Error(`files[${name}] 至少要有 content 或 filename（null 表示删掉这个文件）`)
    out[name] = entry
  }
  if (!Object.keys(out).length) throw new Error('files 不能为空')
  return out
}

/** `GET /gists` — the authenticated user's gists, one page. */
export async function listGists(gh, options = {}) {
  await requireUser(gh)
  const limit = Math.min(100, Math.max(1, Number(options.limit) || 30))
  const json = await gh.call(`/gists?per_page=${limit}`)
  const items = (Array.isArray(json) ? json : []).map((item) => projectGist(item))
  return { returned: items.length, items }
}

/** `GET /gists/{id}` — files carry `content` unless GitHub truncated them. */
export async function gistDetail(gh, value) {
  await requireUser(gh)
  const id = gistId(value)
  const json = await gh.call(`/gists/${enc(id)}`)
  return projectGist(json, true)
}

/** `POST /gists` — append-only; the undo is `delete`, which is `A`. */
export async function createGist(gh, input = {}) {
  await requireUser(gh)
  const body = { files: filesBody(input.files), public: input.public === true }
  if (input.description !== undefined) body.description = String(input.description)
  const json = await gh.call('/gists', { method: 'POST', body, capability: 'userLevel' })
  return projectGist(json, true)
}

/**
 * `PATCH /gists/{id}` — description, file contents, renames, and a `null` file that
 * deletes it. The old state is read first and echoed as `previous`, which is the
 * whole reason this is `C` rather than `A` (`0003` §1.13).
 */
export async function updateGist(gh, value, patch = {}) {
  await requireUser(gh)
  const id = gistId(value)
  const body = {}
  if (patch.description !== undefined) body.description = patch.description === null ? null : String(patch.description)
  if (patch.files !== undefined) body.files = filesBody(patch.files)
  if (!Object.keys(body).length) throw new Error('没有要修改的字段：至少给 description 或 files')
  const before = await gh.call(`/gists/${enc(id)}`)
  const json = await gh.call(`/gists/${enc(id)}`, { method: 'PATCH', body, capability: 'userLevel' })
  return { ...projectGist(json, true), previous: { description: before.description || '', files: projectFiles(before, true) } }
}

/** `DELETE /gists/{id}` — 204 with no body, and GitHub has no restore endpoint. */
export async function deleteGist(gh, value) {
  await requireUser(gh)
  const id = gistId(value)
  await gh.call(`/gists/${enc(id)}`, { method: 'DELETE', capability: 'userLevel' })
  return { id, deleted: true }
}
