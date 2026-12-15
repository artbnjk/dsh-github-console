/**
 * F2 (docs/decisions/0011): one-shot nonces for destructive panel writes.
 *
 * The service keeps sha256 hashes only, in memory, with a five-minute TTL, a
 * single successful consumption and a five-failure void limit. A nonce is bound
 * to method + route + normalized body hash + connection snapshot + bridge
 * identity; bridge-token authentication happens in lib/panel.mjs *before* this
 * module is ever called, so unauthenticated requests cannot burn failures.
 *
 * Auditor caveat: `approval: 'panel-nonce'` remains the channel marker written
 * by gh.call() inside usingApproval(); the real nonce evidence is the separate
 * panel.nonce-* audit rows written here.
 */
import crypto from 'node:crypto'

export const WRITE_NONCE_TTL_MS = 5 * 60 * 1000
export const MAX_WRITE_NONCE_FAILURES = 5

export const NONCE_REQUIRED_ROUTES = Object.freeze([
  '/github-console/api/repo/delete',
  '/github-console/api/repo/update',
  '/github-console/api/git/branch/delete',
  '/github-console/api/git/tag/delete',
  '/github-console/api/git/default-branch',
  '/github-console/api/pull/merge',
  '/github-console/api/issue/update',
  '/github-console/api/workflows/dispatch',
  '/github-console/api/publish/run',
  '/github-console/api/npm/dispatch',
  '/github-console/api/release/asset',
])

const PREFIX = '/github-console/api/'

export function normalizeRoute(value) {
  const route = String(value || '').trim()
  if (!route) return ''
  return route.startsWith('/') ? route : `${PREFIX}${route.replace(/^\/+/, '')}`
}

export function nonceRequiredFor(method, pathname, args = {}) {
  if (String(method || '').toUpperCase() !== 'POST') return false
  if (!NONCE_REQUIRED_ROUTES.includes(pathname)) return false
  if (pathname === `${PREFIX}issue/update` && String(args.state || '') !== 'closed') return false
  return true
}

export class PanelNonceError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'PanelNonceError'
    this.status = status
    this.code = code
  }
}

const sha256 = (value) => crypto.createHash('sha256').update(String(value), 'utf8').digest('hex')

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

/** Hash of the final payload; the nonce field itself never participates. */
export function bodyHashOf(body) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
  const copy = {}
  for (const [key, value] of Object.entries(input)) {
    if (key === 'nonce') continue
    copy[key] = value
  }
  return sha256(canonical(copy))
}

function connectionShape(auth) {
  const value = auth && typeof auth === 'object' ? auth : {}
  const kind = typeof value.kind === 'string' ? value.kind : 'none'
  return {
    kind,
    fingerprint: kind === 'app' ? String(value.installationId || '') : String(value.fingerprint || ''),
    account: String(value.account || ''),
  }
}

