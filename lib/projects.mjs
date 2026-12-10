/**
 * Projects v2, repository level (F-12, docs/decisions/0002 §8.10).
 *
 * **Why GraphQL.** GitHub publishes no REST endpoint for a ProjectV2 board: the
 * four things `gh_projects` does are `Repository.projectV2(number:)` with its
 * `items` connection plus three mutations — `addProjectV2ItemById`,
 * `updateProjectV2ItemFieldValue`, `deleteProjectV2Item`. So this is the bundle's
 * third module that names GraphQL (after lib/threads.mjs and lib/discussions.mjs),
 * and it follows the same exception: every request leaves through `gh.call()`, so
 * the read-only fence, the capability check and the audit row are unchanged and
 * `scripts/gates.mjs` gains no second entry point.
 *
 * **Reads are `kind: 'query'`, writes are `kind: 'mutation'`, `scope` is always
 * explicit.** `/graphql` names no repository, so without `scope` an App
 * connection would mint the pinned installation's token — the wrong token, not a
 * missing permission (0006 §2.4). `call()` refuses that; this module always
 * passes `{ owner, repo }`.
 *
 * **Every write reads first, through the same `ProjectItems` document `list`
 * uses** (§8.10.3): one constant, so what a write is about to overwrite is read
 * by the query the caller already saw. `set-field` returns the value it replaces
 * as `previous`, already in the shape `value` takes (that round trip is what
 * makes the action reversible); `remove` returns the item's field values as
 * `previous`, because an item's status / iteration / custom values disappear with
 * it and cannot be read back afterwards.
 *
 * **What cannot be read is never pretended.** `previous` exists for the five
 * value types projected in VALUE_FIELDS. A field with no value reads as
 * `previous: null, previousReadable: false` — nothing can be lost, so the write
 * proceeds; a field that *has* a value this module cannot express, or an item
 * whose values outgrow one projection, is refused with **zero writes**, because
 * overwriting an unreadable value is how a C action quietly becomes an A.
 */
import { GhError } from './http.mjs'

const repoPath = (owner, name) => {
  const o = String(owner || '').trim()
  const n = String(name || '').trim()
  if (!o || !n) throw new Error('需要 owner 和 name')
  return { owner: o, name: n }
}

/** `first` is GraphQL's page size; 50 is what the 24 KB output budget leaves room for. */
const pageSize = (value, fallback) => {
  const parsed = Number(value)
  return !Number.isFinite(parsed) || parsed <= 0 ? fallback : Math.min(50, Math.trunc(parsed))
}

/** The project number (`Int`), which is the number the board URL shows — never a `PVT_…` id. */
function projectNumber(project) {
  const number = Number(project)
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error('需要 project：项目编号（面板 URL 里那个数字，正整数；不是 PVT_… node id）')
  }
  return Math.trunc(number)
}

/** The five field-value types this module can both read and write back. */
const VALUE_KEYS = ['text', 'number', 'date', 'singleSelectOptionId', 'iterationId']

/**
 * `value` as the input object `ProjectV2FieldValue` takes, or a refusal.
 *
 * Exactly one key, because the schema has five optional keys and sending two is
 * how a "text" edit silently becomes a type error at GitHub. A bare string or
 * number is boxed as text / number; a select or iteration field needs its id,
 * which only the object form carries.
 */
