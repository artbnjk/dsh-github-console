/**
 * The proposal ledger (docs/decisions/0004).
 *
 * **What it is.** A locally persisted queue of destructive actions waiting for a
 * human. An A-level action (lib/destructive.mjs) can be proposed instead of sent;
 * only after a person approves it does `execute()` run it.
 *
 * **Two files, two failure policies.** This is *not* the audit trail
 * (`audit.ndjson`): the audit records what already happened and its append is
 * best-effort on purpose (`lib/gh.mjs`), while this ledger *is* the permission to
 * act, so a failed append must block. Losing an audit line loses a record; losing
 * a ledger line loses a permission.
 *
 * **Why not `createLedger()`.** `lib/idempotency.mjs` hard-codes its record
 * shape, swallows an append failure and reads the file once forever. This ledger
 * needs a state machine, a checked append and "the disk is the authority"
 * rollback semantics, so it is written separately. `dedupeKey()` is reused.
 *
 * **Honest boundary.** Cross-machine and cross-process exclusion is not promised,
 * exactly as `lib/idempotency.mjs` says for its own ledger: two processes can
 * each append a proposal for the same intent.
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import { createProposalViews } from './proposals-view.mjs'
import path from 'node:path'
import os from 'node:os'
import { usingApproval } from './approval.mjs'
import { dedupeKey } from './idempotency.mjs'
import { safeEqual } from './secure.mjs'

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

const sha256 = (value) => crypto.createHash('sha256').update(String(value), 'utf8').digest('hex')

/** JSON round-trip: the ledger holds what a caller can read back unchanged. */
function plain(value) {
  try {
    return JSON.parse(JSON.stringify(value === undefined ? null : value))
  } catch {
    return null
  }
}

