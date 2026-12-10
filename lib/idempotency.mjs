/**
 * D-13: the client-side memo GitHub does not offer, and the write throttle.
 *
 * **Honest boundary.** GitHub has no server-side idempotency key for issues,
 * comments or workflow dispatches, so nothing here can be more than best effort.
 * The ledger (`$DSH_HOME/storages/dsh-github-console/idempotency.ndjson`) is the
 * primary judge: it survives a plugin reload, a session restart and a host
 * restart on this machine. The title search in front of an issue create is a
 * *secondary* hint only — GitHub's search index lags behind writes by seconds to
 * minutes, so a miss proves nothing and a hit is reported as `foundBy: 'search'`
 * rather than being treated as a receipt. Cross-machine and cross-session dedupe
 * is explicitly not promised.
 *
 * **Write throttle.** A token bucket of 5 tokens refilling one per second, applied
 * to `POST/PATCH/PUT/DELETE` and never to `GET/HEAD`: reads are most of this
 * plugin's traffic and a panel that waited a second per read would be unusable.
 * The bucket is consulted in `createTransport().request()`, the one exit every
 * GitHub request goes through, so a `gitWrite()` retry is throttled as well. A
 * publish job and `gh_batch` additionally serialise with a one-second pause; that
 * is orchestration, not throttling, and the two do not conflict.
 *
 * Both halves are pure (`node:` imports only), so the ledger TTL and the bucket
 * arithmetic are unit-testable without a host or a network.
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

/** A ledger line older than this is no longer a receipt (plan §4.13). */
export const IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Same policy as the audit trail: one previous file, 2 MB each. */
export const IDEMPOTENCY_ROTATE_BYTES = 2 * 1024 * 1024

/** Methods the throttle applies to; everything else is a read. */
export const WRITE_METHODS = Object.freeze(['POST', 'PATCH', 'PUT', 'DELETE'])

/**
 * The two write rates, and why they are two.
 *
 * GitHub's "at least one second between writes" advice is about requests that a
 * blind resend would *duplicate*: a second issue, a second comment, a second
 * merge attempt. Those are paced at 1/s (burst 5), because a person cannot click
 * five of them per second anyway, and because the approval gate plus the ledger
 * are the real defence.
 *
 * A Git Data write is content-addressed instead: `/git/blobs`, `/git/trees`,
 * `/git/commits` and the ref update are safe to resend, which is exactly why
 * `gitWrite()` (lib/publish.mjs) already retries them on 5xx. Pacing them at 1/s
 * buys nothing and costs the product's main feature its runtime — 250 blobs
 * would take four minutes per batch. They get their own fast bucket: burst 20,
 * 5/s (≈300/min, still far below GitHub's secondary-rate limits and still
 * strictly serial).
 */
export const WRITE_THROTTLE = Object.freeze({ capacity: 5, perSecond: 1 })

export const GIT_WRITE_THROTTLE = Object.freeze({ capacity: 20, perSecond: 5 })

/** The ceiling a configured rate is clamped to, in either bucket. */
export const MAX_WRITE_PER_SECOND = 20

/**
 * `method` + target → 'read' | 'git' | 'write'. The one classification the
 * transport uses; the target may be a pathname or a full URL (release assets go
 * to uploads.github.com), and the pattern matches either.
 */
export function writeKind(method, target) {
  const verb = String(method || 'GET').toUpperCase()
  if (!WRITE_METHODS.includes(verb)) return 'read'
  // Both spellings of the ref endpoint: `git/ref/heads/<branch>` (single) and
  // `git/refs` (the list).
  return /\/git\/(?:blobs|trees|commits|ref|refs)(?:\/|$)/.test(String(target || '')) ? 'git' : 'write'
}

export function idempotencyPath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'storages', 'dsh-github-console', 'idempotency.ndjson')
}

/**
 * A stable key from a namespace and its parts. Hashing keeps the ledger line
 * short and keeps a long issue title out of the file, while `namespace:` in
 * front keeps a hand-read entry recognisable.
 */
export function dedupeKey(namespace, parts = []) {
  const name = String(namespace || '').trim() || 'key'
  const material = [name, ...(Array.isArray(parts) ? parts : [parts]).map((part) => (part === undefined || part === null ? '' : String(part)))]
  const digest = crypto.createHash('sha256').update(material.join('\u0000'), 'utf8').digest('hex')
  return `${name}:${digest.slice(0, 32)}`
}

/**
 * The token bucket. `now` and `sleep` are parameters so the arithmetic can be
 * asserted without waiting; the transport uses the defaults.
 */