function boxValue(value) {
  if (value === undefined || value === null) {
    throw new Error('需要 value：本工具不提供「清空字段」（clearProjectV2ItemFieldValue 未暴露），所以不给值不等于设为空')
  }
  if (typeof value === 'string') {
    if (!value.trim()) throw new Error('value 不能是空字符串：清空字段不在本工具的能力里')
    return { text: value }
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('value 作为数字时必须有限')
    return { number: value }
  }
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`value 只接受 ${VALUE_KEYS.join(' / ')} 之一，或裸字符串、数字`)
  const unknown = Object.keys(value).filter((key) => !VALUE_KEYS.includes(key))
  if (unknown.length) throw new Error(`value 不认识 ${unknown.join('、')}：只接受 ${VALUE_KEYS.join(' / ')}`)
  const keys = VALUE_KEYS.filter((key) => value[key] !== undefined && value[key] !== null)
  if (keys.length !== 1) {
    throw new Error(`value 必须恰好给一个键（${VALUE_KEYS.join(' / ')}），收到 ${keys.length} 个${keys.length ? `：${keys.join('、')}` : ''}`)
  }
  const key = keys[0]
  if (key === 'number') {
    if (typeof value.number !== 'number' || !Number.isFinite(value.number)) throw new Error('value.number 必须是有限数字')
    return { number: value.number }
  }
  const text = String(value[key]).trim()
  if (!text) throw new Error(`value.${key} 不能为空`)
  return { [key]: text }
}

/** The GraphQL exit for this module; `options` carries `kind`/`scope` (0006 §2.2/§2.4). */
async function graphql(gh, document, variables, label, capability, options = {}) {
  const call = {
    method: 'POST',
    body: { query: document, variables },
    label,
    kind: options.kind || 'mutation',
    scope: options.scope,
  }
  if (capability) call.capability = capability
  const answer = await gh.call('/graphql', call)
  return (answer && answer.data) || {}
}

const readOptions = (repo) => ({ kind: 'query', scope: { owner: repo.owner, repo: repo.name } })
const writeOptions = (repo) => ({ scope: { owner: repo.owner, repo: repo.name } })

/** The union members a field value can be — the one projection every read uses. */
const VALUE_FIELDS = `__typename field { ... on ProjectV2FieldCommon { id name } }
          ... on ProjectV2ItemFieldTextValue { text }
          ... on ProjectV2ItemFieldNumberValue { number }
          ... on ProjectV2ItemFieldDateValue { date }
          ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
          ... on ProjectV2ItemFieldIterationValue { title iterationId }`

/** One board row: what it points at, and its field values (with `totalCount` for the honesty check below). */
const ITEM_SHAPE = `id
        content { __typename ... on Issue { number title url } ... on PullRequest { number title url } ... on DraftIssue { title } }
        fieldValues(first: 20) { totalCount nodes { ${VALUE_FIELDS} } }`

/**
 * The one query document `list` and both write-before reads use (§8.10.3).
 *
 * `fields(first: 50)` is here because `set-field` accepts a field *name*, and a
 * field that has no value yet cannot be found in `fieldValues` — the project's
 * field list is what resolves name → id.
 */
const PROJECT_ITEMS = `query($owner: String!, $name: String!, $number: Int!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    projectV2(number: $number) {
      id number title
      fields(first: 50) { nodes { ... on ProjectV2FieldCommon { id name } } }
      items(first: $first, after: $after) {
        totalCount
        pageInfo { endCursor hasNextPage }
        nodes { ${ITEM_SHAPE} }
      }
    }
  }
}`

/** `add`'s read: the project id and the content id, in one request. `$content` is the issue / PR number. */
const ITEM_CONTENT = `query($owner: String!, $name: String!, $number: Int!, $content: Int!) {
  repository(owner: $owner, name: $name) {
    projectV2(number: $number) { id }
    issue(number: $content) { id }
    pullRequest(number: $content) { id }
  }
}`

const ADD_ITEM = `mutation($projectId: ID!, $contentId: ID!) {
  addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { id } }
}`

const SET_FIELD = `mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $value: ProjectV2FieldValue!) {
  updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: $value }) {
    projectV2Item { id }
  }
}`

const DELETE_ITEM = `mutation($projectId: ID!, $itemId: ID!) {
  deleteProjectV2Item(input: { projectId: $projectId, itemId: $itemId }) { deletedItemId }
}`

/** How many items the write-before read may look through: one page, said out loud. */
const ITEM_PAGE = 100

