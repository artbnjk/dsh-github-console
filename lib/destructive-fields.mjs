/**
 * F1 (0010) pure fields for the destructive judgement table: value derivation,
 * capability metadata (undo capability/hint) and the preview flag predicate.
 * Kept free of imports so lib/destructive.mjs and lib/destructive-query.mjs both
 * stay in the dependency-free pure set (scripts/check.mjs PURE_MODULES).
 */

export const text = (value) => (value === undefined || value === null ? '' : String(value).trim())

/** `owner/name` and `#number`, the way the audit page and the approval card read them. */
export function subject(args) {
  const name = text(args.name) || text(args.repo)
  const where = `${text(args.owner)}/${name}`.replace(/^\/|\/$/g, '')
  const number = Number(args.number || 0)
  return { where, number, label: `${where}${number ? `#${number}` : ''}` }
}

export const version = (args) => (text(args.version) ? ` v${text(args.version)}` : '')

/**
 * The grammar of a row id and of an `asksFor` entry:
 * `<tool>[#<action>][:<key>=<value>]`. One function for both.
 */
export function spelling(name, action, cond) {
  const actionPart = action ? `#${action}` : ''
  const condPart = cond ? `:${cond.key}=${cond.values.join('|')}` : ''
  return `${name}${actionPart}${condPart}`
}

/** Every value a row's sentences interpolate, already shaped for printing. */
export function values(args) {
  const { where, number, label } = subject(args)
  const hash = number ? `#${number}` : ''
  const milestone = text(args.milestone)
  const labelText = text(args.label)
  const targets = Array.isArray(args.targets) ? args.targets : []
  const targetRepos = [
    ...new Set(
      targets
        .map((item) => `${text(item && item.owner)}/${text(item && (item.name || item.repo))}`.replace(/^\/|\/$/g, ''))
        .filter(Boolean),
    ),
  ]
  return {
    where,
    label,
    hash,
    confirmTargets: targetRepos.join(', ') || where,
    labelText,
    method: text(args.method) || 'squash',
    ref: text(args.ref) || 'main',
    run: Number(args.runId || 0),
    workflow: text(args.workflow),
    tag: text(args.tag) || text(args.tagName) || '',
    secret: text(args.secret),
    gist: text(args.gistId),
    // A Projects v2 item is addressed by `itemId`, not by `owner/name#number`, and
    // the board it sits on by `project` — 0003 §1.14's trap.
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

/** One sentence of a row; the replacement is a function so `$&` in a repo name is safe. */
export const fill = (template, facts) => template.replace(/\{(\w+)\}/g, (_match, key) => facts[key])

/** A row's answer: its templates, a named builder, or `null` — "never a card". */
export function intentOf(action, opts) {
  if (opts.intent) return opts.intent
  const says = opts.says
  if (!says) return () => null
  return (args, name) => {
    const facts = { ...values(args), action, name }
    return { reason: fill(says.reason, facts), displayReason: fill(says.display, facts) }
  }
}

/**
 * F1-4 (0010 §5): the undo capability of each row. `none` and `manual` rows
 * carry the backup advice the preview modal and README print, so an action whose
 * loss cannot be reversed never pretends to be undoable.
 */
export const UNDO_META = Object.freeze({
  'gh_pulls#merge': { undo: 'none', undoHint: 'GitHub 没有 unmerge；本插件没有移动/回退 base 分支的工具，需手工 revert 后走新的 PR。' },
  'gh_actions#rerun': { undo: 'none', undoHint: '已完成的运行无法取消；重跑前先确认 run 与分支。' },
  'gh_actions#dispatch': { undo: 'none', undoHint: 'workflow 已入队；本插件没有 cancel 工具，删除运行需到 GitHub 网页取消。' },
  'gh_issues#update:state=closed': { undo: 'partial', undoHint: '面板提案 5 分钟内可重新打开为 state=open（需新 nonce）；原 state_reason 不会恢复。' },
  'gh_batch:op=close': { undo: 'full', undoHint: '面板提案 5 分钟内可撤销：只重开结果里 ok:true 的目标。' },
  'gh_batch:op=rerun': { undo: 'none', undoHint: '批量重跑不可撤销；先核对 targets 列表。' },
  'gh_releases#create': { undo: 'none', undoHint: '本插件没有删除 Release 的工具；需到 GitHub 网页删除 Release（先确认无下载依赖）。' },
  'gh_releases#asset': { undo: 'none', undoHint: '本插件没有删除 Release 资产的工具；同名资产再次上传会覆盖，旧资产需到 GitHub 网页删除。' },
  'gh_repos#delete': { undo: 'none', undoHint: 'GitHub 没有恢复已删仓库的端点；删除前请先克隆/镜像仓库并备份 issues、releases 与 Actions 历史。' },
  'gh_repos#secret-delete': { undo: 'none', undoHint: 'GitHub 从不回传 secret 值；删除前请确认手上留有原值备份，只能到 GitHub 网页重新创建。' },
  'gh_repos#secret-set:overwrite=true': { undo: 'none', undoHint: '覆盖会销毁旧 secret 值且无法读回；覆盖前请先在安全位置备份旧值。' },
  'gh_issues#label-delete': { undo: 'none', undoHint: '重建只恢复标签本身，已打标签的 issue 关联会丢失；删除前记录结果里返回的受影响 issue 列表。' },
  'gh_issues#milestone-delete': { undo: 'none', undoHint: 'GitHub 会把它从所有 issue 摘除且编号不复用；删除前记录受影响 issue 列表。' },
  'gh_pulls#update-branch': { undo: 'none', undoHint: '产生合并提交；本插件没有把 head 分支 ref 指回旧 sha 的工具，需手工 reset + force-push。' },
  'gh_pulls#revert': { undo: 'none', undoHint: '产生新提交；再次 revert 是撤销的撤销，不会恢复原状，需手工处理 revert 分支/PR。' },
  'plugin_publish#publish': { undo: 'partial', undoHint: '文件可由再次 publish 修正（会删除远端过期文件）；已创建的 Release 与 topic 需手工清理。' },
  'plugin_publish#resume': { undo: 'partial', undoHint: '只补未完成批次；已推送文件可再次 publish 修正，Release 与 topic 需手工清理。' },
  'plugin_release#asset': { undo: 'none', undoHint: 'Release 资产没有删除工具；需到 GitHub 网页删除对应资产。' },
  'plugin_release#npm_publish': { undo: 'none', undoHint: 'npm 发布不可由本插件撤销（npm unpublish 仅 72 小时且需 npm 账号）；workflow 文件本身可用 gh_files#write 写回。' },
  'gh_discussions#close': { undo: 'none', undoHint: '本插件没有 reopen action；可到 GitHub 网页重新打开讨论，内容与答案不受影响。' },
  'gh_discussions#delete': { undo: 'none', undoHint: '无恢复端点，全部回复与作者/时间无法复原；删除前请导出讨论内容。' },
  'gh_gists#delete': { undo: 'none', undoHint: '无恢复端点；删除前请保存 gist 文件内容与版本历史，只能手工重建。' },
  'gh_projects#remove': { undo: 'partial', undoHint: '条目字段值随 item 消失；可用删除结果返回的 fieldValues 手工重新 add + 逐字段 set-field 恢复。' },
  // C rows: explicit where a concrete reversible path exists.
  'gh_repos#branch-delete': { undo: 'full', undoHint: '删除结果返回被删 ref 的 sha；可用 gh_repos#branch-create 的 from 传该 40 位 sha 重建。' },
  'gh_repos#tag-delete': { undo: 'full', undoHint: '删除结果返回被删 ref 的 sha；可用 gh_repos#tag-create 的 ref 传该 40 位 sha 重建。' },
  'gh_repos#variable-set': { undo: 'full', undoHint: '结果返回 previous，可用 gh_repos#variable-set 写回旧值。' },
  'gh_repos#variable-delete': { undo: 'full', undoHint: '结果返回 previous，可用 gh_repos#variable-set 写回被删值。' },
  'gh_repos#default-branch': { undo: 'full', undoHint: '结果返回 previous，可用 gh_repos#default-branch 切回旧默认分支。' },
  'gh_files#delete': { undo: 'manual', undoHint: '用读回的旧 sha + 旧文本通过 gh_files#write 写回。' },
  'gh_files#write': { undo: 'manual', undoHint: '读回旧 sha + 旧文本后通过 gh_files#write 写回；受保护分支需先走 PR。' },
  'gh_pulls#thread-resolve': { undo: 'full', undoHint: '再次 thread-resolve 传 resolve:false 可取消已解决状态。' },
})

export const UNDO_DEFAULT = Object.freeze({
  A: { undo: 'none', undoHint: '该动作无法在插件内撤销，请先备份并在 GitHub 网页手工补偿。' },
  C: { undo: 'manual', undoHint: 'C 级写：按 docs/decisions/0003 §2 撤销能力矩阵手工补偿。' },
  inherit: { undo: 'none', undoHint: '继承提案的级别，执行本身不可撤销。' },
})

export const PREVIEW_NOTE = 'preview 只读：没有向 GitHub 发请求，没有触发审批，没有写审计'

export function phraseOf(row, input) {
  return fill(row.confirmPhrase || '', { ...values(input), action: row.action, name: row.tool }).trim()
}

/**
 * F1-2: `preview: true` or the alias `dryRun: true`. `plugin_release#npm_publish`
 * already uses `dryRun` for the workflow's own `--dry-run` input, so for that one
 * action only `preview: true` means a local read-only preview.
 */
export function isPreviewCall(name, args) {
  const input = args && typeof args === 'object' ? args : {}
  if (input.preview === true) return true
  if (input.dryRun === true && !(text(name) === 'plugin_release' && text(input.action) === 'npm_publish')) return true
  return false
}
