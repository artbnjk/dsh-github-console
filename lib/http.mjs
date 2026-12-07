/**
 * Transport, errors and HTTP-surface helpers.
 *
 * `createTransport()` is the one place that opens sockets (proxy, DNS override,
 * hosts-file bypass, CA file, timeouts) and, with createGithub, the only place
 * allowed to call `transport.request(`.
 *
 * `GhError` keeps the HTTP status and the machine code (READ_ONLY, NO_CAPABILITY,
 * REF_CONFLICT …) so the panel can map a failure to a recovery step.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import net from 'node:net'
import tls from 'node:tls'
import https from 'node:https'
import { promises as dnsPromises, Resolver } from 'node:dns'
import { parseHosts, readHostsFile } from './hosts.mjs'
import { createWriteThrottles } from './idempotency.mjs'
import { bypassReason } from './pure.mjs'

export const PLUGIN_VERSION = '0.10.1'

export function readUntil(socket, separator, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('READ_TIMEOUT'))
    }, timeoutMs)
    const onData = (chunk) => {
      buffer += chunk.toString('latin1')
      if (buffer.includes(separator)) {
        cleanup()
        resolve(buffer)
      }
    }
    const onError = (error) => {
      cleanup()
      reject(error)
    }
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
    }
    socket.on('data', onData)
    socket.on('error', onError)
  })
}

/**
 * Builds a lookup() that asks public resolvers over UDP, which ignores the
 * system hosts file. GitHub accelerators rewrite hosts to 127.0.0.1 and answer
 * with their own CA, which Node does not trust; skipping hosts sidesteps both.
 */
export function makeBypassLookup(servers, goodIps) {
  // Answers differ per public resolver (one may hand back an unroutable IP), so
  // merge them all and prefer whatever address actually worked last.
  const cache = new Map()
  const ttlMs = 5 * 60 * 1000

  const resolveAll = (hostname) =>
    Promise.all(
      servers.map(
        (server) =>
          new Promise((resolve) => {
            const resolver = new Resolver({ timeout: 2500, tries: 1 })
            try {
              resolver.setServers([server])
            } catch {
              resolve([])
              return
            }
            resolver.resolve4(hostname, (error, list) => resolve(error || !list ? [] : list))
          }),
      ),
    ).then((lists) => {
      const preferred = goodIps ? goodIps.get(hostname) : ''
      const merged = [...new Set(lists.flat())]
      if (preferred && merged.includes(preferred)) {
        return [preferred, ...merged.filter((ip) => ip !== preferred)]
      }
      return merged
    })

  return (hostname, options, callback) => {
    const wantAll = Boolean(options && options.all)
    const settle = (ips) => {
      cache.set(hostname, { ips, at: Date.now() })
      if (wantAll) callback(null, ips.map((address) => ({ address, family: net.isIP(address) })))
      else callback(null, ips[0], net.isIP(ips[0]))
    }
    const cached = cache.get(hostname)
    if (cached && cached.ips.length && Date.now() - cached.at < ttlMs) {
      settle(cached.ips)
      return
    }
    resolveAll(hostname)
      .then((ips) => (ips.length ? settle(ips) : callback(new Error('DNS_LOOKUP_FAILED'))))
      .catch((error) => callback(error))
  }
}

