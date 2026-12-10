/**
 * The destructive judgement table: tool × action × condition.
 *
 * This file is pure — it imports nothing — so `scripts/check.mjs` can keep it in
 * the leaf set and `test/destructive.test.mjs` needs no host at all.
 *
 * **Why a table and not a list.** A list of tool names breaks in two directions
 * the moment the tool surface changes: it reports names that no longer exist
 * (`gh_status.approval.asksFor` handed them to the agent verbatim) and it misses
 * actions that were merged into a tool that is not on the list. A row here names
 * the tool, the `action` inside it, and the condition that makes *that* call
 * destructive, so both failures disappear.
 *
 * **Two spellings per row.** The 18-tool surface is a separate batch: today's 41
 * names still exist, so every row carries `tool` (the target name) and `legacy`
 * (today's name for the same action). `resolve()` prefers the target spelling
 * when it is registered and falls back to the legacy one, which is what makes
 * `asksFor` automatically follow the rename without a second edit here.
 *
 * **Levels** (docs/decisions/0003 §1):
 *   - `A` — host approval card *and* `confirm: true` in the tool body.
 *   - `C` — `confirm: true` only; asking would train the user to approve blind.
 *   - `inherit` — the call executes something already approved; never ask twice.
 *   - no row at all — exempt: reads and local state changes.
 *
 * **The gate can only see `exec.arguments`.** A condition that needs a GitHub
 * request (is the branch protected?) is therefore *not* a row here: it lives in
 * the tool body and throws `BRANCH_PROTECTED` (0003 §1.2). `gate: false` marks
 * the rows that must never reach `asksFor`.
 *
 * **A row is data (D6).** An `A` row carries its two sentences as `says`:
 * `{reason, display}`, templates over the values `values()` derives, so what a
 * row used to say in a closure it now says in two strings. `id` is the `asksFor`
 * spelling of the same `tool`/`action`/`cond`, and `gate` / `confirm` follow the
 * level, so none of the three can drift from the row that carries it. The one
 * answer that is not interpolation — `batchIntent`, which counts the targets —
 * stays a named function, and so does the `when` predicate of the single row
 * whose condition is a negation.
 */

const text = (value) => (value === undefined || value === null ? '' : String(value).trim())

