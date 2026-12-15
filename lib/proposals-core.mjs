/**
 * Constants, pure helpers and the connection snapshot for the proposal ledger
 * (docs/decisions/0004). Moved verbatim out of lib/proposals.mjs in F3-1
 * (0.14.0); proposals.mjs re-exports every public name and imports the helpers.
 */
import crypto from 'node:crypto'
import path from 'node:path'
import os from 'node:os'

/** A pending proposal older than this is expired (0004 §1.4). */
export const PROPOSAL_TTL_MS = 30 * 60 * 1000

/** An approved proposal that is not executed within this window is expired. */
export const EXECUTE_WINDOW_MS = 15 * 60 * 1000

/** Consecutive nonce failures that void a proposal (0004 §4.4). */
export const MAX_NONCE_FAILURES = 5

/** Retention ceiling; terminal proposals are evicted first, pending ones never. */
export const MAX_PROPOSALS = 200

/** Same policy as the audit trail and the idempotency ledger: one `.1`, 2 MB. */
export const PROPOSAL_ROTATE_BYTES = 2 * 1024 * 1024

/** The record format version written on every event line. */
export const PROPOSAL_FORMAT_VERSION = 1

/** The undo window, measured from the `done` event's finishedAt (0004 §7.4). */
export const UNDO_WINDOW_MS = 5 * 60 * 1000

/** An authorized undo not carried out in this window is void (0004 §7.6). */
export const AUTHORIZE_WINDOW_MS = 60 * 1000

/**
 * The two proposals that can be undone. The SSOT is 0003 §2; this is its code
 * projection and the two must change together — `scripts/acceptance.mjs` asserts
 * every id here is an A-level row of JUDGEMENT_TABLE.
 */
export const UNDOABLE = Object.freeze([
  { id: 'gh_issues#update:state=closed', tool: 'gh_issues', action: 'update', op: '', undo: 'issue.reopen', when: (args) => String(args.state || '') === 'closed' },
  { id: 'gh_batch:op=close', tool: 'gh_batch', action: '', op: 'close', undo: 'batch.reopen', when: () => true },
])

/** The eight states (0004 §2.1). */
export const PROPOSAL_STATES = Object.freeze([
  'pending',
  'approved',
  'executing',
  'done',
  'failed',
  'rejected',
  'expired',
  'voided',
])

/**
 * The nine legal transitions (0004 §2.2), `[from, to]`; `''` is "no state yet",
 * i.e. creation. Anything not in this list is refused by `assertTransition()`.
 */
export const LEGAL_TRANSITIONS = Object.freeze([
  ['', 'pending'],
  ['pending', 'approved'],
  ['pending', 'rejected'],
  ['pending', 'expired'],
  ['pending', 'voided'],
  ['approved', 'executing'],
  ['approved', 'expired'],
  ['executing', 'done'],
  ['executing', 'failed'],
])

export function proposalsPath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'storages', 'dsh-github-console', 'proposals.ndjson')
}

/** An error the panel can map to a status code without guessing. */
export class ProposalError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'ProposalError'
    this.status = status
    this.code = code
  }
}

export const sha256 = (value) => crypto.createHash('sha256').update(String(value), 'utf8').digest('hex')

/** JSON round-trip: the ledger holds what a caller can read back unchanged. */
export function plain(value) {
  try {
    return JSON.parse(JSON.stringify(value === undefined ? null : value))
  } catch {
    return null
  }
}

/** Key-order stable JSON, so one intent always hashes to one idempotency key. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

/** The frozen argument snapshot: the call minus the fields that are not the action. */
export function freezeArgs(args) {
  const input = args && typeof args === 'object' ? args : {}
  const copy = {}
  for (const [key, value] of Object.entries(input)) {
    if (['confirm', 'confirmName', 'nonce', 'idempotencyKey', 'action', 'op'].includes(key)) continue
    copy[key] = value
  }
  return plain(copy) || {}
}

/**
 * The connection snapshot a proposal is bound to (0004 §4.2). An App connection
 * has no token, so the installation id is its fingerprint.
 */
export function connectionSnapshot(auth) {
  const value = auth && typeof auth === 'object' ? auth : {}
  const kind = typeof value.kind === 'string' ? value.kind : 'none'
  return {
    kind,
    fingerprint: kind === 'app' ? String(value.installationId || '') : String(value.fingerprint || ''),
    account: String(value.account || ''),
  }
}
