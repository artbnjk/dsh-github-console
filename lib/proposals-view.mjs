/**
 * The read projection of one proposal (0004 §5 and §7.7).
 *
 * It moved out of `lib/proposals.mjs` when that file reached 695/700 — not because
 * it is a second responsibility (it is the same ledger's answer to "what may a
 * reader see"), but because a projection is the part most likely to grow: every
 * field the panel learns to show lands here, while the state machine stays eight
 * states and nine transitions.
 *
 * Two rules this file keeps, both from 0004:
 *
 * - **The ledger's secrets never leave.** `nonceHash` is not in the answer, and no
 *   nonce value is either; what the panel gets is the plaintext handed out by the
 *   panel-only path, which lives in lib/proposals.mjs.
 * - **The panel computes nothing itself (§7.7).** `undoable`, `undoBy` and the
 *   `unknown` flag are decided here, because they depend on events the panel cannot
 *   see: whether a `done` event exists, when it finished, and whether an authorized
 *   undo still has its plaintext in this process.
 *
 * Injected rather than imported: `now`, `undoRow`, `undoOf`, `finishedAtOf`,
 * `undoWindowMs` and `hasUndoNonce` all live in the ledger's closure, and importing
 * them back would make the two modules a cycle.
 */

export function createProposalViews({ now, undoRow, undoOf, finishedAtOf, undoWindowMs, hasUndoNonce }) {
  /** What a reader may see. `nonceHash` and any nonce never leave the ledger. */
  return {
    view(record) {
      const at = now()
      let state = record.state
      // 0004 §4.1: expiry is judged lazily and never written here — nobody looking
      // at a stale proposal should produce disk traffic or rewrite history.
      if (state === 'pending' && Date.parse(String(record.expiresAt || '')) <= at) state = 'expired'
      if (state === 'approved' && record.executeBy && Date.parse(String(record.executeBy)) <= at) state = 'expired'
      const undo = undoOf(record)
      const row = undoRow(record)
      const finishedAt = finishedAtOf(record)
      const undoState = String(undo.state || '')
      return {
        id: record.id,
        tool: record.tool,
        action: record.action,
        op: record.op,
        args: record.args,
        intent: record.intent,
        state,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        executeBy: record.executeBy,
        decidedBy: record.decidedBy,
        decisionReason: record.decisionReason,
        nonceFailures: record.nonceFailures,
        undoable: Boolean(row),
        undoBy: row && Number.isFinite(finishedAt) ? new Date(finishedAt + undoWindowMs).toISOString() : null,
        undo: {
          state: undoState,
          authorizedAt: undo.authorizedAt || null,
          authorizedBy: String(undo.authorizedBy || ''),
          finishedAt: undo.finishedAt || null,
          result: undo.result === undefined ? null : undo.result,
          error: undo.error || null,
          nonceFailures: Number(undo.nonceFailures || 0),
          // 0004 §7.6: `authorized` with no plaintext left in this process is either a
          // restart or a lost `undone` line — and in the second case the remote undo
          // already happened, so nothing may be re-sent.
          unknown: undoState === 'authorized' && !hasUndoNonce(record.id),
        },
      }
    },
  }
}