export function createTransport(cfg) {
  const state = {
    preferred: '',
    lastRoute: '',
    lastError: '',
    proxy: '',
    attempts: [],
    checkedAt: 0,
    // Set once, in this process only, when a real hosts hijack was proven and the
    // public-DNS route answered. A restart re-decides instead of remembering.
    bypassReason: '',
  }
  let caPem
  let caLoaded = false
  // D-13 write throttle: two buckets at this one exit, so every write (including
  // gitWrite()'s 5xx retries, which re-enter through call()) is paced. Reads pass
  // through untouched. The split is deliberate — a resent issue is a duplicate,
  // a resent blob is not (lib/idempotency.mjs has the full reasoning) — and both
  // rates are configurable.
  const throttles = createWriteThrottles({
    writePerSecond: cfg.writeThrottlePerSecond,
    gitPerSecond: cfg.gitWritePerSecond,
  })
  // Remember which resolved address actually answered, so later requests to that
  // host go straight to a working IP even when one resolver answers badly.
  const goodIps = new Map()
  const bypassLookup = makeBypassLookup(cfg.dnsServers, goodIps)
  // The hosts file only decides whether a failure is a hijack, so re-reading it
  // once a minute is enough — and a user who just cleaned it need not restart.
  let hostsCache = { at: 0, text: '' }

  async function hostsText() {
    if (Date.now() - hostsCache.at < 60000) return hostsCache.text
    hostsCache = { at: Date.now(), text: await readHostsFile() }
    return hostsCache.text
  }

  async function loadCa() {
    if (caLoaded) return caPem
    caLoaded = true
    if (!cfg.caFile) return undefined
    caPem = await fs.readFile(cfg.caFile, 'utf8').catch(() => undefined)
    return caPem
  }

  function probePort(port, timeoutMs = 400) {
    return new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port })
      const done = (value) => {
        socket.destroy()
        resolve(value)
      }
      socket.setTimeout(timeoutMs, () => done(false))
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
    })
  }

  // A local proxy may be up, down, or started later; re-probe at most every 30s.
  async function detectProxy(force) {
    if (cfg.proxy) {
      state.proxy = cfg.proxy
      return cfg.proxy
    }
    if (!force && Date.now() - state.checkedAt < 30000) return state.proxy
    state.checkedAt = Date.now()
    const envProxy =
      process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || ''
    if (envProxy) {
      state.proxy = envProxy
      return envProxy
    }
    for (const port of cfg.proxyPorts) {
      if (await probePort(port)) {
        state.proxy = `http://127.0.0.1:${port}`
        return state.proxy
      }
    }
    state.proxy = ''
    return ''
  }

  function routesFor(proxy) {
    // A detected or configured proxy stays first: that is the user's own network
    // setup, and putting a direct route ahead of it makes every cold start pay a
    // full requestTimeoutMs before falling back (the old order did exactly that).
    // "System resolution first" is about the two direct routes, not about the
    // proxy: hosts entries, corporate DNS and VPN policy decide between them, and
    // public DNS is only present when the user asked for it or when a hijack was
    // proven in this process.
    const routes = []
    if (proxy) routes.push({ id: `proxy:${proxy}`, kind: 'proxy', proxy })
    routes.push({ id: 'direct:system-dns', kind: 'direct' })
    if (cfg.bypassHosts || state.bypassReason) {
      routes.push({ id: 'direct:public-dns', kind: 'direct', lookup: bypassLookup })
    }
    if (state.preferred) {
      const index = routes.findIndex((route) => route.id === state.preferred)
      if (index > 0) routes.unshift(routes.splice(index, 1)[0])
    }
    return routes
  }

  function rawRequest(options, body, timeoutMs, binary = false, onAddress) {
    return new Promise((resolve, reject) => {
      const request = https.request(options, (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          const joined = Buffer.concat(chunks)
          if (onAddress) {
            try {
              const address = response.socket ? response.socket.remoteAddress : ''
              if (address) onAddress(String(address).replace(/^::ffff:/, ''))
            } catch {
              /* best effort */
            }
          }
          resolve({
            status: response.statusCode || 0,
            headers: response.headers,
            text: binary ? '' : joined.toString('utf8'),
            buffer: binary ? joined : null,
          })
        })
        response.on('error', reject)
      })
      request.setTimeout(timeoutMs, () => request.destroy(new Error('ETIMEDOUT')))
      request.on('error', reject)
      if (body) request.write(body)
      request.end()
    })
  }

  async function openTunnel(proxyUrl, host, port) {
    const url = new URL(proxyUrl)
    const secure = url.protocol === 'https:'
    const proxyPort = Number(url.port || (secure ? 443 : 80))
    const socket = await new Promise((resolve, reject) => {
      const created = secure
        ? tls.connect({ host: url.hostname, port: proxyPort, servername: url.hostname }, () => resolve(created))
        : net.connect({ host: url.hostname, port: proxyPort }, () => resolve(created))
      created.setTimeout(8000, () => created.destroy(new Error('PROXY_TIMEOUT')))
      created.once('error', reject)
    })
    const auth =
      url.username || url.password
        ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}\r\n`
        : ''
    socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`)
    const head = await readUntil(socket, '\r\n\r\n', 8000)
    if (!/^HTTP\/1\.[01] 200/.test(head)) {
      socket.destroy()
      throw new Error(`PROXY_CONNECT_FAILED ${head.split('\r\n')[0]}`)
    }
    const ca = await loadCa()
    return new Promise((resolve, reject) => {
      const secured = tls.connect({ socket, servername: host, ca }, () => resolve(secured))
      secured.once('error', reject)
    })
  }

  async function requestViaRoute(route, url, options) {
    const target = new URL(url)
    const host = target.hostname
    const port = Number(target.port || 443)
    const path = `${target.pathname}${target.search}`
    const headers = {
      Host: host,
      Connection: 'close',
      // GitHub rejects requests without a User-Agent (HTTP 403 "Request
      // forbidden by administrative rules"), and fetch used to add one for us.
      'User-Agent': `dsh-github-console/${PLUGIN_VERSION}`,
      ...options.headers,
    }
    if (options.body) headers['Content-Length'] = Buffer.byteLength(options.body)

    if (route.kind === 'proxy') {
      const tunnel = await openTunnel(route.proxy, host, port)
      // https.Agent.createConnection is expected to hand back a secured socket.
      const agent = new https.Agent({
        keepAlive: false,
        maxSockets: 1,
        createConnection: () => tunnel,
      })
      try {
        return await rawRequest(
          { method: options.method, host, port, path, headers, agent, servername: host },
          options.body,
          cfg.requestTimeoutMs,
          options.binary === true,
        )
      } finally {
        tunnel.destroy()
        agent.destroy()
      }
    }

    const ca = await loadCa()
    return rawRequest(
      {
        method: options.method,
        host,
        port,
        path,
        headers,
        servername: host,
        ca,
        lookup: route.lookup,
      },
      options.body,
      cfg.requestTimeoutMs,
      options.binary === true,
      (address) => goodIps.set(host, address),
    )
  }

  async function request(url, options = {}) {
    const failures = []
    // One transient timeout must not fail a publish: retry the whole route set
    // a couple of times, re-probing the proxy so one that just came up is seen.
    // Only idempotent requests are retried: a POST that timed out may already
    // have created the issue/comment, and a blind retry duplicates it.
    const methodText = String(options.method || 'GET').toUpperCase()
    const idempotent = methodText === 'GET' || methodText === 'HEAD' || methodText === 'PUT' || methodText === 'OPTIONS'
    // Writes are paced before every send, by the bucket `writeKind()` picks. A PUT
    // is both idempotent and a write, so this is a separate predicate from the
    // retry policy below; `writeKind()` accepts the full URL as well as a path.
    const backoff = idempotent ? [0, 800, 2500] : [0]
    let bypassRetried = false
    for (let round = 0; round < backoff.length; round++) {
      if (backoff[round]) await new Promise((resolve) => setTimeout(resolve, backoff[round]))
      await throttles.take(methodText, url)
      const proxy = await detectProxy(round > 0)
      const routes = routesFor(proxy)
      for (const route of routes) {
        try {
          const response = await requestViaRoute(route, url, options)
          state.preferred = route.id
          state.lastRoute = route.id
          state.lastError = ''
          state.attempts = [{ route: route.id, ok: true, round }]
          return response
        } catch (failure) {
          const described = describeFetchFailure(failure)
          const detail = described.codes.join('/') || errorMessage(failure)
          if (!failures.some((item) => item.route === route.id)) failures.push({ route: route.id, error: detail })
          state.lastError = `${route.id}: ${detail}`
        }
      }
      // A hosts entry that points this host at the loopback, together with a
      // certificate or connection failure, is a proven hijack rather than a bad
      // network: try the public-DNS route once and remember why.
      if (!bypassRetried && !cfg.bypassHosts && !state.bypassReason) {
        bypassRetried = true
        const errorCodes = failures.map((item) => item.error)
        const hostsHit = parseHosts(await hostsText(), describeHost(url))
        const reason = bypassReason({ hostsHit, errorCodes })
        // ... but only replay a request that provably never reached GitHub. A
        // TLS handshake rejection or a refused connection happens before the
        // request line is sent, so a POST may be replayed once; ECONNRESET,
        // EPIPE and a timeout may strike after delivery, and repeating a POST
        // there is exactly what the no-retry rule exists to prevent.
        // shouldBypass() still accepts ECONNRESET on purpose: that judgement is
        // "was this a hijack", not "is it safe to send again".
        if (reason && (idempotent || PRE_SEND_FAILURES.test(errorCodes.join(' ')))) {
          try {
            const response = await requestViaRoute({ id: 'direct:public-dns', kind: 'direct', lookup: bypassLookup }, url, options)
            state.bypassReason = reason
            state.preferred = 'direct:public-dns'
            state.lastRoute = 'direct:public-dns'
            state.lastError = ''
            state.attempts = [{ route: 'direct:public-dns', ok: true, round }]
            return response
          } catch (failure) {
            const described = describeFetchFailure(failure)
            const detail = described.codes.join('/') || errorMessage(failure)
            failures.push({ route: 'direct:public-dns', error: detail })
            state.lastError = `direct:public-dns: ${detail}`
          }
        }
      }
      // Forget the remembered route so the retry re-evaluates the order.
      state.preferred = ''
    }
    state.attempts = failures.map((item) => ({ route: item.route, ok: false, error: item.error }))
    const hint = await proxyHint(failures)
    throw new GhError(
      0,
      'NETWORK',
      `所有线路都失败（${failures.map((item) => `${item.route}=${item.error}`).join('；')}）${hint}`,
      { failures },
    )
  }

  async function proxyHint(failures) {
    if (failures.some((item) => String(item.error).includes('UNABLE_TO_VERIFY_LEAF_SIGNATURE'))) {
      return '：证书不被 Node 信任（常见于 GitHub 加速工具的本地中间人）。可在配置里写 caFile 指向其根证书，或让 hosts 不要劫持 api.github.com。'
    }
    if (failures.every((item) => String(item.error).includes('ENOTFOUND') || String(item.error).includes('EAI_AGAIN'))) {
      return '：域名解析失败，检查 DNS 或代理。'
    }
    if (failures.every((item) => String(item.error).includes('ECONNREFUSED'))) {
      return '：连接被拒，可能是 hosts 指向 127.0.0.1 而代理没开。'
    }
    return ''
  }

  return {
    request,
    state,
    detectProxy,
    // Exposed so the status surface (and a test) can read how much each bucket
    // has actually waited instead of guessing from timings.
    throttle: throttles,
    refresh: () => {
      state.checkedAt = 0
      state.preferred = ''
    },
  }
}