/** `owner/name` and `#number`, the way the audit page and the approval card read them. */
function subject(args) {
  const where = `${text(args.owner)}/${text(args.name)}`.replace(/^\/|\/$/g, '')
  const number = Number(args.number || 0)
  return { where, number, label: `${where}${number ? `#${number}` : ''}` }
}

const version = (args) => (text(args.version) ? ` v${text(args.version)}` : '')

/**
 * The grammar of a row id and of an `asksFor` entry:
 * `<tool>[#<action>][:<key>=<value>]`. One function for both, which is why a row
 * cannot be listed under a spelling that does not describe it.
 */
function spelling(name, action, cond) {
  const actionPart = action ? `#${action}` : ''
  const condPart = cond ? `:${cond.key}=${cond.values.join('|')}` : ''
  return `${name}${actionPart}${condPart}`
}

/**
 * Every value a row's sentences interpolate, each already shaped the way the
 * sentence prints it. The fallbacks (`|| 'squash'`, `|| 'main'`, `|| '当前仓库'`,
 * the `#number` suffix, the leading space of a version) live here once instead of
 * inside nineteen closures, which is what lets a row be nothing but its words.
 */
function values(args) {
  const { where, number, label } = subject(args)
  const hash = number ? `#${number}` : ''
  const milestone = text(args.milestone)
  const labelText = text(args.label)
  return {
    where,
    label,
    hash,
    labelText,
    method: text(args.method) || 'squash',
    ref: text(args.ref) || 'main',
    run: Number(args.runId || 0),
    workflow: text(args.workflow),
    tag: text(args.tag) || text(args.tagName) || '',
    secret: text(args.secret),
    gist: text(args.gistId),
    // A Projects v2 item is addressed by `itemId`, not by `owner/name#number`, and
    // the board it sits on by `project` — 0003 §1.14's trap: the card for a row
    // that names the wrong object is worse than no card.
    item: text(args.itemId),
    project: Number(args.project || 0),
    v: version(args),
    here: where || '当前仓库',
    closeLabel: `${where || 'the issue'}${hash}`,
    named: labelText || milestone || label,
    labelOrGist: label || text(args.gistId),
    milestone,
    plugin: where || 'the plugin',
    pluginZh: where || '插件',
  }
}

/**
 * One sentence of a row. The replacement is a function on purpose: a repository
 * may legally be called `$&`, and a string replacement would substitute it.
 */
const fill = (template, facts) => template.replace(/\{(\w+)\}/g, (_match, key) => facts[key])

/** A row's answer: its templates, a named builder, or `null` — "never a card". */
function intentOf(action, opts) {
  if (opts.intent) return opts.intent
  const says = opts.says
  if (!says) return () => null
  return (args, name) => {
    const facts = { ...values(args), action, name }
    return { reason: fill(says.reason, facts), displayReason: fill(says.display, facts) }
  }
}

/**
 * One record of the table. `id`, `gate` and `confirm` are derived rather than
 * written out: level `A` is the only level that asks and the only one whose tool
 * body needs `confirm: true`, so a row states its level once. The single `A` row
 * that refuses in the body instead of at the gate (`confirm: false`, closing an
 * issue) says so, and `when` is attached only by the row that has one.
 */
function row(tool, action, level, opts = {}) {
  const cond = opts.cond || null
  const record = {
    id: spelling(tool, action, cond),
    tool,
    action,
    cond,
    level,
    gate: level === 'A',
    legacy: opts.legacy || [],
    confirm: opts.confirm === undefined ? level === 'A' : opts.confirm,
    intent: intentOf(action, opts),
  }
  if (opts.when) record.when = opts.when
  return record
}

/** The sentence the three publishing rows share. */
const PUBLISH = {
  reason: 'publish {plugin}{v} ({name})',
  display: '发布 {pluginZh}{v}——会推送文件/创建 Release',
}

/** The sentence `gh_releases#asset` and `plugin_release#asset` share. */
const ASSET = {
  reason: 'attach a release asset to {where}{v}',
  display: '上传 Release 资产：{where}{v}',
}

/**
 * The rows, in judgement order. `cond` is both the matching condition and the
 * `:key=value` segment of the `asksFor` spelling; `when` is an extra predicate
 * for the rows whose condition is a *negation* (everything except `closed`).
 */
const TABLE = Object.freeze([
  row('gh_pulls', 'merge', 'A', {
    legacy: ['gh_pull_merge'],
    says: { reason: 'merge pull request {label} ({method})', display: '合并 PR {label}（{method}）——远端不可撤销' },
  }),
  row('gh_actions', 'rerun', 'A', {
    legacy: ['gh_actions_rerun'],
    says: { reason: 're-run workflow run {run} in {where}', display: '重跑 CI：{where} run {run}' },
  }),
  row('gh_actions', 'dispatch', 'A', {
    legacy: ['gh_workflow_dispatch'],
    says: {
      reason: 'dispatch workflow {workflow} on {where}@{ref}',
      display: '触发 workflow {workflow}（{where}，ref {ref}）',
    },
  }),
  // The tool body refuses a close without `confirm` (lib/tools.mjs), so the gate
  // does not have to: asking on a dry run would be a second question about
  // something that never happens.
  row('gh_issues', 'update', 'A', {
    cond: { key: 'state', values: ['closed'] },
    legacy: ['gh_issue_update'],
    confirm: false,
    says: { reason: 'close {closeLabel}', display: '关闭 issue {where}{hash}——关闭后需要重新打开才能继续讨论' },
  }),
  ...['close', 'rerun'].map((op) => row('gh_batch', '', 'A', {
    cond: { key: 'op', values: [op] },
    legacy: ['gh_batch'],
    intent: batchIntent,
  })),
  row('gh_releases', 'create', 'A', {
    says: {
      reason: 'create release {tag} in {where}',
      display: '创建 Release：{where} {tag}——撤销需要手工删除（本插件没有删除工具）',
    },
  }),
  row('gh_releases', 'asset', 'A', { says: ASSET }),
  // F-03: nothing restores a deleted repository, so this is the one new A row.
  row('gh_repos', 'delete', 'A', {
    says: {
      reason: 'delete repository {where}',
      display: '删除仓库 {where}——不可恢复，本插件也没有能重建它的工具',
    },
  }),
  // F-07: a deleted secret can never be restored. GitHub holds the value sealed
  // with the repository public key and never returns it, and this bundle has no
  // `secret-set` to write a new one with — so both the read-back and the rewrite
  // are missing, which is why this is A even though a label can at least be
  // re-created by name. The card has to say that; "delete this secret?" is not
  // enough for an act with no undo and no tool-side way back.
  row('gh_repos', 'secret-delete', 'A', {
    says: {
      reason: 'delete Actions secret {secret} in {where}',
      display: '删除 secret {secret}（{where}）——值无法再读出，本插件也不能重建：删掉的只能去 GitHub 网页用你手上留的那份值重新建',
    },
  }),
  // F-07b: writing a secret value. `overwrite: true` means a value that can never
  // be read back — by this plugin, by the caller, by GitHub — is about to be
  // destroyed, which is the same harm as `secret-delete` and the same level. The
  // plain form creates a name that did not exist, so it destroys nothing and stays
  // C. Which of the two a call *is* needs a request (does the name exist?), and a
  // request is exactly what this table cannot make (0003 §1.2, BRANCH_PROTECTED),
  // so the answer is decided in the tool body (`SECRET_EXISTS`) and the caller's
  // flag is what brings the destructive half within the gate's reach.
  row('gh_repos', 'secret-set', 'A', {
    cond: { key: 'overwrite', values: ['true'] },
    says: {
      reason: 'overwrite Actions secret {secret} in {where}',
      display: '覆盖 secret {secret}（{where}）——旧值 GitHub 从不回传，本插件也读不出来，覆盖即永久丢失',
    },
  }),
  row('gh_repos', 'secret-set', 'C'),
  // F-11/F-08: four writes whose undo is incomplete or absent. A deleted label
  // stops being attached to every issue that carried it — recreating the name and
  // colour restores the label, not the tagging, and GitHub keeps no list of who
  // had it. A deleted milestone is detached from every issue and its number is
  // never reused. update-branch is a merge write, and nothing in this bundle
  // points a ref back at an old sha. A revert commit is a new commit: reverting it
  // again is a revert of a revert, not the previous tree.
  ...[
    ['gh_issues', 'label-delete', '删除标签 {labelText}（{here}）——已打它的 issue 会失去该标签，重建只恢复标签本身'],
    ['gh_issues', 'milestone-delete', '删除里程碑 #{milestone}（{here}）——GitHub 会把它从所有 issue 上摘掉，编号不再复用'],
    ['gh_pulls', 'update-branch', '把 base 合进 PR {label} 的 head 分支——产生合并提交，本插件没有把 ref 指回旧 sha 的工具'],
    ['gh_pulls', 'revert', '为 PR {label} 生成回退提交——新提交本身不可撤销，再回退一次不是恢复原状'],
  ].map(([tool, action, display]) => row(tool, action, 'A', { says: { reason: '{action} {named}', display } })),
  row('plugin_publish', 'publish', 'A', { legacy: ['plugin_publish'], says: PUBLISH }),
  row('plugin_publish', 'resume', 'A', { says: PUBLISH }),
  row('plugin_release', 'asset', 'A', { legacy: ['plugin_release_asset'], says: ASSET }),
  row('plugin_release', 'npm_publish', 'A', { legacy: ['plugin_npm_publish'], says: PUBLISH }),
  // 0003 §1.6: approving a proposal executes something already approved, so it
  // inherits that proposal's level and must never open a second card.
  row('gh_approvals', 'approve', 'inherit'),
  // 0003 §1.2: unconditional C at the gate. The protected-branch half needs a
  // GitHub request, so the tool body asks for it and throws BRANCH_PROTECTED.
  row('gh_files', 'write', 'C', { legacy: ['gh_file_write'] }),
  row('gh_issues', 'update', 'C', {
    legacy: ['gh_issue_update'],
    when: (args) => text(args.state) !== 'closed',
  }),
  row('gh_pulls', 'review', 'C', {
    cond: { key: 'event', values: ['APPROVE', 'REQUEST_CHANGES'] },
    legacy: ['gh_pull_review'],
  }),
  ...['label', 'comment', 'reopen'].map((op) => row('gh_batch', '', 'C', {
    cond: { key: 'op', values: [op] },
    legacy: ['gh_batch'],
  })),
  // F-03/F-04: the five reversible gh_repos writes, one row each because
  // `matches()` keys on tool + action. None is `A`: a rename, a visibility flip,
  // a default-branch move, a branch delete or a tag delete all have a one-command
  // undo (the writes echo the previous value back, and a deleted ref's commits
  // survive under their sha). Asking on top of `confirm` would train blind approval.
  // F-07's two variable writes join them for the same reason and one stronger
  // one: `variables` reads the value *before* the write, so `variable-set` hands
  // back `previous` and `variable-delete` hands back the value it removed — the
  // undo is a `variable-set` with that value.
  ...['create', 'update', 'default-branch', 'branch-delete', 'tag-delete',
    'variable-set', 'variable-delete'].map((action) => row('gh_repos', action, 'C')),
  // F-05/F-06: a file delete and a multi-file commit are undoable by writing the
  // old sha and text back; a resolved thread by GitHub's `unresolveReviewThread`
  // (0003 §1.9). C, not A — `confirm` is the whole control. thread-reply has no
  // row: it is gh_pulls#comment's class, an append its author deletes.
  ...[['gh_files', 'delete'], ['gh_files', 'commit'], ['gh_pulls', 'thread-resolve']]
    .map(([tool, action]) => row(tool, action, 'C')),
  // F-11/F-08: the five reversible counterpart writes. A label can be recoloured
  // or renamed back, a milestone retitled, reopened or re-dated, and a draft flip
  // is its own undo (`convertPullRequestToDraft` / `markPullRequestReadyForReview`
  // are a mutation pair, 0003 §1.11). None is `A`: asking on top of `confirm`
  // would train blind approval for something one call restores.
  ...[
    ['gh_issues', 'label-create'], ['gh_issues', 'label-update'], ['gh_issues', 'milestone-create'],
    ['gh_issues', 'milestone-update'], ['gh_pulls', 'draft'],
  ].map(([tool, action]) => row(tool, action, 'C')),
  // F-12 (0003 §1.13): two A rows and three C rows, written as data rather than as
  // five literal rows. `says` being absent is the whole difference between them:
  // the A rows carry a sentence, the C rows carry `null`.
  ...[
    ['gh_discussions', 'close', 'A', '关闭讨论 {label}——讨论会从 open 列表消失；本插件没有 reopen，撤销要去 GitHub'],
    ['gh_gists', 'delete', 'A', '删除 Gist {gist}——没有恢复端点，版本历史随它一起消失'],
    ['gh_discussions', 'answer', 'C', null],
    ['gh_gists', 'create', 'C', null],
    ['gh_gists', 'update', 'C', null],
  ].map(([tool, action, level, display]) => row(tool, action, level, {
    says: display ? { reason: '{action} {labelOrGist}', display } : null,
  })),
  // 0003 §1.14: the discussion delete and the three Projects v2 writes. Same data
  // shape as the block above, except that these two A rows cannot share one reason
  // template: a discussion is `#<number> in <where>`, an item is `<itemId>` on
  // `#<project>`. `remove` is A because the field values (status / iteration /
  // custom) die with the item and no endpoint lists them afterwards; `add` and
  // `set-field` are C because the first is appended and the second reads the old
  // value back as `previous`.
  ...[
    ['gh_discussions', 'delete', 'A', 'delete discussion {hash} in {where}', '删除讨论 {label}——整条讨论与回复一起消失，GitHub 没有恢复端点'],
    ['gh_projects', 'remove', 'A', 'remove item {item} from project #{project}', '把条目 {item} 从项目 #{project} 移除——条目上的字段值会一起消失'],
    ['gh_projects', 'add', 'C', null, null],
    ['gh_projects', 'set-field', 'C', null, null],
  ].map(([tool, action, level, reason, display]) => row(tool, action, level, {
    says: display ? { reason, display } : null,
  })),
])

function batchIntent(args) {
  const op = text(args.op) || 'action'
  const count = Array.isArray(args.targets) ? args.targets.length : 0
  return {
    reason: `batch ${op} over ${count} target(s)`,
    displayReason: `批量${op}：${count} 个目标，逐个执行且都会写审计`,
  }
}

/**
 * Which spelling a call is written in: `'target'`, `'legacy'`, or `''`.
 *
 * The 41→18 rename reuses five names (`gh_issues`, `gh_pulls`, `gh_actions`,
 * `gh_releases`, `plugin_publish`) for tools that exist today with no `action`
 * dimension. A call that carries an `action` is therefore the target tool, and a
 * call without one can only be today's tool — which is what keeps a plain
 * `gh_issues` list off the `update` row while `plugin_publish` (same name in both
 * eras) still reaches its row.
 */
function era(row, name, args) {
  const action = text(args.action)
  if (name !== row.tool) return row.legacy.includes(name) ? 'legacy' : ''
  if (!row.action) return 'target'
  if (action === row.action) return 'target'
  return !action && row.legacy.includes(row.tool) ? 'legacy' : ''
}

/** Whether `name` + `args` land on this row. */
function matches(row, name, args) {
  if (!era(row, name, args)) return false
  if (row.cond && !row.cond.values.includes(text(args[row.cond.key]))) return false
  if (row.when && !row.when(args)) return false
  // `confirm: true` is the "real run, not a dry run" signal the destructive
  // tools already carry; a dry run is not a destructive execution.
  if (row.confirm && args.confirm !== true) return false
  return true
}

/** The row a call lands on, or `null` when it is exempt. */
export function rowFor(name, args) {
  const tool = text(name)
  const input = args && typeof args === 'object' ? args : {}
  if (!tool) return null
  for (const row of TABLE) if (matches(row, tool, input)) return row
  return null
}

/** The level of a call: `'A' | 'C' | 'inherit'`, or `''` when it is exempt. */
export function levelOf(name, args) {
  const row = rowFor(name, args)
  return row ? row.level : ''
}

/**
 * What a tool call would do, or `null` when it is not a destructive execution.
 * The gate (`lib/approval.mjs`) and the proposal ledger (`lib/proposals.mjs`)
 * both read this, so an approval card and a queued proposal can never describe
 * the same action differently.
 *
 * @param {string} name the registered tool name
 * @param {object} args the call arguments (the host's frozen snapshot)
 * @returns {{reason: string, displayReason: string}|null}
 */
export function intentFor(name, args) {
  const row = rowFor(name, args)
  if (!row || row.level !== 'A') return null
  const input = args && typeof args === 'object' ? args : {}
  return row.intent(input, text(name))
}

/** The grammar `gh_status.approval.asksFor` is written in. */
export const ASKS_FOR_FORMAT = '<tool>[#<action>][:<key>=<value>]'

const before = (left, right) => (left < right ? -1 : left > right ? 1 : 0)

/** The `action` enum a registered definition declares, or `null`. */
function actionEnum(entry) {
  const properties = entry && entry.parameters && entry.parameters.properties
  const action = properties && properties.action
  if (!action) return null
  return Array.isArray(action.enum) ? action.enum : []
}

/**
 * Whether the registered tool really carries this row's `action`.
 *
 * This is what makes the 41→18 rename safe. `gh_issues`, `gh_pulls`,
 * `gh_actions`, `gh_releases` and `plugin_publish` exist *today* as single-purpose
 * tools with no `action` dimension, so a name-only registry would happily report
 * `gh_issues#update:state=closed` for a tool that cannot be called that way. A
 * definition that declares no `action` therefore resolves to the legacy spelling;
 * a bare name (no `parameters`) is treated the same way, which is the safe
 * direction: the caller that knows the surface passes the definitions.
 */
function modernSpelling(row, byName) {
  const entry = byName.get(row.tool)
  if (!entry) return false
  if (!row.action) return true
  const declared = actionEnum(entry)
  return declared !== null && (declared.length === 0 || declared.includes(row.action))
}

/**
 * The `asksFor` list, generated from the table and never hand-written.
 *
 * Only rows the gate can actually judge are listed: level `A`, `gate: true`.
 * A row whose tool is not registered is dropped rather than reported — the whole
 * point of the change is that the agent must never be handed a name it cannot
 * call. An unknown registry therefore yields `[]` instead of a guess.
 *
 * @param {Iterable<string|{name: string, parameters?: object}>} [registered] the
 *   tools this bundle registers; definitions (not bare names) make the answer exact
 * @returns {string[]} sorted by tool, then action, then condition
 */
export function asksForEntries(registered) {
  const byName = new Map()
  for (const entry of registered || []) {
    if (typeof entry === 'string') byName.set(entry, { name: entry })
    else if (entry && typeof entry.name === 'string') byName.set(entry.name, entry)
  }
  const entries = []
  const seen = new Set()
  for (const row of TABLE) {
    if (row.level !== 'A' || row.gate !== true) continue
    const modern = modernSpelling(row, byName)
    const name = modern ? row.tool : row.legacy.find((item) => byName.has(item))
    if (!name) continue
    const value = spelling(name, modern ? row.action : '', row.cond)
    if (seen.has(value)) continue
    seen.add(value)
    entries.push({ tool: name, action: modern ? row.action : '', cond: row.cond ? row.cond.key : '', value })
  }
  return entries
    .sort((left, right) => before(left.tool, right.tool) || before(left.action, right.action) || before(left.cond, right.cond))
    .map((entry) => entry.value)
}

/**
 * @deprecated The pre-table list, kept only so existing imports keep working.
 * `asksForEntries()` is the source of truth; this array cannot express a
 * condition and is therefore never used for a decision any more.
 */
export const DESTRUCTIVE_TOOLS = Object.freeze([
  'gh_pull_merge',
  'gh_actions_rerun',
  'gh_batch',
  'gh_workflow_dispatch',
  'gh_issue_update',
  'plugin_publish',
  'plugin_npm_publish',
  'plugin_release_asset',
])

/** Every row, for the tests that assert the table itself. */
export const JUDGEMENT_TABLE = TABLE
