/**
 * The local audit trail: path, 2 MB rotation, append, read and summary.
 * Moved verbatim out of lib/gh.mjs in F3-1 (0.14.0) so gh.mjs stays under its
 * 1680-line ceiling; lib/gh.mjs re-exports every name below unchanged.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

/** Append-only record of write actions taken through this plugin. */
export function auditPath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'storages', 'dsh-github-console', 'audit.ndjson')
}

export const AUDIT_ROTATE_BYTES = 2 * 1024 * 1024

export async function rotateAuditIfNeeded(target) {
  const stat = await fs.stat(target).catch(() => null)
  if (!stat || stat.size < AUDIT_ROTATE_BYTES) return
  // Keep exactly one previous file: the trail runs for years, the disk does not.
  await fs.rename(target, `${target}.1`).catch(async () => {
    await fs.rm(`${target}.1`, { force: true }).catch(() => {})
    await fs.rename(target, `${target}.1`).catch(() => {})
  })
}

export async function appendAudit(entry) {
  try {
    const target = auditPath()
    await fs.mkdir(path.dirname(target), { recursive: true })
    await rotateAuditIfNeeded(target)
    await fs.appendFile(target, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, 'utf8')
  } catch {
    /* auditing never breaks an action */
  }
}

export async function readAudit(options = {}) {
  const limit = typeof options === 'number' ? options : options.limit || 50
  const { ok, action, since, proposal } = typeof options === 'object' && options ? options : {}
  try {
    const text = await fs.readFile(auditPath(), 'utf8')
    const lines = text.trim().split('\n').filter(Boolean)
    const entries = []
    for (const line of lines) {
      let entry = null
      try {
        entry = JSON.parse(line)
      } catch {
        entry = { raw: line }
      }
      if (typeof ok === 'boolean' && entry.ok !== ok) continue
      if (action && !String(entry.action || '').toLowerCase().includes(String(action).toLowerCase())) continue
      if (since && String(entry.at || '') < String(since)) continue
      // 0004 §5.3: `action` only carries `proposal.created`-style text, never the
      // id, so "show me everything this proposal did" needs its own filter.
      if (proposal && entry.proposal !== proposal) continue
      entries.push(entry)
    }
    return entries.slice(-Math.max(1, Math.min(500, limit)))
  } catch {
    return []
  }
}

/** Summary counts for the audit page: total, refused writes, and by method. */
export async function auditSummary() {
  const entries = await readAudit({ limit: 500 })
  const byMethod = {}
  let refused = 0
  for (const entry of entries) {
    const method = String(entry.action || '').split(' ')[0] || 'other'
    byMethod[method] = (byMethod[method] || 0) + 1
    if (entry.ok === false) refused += 1
  }
  return { path: auditPath(), returned: entries.length, refused, byMethod }
}
