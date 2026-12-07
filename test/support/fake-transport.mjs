/**
 * Fake transport for the key-path tests (D-02).
 *
 * Two things this file must get right, or the tests are worse than no tests:
 *
 * 1. The reply shape. `createTransport()` in index.js resolves a request to
 *    `{ status, headers, text, buffer }` and nothing else (`rawRequest`,
 *    index.js:491-496). `call()` reads `.text`, the log download reads
 *    `.buffer`. A fake that answers `{ status, headers, body }` hands back
 *    `undefined` for `.text`, so every assertion about parsed JSON would run
 *    against a body the product never sees. `normalise()` is that contract.
 *
 * 2. The unscripted case. A request nobody scripted throws instead of returning
 *    an empty 200; a test that "passes" because the fake was silent is the exact
 *    failure mode this batch exists to remove. It is also recorded in
 *    `unscripted`, because product code has several `.catch(() => null)` paths
 *    that would otherwise swallow the mistake.
 *
 * Matching: an entry is `{ method, match, reply }`.
 *   - `match` is a string (exact pathname), a RegExp (tested against the
 *     pathname), a function (`({ method, pathname, url }) => boolean`), or use
 *     `url` instead to match the complete URL exactly.
 *   - `reply` is an object (`{ status, headers, body, text, binary }`), a
 *     function that receives `calls` (so a reply can differ per call), or an
 *     `Error` (a transport-level failure, which is the only thing the real
 *     transport retries — an HTTP 500 is a *response*, not a failure).
 *   - `times` caps how often one entry answers (default: unlimited), so
 *     "404 first, then 200" needs no state inside a reply function.
 */
/**
 * The production retry table, copied from `request()` (index.js:596-599):
 * an HTTP method is retried only when replaying it cannot duplicate an effect.
 * `test/flows/retry.test.mjs` re-reads index.js and fails if the two drift.
 */
export const RETRY_POLICY = {
  idempotentMethods: ['GET', 'HEAD', 'PUT', 'OPTIONS'],
  idempotent: [0, 800, 2500],
  write: [0],
}

/**
 * The production write-throttle classification (D-13), copied from
 * `lib/idempotency.mjs` the same way RETRY_POLICY mirrors `request()`;
 * `test/idempotency.test.mjs` re-reads the module and fails if the two drift.
 * `PUT` is here and in the idempotent list above on purpose: a merge/contents
 * write is a write (1/s), while a Git Data write is content-addressed and gets the
 * fast bucket (5/s) — two classes, one exit.
 */
export const THROTTLED_METHODS = ['POST', 'PATCH', 'PUT', 'DELETE']

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A transport-level failure shaped like a Node fetch error: the code lives on
 * `cause`, which is where `describeFetchFailure()` (index.js:725-749) looks for
 * it, so `call()`/`completeManifest()` produce the same message a real failure
 * would. A bare `new Error('ECONNREFUSED')` would be reported as "unknown".
 */
export function networkError(code, detail = `connect ${code}`) {
  const cause = Object.assign(new Error(detail), { code })
  return Object.assign(new Error('fetch failed'), { cause })
}

function normalise(value, requestOptions) {
  const answer = typeof value === 'number' ? { status: value } : value || {}
  const status = typeof answer.status === 'number' ? answer.status : 200
  const headers = { ...(answer.headers || {}) }
  const binary = answer.binary === true || requestOptions.binary === true
  if (binary) {
    const bytes = Buffer.isBuffer(answer.body) ? answer.body : Buffer.from(answer.body == null ? '' : String(answer.body))
    return { status, headers, text: '', buffer: bytes }
  }
  const text =
    answer.text !== undefined ? String(answer.text) : JSON.stringify(answer.body === undefined ? {} : answer.body)
  return { status, headers, text, buffer: null }
}