export class GhError extends Error {
  constructor(status, code, message, detail) {
    super(message)
    this.name = 'GhError'
    this.status = status
    this.code = code
    this.detail = detail
  }
}

export function jsonSafe(value) {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map((item) => jsonSafe(item) ?? null)
  if (typeof value === 'object') {
    const result = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      const safe = jsonSafe(item)
      if (safe !== undefined) result[key] = safe
    }
    return result
  }
  return undefined
}

export function errorMessage(error) {
  if (error instanceof GhError) return error.message
  return error instanceof Error ? error.message : String(error)
}

/**
 * A bare "fetch failed" hides everything worth knowing, so surface the cause
 * code and, for the common local-proxy/hosts cases, what to do about it.
 */
export function describeFetchFailure(error) {
  const codes = []
  let cause = error && error.cause
  let depth = 0
  while (cause && depth < 5) {
    if (cause.code) codes.push(String(cause.code))
    else if (cause.message) codes.push(String(cause.message))
    cause = cause.cause
    depth += 1
  }
  const text = codes.join(' / ')
  const hint =
    text.includes('UNABLE_TO_VERIFY_LEAF_SIGNATURE') ||
    text.includes('SELF_SIGNED_CERT_IN_CHAIN') ||
    text.includes('DEPTH_ZERO_SELF_SIGNED_CERT')
      ? 'GitHub 域名的证书不被 Node 信任：通常是 GitHub 加速工具写入 hosts 后，由本地中间人证书应答。关掉加速工具并清理 hosts 中的 GitHub 条目，或改用系统代理。'
      : text.includes('ENOTFOUND') || text.includes('EAI_AGAIN')
        ? '域名解析失败：检查 DNS / hosts / 代理是否在运行。'
        : text.includes('ECONNREFUSED')
          ? '连接被拒绝：本机 hosts 可能把域名指向了 127.0.0.1，而该端口的代理没有运行。'
          : text.includes('ETIMEDOUT') || text.includes('UND_ERR_CONNECT_TIMEOUT')
            ? '连接超时：网络或代理不通。'
            : ''
  return { message: `网络请求失败（${text || 'unknown'}）`, codes, hint }
}

