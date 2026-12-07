/**
 * D-12: a destructive tool asks the host, and the host's answer is final.
 *
 * The host runs `ctx.waterfall(carrier, 'tools/pre-execute', exec, () => ({ kind:
 * 'allow' }))` and hands a returned `{ kind: 'ask' }` to the approval seam
 * (`dsh-tools/lib/pipeline.js:386-397`, `:618-639`). Only `allowed-once` reaches
 * the tool body; `rejected` / `cancelled` / `unavailable` become
 * `APPROVAL_REJECTED` / `APPROVAL_CANCELLED` / `APPROVAL_UNAVAILABLE` *before*
 * `execute` runs, so a refused destructive call sends no GitHub request at all.
 * This module therefore never invents an error code and never calls
 * `ctx.approval.request()` itself (that would ask twice, and the seam needs an
 * open turn while a tool call may be backgrounded).
 *
 * Three decisions are encoded here, and each one has a test:
 *
 * 1. **No approval service ⇒ do not answer `ask`.** The host's `serviceAsk()`
 *    denies an `ask` it cannot route (fail-closed), so returning `ask` in a
 *    composition without an ApprovalService would lock the feature off. The gate
 *    degrades instead: the tool keeps its own `confirm: true` requirement and the
 *    audit row carries `approval: 'unavailable'` (plan §4.12 item 4).
 * 2. **The marker records which channel decided.** `allowed-once` when the seam
 *    was present (execute only runs after a grant), `unavailable` when it was
 *    not, `panel-nonce` for a write the user clicked in the panel. The marker
 *    travels through `AsyncLocalStorage`, so two tool calls running in parallel
 *    cannot overwrite each other's row.
 * 3. **The gate judges the arguments, nothing else.** `readOnly`, the capability
 *    matrix and the audit append stay in `gh.call()` — the one write exit — and
 *    are deliberately *not* repeated here.
 *
 * `exec.arguments` is the host's frozen snapshot (`pipeline.js:327-332`); it is
 * read, never mutated.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * The destructive set. `gh_issue_update` is only destructive when it closes:
 * reopening an issue is not, and asking there would train the user to approve
 * without reading.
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

/** The approval channel of the write currently being executed, or ''. */
const channel = new AsyncLocalStorage()

export function approvalMarker() {
  const store = channel.getStore()
  return store && typeof store.approval === 'string' ? store.approval : ''
}

/** Run `execute` with `approval` recorded for every write it makes ('' opts out). */
export function usingApproval(approval, execute) {
  return approval ? channel.run({ approval }, execute) : execute()
}

/**
 * `via=panel` merged into the row's existing `detail` when the write was clicked
 * in the panel (plan §4.12 item 7 keeps the row shape; only `approval` is new).
 */
export function auditDetail(detail, approval) {
  const text = detail === undefined || detail === null ? '' : String(detail)
  if (approval !== 'panel-nonce') return text
  return text ? `${text}; via=panel` : 'via=panel'
}

const text = (value) => (value === undefined || value === null ? '' : String(value).trim())

/**
 * What a tool call would do, or `null` when it is not a destructive execution.
 * `confirm === true` is the "this is a real run, not a dry run" signal the
 * destructive tools already carry; `gh_issue_update` is judged by its state.
 *
 * @param {string} name the registered tool name
 * @param {object} args the call arguments (the host's frozen snapshot)
 * @returns {{reason: string, displayReason: string}|null}
 */