/** One field value as a row a reader can use; `type: ''` means "a value exists but we cannot express it". */
function projectFieldValue(node) {
  const typename = String(node.__typename || '')
  const base = {
    fieldId: node.field ? node.field.id : '',
    field: node.field ? node.field.name : '',
    typename,
    type: '',
    value: null,
    label: '',
  }
  if (typename === 'ProjectV2ItemFieldTextValue') return { ...base, type: 'text', value: node.text === undefined ? null : node.text }
  if (typename === 'ProjectV2ItemFieldNumberValue') return { ...base, type: 'number', value: node.number === undefined ? null : node.number }
  if (typename === 'ProjectV2ItemFieldDateValue') return { ...base, type: 'date', value: node.date === undefined ? null : node.date }
  if (typename === 'ProjectV2ItemFieldSingleSelectValue') return { ...base, type: 'singleSelect', value: node.optionId || '', label: node.name || '' }
  if (typename === 'ProjectV2ItemFieldIterationValue') return { ...base, type: 'iteration', value: node.iterationId || '', label: node.title || '' }
  return base
}

/** A projected value back in the shape `value` takes, so `previous` can be replayed; null when unreadable. */
function reusable(entry) {
  if (!entry || !entry.type || entry.value === null || entry.value === undefined) return null
  if (entry.type === 'text') return { text: entry.value }
  if (entry.type === 'number') return { number: entry.value }
  if (entry.type === 'date') return { date: entry.value }
  if (entry.type === 'singleSelect') return entry.value ? { singleSelectOptionId: entry.value } : null
  if (entry.type === 'iteration') return entry.value ? { iterationId: entry.value } : null
  return null
}

const valueNodes = (item) => (item && item.fieldValues && item.fieldValues.nodes) || []
const valueTotal = (item) => Number((item && item.fieldValues && item.fieldValues.totalCount) || 0)

/** The project's field list, so `field` may be a name. */
function fieldList(board) {
  const nodes = (board && board.fields && board.fields.nodes) || []
  return nodes.map((node) => ({ id: node.id, name: node.name || '' }))
}

/**
 * `field` → field id. An id passes only when the project really has it; a name
 * that matches more than one field is refused, never "first one wins".
 */
function resolveField(fields, value) {
  const raw = String(value || '').trim()
  if (!raw) throw new Error('action=set-field 需要 field：字段名（如 Status）或字段 id（PVTF_… / PVTSSF_…）')
  const names = fields.map((entry) => entry.name || entry.id).join('、')
  const byId = fields.find((entry) => entry.id === raw)
  if (byId) return byId
  const hits = fields.filter((entry) => entry.name === raw)
  if (hits.length > 1) throw new GhError(422, 'INVALID', `字段名 ${raw} 命中 ${hits.length} 个字段：请改用字段 id（本项目字段：${names}）`)
  if (!hits.length) throw new GhError(404, 'NOT_FOUND', `项目里没有字段 ${raw}（本项目字段：${names}）`)
  return hits[0]
}

/** The project's items, one page, plus the board itself. */
async function readProject(gh, repo, number, options = {}) {
  const data = await graphql(
    gh,
    PROJECT_ITEMS,
    {
      owner: repo.owner,
      name: repo.name,
      number,
      first: options.first || pageSize(options.limit, 20),
      after: String(options.cursor || '').trim() || null,
    },
    'graphql ProjectItems',
    '',
    readOptions(repo),
  )
  const board = data.repository && data.repository.projectV2
  if (!board) throw new GhError(404, 'NOT_FOUND', `${repo.owner}/${repo.name} 没有项目 #${number}（或当前连接读不到它）`)
  const connection = board.items || {}
  return {
    board,
    nodes: connection.nodes || [],
    totalCount: Number(connection.totalCount || 0),
    pageInfo: {
      cursor: (connection.pageInfo && connection.pageInfo.endCursor) || '',
      hasNextPage: Boolean(connection.pageInfo && connection.pageInfo.hasNextPage),
    },
  }
}