/**
 * DNS is resolved by the same process that makes the request, so a hosts entry
 * that points GitHub at localhost is visible here without any network call.
 */
export async function describeDns(host) {
  try {
    const addresses = await dnsPromises.lookup(host, { all: true })
    const list = addresses.map((item) => `${item.address}/${item.family}`)
    const local = addresses.some(
      (item) =>
        item.address === '127.0.0.1' ||
        item.address === '::1' ||
        item.address.startsWith('127.') ||
        item.address === '0.0.0.0',
    )
    return {
      host,
      addresses: list,
      localRedirect: local,
      hint: local
        ? `${host} 被解析到本机地址（${list.join(', ')}）：通常是 GitHub 加速工具写入的 hosts 重定向，或本地代理未运行。浏览器可能仍能打开 GitHub，但本插件的网络请求会失败。`
        : '',
    }
  } catch (error) {
    return { host, addresses: [], localRedirect: false, hint: `解析 ${host} 失败：${errorMessage(error)}` }
  }
}

/**
 * Failures that provably happen before any request byte reaches the server: the
 * TLS handshake is rejected, or the connection is refused outright. Only these
 * may be replayed for a non-idempotent request after a hosts hijack; ECONNRESET,
 * EPIPE and timeouts can strike after delivery and are excluded on purpose.
 */
