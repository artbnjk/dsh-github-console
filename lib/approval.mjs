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
 * What counts as destructive is *not* decided here any more: it is a row of the
 * judgement table in lib/destructive.mjs (tool × action × condition), so the
 * `asksFor` list `gh_status` reports and the `ask` this gate answers come from
 * one source and cannot drift apart.
 *
 * `exec.arguments` is the host's frozen snapshot (`pipeline.js:327-332`); it is
 * read, never mutated.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { ASKS_FOR_FORMAT, DESTRUCTIVE_TOOLS, asksForEntries, confirmNameFor, intentFor, isPreviewCall } from './destructive.mjs'

// The judgement table lives in lib/destructive.mjs; the pre-table list is
// re-exported so every existing `import { DESTRUCTIVE_TOOLS } from './approval.mjs'`
// keeps working. It is no longer read for a decision.
export { DESTRUCTIVE_TOOLS }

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

/**
 * What a tool call would do, or `null` when it is not a destructive execution.
 *
 * The judgement is a table lookup (lib/destructive.mjs), not a name list: the
 * row is chosen by tool × action × condition, and the same function feeds the
 * proposal ledger, so an approval card and a queued proposal can never describe
 * one action two ways.
 *
 * @param {string} name the registered tool name
 * @param {object} args the call arguments (the host's frozen snapshot)
 * @returns {{reason: string, displayReason: string}|null}
 */
export function destructiveIntent(name, args) {
  return intentFor(name, args)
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
    // F1 (0010 §2): a preview is read-only and never opens an approval card.
    if (isPreviewCall(name, args)) return { kind: 'allow' }
    const intent = destructiveIntent(name, args)
    if (!intent) return { kind: 'allow' }
    if (!available()) return { kind: 'allow' }
    // F1 (0010 §3): do not ask the host until the caller supplied the expected
    // confirmName; the tool entry rejects a missing/mismatched name before any
    // request leaves. `confirm: true` alone no longer opens a card for A rows.
    const requiredName = confirmNameFor(name, args)
    const supplied = typeof args.confirmName === 'string' ? args.confirmName.trim() : ''
    if (requiredName && supplied !== requiredName) return { kind: 'allow' }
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
    if (isPreviewCall(name, args)) return ''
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
    status: (registered) => ({
      available: available(),
      degraded: !available(),
      // Generated from the judgement table, never hand-written, and filtered
      // against what this bundle really registers: the agent must never be handed
      // a tool name it cannot call. `asksForFormat` is what makes the entries
      // parseable — a bare list of names was not.
      asksFor: asksForEntries(registered),
      asksForFormat: ASKS_FOR_FORMAT,
      reason: available()
        ? ''
        : '当前宿主没有挂载审批服务：破坏性工具降级为「必须 confirm: true + confirmName」，审计记 approval=unavailable',
    }),
  }
}
