/**
 * V-01: the console's opinion of its own health.
 *
 * Four questions a user asks before trusting a panel to do work, answered from
 * data `gh.status()` already gathered — plus one file read (`audit.ndjson`),
 * because "how close is the trail to rotating" is a fact only the filesystem
 * has. Nothing here calls GitHub: a health bar that spends the quota it is
 * reporting on would be self-defeating.
 *
 *   quota — core rate-limit headroom (gh.mjs caches /rate_limit for 60 s)
 *   token — will the connection still be valid in ten minutes
 *   audit — how far audit.ndjson is from its 2 MB rotation (gh.mjs owns the size)
 *   host  — can this host mount the panel, its routes and every service we need
 *
 * Levels share one vocabulary — 'ok' | 'warn' | 'bad' | 'unknown' — and the
 * strip shows the worst of them, so a single red item cannot be averaged away by
 * three green ones. `unknown` is deliberately not `ok`: "I did not ask" and "I
 * asked and it is fine" are different promises to a user (the same rule as
 * `checked: false` in lib/git-status.mjs).
 *
 * Item text is not built here. The numbers travel; the client renders them
 * through `t()`, because scripts/check-i18n.mjs reads client.js and a Chinese
 * sentence assembled on the server would be invisible to that gate.
 */
import fs from 'node:fs/promises'
import { AUDIT_ROTATE_BYTES, auditPath } from './gh.mjs'

/** An App installation token lives one hour; warn before the last ten minutes. */
export const TOKEN_WARN_MS = 10 * 60 * 1000
/** Below a tenth of the window left, a panel user is about to hit the wall. */
export const QUOTA_WARN_RATIO = 0.1
/** Above three quarters of the rotation size, the next write may rotate. */
export const AUDIT_WARN_RATIO = 0.75
export const LEVEL_ORDER = Object.freeze(['bad', 'warn', 'unknown', 'ok'])

/** Sizes of the live trail and its one rotated sibling; 0 when absent. */
export async function auditBytes(file = auditPath()) {
  const [current, rotated] = await Promise.all(
    [file, `${file}.1`].map(async (target) => {
      try {
        return (await fs.stat(target)).size
      } catch {
        return 0
      }
    }),
  )
  return { current, rotated, total: current + rotated }
}

/** Warnings are ranked, not counted: one `bad` beats any number of `ok`. */
export function worstLevel(items = []) {
  const seen = new Set(items.map((item) => (item && item.level) || 'unknown'))
  for (const level of LEVEL_ORDER) if (seen.has(level)) return level
  return 'ok'
}

function quotaItem(status) {
  const core = status && status.limits ? status.limits.core : null
  const limit = core ? Number(core.limit) : NaN
  const remaining = core ? Number(core.remaining) : NaN
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(remaining)) {
    // No App, no token, or /rate_limit refused: unasked, not healthy.
    return { key: 'quota', level: 'unknown' }
  }
  const ratio = remaining / limit
  const level = remaining <= 0 ? 'bad' : ratio < QUOTA_WARN_RATIO ? 'warn' : 'ok'
  return { key: 'quota', level, remaining, limit, ratio, resetAt: core.resetAt || null }
}

/** The configured slot of one auth kind, from `status.connections`. */
function connectionOf(connections, kind) {
  for (const [key, value] of Object.entries(connections || {})) {
    if (!value || !value.configured) continue
    if (key === kind || key.startsWith(`${kind}-`)) return { key, summary: value }
  }
  return null
}