export const PRE_SEND_FAILURES =
  /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME_INVALID|ECONNREFUSED/

/** The hostname a URL points at; '' when the URL itself is unusable. */
export function describeHost(url) {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])
}

export function sendHtml(response, status, title, detail, extraHtml = '') {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(
    `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
      `<body style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:#f6f7f9;margin:0;padding:48px 16px;color:#1f2328">` +
      `<div style="max-width:600px;margin:0 auto;background:#fff;border:1px solid #e3e6ea;border-radius:12px;padding:26px 30px">` +
      `<h2 style="margin:0 0 10px;font-size:19px;font-weight:600">${escapeHtml(title)}</h2>` +
      `<p style="color:#57606a;line-height:1.75;font-size:13px;margin:0 0 6px">${escapeHtml(detail)}</p>${extraHtml}</div></body>`,
  )
}

export function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(body)
}

export function readBody(request, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let data = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      data += chunk
      if (data.length > limit) {
        reject(new Error('请求体过大'))
        request.destroy()
      }
    })
    request.on('end', () => resolve(data))
    request.on('error', reject)
  })
}

export function requestOrigin(request) {
  const host = request.headers.host
  if (host && /^[A-Za-z0-9.:\-[\]]+$/.test(host)) {
    const proto = String(request.headers['x-forwarded-proto'] || 'http').split(',')[0].trim()
    return `${proto === 'https' ? 'https' : 'http'}://${host}`
  }
  return 'http://127.0.0.1'
}

export function bearerToken(request) {
  const header = String(request.headers.authorization || '')
  const match = /^Bearer\s+(.+)$/i.exec(header)
  return match ? match[1].trim() : ''
}

export function base64url(input) {
  return Buffer.from(input).toString('base64url')
}

export function semverCore(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(text || '').trim())
  return match ? `${match[1]}.${match[2]}.${match[3]}` : ''
}

export function fmtBytes(bytes) {
  const n = Number(bytes) || 0
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

export function textOf(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

/**
 * JSON over the plugin's transport, so npm and market probes obey the same
 * proxy / DNS / CA settings as GitHub requests instead of bypassing them. The
 * transport is a parameter: apply() owns exactly one, and a module-level holder
 * would make it a second, implicit owner.
 */
export async function httpGetJson(transport, url, options = {}) {
  const headers = {
    'User-Agent': `dsh-github-console/${PLUGIN_VERSION}`,
    Accept: 'application/json',
    ...(options.headers || {}),
  }
  if (transport) {
    const response = await transport.request(url, {
      method: options.method || 'GET',
      headers,
      body: options.body,
    })
    return { status: response.status, text: response.text }
  }
  const response = await fetch(url, { method: options.method || 'GET', headers })
  return { status: response.status, text: await response.text() }
}