/** The item `itemId` addresses, or a refusal that says what was and was not read. */
function findItem(read, itemId) {
  const node = read.nodes.find((entry) => entry.id === itemId)
  if (node) return node
  const more = read.pageInfo.hasNextPage ? '（项目条目多于一页，本工具只读一页）' : ''
  throw new GhError(
    404,
    'NOT_FOUND',
    `项目 #${read.board.number} 的前 ${read.nodes.length} 条里没有条目 ${itemId}${more}：先用 action=list 拿到该页的 items[].id`,
  )
}

function projectItem(node) {
  const content = node.content || {}
  const typename = String(content.__typename || '')
  const contentType = typename === 'Issue' ? 'issue' : typename === 'PullRequest' ? 'pull-request' : typename === 'DraftIssue' ? 'draft-issue' : ''
  return {
    id: node.id,
    contentType,
    number: content.number === undefined || content.number === null ? null : content.number,
    title: content.title || '',
    url: content.url || '',
    fields: valueNodes(node).map(projectFieldValue),
  }
}

/** `action=list` — one page of that project's items, cursor in, cursor out, never a silent sweep. */
export async function listProjectItems(gh, owner, name, project, options = {}) {
  const repo = repoPath(owner, name)
  const number = projectNumber(project)
  const read = await readProject(gh, repo, number, { limit: options.limit, cursor: options.cursor })
  return {
    owner: repo.owner,
    name: repo.name,
    project: { id: read.board.id, number: read.board.number, title: read.board.title || '' },
    totalCount: read.totalCount,
    returned: read.nodes.length,
    pageInfo: read.pageInfo,
    items: read.nodes.map(projectItem),
  }
}

/** What `content` has to say: which kind of thing, and its number in the repository. */
function contentOf(content) {
  const raw = content && typeof content === 'object' ? content : {}
  const type = String(raw.type || 'issue').trim().toLowerCase()
  const number = Number(raw.number)
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error('action=add 需要 content：{ type: \'issue\' | \'pull_request\', number }，number 是 issue / PR 编号（正整数）')
  }
  const kind = type === 'issue' ? 'issue' : type === 'pull_request' || type === 'pr' || type === 'pullrequest' ? 'pull_request' : ''
  if (!kind) throw new Error(`content.type 只能是 issue 或 pull_request（收到 ${raw.type}）`)
  return { type: kind, number: Math.trunc(number) }
}

/**
 * `action=add` — resolve the content node id first, then `addProjectV2ItemById`.
 *
 * The caller never hands over a node id: `contentId` is `ID!`, and accepting free
 * ids would let a caller build GraphQL's id space by hand (0006 §2.1).
 */
export async function addProjectItem(gh, owner, name, project, content) {
  const repo = repoPath(owner, name)
  const number = projectNumber(project)
  const wanted = contentOf(content)
  const data = await graphql(
    gh,
    ITEM_CONTENT,
    { owner: repo.owner, name: repo.name, number, content: wanted.number },
    'graphql ProjectContent',
    '',
    readOptions(repo),
  )
  const repository = data.repository || {}
  const projectNode = repository.projectV2
  if (!projectNode || !projectNode.id) throw new GhError(404, 'NOT_FOUND', `${repo.owner}/${repo.name} 没有项目 #${number}（或当前连接读不到它）`)
  const hit = wanted.type === 'pull_request' ? repository.pullRequest : repository.issue
  if (!hit || !hit.id) {
    throw new GhError(404, 'NOT_FOUND', `${repo.owner}/${repo.name} 没有 ${wanted.type === 'pull_request' ? 'PR' : 'issue'} #${wanted.number}`)
  }
  const answer = await graphql(
    gh,
    ADD_ITEM,
    { projectId: projectNode.id, contentId: hit.id },
    'graphql addProjectV2ItemById',
    'repoWrite',
    writeOptions(repo),
  )
  const item = answer.addProjectV2ItemById && answer.addProjectV2ItemById.item
  return {
    projectId: projectNode.id,
    itemId: item ? item.id : '',
    contentType: wanted.type,
    number: wanted.number,
    added: true,
  }
}