export function createWriteThrottle(options = {}) {
  const capacity = Number.isFinite(options.capacity) ? Math.max(1, options.capacity) : WRITE_THROTTLE.capacity
  const perSecond = Number.isFinite(options.perSecond)
    ? Math.min(MAX_WRITE_PER_SECOND, Math.max(1, options.perSecond))
    : WRITE_THROTTLE.perSecond
  const refillMs = Number.isFinite(options.refillMs) ? Math.max(1, options.refillMs) : 1000 / perSecond
  const now = typeof options.now === 'function' ? options.now : Date.now
  const sleep = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const state = { tokens: capacity, at: now(), waits: 0, waitedMs: 0 }

  /** Take one token, waiting for the refill when the burst is used up. */
  async function take() {
    for (;;) {
      const at = now()
      const elapsed = Math.max(0, at - state.at)
      state.tokens = Math.min(capacity, state.tokens + elapsed / refillMs)
      state.at = at
      if (state.tokens >= 1) {
        state.tokens -= 1
        return 0
      }
      const wait = Math.max(1, Math.ceil((1 - state.tokens) * refillMs))
      state.waits += 1
      state.waitedMs += wait
      await sleep(wait)
    }
  }

  return {
    capacity,
    perSecond,
    refillMs,
    take,
    state,
    snapshot: () => ({ tokens: state.tokens, at: state.at, waits: state.waits, waitedMs: state.waitedMs }),
  }
}

/**
 * The two buckets the transport consults, plus the classification that picks
 * one. The rate is configurable (`writeThrottlePerSecond`, `gitWritePerSecond`)
 * and clamped: a `0`, a negative or a non-number falls back to the default, and
 * anything above MAX_WRITE_PER_SECOND is capped, so a typo cannot remove the
 * pacing entirely.
 *
 * `now` and `sleep` are forwarded to both buckets so a test can drive the whole
 * pair on a fake clock: every wait is then an exact number of milliseconds that
 * does not depend on how busy the machine is.
 */
export function createWriteThrottles(options = {}) {
  const writePerSecond = Number.isFinite(options.writePerSecond) ? options.writePerSecond : WRITE_THROTTLE.perSecond
  const gitPerSecond = Number.isFinite(options.gitPerSecond) ? options.gitPerSecond : GIT_WRITE_THROTTLE.perSecond
  const clock = { now: options.now, sleep: options.sleep }
  const write = createWriteThrottle({ capacity: WRITE_THROTTLE.capacity, perSecond: writePerSecond, ...clock })
  const git = createWriteThrottle({ capacity: GIT_WRITE_THROTTLE.capacity, perSecond: gitPerSecond, ...clock })
  return {
    write,
    git,
    writePerSecond: write.perSecond,
    gitPerSecond: git.perSecond,
    /** Wait for the right bucket; a read returns at once. */
    take(method, pathname) {
      const kind = writeKind(method, pathname)
      if (kind === 'git') return git.take()
      if (kind === 'write') return write.take()
      return Promise.resolve(0)
    },
    snapshot: () => ({
      write: write.snapshot(),
      git: git.snapshot(),
      writePerSecond: write.perSecond,
      gitPerSecond: git.perSecond,
    }),
  }
}

/** JSON round-trip: a ledger line holds what a caller can read back unchanged. */
function plain(value) {
  try {
    return JSON.parse(JSON.stringify(value === undefined ? null : value))
  } catch {
    return null
  }
}

async function rotateIfNeeded(target, limit) {
  const stat = await fs.stat(target).catch(() => null)
  if (!stat || stat.size < limit) return false
  await fs.rename(target, `${target}.1`).catch(async () => {
    await fs.rm(`${target}.1`, { force: true }).catch(() => {})
    await fs.rename(target, `${target}.1`).catch(() => {})
  })
  return true
}

/**
 * The append-only ledger. Reading is tolerant: one torn line (a process killed
 * mid-append) costs that line, never the whole file.
 */
export function createLedger(options = {}) {
  const file = typeof options.path === 'string' && options.path ? options.path : idempotencyPath()
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : IDEMPOTENCY_TTL_MS
  const rotateBytes = Number.isFinite(options.rotateBytes) ? options.rotateBytes : IDEMPOTENCY_ROTATE_BYTES
  const now = typeof options.now === 'function' ? options.now : Date.now
  let cache = null

  async function load() {
    if (cache) return cache
    cache = new Map()
    const text = await fs.readFile(file, 'utf8').catch(() => '')
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        if (entry && typeof entry.key === 'string') cache.set(entry.key, entry)
      } catch {
        /* a torn line never invalidates the ledger */
      }
    }
    return cache
  }

  const fresh = (entry) => {
    const at = Date.parse(String((entry && entry.at) || ''))
    return Number.isFinite(at) && now() - at <= ttlMs
  }

  /** The receipt for `key`, or `null` when absent, expired or unreadable. */
  async function lookup(key) {
    const text = String(key || '').trim()
    if (!text) return null
    const entries = await load()
    const entry = entries.get(text)
    if (!entry) return null
    if (fresh(entry)) return entry
    entries.delete(text)
    return null
  }

  async function remember(key, entry = {}) {
    const text = String(key || '').trim()
    if (!text) return null
    const record = {
      key: text,
      at: new Date(now()).toISOString(),
      action: String(entry.action || ''),
      summary: String(entry.summary || '').slice(0, 200),
      result: plain(entry.result),
    }
    const entries = await load()
    entries.set(text, record)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await rotateIfNeeded(file, rotateBytes)
    await fs.appendFile(file, `${JSON.stringify(record)}\n`, 'utf8').catch(() => {})
    return record
  }

  /** Drop expired lines and rewrite the file. Returns how many were removed. */
  async function prune() {
    const entries = await load()
    const kept = []
    let removed = 0
    for (const entry of entries.values()) {
      if (fresh(entry)) kept.push(entry)
      else {
        entries.delete(entry.key)
        removed += 1
      }
    }
    await fs.mkdir(path.dirname(file), { recursive: true }).catch(() => {})
    const body = kept.map((entry) => `${JSON.stringify(entry)}\n`).join('')
    await fs.writeFile(`${file}.tmp`, body, 'utf8').catch(() => {})
    await fs.rename(`${file}.tmp`, file).catch(() => {})
    return removed
  }

  return { file, lookup, remember, prune, entries: load }
}