export function createPanelWriteNonces(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : WRITE_NONCE_TTL_MS
  const maxFailures = Number.isFinite(options.maxFailures) ? options.maxFailures : MAX_WRITE_NONCE_FAILURES
  const resolveConnection =
    typeof options.resolveConnection === 'function' ? options.resolveConnection : async () => connectionShape(null)
  const bridgeIdentity = typeof options.bridgeIdentity === 'function' ? options.bridgeIdentity : async () => ''
  const audit = typeof options.appendAudit === 'function' ? options.appendAudit : async () => {}

  /** sha256(nonce) → { bindingHash, expiresAt, failures, route } */
  const records = new Map()
  /** sha256(nonce) → expiresAt, kept only to report replay distinctly */
  const consumed = new Map()

  const log = (entry) => Promise.resolve(audit(entry)).catch(() => {})

  async function bindingFor(method, route, body) {
    let connection
    try {
      connection = connectionShape(await resolveConnection())
    } catch {
      connection = connectionShape(null)
    }
    const bridge = String((await bridgeIdentity().catch(() => '')) || '')
    const material = canonical({
      method: String(method || 'POST').toUpperCase(),
      route,
      bodyHash: bodyHashOf(body),
      connection,
      bridgeHash: sha256(`bridge:${bridge}`),
    })
    return sha256(material)
  }

  async function issue(input = {}) {
    const method = String(input.method || 'POST').toUpperCase()
    const route = normalizeRoute(input.route)
    if (!NONCE_REQUIRED_ROUTES.includes(route) || !nonceRequiredFor(method, route, input.body || {})) {
      await log({ action: 'panel.nonce-reject', ok: false, account: '', detail: `route=${method} ${route || '(empty)'} reason=route-not-allowed` })
      throw new PanelNonceError(400, 'NONCE_ROUTE_NOT_ALLOWED', '该路由不在需要一次性 nonce 的破坏性写白名单内')
    }
    const bindingHash = await bindingFor(method, route, input.body || {})
    const nonce = crypto.randomBytes(16).toString('hex')
    const expiresAt = now() + ttlMs
    records.set(sha256(nonce), { bindingHash, expiresAt, failures: 0, route })
    await log({ action: 'panel.nonce-issued', ok: true, account: '', detail: `route=${method} ${route}` })
    return { nonce, method, route, expiresAt: new Date(expiresAt).toISOString(), ttlMs }
  }

  function voidReached(hash, entry, reason) {
    if (entry.failures >= maxFailures) {
      records.delete(hash)
      return `${reason} failures=${entry.failures} voided=true`
    }
    return `${reason} failures=${entry.failures}`
  }

  function bumpRecords(bindingHash, hashToBump, reason) {
    const notes = []
    if (hashToBump) {
      const entry = records.get(hashToBump)
      if (entry) {
        entry.failures += 1
        notes.push(voidReached(hashToBump, entry, reason))
      }
      return notes.join(';')
    }
    for (const [hash, entry] of [...records]) {
      if (entry.bindingHash !== bindingHash) continue
      entry.failures += 1
      notes.push(voidReached(hash, entry, reason))
    }
    return notes.join(';')
  }

  async function reject(status, code, message, method, route, detail) {
    await log({ action: 'panel.nonce-reject', ok: false, account: '', detail: `route=${method} ${route} ${detail}` })
    throw new PanelNonceError(status, code, message)
  }

  async function consume(input = {}) {
    const method = String(input.method || 'POST').toUpperCase()
    const route = normalizeRoute(input.route)
    const presented = typeof input.nonce === 'string' ? input.nonce.trim() : ''
    const bindingHash = await bindingFor(method, route, input.body || {})

    if (!presented) {
      const note = bumpRecords(bindingHash, '', 'missing')
      return reject(400, 'NONCE_REQUIRED', '此面板破坏性写需要一次性 nonce：请先确认并调用 POST /github-console/api/write-nonce', method, route, `reason=missing ${note}`)
    }
    const hash = sha256(presented)
    const record = records.get(hash)
    if (!record) {
      if (consumed.has(hash)) {
        if (now() >= consumed.get(hash)) consumed.delete(hash)
        await reject(400, 'NONCE_INVALID', 'nonce 已使用（重放被拒），请重新确认操作', method, route, 'reason=replay')
      }
      const note = bumpRecords(bindingHash, '', 'invalid')
      return reject(400, 'NONCE_INVALID', 'nonce 无效或与请求不匹配，请重新确认操作', method, route, `reason=invalid ${note}`)
    }
    if (now() >= record.expiresAt) {
      records.delete(hash)
      await reject(409, 'NONCE_EXPIRED', 'nonce 已过期，请重新确认操作', method, route, 'reason=expired')
    }
    if (record.bindingHash !== bindingHash) {
      record.failures += 1
      const note = voidReached(hash, record, 'binding-mismatch')
      return reject(400, 'NONCE_INVALID', 'nonce 与 method/route/payload/连接或桥身份不匹配，请重新确认操作', method, route, `reason=binding-mismatch ${note}`)
    }
    // Single use: delete the live record and remember the hash for replay reporting.
    records.delete(hash)
    consumed.set(hash, record.expiresAt)
    await log({ action: 'panel.nonce-consumed', ok: true, account: '', detail: `route=${method} ${route}` })
    return { ok: true, method, route }
  }

  return {
    issue,
    consume,
    ttlMs,
    maxFailures,
    pending: () => records.size,
    has: (nonce) => records.has(sha256(String(nonce || ''))),
  }
}