export function destructiveIntent(name, args) {
  if (!DESTRUCTIVE_TOOLS.includes(name)) return null
  const input = args && typeof args === 'object' ? args : {}
  const where = `${text(input.owner)}/${text(input.name)}`.replace(/^\/|\/$/g, '')
  const number = Number(input.number || 0)
  switch (name) {
    case 'gh_issue_update':
      if (input.state !== 'closed') return null
      return {
        reason: `close ${where || 'the issue'}${number ? `#${number}` : ''}`,
        displayReason: `关闭 issue ${where || ''}${number ? `#${number}` : ''}——关闭后需要重新打开才能继续讨论`,
      }
    case 'gh_batch': {
      if (input.confirm !== true) return null
      const count = Array.isArray(input.targets) ? input.targets.length : 0
      return {
        reason: `batch ${text(input.op) || 'action'} over ${count} target(s)`,
        displayReason: `批量${text(input.op) || '操作'}：${count} 个目标，逐个执行且都会写审计`,
      }
    }
    case 'gh_pull_merge':
      if (input.confirm !== true) return null
      return {
        reason: `merge pull request ${where}${number ? `#${number}` : ''} (${text(input.method) || 'squash'})`,
        displayReason: `合并 PR ${where}${number ? `#${number}` : ''}（${text(input.method) || 'squash'}）——远端不可撤销`,
      }
    case 'gh_actions_rerun':
      if (input.confirm !== true) return null
      return {
        reason: `re-run workflow run ${Number(input.runId || 0)} in ${where}`,
        displayReason: `重跑 CI：${where} run ${Number(input.runId || 0)}`,
      }
    case 'gh_workflow_dispatch':
      if (input.confirm !== true) return null
      return {
        reason: `dispatch workflow ${text(input.workflow)} on ${where}@${text(input.ref) || 'main'}`,
        displayReason: `触发 workflow ${text(input.workflow)}（${where}，ref ${text(input.ref) || 'main'}）`,
      }
    case 'plugin_publish':
    case 'plugin_npm_publish':
      if (input.confirm !== true) return null
      return {
        reason: `publish ${where || 'the plugin'}${text(input.version) ? ` v${text(input.version)}` : ''} (${name})`,
        displayReason: `发布 ${where || '插件'}${text(input.version) ? ` v${text(input.version)}` : ''}——会推送文件/创建 Release`,
      }
    case 'plugin_release_asset':
      if (input.confirm !== true) return null
      return {
        reason: `attach a release asset to ${where}${text(input.version) ? ` v${text(input.version)}` : ''}`,
        displayReason: `上传 Release 资产：${where}${text(input.version) ? ` v${text(input.version)}` : ''}`,
      }
    default:
      return null
  }
}

/**
 * The `tools/pre-execute` gate for this plugin.
 *
 * @param {object} ctx the host context (only `get` is used)
 */
export function createApprovalGate(ctx) {
  const seam = () => {
    try {
      const service = ctx && typeof ctx.get === 'function' ? ctx.get('approval') : null
      // A composition without the service answers `null` or `undefined`
      // (pipeline.js:619 treats `undefined` as absent), so both mean "no seam".
      return service && typeof service.request === 'function' ? service : null
    } catch {
      return null
    }
  }
  const available = () => Boolean(seam())

  /** The decision for one execution; `allow` means "defer to the host default". */
  function decide(exec) {
    const name = exec && typeof exec.name === 'string' ? exec.name : ''
    // The host names the frozen snapshot `arguments` (pipeline.js:327-332).
    const args = exec && exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
    const intent = destructiveIntent(name, args)
    if (!intent) return { kind: 'allow' }
    if (!available()) return { kind: 'allow' }
    return { kind: 'ask', reason: intent.reason, displayReason: intent.displayReason }
  }

  /**
   * The listener itself. A waterfall listener that does not own the decision has
   * to return `next()` (dsh-plugin-craft §practices), so `allow` is spelled that
   * way and the host's own default still applies.
   */
  function handler(exec, next) {
    const decision = decide(exec)
    if (decision.kind === 'allow' && typeof next === 'function') return next()
    return decision
  }

  /**
   * The marker the write audit rows should carry for this call. `''` for a call
   * that is not a destructive execution, so an ordinary label edit does not
   * claim an approval channel it never used.
   */
  function markerFor(name, args) {
    if (!destructiveIntent(name, args)) return ''
    return available() ? 'allowed-once' : 'unavailable'
  }

  return {
    handler,
    decide,
    available,
    markerFor,
    /** Run a tool body with its approval marker attached to every write. */
    run: (name, args, execute) => usingApproval(markerFor(name, args), execute),
    /** Reported by gh_status, so a degraded composition is visible. */
    status: () => ({
      available: available(),
      degraded: !available(),
      asksFor: DESTRUCTIVE_TOOLS.slice(),
      reason: available()
        ? ''
        : '当前宿主没有挂载审批服务：破坏性工具降级为「必须 confirm: true」，审计记 approval=unavailable',
    }),
  }
}