/** Key-order stable JSON, so one intent always hashes to one idempotency key. */
function canonical(value) {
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
function freezeArgs(args) {
  const input = args && typeof args === 'object' ? args : {}
  const copy = {}
  for (const [key, value] of Object.entries(input)) {
    if (['confirm', 'nonce', 'idempotencyKey', 'action', 'op'].includes(key)) continue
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

const sameConnection = (left, right) =>
  Boolean(left) && Boolean(right) && left.kind === right.kind && left.fingerprint === right.fingerprint

/** Terminal states, oldest first, for eviction. */
const TERMINAL = new Set(['done', 'failed', 'rejected', 'expired', 'voided'])

export function createProposals(options = {}) {
  const file = typeof options.path === 'string' && options.path ? options.path : proposalsPath()
  const now = typeof options.now === 'function' ? options.now : Date.now
  const rotateBytes = Number.isFinite(options.rotateBytes) ? options.rotateBytes : PROPOSAL_ROTATE_BYTES
  const resolveConnection =
    typeof options.resolveConnection === 'function' ? options.resolveConnection : async () => connectionSnapshot(null)
  const audit = typeof options.appendAudit === 'function' ? options.appendAudit : async () => {}

  const records = new Map()
  const busy = new Set()
  // Plaintext nonces, in memory only, for the lifetime of this process. The
  // ledger stores sha256 and nothing else (0004 §6.3 step 2), so a restart cannot
  // recover them — a proposal created before the restart can be rejected but not
  // approved, which is the safe direction. This map exists because 0004 §6.3
  // step 3 requires `GET /api/proposals` to hand the plaintext back to the panel:
  // without it an agent-created proposal could never be approved, since the agent
  // side (`gh_approvals#list`) must strip the nonce.
  const plaintextNonces = new Map()
  // 0004 §7.5: a separate map, because commit() clears plaintextNonces the moment
  // a proposal leaves `pending` — an undo nonce put there would be deleted at once.
  const undoNonces = new Map()
  let loaded = false

  const undoOf = (record) => (record && record.undo && typeof record.undo === 'object' ? record.undo : {})
  const finishedAtOf = (record) => Date.parse(String(record.finishedAt || ''))
  const undoShape = (over) => ({ state: '', nonceHash: '', nonceFailures: 0, authorizedAt: null, authorizedBy: 'panel', finishedAt: null, result: null, error: null, ...over })
  const runUndo = typeof options.runUndo === 'function' ? options.runUndo : async () => { throw new Error('撤销执行入口未接入') }

  /** The UNDOABLE row for a record, or null. Never a state transition (0004 §7.3). */
  function undoRow(record) {
    if (!record || record.state !== 'done') return null
    const args = record.args && typeof record.args === 'object' ? record.args : {}
    const found = UNDOABLE.find(
      (row) => row.tool === record.tool && row.action === String(record.action || '') && row.op === String(record.op || '') && row.when(args),
    )
    return found || null
  }

  /**
   * Fold the event file into memory. A torn line costs that line and nothing else
   * — and if the torn line was a `created`, the proposal simply does not exist,
   * which is the safe direction: no record, no permission.
   */
  async function load() {
    if (loaded) return records
    loaded = true
    const text = await fs.readFile(file, 'utf8').catch(() => '')
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let event = null
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      if (!event || typeof event.id !== 'string' || !event.delta || typeof event.delta !== 'object') continue
      const current = records.get(event.id) || {}
      records.set(event.id, { ...current, ...event.delta, id: event.id })
    }
    return records
  }

  async function rotateIfNeeded() {
    const stat = await fs.stat(file).catch(() => null)
    if (!stat || stat.size < rotateBytes) return
    await fs.rename(file, `${file}.1`)
  }

  /**
   * One event line, and a refusal to continue when it cannot be written. This is
   * the one place the ledger differs from the audit trail: a lost line here is a
   * lost permission, so the caller must not mutate memory or send anything.
   */
  async function append(id, ev, delta) {
    const line = `${JSON.stringify({ at: new Date(now()).toISOString(), id, v: PROPOSAL_FORMAT_VERSION, ev, delta })}\n`
    try {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await rotateIfNeeded()
      await fs.appendFile(file, line, 'utf8')
    } catch (error) {
      throw new ProposalError(500, 'LEDGER_WRITE_FAILED', `提案账本写入失败，操作已中止：${error && error.message ? error.message : error}`)
    }
  }

  /** Append first, mutate second: the disk is the authority. */
  async function commit(id, ev, delta) {
    await append(id, ev, delta)
    const current = records.get(id) || { id }
    const next = { ...current, ...delta, id }
    records.set(id, next)
    // Single use: the moment a proposal leaves `pending`, the plaintext nonce is
    // dropped from memory too. `listForPanel` therefore can only ever hand back a
    // nonce for a proposal that is still waiting, so a replay has nothing to
    // present even if it reached the panel route.
    if (next.state !== 'pending') plaintextNonces.delete(id)
    // The undo nonce outlives `pending`, and dies the moment the undo leaves
    // `authorized` (0004 §7.5).
    if (undoOf(next).state && undoOf(next).state !== 'authorized') undoNonces.delete(id)
    return next
  }

  /** Keep the newest `MAX_PROPOSALS`; a terminal proposal is evicted before any pending one. */
  function evict() {
    if (records.size <= MAX_PROPOSALS) return
    const ordered = [...records.values()].sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
    for (const record of ordered) {
      if (records.size <= MAX_PROPOSALS) break
      if (!TERMINAL.has(record.state)) continue
      // 0004 §7.3: an open undo window, or an undo still authorized, must survive —
      // evicting it would delete the channel the user just clicked. Exceeding the
      // ceiling is the better failure, exactly as for pending proposals.
      const state = String(undoOf(record).state || '')
      if (undoRow(record) && (state === 'authorized' || (state === '' && now() < finishedAtOf(record) + UNDO_WINDOW_MS))) continue
      records.delete(record.id)
    }
  }

  /**
   * Queue one destructive action.
   *
   * The plaintext nonce is returned here and, while the proposal is still
   * pending, by `listForPanel` (the panel route only); the ledger stores its
   * sha256 and the agent-side `list` never shows it. A dedupe hit returns no
   * nonce: the existing proposal keeps the hash it was created with, and
   * re-issuing one would let a stale page approve a proposal the user is no
   * longer looking at.
   *
   * @param {{tool: string, action?: string, op?: string, args?: object, intent?: object}} spec
   * @returns {Promise<{deduped: boolean, id: string, state: string, nonce: string, expiresAt: string}>}
   */
  async function create(spec) {
    const input = spec && typeof spec === 'object' ? spec : {}
    const tool = String(input.tool || '').trim()
    if (!tool) throw new ProposalError(400, 'PROPOSAL_INVALID', '提案需要 tool')
    const action = String(input.action || '')
    const op = String(input.op || '')
    const args = freezeArgs(input.args)
    await load()

    const key = dedupeKey('proposal', [tool, action, canonical(args)])
    const hit = [...records.values()].find(
      (record) => record.idempotencyKey === key && (record.state === 'pending' || record.state === 'approved'),
    )
    if (hit) return { deduped: true, id: hit.id, state: hit.state, nonce: '', expiresAt: hit.expiresAt }

    const id = crypto.randomBytes(6).toString('hex')
    const nonce = crypto.randomBytes(16).toString('hex')
    const createdAt = new Date(now()).toISOString()
    const record = {
      id,
      idempotencyKey: key,
      tool,
      action,
      op,
      args,
      intent: plain(input.intent) || { reason: '', displayReason: '' },
      connection: await resolveConnection(),
      state: 'pending',
      createdAt,
      expiresAt: new Date(now() + PROPOSAL_TTL_MS).toISOString(),
      nonceHash: sha256(nonce),
      nonceFailures: 0,
      decidedAt: null,
      decidedBy: '',
      decisionReason: '',
      executeBy: null,
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
    }
    await commit(id, 'created', record)
    plaintextNonces.set(id, nonce)
    evict()
    await audit({
      action: 'proposal.created',
      detail: `${tool}#${action}${op ? `:op=${op}` : ''}`,
      proposal: id,
      ok: true,
    })
    return { deduped: false, id, state: 'pending', nonce, expiresAt: record.expiresAt }
  }

  // 0004 §7.7: the read projection lives in lib/proposals-view.mjs now — it is the
  // part that grows (one field per thing the panel learns to show), while the state
  // machine stays eight states and nine transitions.
  const { view } = createProposalViews({
    now,
    undoRow,
    undoOf,
    finishedAtOf,
    undoWindowMs: UNDO_WINDOW_MS,
    hasUndoNonce: (id) => undoNonces.has(id),
  })

  /** The agent-facing and panel-facing list: newest first, nonce stripped. */
  async function list(query = {}) {
    await load()
    const limit = Math.min(200, Math.max(1, Number(query && query.limit) || 50))
    const items = [...records.values()]
      .map(view)
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
      .slice(0, limit)
    return { path: file, returned: items.length, items }
  }

  /**
   * The panel's own read (`GET /api/proposals`), which 0004 §6.3 step 3 requires
   * to carry the plaintext nonce so a human can approve what an agent queued.
   *
   * This is deliberately **not** the same function `gh_approvals#list` calls: the
   * agent side must never see a nonce (it would let the agent approve its own
   * proposal), while the panel route sits behind the `/api/*` credential check —
   * a bearer header or the HttpOnly bridge cookie, both compared in constant
   * time, and a request carrying neither still answers 401 — behind host route
   * auth (WebServer). Only proposals still holding a live nonce get one;
   * a consumed or voided proposal returns an empty string.
   */
  async function listForPanel(query = {}) {
    const result = await list(query)
    return {
      ...result,
      items: result.items.map((item) => ({
        ...item,
        nonce: item.state === 'pending' ? plaintextNonces.get(item.id) || '' : '',
        // 0004 §7.5: the undo nonce is panel-only for the same reason the approval
        // one is — an agent holding it could undo a decision a person made.
        undo: { ...item.undo, nonce: undoNonces.get(item.id) || '' },
      })),
    }
  }

  /**
   * The one place an illegal transition is refused. Nothing is written, nothing
   * is sent: the caller gets an error and the ledger still says what it said.
   */
  function assertTransition(record, to) {
    if (!record) throw new ProposalError(404, 'PROPOSAL_NOT_FOUND', '没有这个提案')
    const from = record.state
    if (TERMINAL.has(from)) {
      throw new ProposalError(409, 'PROPOSAL_TERMINAL', `提案已处于终态 ${from}，不能再转移`)
    }
    // The security boundary of this module: an agent may not execute a proposal
    // it created. `pending → executing` is the only way to skip a human, and it
    // is refused here rather than anywhere else.
    if (from === 'pending' && to === 'executing') {
      throw new ProposalError(403, 'PROPOSAL_NOT_APPROVED', '提案尚未批准：Agent 不能自批')
    }
    if (from === 'executing' && to === 'executing') {
      throw new ProposalError(409, 'PROPOSAL_BUSY', '提案正在执行中')
    }
    // 0004 §2.3: a second approval is answered as a terminal state — `nonceHash`
    // is already '' so the nonce would fail anyway, and this saves one hash.
    if (from === to) throw new ProposalError(409, 'PROPOSAL_TERMINAL', `提案已经是 ${to}`)
    if (!LEGAL_TRANSITIONS.some(([source, target]) => source === from && target === to)) {
      throw new ProposalError(409, 'PROPOSAL_INVALID_TRANSITION', `非法转移：${from} → ${to}`)
    }
  }

  const expired = (record) => Date.parse(String(record.expiresAt || '')) <= now()

  /**
   * The undo gate, deliberately NOT assertTransition(): `done` is terminal and that
   * guard must not be opened for this, so undo is judged here and is equally
   * fail-closed — anything uncertain refuses without touching the ledger.
   */
  function assertUndo(record, row) {
    if (!record) throw new ProposalError(404, 'PROPOSAL_NOT_FOUND', '没有这个提案')
    if (record.state !== 'done') throw new ProposalError(409, 'UNDO_NOT_DONE', '只有已经执行完成的提案才能撤销；执行前请用「拒绝」')
    if (!row) throw new ProposalError(409, 'UNDO_NOT_SUPPORTED', '这个动作远端不可逆，无法撤销')
    if (['undone', 'failed', 'blocked'].includes(String(undoOf(record).state || ''))) {
      throw new ProposalError(409, 'UNDO_TERMINAL', '撤销通道已关闭，不能二次撤销')
    }
    // 0004 §7.4: without the authoritative moment the remote action took effect
    // there is no way to prove the window is still open, so the channel closes.
    const finishedAt = finishedAtOf(record)
    if (!Number.isFinite(finishedAt)) throw new ProposalError(409, 'UNDO_WINDOW_UNKNOWN', '读不到这个提案的完成时刻，撤销通道关闭')
    return finishedAt
  }

  /**
   * Authorize (first call, no nonce), then compensate (second call, with nonce).
   * 0004 §7.6: segment ① blocks on a failed append and sends nothing, because the
   * ledger line *is* the permission; segment ③ is best-effort because the remote
   * write already happened and refusing to report it would be a lie.
   */
  async function undo(id, input = {}) {
    await load()
    const record = records.get(String(id || ''))
    const row = undoRow(record)
    const finishedAt = assertUndo(record, row)
    const at = now()
    const before = undoOf(record)
    const state = String(before.state || '')
    const block = async (code, message) => {
      await commit(record.id, 'undo-blocked', { undo: undoShape({ ...before, state: 'blocked', error: code, finishedAt: new Date(at).toISOString() }) })
      throw new ProposalError(409, code, message)
    }
    // The one dangerous case in this section: a lost `undone` line leaves the fold
    // at `authorized` while the remote undo already happened, so nothing may be
    // re-sent. Without a plaintext in this process we cannot tell that apart from a
    // restart, and both are "unknown" rather than "not done yet".
    if (state === 'authorized' && !undoNonces.has(record.id)) {
      throw new ProposalError(409, 'UNDO_RESULT_UNKNOWN', '撤销结果未知，需人工确认：不会自动重发')
    }
    if (state === 'authorized' && at >= Date.parse(String(before.authorizedAt || '')) + AUTHORIZE_WINDOW_MS) {
      await block('UNDO_EXPIRED', '撤销授权已过 60 秒，请重新点一次撤销')
    } else if (state !== 'authorized' && at >= finishedAt + UNDO_WINDOW_MS) {
      await block('UNDO_WINDOW_CLOSED', '撤销窗口已关闭：远端动作发生在 5 分钟前')
    }
    if (state === 'authorized') {
      const presented = typeof input.nonce === 'string' ? input.nonce : ''
      if (!safeEqual(sha256(presented), String(before.nonceHash || ''))) {
        const failures = Number(before.nonceFailures || 0) + 1
        await commit(record.id, 'undo-nonce-failed', { undo: undoShape({ ...before, nonceFailures: failures }) })
        // 0004 §7.5: unlike §4.4 this does NOT void the proposal — `done` is already
        // terminal, so only the undo channel closes.
        if (failures >= MAX_NONCE_FAILURES) await block('UNDO_NONCE_VOIDED', `撤销 nonce 连续失败 ${failures} 次，撤销通道已关闭`)
        throw new ProposalError(401, 'NONCE_MISMATCH', 'nonce mismatch')
      }
    }
    if (!sameConnection(record.connection, await resolveConnection())) {
      await block('CONNECTION_CHANGED', '连接已变更：不能用另一把钥匙撤销旧动作')
    }
    if (state !== 'authorized') {
      const nonce = crypto.randomBytes(16).toString('hex')
      const authorized = undoShape({ state: 'authorized', nonceHash: sha256(nonce), authorizedAt: new Date(at).toISOString() })
      await commit(record.id, 'undo-authorized', { undo: authorized })
      undoNonces.set(record.id, nonce)
      await audit({ action: 'proposal.undo-authorized', detail: row.id, proposal: record.id, ok: true })
      return { id: record.id, state: record.state, undo: authorized, nonce }
    }
    undoNonces.delete(record.id)
    let result = null
    let error = ''
    try {
      result = plain(await runUndo(record, row))
    } catch (failure) {
      error = failure && failure.message ? failure.message : String(failure)
    }
    const settled = undoShape({ ...before, state: error ? 'failed' : 'undone', nonceHash: '', finishedAt: new Date(now()).toISOString(), result, error: error || null })
    let warning = ''
    try {
      await append(record.id, error ? 'undo-failed' : 'undone', { undo: settled })
    } catch {
      warning = 'undo-result-not-persisted'
    }
    records.set(record.id, { ...records.get(record.id), undo: settled })
    await audit({ action: `proposal.${error ? 'undo-failed' : 'undone'}`, detail: error || row.id, proposal: record.id, ok: !error })
    // A failed undo is returned, not thrown: an exception would invite a retry that
    // compensates a second time.
    return { id: record.id, state: 'done', undo: settled, ...(warning ? { ledgerWarning: warning } : {}) }
  }

  async function recordExpiry(record) {
    await commit(record.id, 'expired', { state: 'expired', finishedAt: new Date(now()).toISOString() })
    await audit({ action: 'proposal.expired', detail: 'PROPOSAL_EXPIRED', proposal: record.id, ok: false })
    throw new ProposalError(410, 'PROPOSAL_EXPIRED', '提案已过期：请重新发起')
  }

  async function recordVoid(record, reason) {
    await commit(record.id, 'voided', { state: 'voided', error: reason, finishedAt: new Date(now()).toISOString() })
    await audit({ action: 'proposal.voided', detail: reason, proposal: record.id, ok: false })
  }

  /** `pending → approved`, with the nonce verified in constant time (0004 §6.3). */
  async function approve(id, input = {}) {
    await load()
    const record = records.get(String(id || ''))
    if (!record) throw new ProposalError(404, 'PROPOSAL_NOT_FOUND', '没有这个提案')
    assertTransition(record, 'approved')
    if (expired(record)) await recordExpiry(record)
    if (!record.nonceHash) throw new ProposalError(409, 'PROPOSAL_TERMINAL', '这个提案的 nonce 已被消费')

    const presented = typeof input.nonce === 'string' ? input.nonce : ''
    if (!safeEqual(sha256(presented), String(record.nonceHash))) {
      const failures = Number(record.nonceFailures || 0) + 1
      // The proposal stays pending and is not consumed: the first failure may
      // only mean the panel asked about the wrong id.
      await commit(record.id, 'nonce-failed', { nonceFailures: failures })
      if (failures >= MAX_NONCE_FAILURES) {
        await recordVoid(record, 'NONCE_VOIDED')
        throw new ProposalError(409, 'PROPOSAL_VOIDED', `nonce 连续失败 ${failures} 次，提案已作废`)
      }
      throw new ProposalError(401, 'NONCE_MISMATCH', 'nonce mismatch')
    }

    const current = await resolveConnection()
    if (!sameConnection(record.connection, current)) {
      await recordVoid(record, 'CONNECTION_CHANGED')
      throw new ProposalError(409, 'CONNECTION_CHANGED', '连接已变更：旧提案不能在新连接下执行')
    }

    const at = new Date(now()).toISOString()
    const decidedBy = String(input.decidedBy || 'panel')
    const decisionReason = String(input.reason || '').slice(0, 200)
    const next = await commit(record.id, 'approved', {
      state: 'approved',
      nonceHash: '',
      decidedAt: at,
      decidedBy,
      decisionReason,
      executeBy: new Date(now() + EXECUTE_WINDOW_MS).toISOString(),
    })
    await audit({ action: 'proposal.approved', detail: decidedBy, proposal: record.id, ok: true })
    return { id: record.id, state: next.state, executeBy: next.executeBy }
  }

  /** `pending → rejected`. Refusing is safe, so the agent may do it (0004 §3.3). */
  async function reject(id, input = {}) {
    await load()
    const record = records.get(String(id || ''))
    if (!record) throw new ProposalError(404, 'PROPOSAL_NOT_FOUND', '没有这个提案')
    assertTransition(record, 'rejected')
    if (expired(record)) await recordExpiry(record)
    const decidedBy = String(input.decidedBy || 'agent')
    const next = await commit(record.id, 'rejected', {
      state: 'rejected',
      decidedAt: new Date(now()).toISOString(),
      decidedBy,
      decisionReason: String(input.reason || '').slice(0, 200),
      finishedAt: new Date(now()).toISOString(),
    })
    await audit({ action: 'proposal.rejected', detail: decidedBy, proposal: record.id, ok: true })
    return { id: record.id, state: next.state }
  }

  /**
   * `approved → executing → done | failed`.
   *
   * A failed execution is **returned, not thrown**: `failed` is a normal terminal
   * state and the remote side may already have partially happened, so an
   * exception would invite a retry that creates a second proposal (0004 §3.2).
   * The `done` / `failed` event itself is best-effort for the same reason — the
   * remote action is already real, and refusing to report it would be a lie.
   */
  async function execute(id, run) {
    await load()
    const key = String(id || '')
    const record = records.get(key)
    assertTransition(record, 'executing')
    // The state check above cannot be the lock on its own: two calls that both
    // awaited `load()` resume in the same tick and would both see `approved`.
    // The flag is taken synchronously, before the first await of the transition.
    if (busy.has(key)) throw new ProposalError(409, 'PROPOSAL_BUSY', '提案正在执行中')
    busy.add(key)
    try {
      return await runTransition(record, run)
    } finally {
      busy.delete(key)
    }
  }

  async function runTransition(record, run) {
    if (record.executeBy && Date.parse(String(record.executeBy)) <= now()) await recordExpiry(record)
    const current = await resolveConnection()
    if (!sameConnection(record.connection, current)) {
      await recordVoid(record, 'CONNECTION_CHANGED')
      throw new ProposalError(409, 'CONNECTION_CHANGED', '连接已变更：旧提案不能在新连接下执行')
    }
    await commit(record.id, 'executing', { state: 'executing', startedAt: new Date(now()).toISOString() })

    const settle = async (ev, delta) => {
      const next = { ...records.get(record.id), ...delta, id: record.id }
      let warning = ''
      try {
        await append(record.id, ev, delta)
      } catch {
        // The remote action already happened; the ledger line is what is missing.
        warning = 'result-not-persisted'
      }
      records.set(record.id, next)
      await audit({ action: `proposal.${ev}`, detail: String(delta.error || ''), proposal: record.id, ok: ev === 'done' })
      return warning
    }

    try {
      const result = await usingApproval(`proposal:${record.id}`, () => run(record))
      const warning = await settle('done', { state: 'done', finishedAt: new Date(now()).toISOString(), result: plain(result) })
      return { id: record.id, state: 'done', result, ...(warning ? { ledgerWarning: warning } : {}) }
    } catch (error) {
      const message = error && error.message ? error.message : String(error)
      const warning = await settle('failed', { state: 'failed', finishedAt: new Date(now()).toISOString(), error: message })
      return { id: record.id, state: 'failed', error: message, ...(warning ? { ledgerWarning: warning } : {}) }
    }
  }

  return {
    file,
    load,
    create,
    list,
    listForPanel,
    approve,
    reject,
    undo,
    execute,
    record: (id) => records.get(String(id || '')) || null,
    sameConnection,
  }
}
