/**
 * F1 (0010) lookup/query functions over the destructive judgement table.
 * The table itself stays in lib/destructive.mjs; this module receives it through
 * `createDestructiveQueries(TABLE)` so the dependency graph stays acyclic
 * (destructive.mjs → destructive-query.mjs → destructive-fields.mjs).
 */
import { PREVIEW_NOTE, fill, phraseOf, text, values } from './destructive-fields.mjs'

/**
 * Which spelling a call is written in: `'target'`, `'legacy'`, or `''`.
 * The 41→18 rename reuses five names for tools that exist today with no `action`
 * dimension; a call without `action` is today's tool.
 */
function era(row, name, args) {
  const action = text(args.action)
  if (name !== row.tool) return row.legacy.includes(name) ? 'legacy' : ''
  if (!row.action) return 'target'
  if (action === row.action) return 'target'
  return !action && row.legacy.includes(row.tool) ? 'legacy' : ''
}

function matches(row, name, args, ignoreConfirm = false) {
  if (!era(row, name, args)) return false
  if (row.cond && !row.cond.values.includes(text(args[row.cond.key]))) return false
  if (row.when && !row.when(args)) return false
  // `confirm: true` is the "real run, not a dry run" signal the destructive
  // tools already carry; a dry run is not a destructive execution.
  if (!ignoreConfirm && row.confirm && args.confirm !== true) return false
  return true
}

export function createDestructiveQueries(TABLE) {
  function locate(name, args, ignoreConfirm = false) {
    const tool = text(name)
    const input = args && typeof args === 'object' ? args : {}
    if (!tool) return null
    for (const row of TABLE) if (matches(row, tool, input, ignoreConfirm)) return row
    return null
  }

  /** The row a call lands on, or `null` when it is exempt. */
  function rowFor(name, args) {
    return locate(name, args, false)
  }

  /** The level of a call: `'A' | 'C' | 'inherit'`, or `''` when it is exempt. */
  function levelOf(name, args) {
    const row = rowFor(name, args)
    return row ? row.level : ''
  }

  /**
   * What a tool call would do, or `null` when it is not a destructive execution.
   * F1 adds the confirmation phrase to the display text so the approval card
   * names the object the caller must type.
   */
  function intentFor(name, args) {
    const row = rowFor(name, args)
    if (!row || row.level !== 'A') return null
    const input = args && typeof args === 'object' ? args : {}
    const base = row.intent(input, text(name))
    if (!base) return null
    const confirmName = phraseOf(row, input)
    return {
      ...base,
      confirmName,
      displayReason: confirmName ? `${base.displayReason}（确认名：${confirmName}）` : base.displayReason,
    }
  }

  /**
   * F1-2: the confirmation phrase a destructive call must carry in `confirmName`.
   * Works with or without `confirm: true` so the tool entry can reject a missing
   * or mismatched name before anything is sent; returns `null` for exempt calls.
   */
  function confirmRequirementFor(name, args) {
    const input = args && typeof args === 'object' ? args : {}
    const row = locate(name, input, true)
    if (!row) return null
    const phrase = phraseOf(row, input)
    if (!phrase) return null
    return { tool: row.tool, action: row.action, level: row.level, confirmPhrase: row.confirmPhrase, phrase, id: row.id }
  }

  /** The expected `confirmName` string, or `''` when the call needs none. */
  function confirmNameFor(name, args) {
    const requirement = confirmRequirementFor(name, args)
    return requirement ? requirement.phrase : ''
  }

  /**
   * F1-2: the complete answer to a read-only preview request. Pure: no network,
   * no audit, no approval. `wouldSend` is always false because preview never
   * executes the tool body.
   */
  function previewForCall(name, args) {
    const input = args && typeof args === 'object' ? args : {}
    const tool = text(name)
    const action = text(input.action) || text(input.op) || ''
    const row = locate(tool, input, true)
    if (!row) {
      return {
        dryRun: true,
        preview: true,
        tool,
        action,
        destructive: false,
        level: '',
        target: '',
        impact: '未在破坏性判定表中登记（读或免审动作）；preview 不会执行调用',
        undo: { capability: 'none', hint: '' },
        confirm: { required: false, nameRequired: false, confirmName: '' },
        wouldSend: false,
        audited: false,
        approvalAsked: false,
        notes: PREVIEW_NOTE,
      }
    }
    const facts = { ...values(input), action: row.action, name: row.tool }
    const phrase = phraseOf(row, input)
    let impact = ''
    if (row.intent && row.level === 'A') {
      try {
        const built = row.intent(input, tool)
        impact = built && built.displayReason ? built.displayReason : ''
      } catch {
        impact = ''
      }
    }
    if (!impact) impact = fill(String(row.preview || ''), facts)
    const target = tool === 'gh_gists' ? text(input.gistId) : facts.where || phrase
    return {
      dryRun: true,
      preview: true,
      tool,
      action,
      destructive: row.level === 'A' || row.level === 'C',
      level: row.level,
      target,
      impact,
      undo: { capability: row.undo, hint: row.undoHint },
      confirm: {
        required: row.level === 'A' || row.level === 'C',
        nameRequired: row.level === 'A',
        confirmName: phrase,
      },
      wouldSend: false,
      audited: false,
      approvalAsked: false,
      notes: PREVIEW_NOTE,
    }
  }

  return { rowFor, levelOf, intentFor, confirmRequirementFor, confirmNameFor, previewForCall }
}