/**
 * Run `create` at most once per key.
 *
 * Order: ledger → title search (hint) → the write → record. A hit returns
 * `{ deduped: true, result }` with no request; a search hit returns the found
 * issue plus `foundBy: 'search'` so the caller can tell a receipt from a guess.
 */
export async function oncePerKey(ledger, spec, create) {
  const key = String((spec && spec.key) || '').trim()
  if (!key) return create()
  const hit = await ledger.lookup(key)
  if (hit) return { deduped: true, key, at: hit.at, result: hit.result === undefined ? null : hit.result }
  // Secondary hint only: the search index lags, so a failure here is ignored.
  const found = spec && typeof spec.probe === 'function' ? await spec.probe().catch(() => null) : null
  if (found) {
    await ledger.remember(key, { action: spec.action, summary: spec.summary, result: found })
    return { ...found, deduped: true, foundBy: 'search', key }
  }
  const result = await create()
  await ledger.remember(key, { action: spec.action, summary: spec.summary, result })
  return result
}

/**
 * `GET /search/issues?q=repo:{owner}/{name} in:title:"{title}"`, matched on an
 * exact title so a similarly worded issue is not mistaken for this one. Returns
 * `null` on any failure: the search is a hint, never a gate.
 */
export async function findByTitle(call, input = {}) {
  const owner = String(input.owner || '')
  const name = String(input.name || '')
  const title = String(input.title || '').trim()
  if (!owner || !name || !title) return null
  const query = `repo:${owner}/${name} in:title:"${title.replace(/"/g, '')}"`
  const found = await call(`/search/issues?q=${encodeURIComponent(query)}&per_page=10`)
  const items = found && Array.isArray(found.items) ? found.items : []
  const hit = items.find(
    (item) =>
      String(item.title || '').trim() === title &&
      Boolean(item.pull_request) === Boolean(input.pullRequest),
  )
  return hit ? { number: hit.number, title: hit.title, state: hit.state, htmlUrl: hit.html_url } : null
}

/** The ledger plus the two entry points the create-class tools use. */
export function createIdempotency(options = {}) {
  const ledger = createLedger(options)
  return {
    ledger,
    once: (spec, create) => oncePerKey(ledger, spec, create),
    prune: () => ledger.prune(),
  }
}

/**
 * The create-class tools' shared front door.
 *
 * The tool keeps its own write closure (so a `pullWrite` capability check and the
 * `audited()` wrapper stay where the tool owns them); this function only spells
 * the ledger spec once — the key, the action label, the summary — and adds the
 * title search for the two tools GitHub can be asked about by title. Keeping it
 * here is also what keeps lib/tools.mjs inside its line budget.
 *
 * @param {(pathname: string, options?: object) => Promise<any>} call `gh.call`
 * @param {{lookup: Function, remember: Function}} ledger
 */
export function createWriteOnce(call, ledger) {
  return function onceWrite(kind, args, create) {
    const input = args && typeof args === 'object' ? args : {}
    const where = `${input.owner || ''}/${input.name || ''}`
    const subject =
      kind === 'issue.comment' || kind === 'pull.comment' || kind === 'discussion.comment'
        ? input.body
        : kind === 'gist.create'
          ? input.description || ''
          : kind === 'workflow.dispatch'
            ? input.ref || 'main'
            : input.title
    const suffix = input.number ? `#${input.number}` : kind === 'workflow.dispatch' ? `:${input.workflow || ''}` : ''
    const spec = { key: input.idempotencyKey, action: `${kind} ${where}${suffix}`, summary: subject }
    if (spec.key && (kind === 'issue.create' || kind === 'pull.create')) {
      spec.probe = () => findByTitle(call, { ...input, pullRequest: kind === 'pull.create' })
    }
    return oncePerKey(ledger, spec, create)
  }
}