/**
 * `action=set-field` — read the old value through `ProjectItems`, then update.
 *
 * The read is the same document `list` answers with (§8.10.3), so the caller can
 * see exactly which page the write looked at. `previousReadable: false` means the
 * field held nothing; a value that exists but cannot be expressed is refused
 * before any write, so `previous` is never a guess.
 */
export async function setProjectField(gh, owner, name, project, options = {}) {
  const repo = repoPath(owner, name)
  const number = projectNumber(project)
  const itemId = String(options.itemId || '').trim()
  if (!itemId) throw new Error('action=set-field 需要 itemId（action=list 答案里的 items[].id）')
  // Boxed before the read: a malformed `value` must not cost a request.
  const value = boxValue(options.value)
  const read = await readProject(gh, repo, number, { first: ITEM_PAGE })
  const item = findItem(read, itemId)
  const field = resolveField(fieldList(read.board), options.field)
  const values = valueNodes(item).map(projectFieldValue)
  const current = values.find((entry) => entry.fieldId === field.id)
  if (current && !current.type) {
    throw new GhError(
      404,
      'NOT_FOUND',
      `字段 ${field.name || field.id} 的当前值类型读不出来（${current.typename || '未知'}，不在 ${VALUE_KEYS.join(' / ')} 之内）：不覆盖读不回来的旧值，本次零写入`,
    )
  }
  const total = valueTotal(item)
  if (!current && total > values.length) {
    throw new GhError(404, 'NOT_FOUND', `条目 ${itemId} 的字段值多于一次投影（${values.length}/${total}）：读不全就不写，本次零写入`)
  }
  const answer = await graphql(
    gh,
    SET_FIELD,
    { projectId: read.board.id, itemId, fieldId: field.id, value },
    'graphql updateProjectV2ItemFieldValue',
    'repoWrite',
    writeOptions(repo),
  )
  const updated = answer.updateProjectV2ItemFieldValue && answer.updateProjectV2ItemFieldValue.projectV2Item
  return {
    projectId: read.board.id,
    itemId: updated ? updated.id : itemId,
    fieldId: field.id,
    field: field.name,
    value,
    previous: current ? reusable(current) : null,
    previousReadable: Boolean(current),
  }
}

/**
 * `action=remove` — read the item's field values, then delete the item.
 *
 * A-level in the judgement table: status / iteration / custom values leave with
 * the item and cannot be read back, so the snapshot returned as `previous` is the
 * only starting point for a manual re-add. If the item cannot be read at all the
 * delete is not sent.
 */
export async function removeProjectItem(gh, owner, name, project, itemId) {
  const repo = repoPath(owner, name)
  const number = projectNumber(project)
  const id = String(itemId || '').trim()
  if (!id) throw new Error('action=remove 需要 itemId（action=list 答案里的 items[].id）')
  const read = await readProject(gh, repo, number, { first: ITEM_PAGE })
  const item = findItem(read, id)
  const values = valueNodes(item).map(projectFieldValue)
  const previous = values.map((entry) => ({ fieldId: entry.fieldId, field: entry.field, value: reusable(entry) }))
  const answer = await graphql(
    gh,
    DELETE_ITEM,
    { projectId: read.board.id, itemId: id },
    'graphql deleteProjectV2Item',
    'repoWrite',
    writeOptions(repo),
  )
  const deleted = answer.deleteProjectV2Item && answer.deleteProjectV2Item.deletedItemId
  return {
    projectId: read.board.id,
    itemId: deleted || id,
    removed: true,
    previous,
    // The earlier spelling of the same snapshot (0002 §8.10.5), kept so a reader
    // of either contract finds it: it is the only record of what the board lost.
    lostFieldValues: previous,
    previousReadable: values.every((entry) => Boolean(entry.type)),
  }
}