function tokenItem(status, now) {
  const kind = (status && status.auth && status.auth.kind) || 'none'
  if (kind === 'none') return { key: 'token', level: 'bad', kind, reason: 'no-connection' }
  if (kind === 'app') {
    const token = status.installationToken
    if (!token || !token.expiresAt) return { key: 'token', level: 'unknown', kind }
    const leftMs = Date.parse(token.expiresAt) - now
    if (token.valid === false) return { key: 'token', level: 'bad', kind, expiresAt: token.expiresAt, leftMs }
    return {
      key: 'token',
      level: leftMs < TOKEN_WARN_MS ? 'warn' : 'ok',
      kind,
      expiresAt: token.expiresAt,
      leftMs,
    }
  }
  const found = connectionOf(status && status.connections, kind)
  if (!found) return { key: 'token', level: 'bad', kind, reason: 'no-connection' }
  const summary = found.summary
  // An expired token that can refresh is a warning; one that cannot is dead.
  if (summary.expired) {
    return { key: 'token', level: summary.refreshable ? 'warn' : 'bad', kind, slot: found.key, expiresAt: summary.expiresAt || null, leftMs: 0, reason: summary.reason || 'expired' }
  }
  const leftMs = summary.expiresAt ? Date.parse(summary.expiresAt) - now : null
  return {
    key: 'token',
    level: leftMs !== null && leftMs < TOKEN_WARN_MS ? 'warn' : 'ok',
    kind,
    slot: found.key,
    expiresAt: summary.expiresAt || null,
    leftMs,
  }
}

function auditItem(audit) {
  if (!audit || !Number.isFinite(audit.total)) return { key: 'audit', level: 'unknown' }
  const ratio = audit.total / AUDIT_ROTATE_BYTES
  return {
    key: 'audit',
    // Over the limit is not a failure: the next append rotates. It is a warning
    // because the append carries that cost, and one the user may want to know.
    level: ratio > AUDIT_WARN_RATIO ? 'warn' : 'ok',
    bytes: audit.total,
    limit: AUDIT_ROTATE_BYTES,
    ratio,
  }
}

function hostItem(compat, bridge) {
  if (!compat || !compat.version) return { key: 'host', level: 'unknown' }
  const missing = Array.isArray(compat.missing) ? compat.missing.length : 0
  const degraded = Array.isArray(compat.degraded) ? compat.degraded.length : 0
  const webAttached = bridge ? bridge.webAttached !== false : true
  const level = compat.supported === false ? 'bad' : missing || degraded || !webAttached ? 'warn' : 'ok'
  return {
    key: 'host',
    level,
    version: compat.version,
    missing,
    degraded,
    webAttached,
    admission: (bridge && bridge.admission) || '',
  }
}

/**
 * The whole answer. `audit` is injectable so the tests do not need a home dir;
 * when it is omitted the real trail is measured once, and a failed stat is
 * reported as `unknown` rather than as a healthy zero.
 */
export async function healthOf({ status, compat, bridge, audit, now } = {}) {
  const measured = audit === undefined ? await auditBytes().catch(() => null) : audit
  // `now` exists for the tests only: a token that expires in nine minutes is a
  // warning today and a bad token tomorrow, and a test pinned to wall-clock time
  // is the sort that starts failing on its own birthday.
  const clock = now === undefined ? Date.now() : now
  const items = [quotaItem(status), tokenItem(status, clock), auditItem(measured), hostItem(compat, bridge)]
  return { level: worstLevel(items), items }
}

/**
 * The status route's whole answer, in one place: `gh.status()` plus the three
 * things the panel needs beside it (0007's binding, the host verdict, the bridge
 * route admission) and the health strip derived from all of them. It lives here rather than
 * in lib/panel-routes.mjs because that file is a dispatch table at 634/640 — an
 * arm may call a builder, it may not become one.
 */
export async function statusWithHealth({ gh, workspace, compat, bridge }) {
  const status = await gh.status()
  const hostVerdict = typeof compat === 'function' ? compat() : compat
  const bridgeInfo = typeof bridge === 'function' ? bridge() : bridge
  const health = await healthOf({ status, compat: hostVerdict, bridge: bridgeInfo })
  return {
    ...status,
    workspace: await workspace.read(),
    compat: hostVerdict,
    bridge: bridgeInfo,
    health,
  }
}