export function fakeTransport(script = [], options = {}) {
  const calls = []
  const unscripted = []
  const entries = script.map((entry) => ({ ...entry, used: 0 }))
  const policy = options.policy || RETRY_POLICY
  const retry = options.retry !== false
  const configuredProxy = options.proxy || ''
  // D-13: the caller passes the real `createWriteThrottles()` pair (or one with an
  // injected clock). Without it the fake records timings unthrottled, which is
  // what the retry/flow tests want.
  const throttles = options.throttles || null
  // Same keys as the production object (createTransport, index.js:383-393), so a
  // product path that reads `transport.state.x` finds something real.
  const state = {
    preferred: '',
    lastRoute: '',
    lastError: '',
    proxy: configuredProxy,
    attempts: [],
    checkedAt: 0,
    bypassReason: '',
  }

  const isIdempotent = (method) => policy.idempotentMethods.includes(method)

  function select(method, pathname, url) {
    for (const entry of entries) {
      const limit = entry.times === undefined ? Infinity : entry.times
      if (entry.used >= limit) continue
      if (String(entry.method || 'GET').toUpperCase() !== method) continue
      const subject = entry.url !== undefined ? url : pathname
      const target = entry.url !== undefined ? entry.url : entry.match
      if (target === undefined) continue
      let hit
      if (target instanceof RegExp) hit = target.test(subject)
      else if (typeof target === 'function') hit = Boolean(target({ method, pathname, url }))
      else hit = String(target) === subject
      if (hit) {
        entry.used += 1
        return entry
      }
    }
    return null
  }

  async function request(url, requestOptions = {}) {
    const method = String(requestOptions.method || 'GET').toUpperCase()
    const { pathname } = new URL(url)
    const rounds = retry ? (isIdempotent(method) ? policy.idempotent : policy.write) : [0]
    const failures = []
    for (let round = 0; round < rounds.length; round += 1) {
      if (rounds[round]) await sleep(rounds[round])
      // Mirror the one exit: a write waits for a token from the bucket its
      // classification picks, a read never does.
      if (throttles && THROTTLED_METHODS.includes(method)) await throttles.take(method, pathname)
      calls.push({
        method,
        pathname,
        url: String(url),
        at: Date.now(),
        round,
        body: requestOptions.body,
        headers: { ...(requestOptions.headers || {}) },
      })
      const entry = select(method, pathname, String(url))
      if (!entry) {
        unscripted.push(`${method} ${pathname}`)
        throw new Error(`unscripted request ${method} ${pathname}`)
      }
      let value
      try {
        value = typeof entry.reply === 'function' ? await entry.reply(calls) : entry.reply
      } catch (error) {
        value = error instanceof Error ? error : new Error(String(error))
      }
      if (value instanceof Error) {
        // Transport-level failure: the only case the product retries, and only
        // for idempotent methods. Recorded the way `request()` records it.
        failures.push(value.message)
        state.lastError = `fake:script: ${value.message}`
        state.attempts = failures.map((message) => ({ route: 'fake:script', ok: false, error: message }))
        continue
      }
      state.preferred = 'fake:script'
      state.lastRoute = 'fake:script'
      state.lastError = ''
      state.attempts = [{ route: 'fake:script', ok: true, round }]
      return normalise(value, requestOptions)
    }
    // Mirrors the message shape of `request()` (index.js:656-661) so the
    // callers that special-case "所有线路" keep working against the fake.
    state.preferred = ''
    const error = new Error(`所有线路都失败（fake:script=${failures.join('；')}）`)
    error.codes = failures
    throw error
  }

  return {
    calls,
    unscripted,
    state,
    entries,
    request,
    async detectProxy() {
      state.checkedAt = Date.now()
      state.proxy = configuredProxy
      return configuredProxy
    },
    refresh() {
      state.checkedAt = 0
      state.preferred = ''
    },
    /** `['GET /x', 'POST /y']` — the call order, for sequence assertions. */
    sequence() {
      return calls.map((call) => `${call.method} ${call.pathname}`)
    },
    /** How many calls match a method and an optional pathname (string or RegExp). */
    count(method, pattern) {
      return calls.filter(
        (call) =>
          call.method === method &&
          (pattern === undefined ||
            (pattern instanceof RegExp ? pattern.test(call.pathname) : call.pathname === pattern)),
      ).length
    },
    /** Parsed request bodies, so a test can read what was actually sent. */
    bodies(method, pattern) {
      return calls
        .filter(
          (call) =>
            call.method === method &&
            (pattern === undefined ||
              (pattern instanceof RegExp ? pattern.test(call.pathname) : call.pathname === pattern)),
        )
        .map((call) => (call.body === undefined ? undefined : JSON.parse(call.body)))
    },
  }
}
