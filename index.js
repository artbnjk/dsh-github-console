/**
 * DSH GitHub Console — Host half.
 *
 * GitHub App authentication (manifest flow) + installation tokens, a same-origin
 * panel API, and agent tools for repositories, files, issues, pull requests,
 * workflow runs, and plugin publishing.
 *
 * Secrets live only in the DSH credential service:
 *   github-console/app      { appId, pem, slug, name, htmlUrl, owner, clientId, clientSecret }
 *   github-console/install  { id, account, permissions }   (which installation to use)
 *   github-console/bridge   { token }                      (panel API bearer token)
 * Installation access tokens are memory-only with a one hour life.
 */

import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import tls from 'node:tls'
import https from 'node:https'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { promises as dnsPromises, Resolver } from 'node:dns'
import { capabilityFor, isDeniedFile, isProtectedRemotePath, marketIndexDocument, unzipEntries } from './lib/pure.mjs'
import { collectFiles } from './lib/collect.mjs'

const PLUGIN_VERSION = '0.9.7'
const APP_CRED = 'github-console/app'
const INSTALL_CRED = 'github-console/install'
const BRIDGE_CRED = 'github-console/bridge'
const INDEX_CRED = 'github-console/index'
// Connection choices: GitHub App installation (default), a user PAT, or a token
// taken from an environment variable. The active one is remembered separately so
// switching does not throw away another connection's credentials.
const PAT_CRED = 'github-console/pat'
const AUTH_CRED = 'github-console/active'
// App user authorization (user-to-server): short-lived token plus a refresh token.
const OAUTH_CRED = 'github-console/oauth'
const DEFAULT_API = 'https://api.github.com'
const PREFIX = '/github-console'
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const MANIFEST_TTL_MS = 60 * 60 * 1000
const INSTALL_TOKEN_MARGIN_MS = 5 * 60 * 1000

// A credential key outside "<scope>/<id>" poisons the whole credentials document
// and aborts the next startup, so refuse to run with a malformed key.
for (const key of [APP_CRED, INSTALL_CRED, BRIDGE_CRED, INDEX_CRED, PAT_CRED, AUTH_CRED, OAUTH_CRED]) {
  if (!/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(key)) {
    throw new Error(`Invalid credential key "${key}": expected "<scope>/<id>"`)
  }
}

// Only machine-local or VCS internals are skipped: a bundle's runtime entry can
// legitimately live in lib/ or dist/, so those must be published.
const SECRET_PATTERNS = [
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9]{20,}\b/],
  ['npm token', /\bnpm_[A-Za-z0-9]{20,}\b/],
  ['AWS key', /\bAKIA[0-9A-Z]{16}\b/],
]

// Directories that never contain a DSH plugin checkout worth listing, and that
// would make discovery slow in a large workspace.
const DISCOVER_SKIP = new Set([
  'node_modules', '.git', '.pnpm-store', '.cache', 'dist', 'build', '.next',
  'sessions', 'storages', 'profiles', 'attachments', 'cache', 'dsh-runtimes',
  'media-desk', 'memory', 'llm-deepseek', 'skills',
])

async function looksLikePlugin(dir) {
  const pkgPath = path.join(dir, 'package.json')
  const stat = await fs.stat(pkgPath).catch(() => null)
  if (!stat || !stat.isFile() || stat.size > 512 * 1024) return null
  const raw = await fs.readFile(pkgPath, 'utf8').catch(() => '')
  let pkg
  try {
    pkg = JSON.parse(raw)
  } catch {
    return null
  }
  const bundle = pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch ? String(pkg.dsh.bundle.patch) : ''
  const client = pkg.dsh && pkg.dsh.client ? true : false
  if (!bundle && !client) return null
  const dirStat = await fs.stat(dir).catch(() => null)
  const name = typeof pkg.name === 'string' ? pkg.name : ''
  return {
    dir,
    name,
    version: typeof pkg.version === 'string' ? pkg.version : '',
    description: typeof pkg.description === 'string' ? pkg.description : '',
    patch: bundle,
    hasClient: client,
    // A repository name GitHub accepts: drop the npm scope and any odd characters.
    suggestedRepo: name.replace(/^@[^/]+\//, '').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 90),
    mtime: dirStat ? dirStat.mtime.toISOString() : null,
  }
}

/**
 * Find publishable plugin checkouts without touching the network or GitHub, so
 * the panel has something useful to show before anyone signs in.
 */
async function discoverPlugins(roots, limit = 40) {
  const candidates = []
  const seen = new Set()
  const scanned = []
  let examined = 0
  const budget = 600

  for (const root of roots) {
    const stat = await fs.stat(root).catch(() => null)
    if (!stat || !stat.isDirectory()) {
      scanned.push({ root, exists: false, found: 0 })
      continue
    }
    let found = 0
    const selfHit = await looksLikePlugin(root)
    if (selfHit && !seen.has(selfHit.dir)) {
      seen.add(selfHit.dir)
      candidates.push(selfHit)
      found += 1
    }
    let level1 = []
    try {
      level1 = await fs.readdir(root, { withFileTypes: true })
    } catch {
      level1 = []
    }
    for (const entry of level1) {
      if (candidates.length >= limit || examined >= budget) break
      if (!entry.isDirectory() || entry.name.startsWith('.') || DISCOVER_SKIP.has(entry.name)) continue
      examined += 1
      const dir = path.join(root, entry.name)
      const hit = await looksLikePlugin(dir)
      if (hit && !seen.has(hit.dir)) {
        seen.add(hit.dir)
        candidates.push(hit)
        found += 1
        continue
      }
      let level2 = []
      try {
        level2 = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        level2 = []
      }
      for (const child of level2) {
        if (candidates.length >= limit || examined >= budget) break
        if (!child.isDirectory() || child.name.startsWith('.') || DISCOVER_SKIP.has(child.name)) continue
        examined += 1
        const hit2 = await looksLikePlugin(path.join(dir, child.name))
        if (hit2 && !seen.has(hit2.dir)) {
          seen.add(hit2.dir)
          candidates.push(hit2)
          found += 1
        }
      }
    }
    scanned.push({ root, exists: true, found })
  }

  candidates.sort((a, b) => String(b.mtime || '').localeCompare(String(a.mtime || '')))
  return { roots: scanned, count: candidates.length, items: candidates, limited: candidates.length >= limit }
}

function normalizeConfig(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  return {
    baseUrl:
      typeof config.baseUrl === 'string' && config.baseUrl
        ? config.baseUrl.replace(/\/+$/, '')
        : DEFAULT_API,
    appName: typeof config.appName === 'string' ? config.appName.trim() : '',
    publishBranch:
      typeof config.publishBranch === 'string' && config.publishBranch ? config.publishBranch : 'main',
    topic: typeof config.topic === 'string' && config.topic ? config.topic : 'dsh-plugin',
    marketIndexUrls: Array.isArray(config.marketIndexUrls)
      ? config.marketIndexUrls.filter((item) => typeof item === 'string' && /^https?:\/\//.test(item))
      : [],
    maxPushBytes:
      Number.isFinite(config.maxPushBytes) && config.maxPushBytes > 0 ? config.maxPushBytes : 8 * 1024 * 1024,
    // Network: a polluted hosts file (GitHub accelerators) or an intermittent
    // local proxy must not decide whether the plugin works.
    proxy: typeof config.proxy === 'string' ? config.proxy.trim() : '',
    proxyPorts: Array.isArray(config.proxyPorts)
      ? config.proxyPorts.filter((port) => Number.isInteger(port) && port > 0 && port < 65536)
      : [7897, 7890, 1080, 10808, 10809, 2080, 8888],
    dnsServers: Array.isArray(config.dnsServers)
      ? config.dnsServers.filter((server) => typeof server === 'string' && server)
      : ['223.5.5.5', '119.29.29.29', '114.114.114.114'],
    bypassHosts: config.bypassHosts !== false,
    caFile: typeof config.caFile === 'string' ? config.caFile.trim() : '',
    requestTimeoutMs:
      Number.isFinite(config.requestTimeoutMs) && config.requestTimeoutMs > 0 ? config.requestTimeoutMs : 20000,
    // Publishing extras: the npm workflow lives in the repository, and the
    // optional self-hosted market index is one JSON file next to the code.
    npmWorkflow: typeof config.npmWorkflow === 'string' && config.npmWorkflow ? config.npmWorkflow : 'publish.yml',
    npmPollSeconds:
      Number.isFinite(config.npmPollSeconds) && config.npmPollSeconds > 0 ? config.npmPollSeconds : 90,
    marketIndexPath:
      typeof config.marketIndexPath === 'string' && config.marketIndexPath
        ? config.marketIndexPath
        : 'market/index.json',
    npmUser: typeof config.npmUser === 'string' ? config.npmUser.trim() : '',
    // Connection selection: 'auto' prefers App, then PAT, then the environment.
    authMode: ['auto', 'app', 'oauth', 'pat', 'env'].includes(config.authMode) ? config.authMode : 'auto',
    // Publishing path: 'auto' switches to a pull request when the branch is
    // protected, 'direct' always pushes, 'pr' always goes through a PR.
    publishMode: ['auto', 'direct', 'pr'].includes(config.publishMode) ? config.publishMode : 'auto',
    patEnvName: typeof config.patEnvName === 'string' && config.patEnvName ? config.patEnvName : 'GITHUB_TOKEN',
    readOnly: config.readOnly === true,
  }
}

/** Append-only record of write actions taken through this plugin. */
function auditPath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'storages', 'dsh-github-console', 'audit.ndjson')
}

const AUDIT_ROTATE_BYTES = 2 * 1024 * 1024

async function rotateAuditIfNeeded(target) {
  const stat = await fs.stat(target).catch(() => null)
  if (!stat || stat.size < AUDIT_ROTATE_BYTES) return
  // Keep exactly one previous file: the trail runs for years, the disk does not.
  await fs.rename(target, `${target}.1`).catch(async () => {
    await fs.rm(`${target}.1`, { force: true }).catch(() => {})
    await fs.rename(target, `${target}.1`).catch(() => {})
  })
}

async function appendAudit(entry) {
  try {
    const target = auditPath()
    await fs.mkdir(path.dirname(target), { recursive: true })
    await rotateAuditIfNeeded(target)
    await fs.appendFile(target, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, 'utf8')
  } catch {
    /* auditing never breaks an action */
  }
}

async function readAudit(options = {}) {
  const limit = typeof options === 'number' ? options : options.limit || 50
  const { ok, action, since } = typeof options === 'object' && options ? options : {}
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
      entries.push(entry)
    }
    return entries.slice(-Math.max(1, Math.min(500, limit)))
  } catch {
    return []
  }
}

/** Summary counts for the audit page: total, refused writes, and by method. */
async function auditSummary() {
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

/* ------------------------------------------------------------------ */
/* Transport: direct, hosts-bypassing DNS, or a local proxy           */
/* ------------------------------------------------------------------ */

function readUntil(socket, separator, timeoutMs) {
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
function makeBypassLookup(servers, goodIps) {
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

function createTransport(cfg) {
  const state = {
    preferred: '',
    lastRoute: '',
    lastError: '',
    proxy: '',
    attempts: [],
    checkedAt: 0,
  }
  let caPem
  let caLoaded = false
  // Remember which resolved address actually answered, so later requests to that
  // host go straight to a working IP even when one resolver answers badly.
  const goodIps = new Map()
  const bypassLookup = makeBypassLookup(cfg.dnsServers, goodIps)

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
    const routes = []
    if (proxy) routes.push({ id: `proxy:${proxy}`, kind: 'proxy', proxy })
    if (cfg.bypassHosts) routes.push({ id: 'direct:public-dns', kind: 'direct', lookup: bypassLookup })
    routes.push({ id: 'direct:system-dns', kind: 'direct' })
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
    const backoff = idempotent ? [0, 800, 2500] : [0]
    for (let round = 0; round < backoff.length; round++) {
      if (backoff[round]) await new Promise((resolve) => setTimeout(resolve, backoff[round]))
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
    refresh: () => {
      state.checkedAt = 0
      state.preferred = ''
    },
  }
}

class GhError extends Error {
  constructor(status, code, message, detail) {
    super(message)
    this.name = 'GhError'
    this.status = status
    this.code = code
    this.detail = detail
  }
}

function jsonSafe(value) {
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

function errorMessage(error) {
  if (error instanceof GhError) return error.message
  return error instanceof Error ? error.message : String(error)
}

/**
 * A bare "fetch failed" hides everything worth knowing, so surface the cause
 * code and, for the common local-proxy/hosts cases, what to do about it.
 */
function describeFetchFailure(error) {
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
async function describeDns(host) {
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

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])
}

function sendHtml(response, status, title, detail, extraHtml = '') {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(
    `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
      `<body style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:#f6f7f9;margin:0;padding:48px 16px;color:#1f2328">` +
      `<div style="max-width:600px;margin:0 auto;background:#fff;border:1px solid #e3e6ea;border-radius:12px;padding:26px 30px">` +
      `<h2 style="margin:0 0 10px;font-size:19px;font-weight:600">${escapeHtml(title)}</h2>` +
      `<p style="color:#57606a;line-height:1.75;font-size:13px;margin:0 0 6px">${escapeHtml(detail)}</p>${extraHtml}</div></body>`,
  )
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(body)
}

function readBody(request, limit = 512 * 1024) {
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

function requestOrigin(request) {
  const host = request.headers.host
  if (host && /^[A-Za-z0-9.:\-[\]]+$/.test(host)) {
    const proto = String(request.headers['x-forwarded-proto'] || 'http').split(',')[0].trim()
    return `${proto === 'https' ? 'https' : 'http'}://${host}`
  }
  return 'http://127.0.0.1'
}

function bearerToken(request) {
  const header = String(request.headers.authorization || '')
  const match = /^Bearer\s+(.+)$/i.exec(header)
  return match ? match[1].trim() : ''
}

function base64url(input) {
  return Buffer.from(input).toString('base64url')
}

function semverCore(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(text || '').trim())
  return match ? `${match[1]}.${match[2]}.${match[3]}` : ''
}

function fmtBytes(bytes) {
  const n = Number(bytes) || 0
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

function textOf(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

/* ------------------------------------------------------------------ */
/* GitHub App authentication                                           */
/* ------------------------------------------------------------------ */

function createGithub(ctx, cfg, transport) {
  let installationTokenCache = null // { token, expiresAt }
  const pendingManifests = new Map() // state -> startedAt

  function store() {
    return ctx.get('credentials')
  }

  async function readRecord(key) {
    const credentials = store()
    if (!credentials) return undefined
    const record = await credentials.readRecord(key).catch(() => undefined)
    return record && record.payload && typeof record.payload === 'object' ? record.payload : undefined
  }

  async function writeRecord(key, payload) {
    const credentials = store()
    if (!credentials) throw new Error('凭据服务不可用，无法保存 GitHub 凭据')
    await credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: jsonSafe(payload) }))
  }

  async function deleteRecord(key) {
    const credentials = store()
    if (credentials) await credentials.deleteRecord(key).catch(() => {})
  }

  async function readApp() {
    const app = await readRecord(APP_CRED)
    if (!app || !app.appId || !app.pem) return undefined
    return app
  }

  async function waitForCredentials() {
    let credentials = store()
    // The credentials service can activate after this plugin; without a short
    // bounded wait, the bridge token would be regenerated on every reload.
    for (let attempt = 0; attempt < 30 && !credentials; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      credentials = store()
    }
    return credentials
  }

  function appJwt(app) {
    const now = Math.floor(Date.now() / 1000)
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
    const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(app.appId) }))
    const signingInput = `${header}.${payload}`
    const signature = crypto.createSign('RSA-SHA256').update(signingInput).sign(app.pem).toString('base64url')
    return `${signingInput}.${signature}`
  }


  async function call(pathname, options = {}) {
    const { method = 'GET', body, auth = 'auto', headers = {}, rawBody = false } = options
    // The single exit for every GitHub request: readOnly and capability checks
    // live here so no caller (tool or route) can bypass them, and every write
    // leaves one audit record.
    const isWrite = method !== 'GET' && method !== 'HEAD'
    let writeAuth = null
    if (isWrite) {
      if (cfg.readOnly) {
        await appendAudit({ action: `${method} ${pathname}`, ok: false, detail: 'readOnly' })
        throw new GhError(403, 'READ_ONLY', '只读模式已开启（readOnly: true），写操作已拒绝')
      }
      const needed = capabilityFor(pathname, method)
      if (needed && auth === 'auto') {
        const current = await resolveAuth()
        if (current.kind !== 'none') {
          writeAuth = current
          const capabilities = capabilitiesOf(current)
          if (!capabilities[needed]) {
            await appendAudit({ action: `${method} ${pathname}`, ok: false, detail: `missing ${needed}` })
            throw new GhError(
              403,
              'NO_CAPABILITY',
              `当前连接（${current.kind}）没有 ${needed} 权限：到「状态 → 连接方式」换一个带写权限的连接`,
            )
          }
        }
      }
    }
    const init = { method, headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...headers } }
    if (auth === 'app') {
      const app = await readApp()
      if (!app) throw new GhError(401, 'AUTH_MISSING', '尚未注册 GitHub App：在侧栏「GitHub 控制台」点「注册 GitHub App」')
      init.headers.Authorization = `Bearer ${appJwt(app)}`
    } else if (auth === 'installation') {
      init.headers.Authorization = `Bearer ${await installationToken()}`
    } else if (auth !== 'auto') {
      init.headers.Authorization = `Bearer ${auth}`
    } else {
      const current = await resolveAuth()
      if (current.kind === 'app') {
        init.headers.Authorization = `Bearer ${await installationToken()}`
      } else if (current.kind === 'pat' || current.kind === 'env' || current.kind === 'oauth') {
        init.headers.Authorization = `Bearer ${current.token}`
      } else {
        throw new GhError(
          401,
          'AUTH_MISSING',
          '还没有可用的 GitHub 连接：在面板「状态」里选一种（GitHub App / 个人访问令牌 / 环境变量）',
        )
      }
    }
    if (body !== undefined) {
      if (rawBody) {
        // Binary uploads (release assets) pass the bytes through unchanged.
        init.body = body
      } else {
        init.headers['Content-Type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
    }
    // Absolute URLs reach another host (uploads.github.com for release assets).
    const target = /^https?:\/\//i.test(pathname) ? pathname : `${cfg.baseUrl}${pathname}`
    let response
    try {
      response = await transport.request(target, { method, headers: init.headers, body: init.body })
    } catch (failure) {
      if (failure instanceof GhError) throw failure
      const described = describeFetchFailure(failure)
      throw new GhError(0, 'NETWORK', described.hint ? `${described.message}：${described.hint}` : described.message, {
        codes: described.codes,
      })
    }
    const raw = response.text
    let data = null
    if (raw) {
      try {
        data = JSON.parse(raw)
      } catch {
        data = { raw: raw.slice(0, 400) }
      }
    }
    if (response.status < 200 || response.status >= 300) {
      // GitHub sometimes answers with an empty or non-JSON body, which used to
      // surface as a bare "HTTP 403"; keep a short body peek in the message.
      const bodyPeek =
        data && data.message
          ? ''
          : data && data.raw
            ? `：${String(data.raw).slice(0, 200)}`
            : raw
              ? `：${String(raw).slice(0, 200)}`
              : '（空响应体）'
      const message = data && data.message ? String(data.message) : `HTTP ${response.status}${bodyPeek}`
      const remaining = response.headers['x-ratelimit-remaining']
      const reset = response.headers['x-ratelimit-reset']
      let code = `HTTP_${response.status}`
      const limited =
        response.status === 403 &&
        (remaining === '0' || /rate limit/i.test(String(message || '')))
      if (response.status === 401) code = 'AUTH_EXPIRED'
      if (limited) code = 'RATE_LIMITED'
      if (response.status === 403 && !limited) code = 'SCOPE_DENIED'
      if (response.status === 404) code = 'NOT_FOUND'
      if (response.status === 409) code = 'REF_CONFLICT'
      if (response.status === 422) code = 'INVALID'
      const suffix =
        code === 'RATE_LIMITED' && reset
          ? `（限流重置于 ${new Date(Number(reset) * 1000).toLocaleString()}）`
          : ''
      if (isWrite) {
        await appendAudit({
          action: `${method} ${pathname}`,
          ok: false,
          detail: `${response.status} ${code}`,
          account: writeAuth ? writeAuth.kind : '',
        })
      }
      throw new GhError(response.status, code, `${message}${suffix}`, data)
    }
    if (isWrite) {
      await appendAudit({
        action: `${method} ${pathname}`,
        ok: true,
        account: writeAuth ? writeAuth.kind : '',
      })
    }
    return data
  }

  async function installations() {
    const list = await call('/app/installations?per_page=100', { auth: 'app' })
    return (Array.isArray(list) ? list : []).map((item) => ({
      id: item.id,
      account: item.account ? item.account.login : '',
      accountType: item.account ? item.account.type : '',
      avatarUrl: item.account ? item.account.avatar_url : '',
      target: item.target_type || '',
      permissions: item.permissions || {},
      repositorySelection: item.repository_selection || '',
    }))
  }

  async function selectedInstallation() {
    const saved = await readRecord(INSTALL_CRED)
    if (saved && saved.id) return saved
    const list = await installations()
    if (list.length === 1) {
      const only = list[0]
      await writeRecord(INSTALL_CRED, only)
      return only
    }
    return undefined
  }

  async function installationToken(force = false) {
    if (!force && installationTokenCache && Date.now() < installationTokenCache.expiresAt - INSTALL_TOKEN_MARGIN_MS) {
      return installationTokenCache.token
    }
    const installation = await selectedInstallation()
    if (!installation) {
      throw new GhError(
        401,
        'AUTH_MISSING',
        'GitHub App 还没有安装到任何账号：在 App 设置页点 Install，或在侧栏里选择 installation',
      )
    }
    const created = await call(`/app/installations/${installation.id}/access_tokens`, {
      method: 'POST',
      auth: 'app',
    })
    const expiresAt = created.expires_at ? Date.parse(created.expires_at) : Date.now() + 3600 * 1000
    installationTokenCache = { token: created.token, expiresAt }
    return created.token
  }

  /* ---------------- manifest flow ---------------- */

  function beginManifest() {
    const state = crypto.randomBytes(16).toString('hex')
    pendingManifests.set(state, Date.now())
    for (const [key, startedAt] of pendingManifests) {
      if (Date.now() - startedAt > MANIFEST_TTL_MS) pendingManifests.delete(key)
    }
    return state
  }

  function claimManifest(state) {
    if (!state) return false
    const startedAt = pendingManifests.get(state)
    if (!startedAt) return false
    return Date.now() - startedAt <= MANIFEST_TTL_MS
  }

  async function completeManifest(code, state) {
    if (!claimManifest(state)) {
      throw new Error('manifest state 不匹配或已过期（超过 1 小时），请重新注册')
    }
    const response = await transport
      .request(`${cfg.baseUrl}/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: 'POST',
        headers: { Accept: 'application/vnd.github+json' },
      })
      .catch((failure) => {
        const described = describeFetchFailure(failure)
        throw new Error(errorMessage(failure).startsWith('所有线路')
          ? errorMessage(failure)
          : described.hint
            ? `${described.message}：${described.hint}`
            : described.message)
      })
    const data = (() => {
      try {
        return JSON.parse(response.text || '{}')
      } catch {
        return {}
      }
    })()
    if (response.status < 200 || response.status >= 300 || !data.id || !data.pem) {
      throw new Error(`换取 App 凭据失败（HTTP ${response.status}）：${data.message || '未返回 id/pem'}`)
    }
    // Retire the state only after the exchange succeeded: a retried callback or
    // a flaky network must not force the user to register a second App.
    pendingManifests.delete(state)
    // webhook_secret is not needed by this plugin: no inbound events.
    await writeRecord(APP_CRED, {
      appId: String(data.id),
      pem: data.pem,
      slug: data.slug || '',
      name: data.name || '',
      htmlUrl: data.html_url || '',
      clientId: data.client_id || '',
      clientSecret: data.client_secret || '',
      owner: data.owner ? data.owner.login : '',
      registeredAt: new Date().toISOString(),
    })
    await deleteRecord(INSTALL_CRED)
    installationTokenCache = null
    return { appId: String(data.id), slug: data.slug || '', htmlUrl: data.html_url || '' }
  }

  async function resetApp() {
    await deleteRecord(APP_CRED)
    await deleteRecord(INSTALL_CRED)
    installationTokenCache = null
    return { ok: true }
  }

  async function readPat() {
    const record = await readRecord(PAT_CRED)
    return record && typeof record.token === 'string' ? record.token : ''
  }

  function fingerprint(token) {
    const text = String(token || '')
    return text.length <= 4 ? '****' : `****${text.slice(-4)}`
  }

  /** Ask GitHub who a token belongs to; used before storing a PAT. */
  async function whoAmI(token) {
    const response = await transport.request(`${cfg.baseUrl}/user`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        Authorization: `Bearer ${token}`,
      },
    })
    if (response.status !== 200) {
      throw new GhError(response.status, response.status === 401 ? 'AUTH_EXPIRED' : 'HTTP_' + response.status, `令牌无效（HTTP ${response.status}）`)
    }
    const data = JSON.parse(response.text || '{}')
    const scopes = String(response.headers['x-oauth-scopes'] || '')
    return { login: data.login || '', id: data.id, name: data.name || '', scopes: scopes ? scopes.split(',').map((item) => item.trim()) : [] }
  }

  let authCache = null
  let rateLimitCache = null

  /** The App's own OAuth callback must be registered before the authorize step. */
  async function ensureOAuthCallback(origin) {
    const app = await readApp()
    if (!app) throw new Error('还没有注册 GitHub App')
    if (!app.clientId) throw new Error('这个 App 没有 client_id：请重新注册一次 GitHub App')
    const callbackUrl = `${origin}${PREFIX}/oauth/callback`
    let current = null
    try {
      current = await call('/app', { auth: 'app' })
    } catch {
      current = null
    }
    const existing = current && Array.isArray(current.callback_urls) ? current.callback_urls : []
    let registered = existing.includes(callbackUrl)
    if (!registered) {
      // `PATCH /app` is not available for every app type; when it fails the user
      // registers the callback once in the App settings instead.
      try {
        await call('/app', { method: 'PATCH', auth: 'app', body: { callback_urls: [...existing, callbackUrl] } })
        registered = true
      } catch {
        registered = false
      }
    }
    return { callbackUrl, clientId: app.clientId, clientSecret: app.clientSecret, registered }
  }

  function beginOAuth(origin) {
    return ensureOAuthCallback(origin).then(({ callbackUrl, clientId, registered }) => {
      const state = crypto.randomBytes(16).toString('hex')
      pendingManifests.set(`oauth:${state}`, Date.now())
      const url = new URL('https://github.com/login/oauth/authorize')
      url.searchParams.set('client_id', clientId)
      url.searchParams.set('redirect_uri', callbackUrl)
      url.searchParams.set('state', state)
      return {
        url: url.toString(),
        state,
        callbackUrl,
        callbackRegistered: registered,
        note: registered
          ? '打开 url 授权即可'
          : `先把 ${callbackUrl} 加到 App 设置页（User authorization callback URL）再打开 url，否则 GitHub 会报 redirect_uri 不匹配`,
      }
    })
  }

  async function completeOAuth(code, state, origin) {
    const key = `oauth:${state}`
    const startedAt = pendingManifests.get(key)
    if (!startedAt) throw new Error('OAuth state 不匹配或已过期，请重新发起授权')
    if (Date.now() - startedAt > 30 * 60 * 1000) {
      pendingManifests.delete(key)
      throw new Error('OAuth 授权超时（30 分钟），请重新发起')
    }
    const app = await readApp()
    if (!app || !app.clientId || !app.clientSecret) throw new Error('缺少 App 的 client_id / client_secret')
    const callbackUrl = `${origin}${PREFIX}/oauth/callback`
    const response = await transport.request('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: app.clientId,
        client_secret: app.clientSecret,
        code,
        redirect_uri: callbackUrl,
      }),
    })
    const data = (() => {
      try {
        return JSON.parse(response.text || '{}')
      } catch {
        return {}
      }
    })()
    if (!data.access_token) {
      throw new Error(`换取用户令牌失败：${data.error_description || data.error || `HTTP ${response.status}`}`)
    }
    pendingManifests.delete(key)
    const now = Date.now()
    await writeRecord(OAUTH_CRED, {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || '',
      expiresAt: now + Number(data.expires_in || 28800) * 1000,
      refreshExpiresAt: data.refresh_token_expires_in ? now + Number(data.refresh_token_expires_in) * 1000 : null,
      scope: data.scope || '',
      addedAt: new Date().toISOString(),
    })
    authCache = null
    return { ok: true }
  }

  async function refreshOAuth() {
    const record = await readRecord(OAUTH_CRED)
    if (!record || !record.refreshToken) throw new Error('用户授权已失效且没有 refresh token，请重新授权')
    const app = await readApp()
    const response = await transport.request('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: app.clientId,
        client_secret: app.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: record.refreshToken,
      }),
    })
    const data = (() => {
      try {
        return JSON.parse(response.text || '{}')
      } catch {
        return {}
      }
    })()
    if (!data.access_token) throw new Error(`刷新用户令牌失败：${data.error_description || data.error || response.status}`)
    const now = Date.now()
    await writeRecord(OAUTH_CRED, {
      ...record,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || record.refreshToken,
      expiresAt: now + Number(data.expires_in || 28800) * 1000,
      refreshExpiresAt: data.refresh_token_expires_in ? now + Number(data.refresh_token_expires_in) * 1000 : record.refreshExpiresAt,
    })
    return readRecord(OAUTH_CRED)
  }

  async function oauthToken() {
    const record = await readRecord(OAUTH_CRED)
    if (!record || !record.accessToken) return ''
    if (record.expiresAt && Date.now() > record.expiresAt - 120000) {
      const fresh = await refreshOAuth().catch(() => null)
      if (fresh && fresh.accessToken) return fresh.accessToken
    }
    return record.accessToken
  }

  const pendingDevices = new Map()

  /**
   * Device flow: no redirect URI, so no port to pin and nothing to register in
   * the App settings beyond enabling "Device Flow" once.
   */
  async function deviceStart() {
    const app = await readApp()
    if (!app || !app.clientId) throw new Error('需要先注册 GitHub App（缺少 client_id）')
    const response = await transport.request('https://github.com/login/device/code', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: app.clientId }),
    })
    const data = (() => {
      try {
        return JSON.parse(response.text || '{}')
      } catch {
        return {}
      }
    })()
    if (!data.device_code) {
      const reason = /device flow/i.test(`${data.error || ''} ${data.error_description || ''}`)
        ? 'App 没有启用 Device Flow：到 App 设置页勾选「Enable Device Flow」保存后再试'
        : `申请设备码失败：${data.error_description || data.error || `HTTP ${response.status}`}`
      throw new Error(reason)
    }
    pendingDevices.set(data.device_code, {
      interval: Number(data.interval) || 5,
      startedAt: Date.now(),
      expiresIn: Number(data.expires_in) || 900,
    })
    return {
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUri: data.verification_uri,
      expiresIn: Number(data.expires_in) || 900,
      interval: Number(data.interval) || 5,
    }
  }

  async function devicePoll(deviceCode) {
    const app = await readApp()
    const entry = pendingDevices.get(deviceCode)
    if (!entry) throw new Error('这个设备码不在本进程里（插件可能重载过），请重新发起设备码授权')
    const response = await transport.request('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: app.clientId,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }),
    })
    const data = (() => {
      try {
        return JSON.parse(response.text || '{}')
      } catch {
        return {}
      }
    })()
    if (data.access_token) {
      const now = Date.now()
      await writeRecord(OAUTH_CRED, {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || '',
        expiresAt: now + Number(data.expires_in || 28800) * 1000,
        refreshExpiresAt: data.refresh_token_expires_in ? now + Number(data.refresh_token_expires_in) * 1000 : null,
        scope: data.scope || '',
        via: 'device',
        addedAt: new Date().toISOString(),
      })
      pendingDevices.delete(deviceCode)
      await writeRecord(AUTH_CRED, { kind: 'oauth' })
      authCache = null
      return { status: 'ok' }
    }
    const state = data.error || 'unknown'
    if (state === 'authorization_pending') return { status: 'pending' }
    if (state === 'slow_down') {
      pendingDevices.set(deviceCode, { ...entry, interval: entry.interval + 2 })
      return { status: 'pending', slowDown: true }
    }
    if (state === 'expired_token') {
      pendingDevices.delete(deviceCode)
      return { status: 'expired' }
    }
    if (state === 'access_denied') {
      pendingDevices.delete(deviceCode)
      return { status: 'denied' }
    }
    throw new Error(`设备码轮询失败：${data.error_description || state}`)
  }

  /**
   * Pick the connection to use. Order is App → PAT → environment unless the
   * profile pins one; the active choice is remembered in credentials.
   */
  async function resolveAuth() {
    if (authCache && Date.now() - authCache.at < 30000) return authCache.value
    const stored = await readRecord(AUTH_CRED).catch(() => undefined)
    const storedKind = stored && typeof stored.kind === 'string' ? stored.kind : ''
    const preferred = cfg.authMode !== 'auto' ? cfg.authMode : storedKind || 'auto'
    const order =
      preferred === 'app'
        ? ['app']
        : preferred === 'oauth'
          ? ['oauth']
          : preferred === 'pat'
            ? ['pat']
            : preferred === 'env'
              ? ['env']
              : ['app', 'oauth', 'pat', 'env']
    let value = { kind: 'none' }
    for (const kind of order) {
      if (kind === 'app') {
        const app = await readApp()
        if (!app) continue
        const installation = await selectedInstallation().catch(() => undefined)
        if (!installation) continue
        value = {
          kind: 'app',
          account: installation.account,
          installationId: installation.id,
          permissions: installation.permissions || {},
        }
        break
      }
      if (kind === 'oauth') {
        const token = await oauthToken().catch(() => '')
        if (!token) continue
        value = { kind: 'oauth', token, fingerprint: fingerprint(token) }
        break
      }
      if (kind === 'pat') {
        const token = await readPat()
        if (!token) continue
        value = { kind: 'pat', token, fingerprint: fingerprint(token) }
        break
      }
      if (kind === 'env') {
        const token = process.env[cfg.patEnvName] || ''
        if (!token) continue
        value = { kind: 'env', token, fingerprint: fingerprint(token), envName: cfg.patEnvName }
        break
      }
    }
    authCache = { at: Date.now(), value }
    return value
  }

  /**
   * What the active connection can do. An installation token is scoped by the
   * App's permissions and cannot read notifications or search code; a user token
   * can do both.
   */
  function capabilitiesOf(auth) {
    const none = {
      repoRead: false,
      repoWrite: false,
      pullWrite: false,
      issueWrite: false,
      actionsWrite: false,
      workflowsWrite: false,
      adminWrite: false,
      notifications: false,
      codeSearch: false,
      userLevel: false,
    }
    if (auth.kind === 'app') {
      const p = auth.permissions || {}
      return {
        ...none,
        repoRead: true,
        repoWrite: p.contents === 'write',
        pullWrite: p.pull_requests === 'write',
        issueWrite: p.issues === 'write',
        actionsWrite: p.actions === 'write',
        workflowsWrite: p.workflows === 'write',
        adminWrite: p.administration === 'write',
      }
    }
    if (auth.kind === 'oauth') {
      // A GitHub App user token is still an App token: it can search code, but
      // GitHub exposes notifications only to OAuth-app/PAT tokens.
      return {
        repoRead: true,
        repoWrite: true,
        pullWrite: true,
        issueWrite: true,
        actionsWrite: true,
        workflowsWrite: true,
        adminWrite: true,
        notifications: false,
        codeSearch: true,
        userLevel: true,
      }
    }
    if (auth.kind === 'pat' || auth.kind === 'env') {
      return {
        repoRead: true,
        repoWrite: true,
        pullWrite: true,
        issueWrite: true,
        actionsWrite: true,
        workflowsWrite: true,
        adminWrite: true,
        notifications: true,
        codeSearch: true,
        userLevel: true,
      }
    }
    return none
  }

  async function status() {
    const app = await readApp()
    const installError = []
    let networkFailure = null
    const installationsList = app
      ? await installations().catch((error) => {
          installError.push(errorMessage(error))
          if (error && error.code === 'NETWORK') networkFailure = error
          return []
        })
      : []
    const installation = app
      ? await selectedInstallation().catch((error) => {
          installError.push(errorMessage(error))
          if (error && error.code === 'NETWORK') networkFailure = error
          return undefined
        })
      : undefined
    // One transport failure produced two identical lines before; report each
    // distinct message once.
    const errors = Array.from(new Set(installError))
    const host = (() => {
      try {
        return new URL(cfg.baseUrl).hostname
      } catch {
        return 'api.github.com'
      }
    })()
    const network = app || networkFailure ? await describeDns(host) : { host, addresses: [], localRedirect: false, hint: '' }
    network.route = transport.state.lastRoute || ''
    network.preferred = transport.state.preferred || ''
    network.proxy = transport.state.proxy || ''
    network.attempts = transport.state.attempts || []
    // The hosts hijack only matters when we could NOT route around it.
    if (network.localRedirect) {
      network.hint =
        network.route === 'direct:public-dns'
          ? `${host} 在 hosts 里被指向本机地址，已自动改用公共 DNS 直连（当前线路 ${network.route}）。若想彻底干净，可以关掉加速工具或清理 hosts 中的 GitHub 条目。`
          : network.hint
    } else {
      network.hint = ''
    }
    const tokenReady = Boolean(installationTokenCache)
    // The active connection decides which capabilities the UI may offer.
    const authState = await resolveAuth().catch(() => ({ kind: 'none' }))
    const capabilities = capabilitiesOf(authState)
    let login = authState.account || ''
    let tokenScopes = []
    if ((authState.kind === 'pat' || authState.kind === 'env') && authState.token) {
      try {
        const me = await whoAmI(authState.token)
        login = me.login
        tokenScopes = me.scopes || []
      } catch (error) {
        installError.push(`当前令牌无效：${errorMessage(error)}`)
      }
    }
    const patToken = await readPat().catch(() => '')
    const oauthState = await readRecord(OAUTH_CRED).catch(() => undefined)
    const envToken = process.env[cfg.patEnvName] || ''
    // Real rate-limit headroom, so a panel user can see the wall before hitting it.
    let limits = null
    try {
      const now = Date.now()
      if (!rateLimitCache || now - rateLimitCache.at > 60000) {
        const json = await call('/rate_limit')
        rateLimitCache = { at: now, value: json }
      }
      const resources = (rateLimitCache.value && rateLimitCache.value.resources) || {}
      limits = Object.fromEntries(
        ['core', 'search', 'graphql']
          .filter((key) => resources[key])
          .map((key) => [
            key,
            {
              limit: resources[key].limit,
              remaining: resources[key].remaining,
              resetAt: resources[key].reset ? new Date(resources[key].reset * 1000).toISOString() : null,
            },
          ]),
      )
    } catch {
      limits = null
    }
    const base = {
      version: PLUGIN_VERSION,
      limits,
      apiBase: cfg.baseUrl,
      configured: Boolean(app),
      app: app
        ? {
            appId: app.appId,
            name: app.name || '',
            slug: app.slug || '',
            htmlUrl: app.htmlUrl || '',
            owner: app.owner || '',
            registeredAt: app.registeredAt || null,
            hasPrivateKey: Boolean(app.pem),
          }
        : null,
      installations: installationsList.map((item) => ({
        id: item.id,
        account: item.account,
        accountType: item.accountType,
        repositorySelection: item.repositorySelection,
      })),
      installationCount: installationsList.length,
      installation: installation
        ? { id: installation.id, account: installation.account, permissions: installation.permissions || {} }
        : null,
      installationToken: tokenReady && installationTokenCache
        ? { expiresAt: new Date(installationTokenCache.expiresAt).toISOString() }
        : null,
      publish: { branch: cfg.publishBranch, topic: cfg.topic, marketIndexUrls: cfg.marketIndexUrls },
      authMode: cfg.authMode,
      auth: {
        kind: authState.kind,
        account: login,
        scopes: tokenScopes,
        capabilities,
        readOnly: cfg.readOnly || !capabilities.repoWrite,
        readOnlyReason: cfg.readOnly
          ? '配置里把 readOnly 设成了 true'
          : !capabilities.repoWrite
            ? '当前连接没有写权限（App 只读安装，或令牌是只读的）'
            : '',
      },
      connections: {
        app: Boolean(app),
        oauth: {
          configured: Boolean(oauthState && oauthState.accessToken),
          expiresAt: oauthState && oauthState.expiresAt ? new Date(oauthState.expiresAt).toISOString() : null,
        },
        pat: { configured: Boolean(patToken), fingerprint: patToken ? fingerprint(patToken) : '' },
        env: { name: cfg.patEnvName, present: Boolean(envToken), fingerprint: envToken ? fingerprint(envToken) : '' },
      },
      errors,
      network,
    }
    if (authState.kind !== 'app') return base
    if (!app || !installation) return base
    try {
      const viewer = await call('/installation/repositories?per_page=1')
      return {
        ...base,
        // The call above is what mints the installation token, so read the cache
        // again instead of reporting the pre-call state.
        installationToken: installationTokenCache
          ? { expiresAt: new Date(installationTokenCache.expiresAt).toISOString() }
          : null,
        repositoryCount: typeof viewer.total_count === 'number' ? viewer.total_count : null,
      }
    } catch (error) {
      return { ...base, error: errorMessage(error) }
    }
  }

  async function listRepositories(query) {
    const json = await call('/installation/repositories?per_page=100')
    const items = (json.repositories || []).map((repo) => ({
      id: repo.id,
      fullName: repo.full_name,
      owner: repo.owner ? repo.owner.login : '',
      name: repo.name,
      private: Boolean(repo.private),
      description: repo.description || '',
      defaultBranch: repo.default_branch || 'main',
      updatedAt: repo.updated_at || null,
      topics: Array.isArray(repo.topics) ? repo.topics : [],
    }))
    const needle = String(query || '').toLowerCase()
    const filtered = needle ? items.filter((repo) => repo.fullName.toLowerCase().includes(needle)) : items
    return { total: json.total_count || items.length, returned: filtered.length, items: filtered }
  }

  function repoPath(owner, name) {
    if (!owner || !name) throw new Error('需要 owner 与 name')
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  }

  async function readTree(owner, name, ref) {
    const repo = repoPath(owner, name)
    const meta = await call(repo)
    const branch = ref || meta.default_branch || 'main'
    const tree = await call(`${repo}/git/trees/${encodeURIComponent(branch)}`)
    const entries = (tree.tree || [])
      .slice(0, 1000)
      .map((entry) => ({ path: entry.path, type: entry.type, size: entry.size ?? null, sha: entry.sha }))
    return { owner, name, ref: branch, truncated: Boolean(tree.truncated), returned: entries.length, entries }
  }

  async function readFile(owner, name, filePath, ref) {
    const repo = repoPath(owner, name)
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : ''
    const json = await call(`${repo}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}${query}`)
    if (Array.isArray(json)) throw new Error(`${filePath} 是目录，请用 gh_tree`)
    const text =
      json.encoding === 'base64' && json.content ? Buffer.from(json.content, 'base64').toString('utf8') : ''
    return { path: json.path, sha: json.sha, size: json.size, truncated: false, text }
  }

  async function writeFile(owner, name, filePath, text, message, sha, branch) {
    const repo = repoPath(owner, name)
    const body = {
      message: message || `chore: update ${filePath}`,
      content: Buffer.from(text, 'utf8').toString('base64'),
    }
    if (sha) body.sha = sha
    if (branch) body.branch = branch
    const json = await call(`${repo}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}`, {
      method: 'PUT',
      body,
    })
    return {
      path: json.content ? json.content.path : filePath,
      sha: json.content ? json.content.sha : null,
      commit: json.commit ? json.commit.sha : null,
    }
  }

  async function listIssues(owner, name, state) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/issues?state=${state || 'open'}&per_page=30`)
    const items = (Array.isArray(json) ? json : []).map((item) => ({
      number: item.number,
      title: item.title,
      state: item.state,
      user: item.user ? item.user.login : '',
      labels: (item.labels || []).map((label) => (typeof label === 'string' ? label : label.name)),
      isPullRequest: Boolean(item.pull_request),
      comments: item.comments,
      updatedAt: item.updated_at,
      htmlUrl: item.html_url,
    }))
    return { returned: items.length, items }
  }

  async function createIssue(owner, name, title, body) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/issues`, { method: 'POST', body: { title, body: body || '' } })
    return { number: json.number, title: json.title, htmlUrl: json.html_url }
  }

  async function commentIssue(owner, name, number, body) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/issues/${number}/comments`, { method: 'POST', body: { body } })
    return { id: json.id, htmlUrl: json.html_url }
  }

  async function listPulls(owner, name, state) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/pulls?state=${state || 'open'}&per_page=30`)
    const items = (Array.isArray(json) ? json : []).map((item) => ({
      number: item.number,
      title: item.title,
      state: item.state,
      draft: Boolean(item.draft),
      user: item.user ? item.user.login : '',
      head: item.head ? item.head.ref : '',
      base: item.base ? item.base.ref : '',
      mergeableState: item.mergeable_state || '',
      updatedAt: item.updated_at,
      htmlUrl: item.html_url,
    }))
    return { returned: items.length, items }
  }

  async function createPull(owner, name, head, base, title, body) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/pulls`, { method: 'POST', body: { head, base, title, body: body || '' } })
    return { number: json.number, htmlUrl: json.html_url, state: json.state }
  }

  async function mergePull(owner, name, number, method) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/pulls/${number}/merge`, {
      method: 'PUT',
      body: { merge_method: method || 'squash' },
    })
    return { merged: Boolean(json.merged), message: json.message || '', sha: json.sha || null }
  }

  async function listRuns(owner, name) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/actions/runs?per_page=15`)
    const runs = json.workflow_runs || []
    return {
      total: json.total_count || runs.length,
      items: runs.map((run) => ({
        id: run.id,
        name: run.name,
        status: run.status,
        conclusion: run.conclusion,
        branch: run.head_branch,
        event: run.event,
        createdAt: run.created_at,
        htmlUrl: run.html_url,
      })),
    }
  }

  async function rerunWorkflow(owner, name, runId) {
    const repo = repoPath(owner, name)
    await call(`${repo}/actions/runs/${runId}/rerun`, { method: 'POST' })
    return { ok: true, runId }
  }

  const BATCH_OPS = ['label', 'close', 'reopen', 'comment', 'rerun']

  /**
   * Sequential batch execution. Every item goes through call(), so the readOnly
   * guard, the capability check and the audit trail apply exactly as they do for
   * a single action; one failing target never aborts the rest.
   */
  const STALE_DAYS = 14

  /** Read-only overview: four columns plus counts, stale items and top authors. */
  async function board(owner, name) {
    const repo = repoPath(owner, name)
    const [openIssues, closedIssues, openPulls, closedPulls] = await Promise.all([
      call(`${repo}/issues?state=open&per_page=100`),
      call(`${repo}/issues?state=closed&per_page=30`),
      call(`${repo}/pulls?state=open&per_page=100`),
      call(`${repo}/pulls?state=closed&per_page=30`),
    ])
    const shape = (item, kind) => ({
      kind,
      number: item.number,
      title: item.title,
      user: item.user ? item.user.login : '',
      labels: (item.labels || []).map((label) => (typeof label === 'string' ? label : label.name)),
      updatedAt: item.updated_at,
      htmlUrl: item.html_url,
      draft: Boolean(item.draft),
    })
    const issuesOf = (list) => (Array.isArray(list) ? list.filter((item) => !item.pull_request) : [])
    const columns = [
      { id: 'openIssues', items: issuesOf(openIssues).map((item) => shape(item, 'issue')) },
      { id: 'openPulls', items: (Array.isArray(openPulls) ? openPulls : []).map((item) => shape(item, 'pull')) },
      { id: 'closed', items: issuesOf(closedIssues).map((item) => shape(item, 'issue')) },
      { id: 'merged', items: (Array.isArray(closedPulls) ? closedPulls : []).map((item) => shape(item, 'pull')) },
    ]
    const cutoff = Date.now() - STALE_DAYS * 24 * 60 * 60 * 1000
    const openItems = [...columns[0].items, ...columns[1].items]
    const stale = openItems.filter((item) => {
      const at = Date.parse(item.updatedAt || '')
      return Number.isFinite(at) && at < cutoff
    })
    const authors = {}
    for (const item of openItems) {
      if (!item.user) continue
      authors[item.user] = (authors[item.user] || 0) + 1
    }
    return {
      columns,
      stats: {
        openIssues: columns[0].items.length,
        openPulls: columns[1].items.length,
        closedIssues: columns[2].items.length,
        mergedPulls: columns[3].items.length,
        staleDays: STALE_DAYS,
        stale: stale.length,
        authors: Object.entries(authors)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([user, count]) => ({ user, count })),
      },
    }
  }

  async function runBatch(options = {}) {
    const op = String(options.op || '')
    if (!BATCH_OPS.includes(op)) throw new Error(`op 必须是 ${BATCH_OPS.join(' / ')}`)
    const targets = Array.isArray(options.targets) ? options.targets.slice(0, 50) : []
    if (!targets.length) throw new Error('targets 不能为空')
    if (targets.length === 50 && Array.isArray(options.targets) && options.targets.length > 50) {
      throw new Error('一次最多 50 个目标，请分批执行')
    }
    const params = options.params && typeof options.params === 'object' ? options.params : {}
    const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, Math.min(2000, options.delayMs)) : 300
    if (op === 'label' && (!Array.isArray(params.labels) || !params.labels.length)) throw new Error('label 需要 params.labels')
    if (op === 'comment' && !String(params.body || '').trim()) throw new Error('comment 需要 params.body')
    const results = []
    for (const [index, target] of targets.entries()) {
      if (index && delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs))
      const owner = String(target.owner || '')
      const name = String(target.name || target.repo || '')
      const number = Number(target.number || 0)
      const runId = Number(target.runId || 0)
      const label = runId ? `${owner}/${name} run ${runId}` : `${owner}/${name}#${number}`
      try {
        if (!owner || !name) throw new Error('缺少 owner/repo')
        const repo = repoPath(owner, name)
        let detail = ''
        if (op === 'label') {
          const labels = params.labels.map(String)
          await call(`${repo}/issues/${number}/labels`, { method: 'POST', body: { labels } })
          detail = labels.join(', ')
        } else if (op === 'close' || op === 'reopen') {
          if (!number) throw new Error('缺少 issue 编号')
          await call(`${repo}/issues/${number}`, { method: 'PATCH', body: { state: op === 'close' ? 'closed' : 'open' } })
          detail = op === 'close' ? 'closed' : 'reopened'
        } else if (op === 'comment') {
          if (!number) throw new Error('缺少 issue 编号')
          await call(`${repo}/issues/${number}/comments`, { method: 'POST', body: { body: String(params.body) } })
          detail = 'comment posted'
        } else if (op === 'rerun') {
          if (!runId) throw new Error('缺少 runId')
          await call(`${repo}/actions/runs/${runId}/rerun`, { method: 'POST' })
          detail = 'rerun requested'
        }
        results.push({ target: label, ok: true, detail })
      } catch (error) {
        results.push({ target: label, ok: false, detail: errorMessage(error) })
      }
    }
    const ok = results.filter((item) => item.ok).length
    return { op, total: results.length, ok, failed: results.length - ok, results }
  }

  async function listNotifications(options = {}) {
    const query = new URLSearchParams({ per_page: String(Math.min(100, options.limit || 30)) })
    if (options.all) query.set('all', 'true')
    if (options.participating) query.set('participating', 'true')
    const json = await call(`/notifications?${query.toString()}`)
    const items = (Array.isArray(json) ? json : []).map((item) => ({
      id: item.id,
      reason: item.reason,
      unread: item.unread,
      title: item.subject ? item.subject.title : '',
      type: item.subject ? item.subject.type : '',
      apiUrl: item.subject ? item.subject.url : '',
      htmlUrl: item.subject && item.subject.latest_comment_url ? item.subject.latest_comment_url.replace('/pulls/', '/pull/').replace(/\/comments\/.*$/, '') : '',
      repo: item.repository ? item.repository.full_name : '',
      updatedAt: item.updated_at,
    }))
    return { count: items.length, unread: items.filter((item) => item.unread).length, items }
  }

  async function markNotificationsRead(options = {}) {
    if (options.all) {
      await call('/notifications', { method: 'PUT', body: { last_read_at: new Date().toISOString(), read: true } })
      return { ok: true, scope: 'all' }
    }
    const ids = Array.isArray(options.ids) ? options.ids : []
    if (!ids.length) throw new Error('需要 ids 或 all: true')
    for (const id of ids) {
      await call(`/notifications/threads/${encodeURIComponent(id)}`, { method: 'PATCH' })
    }
    return { ok: true, scope: 'ids', count: ids.length }
  }

  async function searchCode(query, options = {}) {
    const text = String(query || '').trim()
    if (!text) throw new Error('搜索词不能为空')
    const scope = options.owner && options.name ? ` repo:${options.owner}/${options.name}` : ''
    const response = await call(`/search/code?q=${encodeURIComponent(text + scope)}&per_page=${Math.min(50, options.limit || 20)}`)
    const items = (response.items || []).map((item) => ({
      path: item.path,
      repo: item.repository ? item.repository.full_name : '',
      htmlUrl: item.html_url,
      sha: item.sha,
    }))
    return { total: response.total_count || items.length, returned: items.length, items }
  }

  async function listReleases(owner, name) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/releases?per_page=30`)
    return {
      items: (Array.isArray(json) ? json : []).map((item) => ({
        id: item.id,
        tag: item.tag_name,
        name: item.name || item.tag_name,
        draft: Boolean(item.draft),
        prerelease: Boolean(item.prerelease),
        publishedAt: item.published_at,
        htmlUrl: item.html_url,
        assets: (item.assets || []).map((asset) => ({ name: asset.name, size: asset.size, url: asset.browser_download_url })),
      })),
    }
  }

  async function listCommits(owner, name, options = {}) {
    const repo = repoPath(owner, name)
    const query = new URLSearchParams({ per_page: String(Math.min(100, options.limit || 20)) })
    if (options.ref) query.set('sha', options.ref)
    const json = await call(`${repo}/commits?${query.toString()}`)
    return {
      items: (Array.isArray(json) ? json : []).map((item) => ({
        sha: item.sha,
        short: String(item.sha || '').slice(0, 7),
        message: item.commit ? String(item.commit.message || '').split('\n')[0] : '',
        author: item.commit && item.commit.author ? item.commit.author.name : '',
        date: item.commit && item.commit.author ? item.commit.author.date : '',
        htmlUrl: item.html_url,
      })),
    }
  }

  async function compareRefs(owner, name, base, head) {    const repo = repoPath(owner, name)
    if (!base || !head) throw new Error('需要 base 与 head')
    const json = await call(`${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`)
    return {
      status: json.status,
      aheadBy: json.ahead_by,
      behindBy: json.behind_by,
      totalCommits: json.total_commits,
      commits: (json.commits || []).map((item) => ({
        short: String(item.sha || '').slice(0, 7),
        message: item.commit ? String(item.commit.message || '').split('\n')[0] : '',
      })),
      files: (json.files || []).map((file) => ({ path: file.filename, additions: file.additions, deletions: file.deletions })),
    }
  }

  async function pullDetail(owner, name, number) {
    const repo = repoPath(owner, name)
    const [pull, files] = await Promise.all([
      call(`${repo}/pulls/${number}`),
      call(`${repo}/pulls/${number}/files?per_page=100`),
    ])
    return {
      number: pull.number,
      title: pull.title,
      state: pull.state,
      draft: Boolean(pull.draft),
      user: pull.user ? pull.user.login : '',
      head: pull.head ? pull.head.ref : '',
      base: pull.base ? pull.base.ref : '',
      mergeable: pull.mergeable,
      mergeableState: pull.mergeable_state || '',
      additions: pull.additions,
      deletions: pull.deletions,
      changedFiles: pull.changed_files,
      body: pull.body || '',
      htmlUrl: pull.html_url,
      updatedAt: pull.updated_at,
      files: (Array.isArray(files) ? files : []).map((file) => ({
        path: file.filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch ? String(file.patch).slice(0, 6000) : '',
      })),
    }
  }

  async function addPullComment(owner, name, number, body, line) {
    const repo = repoPath(owner, name)
    if (!body || !String(body).trim()) throw new Error('评论内容不能为空')
    if (line && line.path) {
      const json = await call(`${repo}/pulls/${number}/comments`, {
        method: 'POST',
        body: { body, path: line.path, line: Number(line.number), side: line.side || 'RIGHT' },
      })
      return { id: json.id, inline: true, htmlUrl: json.html_url }
    }
    const json = await call(`${repo}/issues/${number}/comments`, { method: 'POST', body: { body } })
    return { id: json.id, inline: false, htmlUrl: json.html_url }
  }

  async function submitReview(owner, name, number, event, body) {
    const allowed = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT']
    if (!allowed.includes(event)) throw new Error(`event 必须是 ${allowed.join(' / ')}`)
    if (event === 'REQUEST_CHANGES' && !String(body || '').trim()) {
      throw new Error('请求修改必须写理由')
    }
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/pulls/${number}/reviews`, { method: 'POST', body: { event, body: body || '' } })
    return { id: json.id, state: json.state, htmlUrl: json.html_url }
  }

  async function updateIssue(owner, name, number, patch) {
    const repo = repoPath(owner, name)
    const body = {}
    for (const key of ['title', 'body', 'state', 'state_reason', 'milestone']) {
      if (patch[key] !== undefined) body[key] = patch[key]
    }
    if (Array.isArray(patch.labels)) body.labels = patch.labels
    if (Array.isArray(patch.assignees)) body.assignees = patch.assignees
    if (Object.keys(body).length === 0) throw new Error('没有要修改的字段')
    const json = await call(`${repo}/issues/${number}`, { method: 'PATCH', body })
    return {
      number: json.number,
      title: json.title,
      state: json.state,
      labels: (json.labels || []).map((label) => (typeof label === 'string' ? label : label.name)),
      assignees: (json.assignees || []).map((item) => item.login),
      htmlUrl: json.html_url,
    }
  }

  async function listWorkflows(owner, name) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/actions/workflows?per_page=50`)
    return {
      items: (json.workflows || []).map((item) => ({
        id: item.id,
        name: item.name,
        path: item.path,
        state: item.state,
        htmlUrl: item.html_url,
      })),
    }
  }

  async function dispatchNamedWorkflow(owner, name, workflow, ref, inputs) {
    const repo = repoPath(owner, name)
    if (!workflow) throw new Error('需要 workflow（文件名或 id）')
    await call(`${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, {
      method: 'POST',
      body: { ref: ref || 'main', ...(inputs && Object.keys(inputs).length ? { inputs } : {}) },
    })
    return { dispatched: true, workflow, ref: ref || 'main', inputs: inputs || {} }
  }

  async function runLog(owner, name, runId, tailLines = 120) {
    const repo = repoPath(owner, name)
    // A log download is a read of the run, so it must work with any connection,
    // not only an App installation token.
    const current = await resolveAuth()
    const token = current.kind === 'app' ? await installationToken() : current.token
    if (!token) throw new GhError(401, 'AUTH_MISSING', '还没有可用的 GitHub 连接')
    // The archive answers 302 to a signed objects.githubusercontent.com URL, and
    // both hosts are hijacked on some machines, so follow the redirect through
    // the same resilient transport instead of global fetch.
    let url = `${cfg.baseUrl}${repo}/actions/runs/${runId}/logs`
    let withAuth = true
    let response = null
    for (let hop = 0; hop < 5; hop++) {
      response = await transport.request(url, {
        headers: withAuth ? { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } : { Accept: '*/*' },
        binary: true,
      })
      const location = response.headers && response.headers.location
      if (response.status >= 300 && response.status < 400 && location) {
        url = new URL(location, url).href
        withAuth = new URL(url).hostname === new URL(cfg.baseUrl).hostname
        continue
      }
      break
    }
    if (!response || response.status !== 200 || !response.buffer) {
      throw new GhError(response ? response.status : 0, 'LOG_UNAVAILABLE', `取日志失败（HTTP ${response ? response.status : '?'}）`)
    }
    const entries = unzipEntries(response.buffer)
    const pick =
      entries.find((entry) => /Publish\.txt$/i.test(entry.name)) ||
      entries.find((entry) => /\.txt$/i.test(entry.name)) ||
      entries[entries.length - 1]
    const lines = pick ? pick.text.split('\n') : []
    return {
      runId,
      files: entries.map((entry) => entry.name),
      name: pick ? pick.name : '',
      tail: lines.slice(-Math.max(10, Math.min(2000, tailLines))).join('\n'),
    }
  }

  return {
    call,
    installToken: installationToken,
    status,
    installations,
    selectedInstallation,
    resolveAuth,
    capabilitiesOf,
    whoAmI,
    fingerprint,
    useConnection: async (kind) => {
      if (!['app', 'oauth', 'pat', 'env'].includes(kind)) throw new Error(`未知连接类型：${kind}`)
      if (kind === 'app') {
        const app = await readApp()
        if (!app) throw new Error('还没有注册 GitHub App')
        const installation = await selectedInstallation()
        if (!installation) throw new Error('App 还没有安装到任何账号')
      }
      if (kind === 'oauth' && !(await oauthToken().catch(() => ''))) throw new Error('还没有完成 App 用户授权')
      if (kind === 'pat' && !(await readPat())) throw new Error('还没有保存个人访问令牌')
      if (kind === 'env' && !process.env[cfg.patEnvName]) throw new Error(`环境变量 ${cfg.patEnvName} 没有设置`)
      await writeRecord(AUTH_CRED, { kind })
      authCache = null
      return resolveAuth()
    },
    setPat: async (token) => {
      const value = String(token || '').trim()
      if (!value) throw new Error('令牌不能为空')
      const me = await whoAmI(value)
      await writeRecord(PAT_CRED, { token: value, login: me.login, scopes: me.scopes, addedAt: new Date().toISOString() })
      await writeRecord(AUTH_CRED, { kind: 'pat' })
      authCache = null
      return { login: me.login, fingerprint: fingerprint(value), scopes: me.scopes }
    },
    clearPat: async () => {
      await deleteRecord(PAT_CRED)
      const stored = await readRecord(AUTH_CRED).catch(() => undefined)
      if (stored && stored.kind === 'pat') await writeRecord(AUTH_CRED, { kind: 'app' })
      authCache = null
      return { ok: true }
    },
    selectInstallation: async (id) => {
      const list = await installations()
      const match = list.find((item) => String(item.id) === String(id))
      if (!match) throw new Error(`找不到 installation ${id}`)
      await writeRecord(INSTALL_CRED, match)
      installationTokenCache = null
      return match
    },
    beginManifest,
    completeManifest,
    deviceStart,
    devicePoll,
    beginOAuth,
    completeOAuth,
    clearOAuth: async () => {
      await deleteRecord(OAUTH_CRED)
      const stored = await readRecord(AUTH_CRED).catch(() => undefined)
      if (stored && stored.kind === 'oauth') await writeRecord(AUTH_CRED, { kind: 'app' })
      authCache = null
      return { ok: true }
    },
    resetApp,
    appConfigured: async () => Boolean(await readApp()),
    waitForCredentials,
    readRecord,
    writeRecord,
    listRepositories,
    readTree,
    readFile,
    writeFile,
    listIssues,
    createIssue,
    commentIssue,
    listPulls,
    createPull,
    mergePull,
    listRuns,
    rerunWorkflow,
    pullDetail,
    addPullComment,
    submitReview,
    updateIssue,
    listWorkflows,
    dispatchNamedWorkflow,
    runLog,
    listNotifications,
    markNotificationsRead,
    searchCode,
    listReleases,
    listCommits,
    compareRefs,
    runBatch,
    board,
  }
}

/* ------------------------------------------------------------------ */
/* Plugin preflight and publishing                                     */
/* ------------------------------------------------------------------ */

async function exists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}


function findSecrets(files) {
  const hits = []
  for (const file of files) {
    if (!/\.(js|mjs|cjs|ts|tsx|jsx|json|ya?ml|md|txt|env|sh|ps1|ini|toml)$/i.test(file.path) && !file.path.includes('.env')) {
      continue
    }
    const text = file.content.toString('utf8')
    for (const [name, pattern] of SECRET_PATTERNS) {
      const match = pattern.exec(text)
      if (!match) continue
      const line = text.slice(0, match.index).split('\n').length
      hits.push({ file: file.path, line, kind: name })
    }
  }
  return hits
}

async function preflight(dir, gh, cfg) {
  const checks = []
  const add = (id, level, title, detail) => checks.push({ id, level, title, detail: detail || '' })
  const root = path.resolve(dir)
  const packagePath = path.join(root, 'package.json')

  if (!(await exists(root))) {
    add('dir', 'block', '插件目录不存在', root)
    return { dir: root, checks, ready: false }
  }
  if (!(await exists(packagePath))) {
    add('package.json', 'block', '根目录缺 package.json', '')
    return { dir: root, checks, ready: false }
  }

  let pkg = null
  try {
    // Strip a UTF-8 BOM: several Windows editors write one and JSON.parse rejects it.
    pkg = JSON.parse((await fs.readFile(packagePath, 'utf8')).replace(/^\uFEFF/, ''))
    add('package.json', 'pass', 'package.json 可解析', `${pkg.name || '未命名'}@${pkg.version || '?'}`)
  } catch (error) {
    add('package.json', 'block', 'package.json 不是合法 JSON', errorMessage(error))
    return { dir: root, checks, ready: false }
  }

  if (!pkg.name) add('name', 'block', '缺少 name 字段', '')
  else add('name', 'pass', '包名', String(pkg.name))
  if (!semverCore(pkg.version)) add('version', 'block', 'version 不是 semver', String(pkg.version || ''))
  else add('version', 'pass', '版本号', String(pkg.version))

  const patchPath = pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch ? pkg.dsh.bundle.patch : ''
  if (!patchPath) add('bundle.patch', 'block', '未声明 dsh.bundle.patch', '这不是一个 DSH bundle')
  else if (!(await exists(path.join(root, patchPath)))) add('bundle.patch', 'block', 'patch 文件不存在', patchPath)
  else add('bundle.patch', 'pass', 'bundle patch', patchPath)

  // Bundles may declare the Host entry through exports instead of main.
  const dotExport = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports['.'] : pkg.exports
  const mainEntry =
    typeof pkg.main === 'string' && pkg.main
      ? pkg.main
      : typeof dotExport === 'string'
        ? dotExport
        : dotExport && typeof dotExport === 'object' && typeof dotExport.default === 'string'
          ? dotExport.default
          : ''
  if (mainEntry) {
    if (await exists(path.join(root, mainEntry))) add('entry', 'pass', '入口文件存在', mainEntry)
    else add('entry', 'block', '入口文件不存在', mainEntry)
  } else {
    add('entry', 'warn', '未声明 main 或 exports["."] 入口', '发布前确认 exports 指向真实文件')
  }

  if (pkg.dsh && pkg.dsh.client) {
    const clientFile = typeof pkg.exports === 'object' && pkg.exports['./client'] ? pkg.exports['./client'] : './client.js'
    const resolved = typeof clientFile === 'string' ? clientFile : clientFile.default || ''
    if (resolved && (await exists(path.join(root, resolved)))) add('client', 'pass', '客户端入口存在', resolved)
    else add('client', 'block', 'dsh.client 声明的客户端入口不存在', resolved || '')
  }

  for (const [file, level, title] of [
    ['README.md', 'warn', '缺 README.md'],
    ['LICENSE', 'warn', '缺 LICENSE'],
    ['.gitignore', 'warn', '缺 .gitignore'],
  ]) {
    if (!(await exists(path.join(root, file)))) add(file, level, title, '')
  }

  const collected = await collectFiles(root, cfg.maxPushBytes)
  if (collected.denied.length) {
    add(
      'denied-files',
      'block',
      `发现 ${collected.denied.length} 个不应发布的敏感文件`,
      `${collected.denied.slice(0, 6).join(', ')}（按文件名拦截，不依赖内容格式）`,
    )
  } else {
    add('denied-files', 'pass', '没有 .env / .npmrc / 私钥类文件', '')
  }
  if (collected.truncated) {
    add('files', 'block', '文件数超过 300，已中止', '请先排除 dist/ 等生成物，或分批发布')
  }
  const secrets = findSecrets(collected.files)
  if (secrets.length) {
    add(
      'secrets',
      'block',
      `检出 ${secrets.length} 处疑似密钥`,
      secrets.slice(0, 5).map((hit) => `${hit.file}:${hit.line} ${hit.kind}`).join('; '),
    )
  } else {
    add('secrets', 'pass', '未检出疑似密钥', `扫描 ${collected.files.length} 个文件`)
  }

  const hardPaths = []
  for (const file of collected.files) {
    if (!/\.(js|mjs|ts|json|md)$/.test(file.path)) continue
    const text = file.content.toString('utf8')
    const match = /[A-Za-z]:\\\\Users\\\\|[A-Za-z]:\\Users\\|\/Users\/[A-Za-z0-9._-]+\//.exec(text)
    if (match) hardPaths.push(file.path)
  }
  if (hardPaths.length) add('local-paths', 'warn', '代码里出现本机绝对路径', hardPaths.slice(0, 5).join(', '))

  add(
    'files',
    collected.truncated ? 'block' : 'info',
    `待推送 ${collected.files.length} 个文件`,
    fmtBytes(collected.total) +
      (collected.skipped ? `（跳过 ${collected.skipped} 个大文件）` : '') +
      (collected.truncated ? '（已达到 300 个上限）' : ''),
  )

  if (gh) {
    try {
      const probe = await httpGetJson(`https://registry.npmjs.org/${encodeURIComponent(pkg.name)}`)
      if (probe.status === 200) {
        const data = JSON.parse(probe.text || '{}')
        const latest = data['dist-tags'] ? data['dist-tags'].latest : ''
        if (latest === pkg.version) {
          add('npm', 'block', 'npm 上已存在同名同版本', `${pkg.name}@${latest}`)
        } else {
          add('npm', 'info', 'npm 上已存在该包', `latest ${latest}`)
        }
      } else if (probe.status === 404) {
        add('npm', 'pass', 'npm 上没有同名包', pkg.name)
      } else {
        add('npm', 'info', 'npm 查询未确认', `HTTP ${probe.status}`)
      }
    } catch (error) {
      add('npm', 'info', 'npm 查询失败', errorMessage(error))
    }
  }

  const ready = !checks.some((check) => check.level === 'block')
  return { dir: root, package: { name: pkg.name, version: pkg.version }, files: collected.files.length, checks, ready }
}

async function ensureRepo(gh, owner, name) {
  try {
    const repo = await gh.call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`)
    return repo
  } catch (error) {
    if (error.status === 404) {
      throw new GhError(
        404,
        'REPO_MISSING',
        `仓库 ${owner}/${name} 不存在或未授权给当前安装：先到 GitHub 建仓并把该仓库加入 App 的授权范围（https://github.com/new?name=${encodeURIComponent(name)}）`,
      )
    }
    throw error
  }
}

/**
 * Retry a Git Data write on 5xx only. Blobs, trees and commits are
 * content-addressed, so re-sending one is harmless — unlike an issue or a
 * comment, which is why gh.call() itself does not retry writes.
 */
async function gitWrite(gh, pathname, options = {}, attempts = 3) {
  let lastError = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
    try {
      return await gh.call(pathname, options)
    } catch (error) {
      const status = error && error.status
      if (typeof status === 'number' && status >= 500) {
        lastError = error
        continue
      }
      throw error
    }
  }
  throw lastError
}

async function pushFiles(gh, owner, name, branch, files, message) {
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const repo = repoPath
  const encodePath = (filePath) => String(filePath).split('/').map(encodeURIComponent).join('/')
  let baseCommitSha = null
  let baseTreeSha = null
  let bootstrapped = false
  let stage = 'read-ref'
  try {
    stage = 'read-ref'
    let ref = null
    try {
      ref = await gh.call(`${repo}/git/ref/heads/${encodeURIComponent(branch)}`)
    } catch (error) {
      // A missing branch answers 404; a repository with no commit at all answers
      // 409 "Git Repository is empty.". Both mean "no base to build on".
      const empty = error.status === 409 || /repository is empty/i.test(String(error.message || ''))
      if (error.status !== 404 && !empty) throw error
      if (empty) bootstrapped = true
      ref = null
    }
    baseCommitSha = ref && ref.object ? ref.object.sha : null

    // The Git Data API refuses to create blobs in a repository without commits,
    // so seed one file through the contents API first and then build on it.
    if (!baseCommitSha && bootstrapped) {
      stage = 'bootstrap-empty-repo'
      const seed =
        files.find((file) => /^readme\.md$/i.test(file.path)) ||
        files.find((file) => /^\.gitignore$/i.test(file.path)) ||
        files[0] || { path: '.gitkeep', content: Buffer.from('') }
      await gh.call(`${repo}/contents/${encodePath(seed.path)}`, {
        method: 'PUT',
        body: { message: message || 'chore: initial commit', content: seed.content.toString('base64') },
      })
      stage = 'resync-after-bootstrap'
      const meta = await gh.call(repo)
      const defaultBranch = meta.default_branch || branch
      const seedRef = await gh.call(`${repo}/git/ref/heads/${encodeURIComponent(defaultBranch)}`)
      const seedSha = seedRef.object ? seedRef.object.sha : null
      if (!seedSha) throw new Error(`初始化后仍读不到 ${defaultBranch} 分支`)
      if (defaultBranch !== branch) {
        await gh.call(`${repo}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${branch}`, sha: seedSha } })
      }
      baseCommitSha = seedSha
      const seedCommit = await gh.call(`${repo}/git/commits/${seedSha}`)
      baseTreeSha = seedCommit.tree ? seedCommit.tree.sha : null
    }

    if (baseCommitSha && !baseTreeSha) {
      stage = 'read-base-commit'
      const base = await gh.call(`${repo}/git/commits/${baseCommitSha}`)
      baseTreeSha = base.tree ? base.tree.sha : null
    }

    stage = 'create-blobs'
    const blobs = []
    for (const file of files) {
      const blob = await gitWrite(gh, `${repo}/git/blobs`, {
        method: 'POST',
        body: { content: file.content.toString('base64'), encoding: 'base64' },
      })
      blobs.push(blob.sha)
    }

    stage = 'create-tree'
    const entries = files.map((file, index) => ({
      path: file.path,
      // Keep executable files executable; everything else stays 100644.
      mode: file.mode || '100644',
      type: 'blob',
      sha: blobs[index],
    }))
    let deleted = 0
    if (baseTreeSha) {
      // A tree with base_tree is a patch: without explicit `sha: null` entries,
      // files deleted locally stay in the repository forever.
      stage = 'diff-remote-tree'
      const remote = await gh.call(`${repo}/git/trees/${baseTreeSha}?recursive=1`).catch(() => null)
      const remotePaths =
        remote && Array.isArray(remote.tree) ? remote.tree.filter((item) => item.type === 'blob').map((item) => item.path) : []
      const local = new Set(files.map((file) => file.path))
      const stale = remotePaths.filter(
        (filePath) => !local.has(filePath) && !isDeniedFile(filePath) && !isProtectedRemotePath(filePath),
      )
      deleted = stale.length
      for (const filePath of stale) {
        entries.push({ path: filePath, mode: '100644', type: 'blob', sha: null })
      }
    }
    const treeBody = { tree: entries }
    if (baseTreeSha) treeBody.base_tree = baseTreeSha
    const tree = await gitWrite(gh, `${repo}/git/trees`, { method: 'POST', body: treeBody })

    stage = 'create-commit'
    const commitBody = { message, tree: tree.sha }
    if (baseCommitSha) commitBody.parents = [baseCommitSha]
    const commit = await gitWrite(gh, `${repo}/git/commits`, { method: 'POST', body: commitBody })

    stage = 'update-ref'
    if (baseCommitSha) {
      await gh.call(`${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: 'PATCH',
        body: { sha: commit.sha, force: false },
      })
    } else {
      await gh.call(`${repo}/git/refs`, {
        method: 'POST',
        body: { ref: `refs/heads/${branch}`, sha: commit.sha },
      })
    }
    // Read the committed tree back: GitHub is the source of truth for modes, and
    // this catches an executable file that silently landed as 100644.
    let modeChecked = 0
    let modeMismatch = 0
    const executables = new Set(files.filter((file) => file.mode === '100755').map((file) => file.path))
    if (executables.size) {
      const committed = await gh.call(`${repo}/git/trees/${commit.sha}?recursive=1`).catch(() => null)
      const remoteModes = new Map(
        committed && Array.isArray(committed.tree)
          ? committed.tree.filter((item) => item.type === 'blob').map((item) => [item.path, item.mode])
          : [],
      )
      for (const filePath of executables) {
        const mode = remoteModes.get(filePath)
        if (!mode) continue
        modeChecked += 1
        if (mode !== '100755') modeMismatch += 1
      }
    }
    return { commit: commit.sha, files: files.length, branch, firstCommit: bootstrapped, deleted, modeChecked, modeMismatch }
  } catch (error) {
    // Naming the failed stage turns "Git Repository is empty." into something
    // actionable instead of a single opaque message.
    throw new Error(`推送在「${stage}」阶段失败：${errorMessage(error)}`)
  }
}

/** Whether direct pushes to this branch are refused by a protection rule. */
async function branchProtection(gh, owner, repo, branch) {
  try {
    const body = await gh.call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${encodeURIComponent(branch)}/protection`)
    return { protected: true, body }
  } catch (error) {
    if (error && error.status === 404) return { protected: false }
    return { protected: null, error: errorMessage(error) }
  }
}

/**
 * Publishing onto a protected branch: commit to a topic branch, open a pull
 * request and squash-merge it. When the repository requires reviews the merge is
 * refused and the caller reports the PR instead of pretending it shipped.
 */
async function pushViaPullRequest(gh, owner, repo, branch, files, message, options = {}) {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  const ref = await gh.call(`${base}/git/ref/heads/${encodeURIComponent(branch)}`)
  const baseCommit = ref && ref.object ? ref.object.sha : ''
  if (!baseCommit) throw new Error(`读不到 ${branch} 的最新提交`)
  const head = `dsh-publish/v${options.version || 'next'}-${Date.now().toString(36)}`

  const blobs = await Promise.all(
    files.map(async (file) => {
      const blob = await gitWrite(gh, `${base}/git/blobs`, { method: 'POST', body: { content: file.content.toString('base64'), encoding: 'base64' } })
      return blob.sha
    }),
  )
  const entries = files.map((file, index) => ({ path: file.path, mode: file.mode || '100644', type: 'blob', sha: blobs[index] }))
  let deleted = 0
  const remote = await gh.call(`${base}/git/trees/${baseCommit}?recursive=1`).catch(() => null)
  if (remote && Array.isArray(remote.tree)) {
    const local = new Set(files.map((file) => file.path))
    const stale = remote.tree
      .filter((item) => item.type === 'blob' && !local.has(item.path) && !isDeniedFile(item.path) && !isProtectedRemotePath(item.path))
      .map((item) => item.path)
    deleted = stale.length
    for (const filePath of stale) entries.push({ path: filePath, mode: '100644', type: 'blob', sha: null })
  }
  const tree = await gitWrite(gh, `${base}/git/trees`, { method: 'POST', body: { tree: entries, base_tree: baseCommit } })
  const commit = await gitWrite(gh, `${base}/git/commits`, { method: 'POST', body: { message, tree: tree.sha, parents: [baseCommit] } })
  await gitWrite(gh, `${base}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${head}`, sha: commit.sha } })

  const open = await gh
    .call(`${base}/pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}&per_page=1`)
    .catch(() => [])
  let pull = Array.isArray(open) && open.length ? open[0] : null
  if (!pull) {
    pull = await gh.call(`${base}/pulls`, {
      method: 'POST',
      body: {
        title: options.title || message,
        head,
        base: branch,
        body: `${options.notes ? `${options.notes}\n\n` : ''}由 DSH GitHub 控制台自动打开：\`${branch}\` 有分支保护，改为 PR 合并。`,
      },
    })
  }

  let merged = false
  let mergeNote = ''
  try {
    const result = await gh.call(`${base}/pulls/${pull.number}/merge`, {
      method: 'PUT',
      body: { merge_method: 'squash', commit_title: `${options.title || message} (#${pull.number})` },
    })
    merged = Boolean(result && result.merged)
    if (!merged) mergeNote = (result && result.message) || ''
  } catch (error) {
    mergeNote = errorMessage(error)
  }
  if (merged) {
    // The topic branch served its purpose; leaving one per release clutters it.
    await gh.call(`${base}/git/refs/heads/${encodeURIComponent(head)}`, { method: 'DELETE' }).catch(() => {})
    // Also drop topic branches from earlier runs whose pull request is merged.
    // A squash merge makes the branch's commit a non-ancestor of the base, so
    // `compare` reports "diverged"; the pull request is the reliable signal.
    const stale = await gh.call(`${base}/git/matching-refs/heads/dsh-publish/`).catch(() => [])
    for (const item of Array.isArray(stale) ? stale : []) {
      const name = String(item.ref || '').replace('refs/heads/', '')
      if (!name) continue
      const pulls = await gh
        .call(`${base}/pulls?state=all&per_page=1&head=${encodeURIComponent(`${owner}:${name}`)}`)
        .catch(() => [])
      const pull = Array.isArray(pulls) && pulls.length ? pulls[0] : null
      if (pull && pull.merged_at) {
        await gh.call(`${base}/git/refs/heads/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch(() => {})
      }
    }
  }
  return {
    head,
    prNumber: pull.number,
    prUrl: pull.html_url,
    merged,
    mergeNote,
    commit: merged && pull.merge_commit_sha ? pull.merge_commit_sha : commit.sha,
    files: files.length,
    deleted,
  }
}

async function mergeTopics(gh, owner, name, topics) {  const repo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const current = await gh.call(`${repo}/topics`, { headers: { Accept: 'application/vnd.github+json' } })
  const existing = Array.isArray(current.names) ? current.names : []
  const merged = Array.from(new Set([...existing, ...topics].map((item) => String(item).toLowerCase())))
  // The topics endpoint replaces the whole set, so always send the union.
  const updated = await gh.call(`${repo}/topics`, {
    method: 'PUT',
    headers: { Accept: 'application/vnd.github+json' },
    body: { names: merged },
  })
  return { before: existing, after: Array.isArray(updated.names) ? updated.names : merged }
}

async function createRelease(gh, owner, name, version, branch, notes) {
  const repo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const tag = `v${version}`
  try {
    const release = await gh.call(`${repo}/releases/tags/${encodeURIComponent(tag)}`)
    return { skipped: true, tag, htmlUrl: release.html_url, reason: '该 tag 的 Release 已存在' }
  } catch (error) {
    if (error.status !== 404) throw error
  }
  const release = await gh.call(`${repo}/releases`, {
    method: 'POST',
    body: {
      tag_name: tag,
      target_commitish: branch,
      name: tag,
      body: notes || `Release ${tag}`,
      draft: false,
      prerelease: false,
    },
  })
  return { skipped: false, tag, htmlUrl: release.html_url }
}

function publishWorkflowYaml() {
  // npm cannot attach a trusted publisher to a package that does not exist yet,
  // so this workflow also accepts an optional NPM_TOKEN secret for the very
  // first publish; after that, OIDC needs no secret at all.
  return `name: publish
on:
  workflow_dispatch:
    inputs:
      dry_run:
        description: 'Run npm publish --dry-run'
        type: boolean
        default: false
permissions:
  contents: read
  id-token: write
concurrency:
  group: npm-publish
  cancel-in-progress: false
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
          registry-url: 'https://registry.npmjs.org'
      - name: Ensure npm supports trusted publishing (needs >= 11.5.1)
        run: npm install -g npm@11 && npm --version
      - name: Show target
        run: node -e "const p=require('./package.json');console.log(p.name+'@'+p.version)"
      - name: Publish
        run: npm publish --provenance --access public \${{ inputs.dry_run && '--dry-run' || '' }}
        env:
          NODE_AUTH_TOKEN: \${{ secrets.NPM_TOKEN }}
`
}

const WORKFLOW_DIR = '.github/workflows'

/**
 * Minimal ustar writer plus gzip, so a release asset can be produced without
 * depending on a system tar or an npm install.
 */
function buildTarball(files, prefix = 'package') {
  const blocks = []
  const header = (name, size, mtime) => {
    const buffer = Buffer.alloc(512)
    const write = (value, offset, length) => buffer.write(value.slice(0, length), offset, length, 'utf8')
    write(name, 0, 100)
    write(`${(0o644).toString(8)}\0`, 100, 8)
    write(`${(0).toString(8)}\0`, 108, 8)
    write(`${(0).toString(8)}\0`, 116, 8)
    write(`${size.toString(8)}\0`, 124, 12)
    write(`${Math.floor(mtime / 1000).toString(8)}\0`, 136, 12)
    write('        ', 148, 8)
    write('0', 156, 1)
    write('ustar\0', 257, 6)
    write('00', 263, 2)
    let sum = 0
    for (const byte of buffer) sum += byte
    write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8)
    return buffer
  }
  const now = Date.now()
  for (const file of files) {
    // ustar splits long paths into prefix/name at a slash before byte 100.
    let name = `${prefix}/${file.path}`
    let tail = name
    if (Buffer.byteLength(name) > 100) {
      const slash = name.lastIndexOf('/', 155)
      if (slash > 0 && Buffer.byteLength(name.slice(slash + 1)) <= 100) {
        tail = name.slice(slash + 1)
        const dir = name.slice(0, slash)
        const buffer = Buffer.alloc(512)
        buffer.write(tail, 0, 100, 'utf8')
        buffer.write(`${(0o644).toString(8)}\0`, 100, 8)
        buffer.write('0000000\0', 108, 8)
        buffer.write('0000000\0', 116, 8)
        buffer.write(`${file.content.length.toString(8)}\0`, 124, 12)
        buffer.write(`${Math.floor(now / 1000).toString(8)}\0`, 136, 12)
        buffer.write('        ', 148, 8)
        buffer.write('0', 156, 1)
        buffer.write('ustar\0', 257, 6)
        buffer.write('00', 263, 2)
        buffer.write(dir, 345, Math.min(155, Buffer.byteLength(dir)))
        let sum = 0
        for (const byte of buffer) sum += byte
        buffer.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8)
        blocks.push(buffer)
        blocks.push(file.content)
        const pad = (512 - (file.content.length % 512)) % 512
        if (pad) blocks.push(Buffer.alloc(pad))
        continue
      }
    }
    blocks.push(header(name, file.content.length, now))
    blocks.push(file.content)
    const pad = (512 - (file.content.length % 512)) % 512
    if (pad) blocks.push(Buffer.alloc(pad))
  }
  blocks.push(Buffer.alloc(1024))
  return zlib.gzipSync(Buffer.concat(blocks), { level: 9 })
}

async function attachReleaseAsset(gh, owner, repo, version, fileName, buffer) {
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  const tag = `v${version}`
  let release = await gh.call(`${repoPath}/releases/tags/${encodeURIComponent(tag)}`).catch(() => null)
  if (!release) return { uploaded: false, reason: `Release ${tag} 还不存在：先发布一次` }
  const upload = async (name) => {
    const assets = Array.isArray(release.assets) ? release.assets : []
    const existing = assets.find((asset) => asset.name === name)
    if (existing) {
      await gh.call(`${repoPath}/releases/assets/${existing.id}`, { method: 'DELETE' }).catch(() => {})
    }
    return gh.call(
      `https://uploads.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`,
      {
        method: 'POST',
        rawBody: true,
        headers: { 'Content-Type': 'application/gzip', Accept: 'application/vnd.github+json' },
        body: buffer,
      },
    )
  }
  const uploaded = await upload(fileName)
  // A version-free duplicate keeps releases/latest/download/<name> alive: the
  // storefront list warns that a versioned name rots on the next release.
  let versionFree = null
  const versionFreeName = fileName.replace(new RegExp(`-${version.replace(/\./g, '\\.')}(?=\\.tgz$)`), '')
  if (versionFreeName !== fileName) {
    versionFree = await upload(versionFreeName).catch(() => null)
  }
  return {
    uploaded: true,
    id: uploaded.id,
    name: uploaded.name,
    size: uploaded.size,
    url: uploaded.browser_download_url,
    tag,
    versionFreeName: versionFree ? versionFree.name : '',
    versionFreeUrl: versionFree ? versionFree.browser_download_url : '',
  }
}

/** Preconditions the awesome-dsh-plugin list checks before a PR can merge. */
async function marketReadiness(gh, cfg, { owner, repo, dir }) {
  const checks = []
  const add = (id, level, title, detail) => checks.push({ id, level, title, detail: detail || '' })
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  const meta = await gh.call(repoPath).catch(() => null)

  if (!meta) {
    add('repo', 'block', '读不到仓库信息', `${owner}/${repo}`)
    return { ready: false, checks }
  }
  const created = meta.created_at ? Date.parse(meta.created_at) : 0
  const ageHours = created ? (Date.now() - created) / 3600000 : 0
  add('repo-age', ageHours >= 24 ? 'pass' : 'block', '仓库年龄 ≥ 1 天', `${ageHours.toFixed(1)} 小时`)

  let pkg = null
  try {
    pkg = await readLocalPackage(dir)
  } catch (error) {
    add('package', 'block', '本地 package.json 读不到', errorMessage(error))
  }
  if (pkg) {
    const hasBundle = Boolean(pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch)
    add('dsh.bundle', hasBundle ? 'pass' : 'block', 'package.json 声明 dsh.bundle', hasBundle ? pkg.dsh.bundle.patch : '只声明 dsh.client 会在这条失败')
    const officialDeps = Object.keys(pkg.dependencies || {}).filter((name) => name.startsWith('@deepseek-ai/'))
    add(
      'peer-deps',
      officialDeps.length === 0 ? 'pass' : 'block',
      '@deepseek-ai/* 用 peerDependencies 而不是 dependencies',
      officialDeps.join(', '),
    )
  }

  // Direct pushes fail on a protected branch, so say it before the user tries.
  const protection = await gh
    .call(`${repoPath}/branches/${encodeURIComponent(cfg.publishBranch)}/protection`)
    .then((body) => ({ protected: true, body }))
    .catch((error) => (error && error.status === 404 ? { protected: false } : { protected: null, error: errorMessage(error) }))
  if (protection.protected === true) {
    const reviews = protection.body && protection.body.required_pull_request_reviews
    add(
      'branch-protection',
      'warn',
      `${cfg.publishBranch} 启用了分支保护`,
      `需要 PR 或评审${reviews ? '（至少 ' + (reviews.required_approving_review_count || 1) + ' 个批准）' : ''}；直接推送会被拒，请先放开或改用 PR 流程`,
    )
  } else if (protection.protected === false) {
    add('branch-protection', 'pass', `${cfg.publishBranch} 未启用分支保护`, '可以直接推送')
  } else {
    add('branch-protection', 'info', '读不到分支保护状态', protection.error || '')
  }

  const iconCandidates = ['assets/icon-512.png', 'assets/icon-180.png', 'icon.png', 'assets/icon.png']
  let iconPath = ''
  for (const candidate of iconCandidates) {
    const file = await repoFile(gh, owner, repo, candidate, cfg.publishBranch).catch(() => null)
    if (file) {
      iconPath = candidate
      break
    }
  }
  add('icon', iconPath ? 'pass' : 'block', '仓库里有 GitHub 托管的 PNG 图标', iconPath || '列表拒收 SVG 与第三方图床')

  const latest = await gh.call(`${repoPath}/releases/latest`).catch(() => null)
  const assets = latest && Array.isArray(latest.assets) ? latest.assets : []
  const versionFree = assets.find((asset) => /\.tgz$/i.test(asset.name) && !/\d+\.\d+\.\d+/.test(asset.name))
  add(
    'tarball',
    versionFree ? 'pass' : 'block',
    '最新 Release 有不带版本号的 .tgz',
    versionFree ? versionFree.name : 'releases/latest/download/<固定名>.tgz 才能在每次发版后继续可用',
  )

  let readme = ''
  try {
    readme = await fs.readFile(path.join(dir, 'README.md'), 'utf8')
  } catch {
    readme = ''
  }
  const bilingual = /[\u4e00-\u9fff]/.test(readme) && /[A-Za-z]{4,}/.test(readme)
  add('readme', bilingual ? 'pass' : 'warn', 'README 中英双语（列表条目也是双语）', bilingual ? '' : 'README 里至少要有中英两种文字')

  add('screenshots', 'info', '截图可选', '想控制展示顺序就在仓库放 screenshots.json（1-8 张，路径不能跳出插件目录）')
  add('category', 'info', '分类建议', 'Git & Code Review（条目里写 category: git）')

  const ready = !checks.some((check) => check.level === 'block')
  return {
    ready,
    checks,
    entry: {
      url: `https://github.com/${owner}/${repo}`,
      name: `${owner}/${repo}`,
      category: 'git',
      icon: iconPath ? `https://raw.githubusercontent.com/${owner}/${repo}/${cfg.publishBranch}/${iconPath}` : '',
      tarball: versionFree ? `https://github.com/${owner}/${repo}/releases/latest/download/${versionFree.name}` : '',
    },
  }
}

async function repoFile(gh, owner, repo, filePath, ref) {
  try {
    return await gh.readFile(owner, repo, filePath, ref)
  } catch (error) {
    if (error.status === 404) return null
    throw error
  }
}

async function ensurePublishWorkflow(gh, owner, repo, branch, workflowFile) {
  const filePath = `${WORKFLOW_DIR}/${workflowFile}`
  const desired = publishWorkflowYaml()
  const existing = await repoFile(gh, owner, repo, filePath, branch)
  if (existing && String(existing.text).trim() === desired.trim()) {
    return { path: filePath, changed: false }
  }
  await gh.writeFile(
    owner,
    repo,
    filePath,
    desired,
    existing ? 'ci: update npm publish workflow' : 'ci: add npm publish workflow',
    existing ? existing.sha : undefined,
    branch,
  )
  return { path: filePath, changed: true }
}

async function dispatchWorkflow(gh, owner, repo, workflowFile, ref, inputs) {
  const body = inputs && Object.keys(inputs).length ? { ref, inputs } : { ref }
  const url = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`
  // GitHub indexes a new or changed workflow file within seconds; until then the
  // dispatch answers 404 "No workflow found". Retry only that case.
  let lastError = null
  for (const wait of [0, 1000, 2000, 4000, 8000]) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait))
    try {
      await gh.call(url, { method: 'POST', body })
      return { dispatched: true, attempts: wait ? wait : 1 }
    } catch (error) {
      if (error.status !== 404) throw error
      lastError = error
    }
  }
  throw new GhError(
    404,
    'WORKFLOW_NOT_FOUND',
    `${workflowFile} 已提交但 GitHub 尚未索引它；稍等几秒再点一次即可`,
    { cause: lastError ? lastError.message : '' },
  )
}

async function waitForWorkflowRun(gh, owner, repo, workflowFile, sinceMs, timeoutMs) {
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    const data = await gh
      .call(`${repoPath}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?event=workflow_dispatch&per_page=5`)
      .catch(() => null)
    const run = data && Array.isArray(data.workflow_runs) ? data.workflow_runs[0] : null
    if (run && Date.parse(run.created_at) >= sinceMs - 15000) {
      last = {
        id: run.id,
        status: run.status,
        conclusion: run.conclusion || null,
        url: run.html_url,
        createdAt: run.created_at,
      }
      if (run.status === 'completed') return last
    }
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }
  return last ? { ...last, status: 'timeout' } : { status: 'unknown', url: null }
}


async function readLocalPackage(dir) {
  // Strip a UTF-8 BOM: several Windows editors write one and JSON.parse rejects it.
  const raw = (await fs.readFile(path.join(dir, 'package.json'), 'utf8')).replace(/^\uFEFF/, '')
  const pkg = JSON.parse(raw)
  if (!pkg.name || !pkg.version) throw new Error('package.json 缺少 name 或 version')
  return pkg
}

async function npmPublishState(gh, cfg, { owner, repo, dir }) {
  // The registry answers whether a first publish is still needed; the workflow
  // file tells whether the automation is already in the repository.
  let pkg = null
  try {
    pkg = await readLocalPackage(dir)
  } catch {
    pkg = null
  }
  const name = pkg ? pkg.name : ''
  let exists = null
  if (name) {
    try {
      const probe = await httpGetJson(`https://registry.npmjs.org/${encodeURIComponent(name)}`)
      exists = probe.status === 200
    } catch {
      exists = null
    }
  }
  const workflowPath = `${WORKFLOW_DIR}/${cfg.npmWorkflow}`
  const workflow = owner && repo ? await repoFile(gh, owner, repo, workflowPath, cfg.publishBranch).catch(() => null) : null
  const workflowPresent = Boolean(workflow)
  const phase = !name ? 'unknown' : exists === true ? (workflowPresent ? 'ready' : 'needs-workflow') : 'needs-first-publish'
  return {
    name,
    version: pkg ? pkg.version : '',
    registryHasPackage: exists,
    workflowPath,
    workflowPresent,
    phase,
    urls: {
      package: name ? `https://www.npmjs.com/package/${name}` : '',
      trustedPublisher: name ? `https://www.npmjs.com/package/${name}/access` : '',
      secrets: owner && repo ? `https://github.com/${owner}/${repo}/settings/secrets/actions/new` : '',
      // /settings/~tokens is a 404; the token list lives under the npm user name.
      tokens: cfg.npmUser ? `https://www.npmjs.com/settings/${cfg.npmUser}/tokens` : 'https://www.npmjs.com/settings/',
      workflow: owner && repo ? `https://github.com/${owner}/${repo}/blob/${cfg.publishBranch}/${workflowPath}` : '',
    },
    trustedPublisherValues: {
      provider: 'GitHub Actions',
      userOrOrg: owner || '',
      repository: repo || '',
      workflowFile: cfg.npmWorkflow,
      allowedAction: 'npm publish',
    },
    steps:
      phase === 'needs-first-publish'
        ? [
            '打开下面的 npm 链接，Token name 填 dsh-github-console-ci（唯一的必填项）。',
            '勾上 Bypass two-factor authentication (2FA)——这是第二处需要你点的。',
            '其余保持默认（下表），点 Generate token 后立刻复制。',
            '打开 GitHub 的 Secrets 页面，Name 用 NPM_TOKEN，值粘贴 token，Add secret。',
            '回到这里点「生成 workflow 并触发发布」。',
          ]
        : phase === 'ready'
          ? [
              '包已经在 npm 上：打开该包的 Settings → Trusted Publisher，按下面五个值填一次（Provider 选 GitHub Actions）。',
              '注意 48 小时窗口：配好信任后要在 48 小时内跑一次发布，否则要重新配置。',
              '回到这里点「生成 workflow 并触发发布」。运行里会先把 npm 升到 11（可信发布要求 ≥ 11.5.1），再以 OIDC 身份发布，不再需要任何 token。',
            ]
          : ['先在 npm 上发一次这个包（本机没有 npm），或添加 NPM_TOKEN 后再触发。'],
    // Mirrors the real form field by field, so the user compares instead of guessing.
    fields: [
      { label: 'Token name', value: 'dsh-github-console-ci', note: '必填，只有这里需要你输入' },
      { label: 'Description', value: '（可留空）', note: '' },
      { label: 'Bypass two-factor authentication (2FA)', value: '勾上', note: '第二处需要你点的：CI 里没人能输 OTP' },
      { label: 'Allowed IP ranges', value: '留空', note: 'Actions 出口 IP 不固定' },
      { label: 'Permissions', value: 'Read and write (publish and stage)', note: '不要选 stage only' },
      { label: 'Select packages', value: 'All packages', note: '新包还不存在，只有它能覆盖未来创建的包' },
      { label: 'Organizations → Permissions', value: 'No access', note: '' },
      { label: 'Expiration Date', value: '7 days（默认）', note: '最长 90 天；发完就撤销' },
    ],
  }
}


/** Set once by apply(): every outbound JSON request shares the same routing. */
let sharedTransport = null

/**
 * JSON over the plugin's transport, so npm and market probes obey the same
 * proxy / DNS / CA settings as GitHub requests instead of bypassing them.
 */
async function httpGetJson(url, options = {}) {
  const headers = {
    'User-Agent': `dsh-github-console/${PLUGIN_VERSION}`,
    Accept: 'application/json',
    ...(options.headers || {}),
  }
  if (sharedTransport) {
    const response = await sharedTransport.request(url, {
      method: options.method || 'GET',
      headers,
      body: options.body,
    })
    return { status: response.status, text: response.text }
  }
  const response = await fetch(url, { method: options.method || 'GET', headers })
  return { status: response.status, text: await response.text() }
}

/** Prefer a raster icon when the repository ships one. */
async function detectLocalIcon(dir) {
  for (const candidate of ['assets/icon-512.png', 'assets/icon-180.png', 'icon.png', 'assets/icon.png']) {
    if (await exists(path.join(dir, candidate))) return candidate
  }
  return ''
}

function parseIndexFile(file) {
  if (!file || typeof file.text !== 'string' || !file.text) return null
  try {
    return JSON.parse(file.text)
  } catch {
    return null
  }
}

async function probeMarket(input, gh, cfg) {
  const checkedAt = new Date().toISOString()
  const results = []
  const push = (id, state, detail, extra = {}) => results.push({ id, state, detail, checkedAt, ...extra })

  // 1. npm package presence
  try {
    const response = await httpGetJson(`https://registry.npmjs.org/${encodeURIComponent(input.name)}/latest`)
    if (response.status === 200) {
      const data = JSON.parse(response.text || '{}')
      push('npm', 'listed', `${input.name}@${data.version}`, { version: data.version })
    } else if (response.status === 404) {
      push('npm', 'absent', 'npm 上没有这个包名')
    } else {
      push('npm', 'unknown', `npm 返回 HTTP ${response.status}`)
    }
  } catch (error) {
    push('npm', 'unknown', `npm 探测失败：${errorMessage(error)}`)
  }

  // 2. GitHub side: release tag and the topic crawlers look for
  if (gh && input.owner && input.repo) {
    try {
      const repo = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`
      const meta = await gh.call(`${repo}`)
      const topics = Array.isArray(meta.topics) ? meta.topics : []
      push(
        'github-topic',
        topics.includes(cfg.topic) ? 'listed' : 'absent',
        topics.includes(cfg.topic) ? `已带 ${cfg.topic} topic` : `缺少 ${cfg.topic} topic`,
        { topics },
      )
    } catch (error) {
      push('github-topic', 'unknown', `仓库信息读取失败：${errorMessage(error)}`)
    }
    if (input.version) {
      try {
        const repo = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`
        const release = await gh.call(`${repo}/releases/tags/${encodeURIComponent(`v${input.version}`)}`)
        push('github-release', 'listed', `v${input.version}`, { htmlUrl: release.html_url })
      } catch (error) {
        push(
          'github-release',
          error.status === 404 ? 'absent' : 'unknown',
          error.status === 404 ? `没有 v${input.version} 的 Release` : errorMessage(error),
        )
      }
    } else {
      push('github-release', 'unknown', '未提供版本号，已跳过 Release 探测')
    }
  } else {
    push('github-topic', 'unknown', '未提供 owner/repo，已跳过 GitHub 侧探测')
    push('github-release', 'unknown', '未提供 owner/repo，已跳过 GitHub 侧探测')
  }

  // 3. Configured market indexes (format 1 JSON with an items/plugins array)
  for (const url of cfg.marketIndexUrls) {
    try {
      const response = await httpGetJson(url)
      if (response.status < 200 || response.status >= 300) {
        push(`index:${url}`, 'unknown', `HTTP ${response.status}`)
        continue
      }
      const text = response.text
      const found = text.includes(`"${input.name}"`) || text.includes(`"${input.name}@`)
      push(`index:${url}`, found ? 'listed' : 'absent', found ? '索引里出现该包名' : '索引里没有该包名')
    } catch (error) {
      push(`index:${url}`, 'unknown', `索引探测失败：${errorMessage(error)}`)
    }
  }

  return {
    input,
    results,
    // A failed probe is never reported as "absent": crawlers lag 1-2 days.
    summary: results.some((item) => item.state === 'listed')
      ? 'listed'
      : results.some((item) => item.state === 'unknown')
        ? 'unknown'
        : 'absent',
  }
}

/* ------------------------------------------------------------------ */
/* Jobs (publish state machine with resumable steps)                   */
/* ------------------------------------------------------------------ */

function createJobStore() {
  const jobs = new Map()
  const order = []
  function create(meta) {
    const id = crypto.randomBytes(6).toString('hex')
    const job = {
      id,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      ok: null,
      target: meta,
      commit: null,
      releaseUrl: null,
      prUrl: null,
      market: null,
      steps: [
        { id: 'preflight', title: '体检', state: 'pending', detail: '' },
        { id: 'repo', title: '确认仓库', state: 'pending', detail: '' },
        { id: 'push', title: '推送文件', state: 'pending', detail: '' },
        { id: 'topics', title: '设置 topic', state: 'pending', detail: '' },
        { id: 'release', title: '创建 Release', state: 'pending', detail: '' },
        { id: 'market', title: '市场探测', state: 'pending', detail: '' },
      ],
    }
    jobs.set(id, job)
    order.push(id)
    while (order.length > 20) {
      const oldest = order.shift()
      if (oldest && jobs.get(oldest) && jobs.get(oldest).finishedAt) jobs.delete(oldest)
    }
    return job
  }
  return {
    create,
    get: (id) => jobs.get(id),
    list: () => order.filter((id) => jobs.has(id)).map((id) => jobs.get(id)),
  }
}

function step(job, id) {
  return job.steps.find((item) => item.id === id)
}

async function runPublish({ job, gh, cfg, dir, owner, repo, version, notes, opts }) {
  const finish = (ok) => {
    job.ok = ok
    job.finishedAt = new Date().toISOString()
    return job
  }

  const report = await preflight(dir, gh, cfg)
  step(job, 'preflight').state = report.ready ? 'done' : 'failed'
  step(job, 'preflight').detail = report.ready
    ? `${report.files} 个文件通过`
    : report.checks.filter((check) => check.level === 'block').map((check) => check.title).join('；')
  job.preflight = report
  if (!report.ready) return finish(false)

  const pkgName = report.package ? report.package.name : ''
  const semver = version || (report.package ? report.package.version : '')
  if (!owner || !repo) {
    step(job, 'repo').state = 'failed'
    step(job, 'repo').detail = '缺少 owner/repo'
    return finish(false)
  }

  try {
    const meta = await ensureRepo(gh, owner, repo)
    step(job, 'repo').state = 'done'
    step(job, 'repo').detail = `${owner}/${repo}（默认分支 ${meta.default_branch || 'main'}）`
  } catch (error) {
    step(job, 'repo').state = 'failed'
    step(job, 'repo').detail = errorMessage(error)
    return finish(false)
  }

  const branch = opts.branch || cfg.publishBranch
  const mode = cfg.publishMode || 'auto'
  let pushed = null
  let pendingPull = null
  try {
    const collected = await collectFiles(path.resolve(dir), cfg.maxPushBytes)
    let protectedBranch = mode === 'pr'
    if (mode === 'auto') {
      const protection = await branchProtection(gh, owner, repo, branch)
      protectedBranch = protection.protected === true
      if (protectedBranch) {
        step(job, 'push').detail = `${branch} 有分支保护，改走 PR 流程`
      }
    }
    if (protectedBranch) {
      const viaPr = await pushViaPullRequest(gh, owner, repo, branch, collected.files, opts.message || `chore(release): v${semver}`, {
        version: semver,
        notes,
        title: opts.title || `chore(release): v${semver}`,
      })
      step(job, 'push').state = 'done'
      step(job, 'push').detail =
        `${viaPr.files} 个文件 → PR #${viaPr.prNumber}（${viaPr.merged ? '已自动合并' : '等待评审'}）` +
        (viaPr.deleted ? `，删除远端 ${viaPr.deleted} 个过期文件` : '')
      job.commit = viaPr.commit
      job.prUrl = viaPr.prUrl
      if (!viaPr.merged) pendingPull = viaPr
    } else {
      pushed = await pushFiles(gh, owner, repo, branch, collected.files, opts.message || `chore(release): v${semver}`)
      step(job, 'push').state = 'done'
      step(job, 'push').detail =
        `${pushed.files} 个文件 → ${branch} @ ${pushed.commit.slice(0, 7)}` +
        (pushed.deleted ? `，删除远端 ${pushed.deleted} 个过期文件` : '') +
        (pushed.modeChecked
          ? `，执行位已校验 ${pushed.modeChecked} 个${pushed.modeMismatch ? `（其中 ${pushed.modeMismatch} 个仍是 100644）` : ''}`
          : '') +
        (pushed.firstCommit ? '（仓库原本为空，这是首个提交）' : '')
      job.commit = pushed.commit
    }
  } catch (error) {
    step(job, 'push').state = 'failed'
    step(job, 'push').detail = errorMessage(error)
    return finish(false)
  }

  try {
    const topics = await mergeTopics(gh, owner, repo, [cfg.topic])
    step(job, 'topics').state = 'done'
    step(job, 'topics').detail = topics.after.join(', ')
  } catch (error) {
    // Topics need Administration: write, which the manifest deliberately does
    // not request — the release itself is already done at this point.
    step(job, 'topics').state = 'done'
    step(job, 'topics').detail = `已跳过（可选权限 Administration: write）：${errorMessage(error)}`
  }

  if (pendingPull) {
    // The commit only exists on the topic branch: a tag now would point at code
    // that is not on the publish branch yet, so the release waits for the merge.
    step(job, 'release').state = 'done'
    step(job, 'release').detail = `等 PR #${pendingPull.prNumber} 合并后再发 Release：${pendingPull.prUrl}`
    job.releaseUrl = null
    try {
      const probe = await probeMarket({ name: pkgName, owner, repo, version: semver }, gh, cfg)
      step(job, 'market').state = 'done'
      step(job, 'market').detail = `（PR 未合并，暂不统计）${probe.results.map((item) => `${item.id}:${item.state}`).join(' · ')}`
      job.market = probe
    } catch (error) {
      step(job, 'market').state = 'failed'
      step(job, 'market').detail = errorMessage(error)
    }
    const failedPending = job.steps.some((item) => item.state === 'failed')
    return finish(!failedPending)
  }

  try {
    const release = await createRelease(gh, owner, repo, semver, branch, notes)
    step(job, 'release').state = 'done'
    step(job, 'release').detail = release.skipped ? `${release.tag} 已存在，跳过` : `${release.tag} 已创建`
    job.releaseUrl = release.htmlUrl || null
  } catch (error) {
    step(job, 'release').state = 'failed'
    step(job, 'release').detail = errorMessage(error)
  }

  try {
    const probe = await probeMarket({ name: pkgName, owner, repo, version: semver }, gh, cfg)
    step(job, 'market').state = 'done'
    step(job, 'market').detail = probe.results.map((item) => `${item.id}:${item.state}`).join(' · ')
    job.market = probe
  } catch (error) {
    step(job, 'market').state = 'failed'
    step(job, 'market').detail = errorMessage(error)
  }

  const failed = job.steps.some((item) => item.state === 'failed')
  return finish(!failed)
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

export const inject = ['tools']

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const transport = createTransport(cfg)
  sharedTransport = transport
  const gh = createGithub(ctx, cfg, transport)
  const jobs = createJobStore()
  // Panel tab remote control: the agent can ask the open panel to show a tab,
  // which is how documentation screenshots are taken without synthetic input
  // into the DSH window (that surface is closed by policy).
  let uiTabState = { tab: '', privacy: null, nonce: 0 }
  let bridgeToken = ''
  let webAttached = false

  // Relative plugin directories resolve against the calling session's working
  // directory, then the deployment default; the profile directory is not a
  // useful base for a user's plugin checkout.
  const sessionBase = (exec) => {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory) {
      const session = exec && exec.agent ? exec.agent.session : undefined
      if (session) {
        try {
          const directory = workingDirectory.get(session)
          if (typeof directory === 'string' && directory) return directory
        } catch {
          /* fall through */
        }
      }
      if (typeof workingDirectory.defaultDirectory === 'string' && workingDirectory.defaultDirectory) {
        return workingDirectory.defaultDirectory
      }
    }
    return process.cwd()
  }

  const resolveDir = (dir, exec) => {
    if (!dir) throw new Error('需要插件目录 dir')
    return path.isAbsolute(dir) ? path.normalize(dir) : path.resolve(sessionBase(exec), dir)
  }

  // Discovery must run before any sign-in: the panel shows local candidates and
  // an offline report first, and asks for GitHub only when the user publishes.
  // Project directories the user actually works in are the useful roots here;
  // the profile directory only holds installed links.
  const discoveryRoots = (extra) => {
    const roots = []
    const add = (value) => {
      if (typeof value !== 'string' || !value) return
      const normalized = path.normalize(value)
      if (!roots.includes(normalized)) roots.push(normalized)
    }
    add(extra)
    const registry = ctx.get('workspaceRegistry')
    if (registry && typeof registry.list === 'function') {
      try {
        for (const workspace of registry.list()) {
          if (!workspace) continue
          const directory =
            typeof workspace.directory === 'string'
              ? workspace.directory
              : typeof workspace.getDirectory === 'function'
                ? workspace.getDirectory()
                : typeof workspace.path === 'string'
                  ? workspace.path
                  : ''
          add(directory)
        }
      } catch {
        /* a registry that cannot list is not fatal for discovery */
      }
    }
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory && typeof workingDirectory.defaultDirectory === 'string') {
      add(workingDirectory.defaultDirectory)
    }
    add(process.cwd())
    return roots
  }

  const discover = (extra) => discoverPlugins(discoveryRoots(extra))

  /**
   * Keep the local copy in step with the committed one. Without this the next
   * publish collects the stale file from disk and overwrites the fresh index.
   */
  async function persistLocalIndex(dir, doc) {
    const target = path.join(dir, cfg.marketIndexPath)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
    return target
  }

  // Kept as a thin wrapper: audit records are written by gh.call(), the single
  // exit for GitHub requests, so entry points no longer decide whether to log.
  const audited = async (action, target, run) => {
    void action
    void target
    return run()
  }

  // Write actions are refused up front when the active connection cannot write.
  const requireWrite = async (capability = 'repoWrite') => {
    if (cfg.readOnly) throw new Error('只读模式已开启（配置 readOnly: true），写操作已禁用')
    const auth = await gh.resolveAuth()
    const capabilities = gh.capabilitiesOf(auth)
    if (!capabilities[capability]) {
      throw new Error(
        `当前连接（${auth.kind}）没有 ${capability} 权限：到「状态 → 连接方式」换一个带写权限的连接，或给 App 补权限`,
      )
    }
    return auth
  }

  async function withToken() {
    if (!bridgeToken) {
      const credentials = await gh.waitForCredentials()
      if (!credentials) return crypto.randomBytes(32).toString('hex')
      const record = await credentials.readRecord(BRIDGE_CRED).catch(() => undefined)
      const saved = record && record.payload && typeof record.payload.token === 'string' ? record.payload.token : ''
      if (saved.length >= 32) return saved
      const token = crypto.randomBytes(32).toString('hex')
      await credentials.modifyRecord(BRIDGE_CRED, async () => ({ kind: 'grant', payload: { token } }))
      return token
    }
    return bridgeToken
  }

  const tokenPromise = withToken()
    .then((token) => {
      bridgeToken = token
      return token
    })
    .catch(() => '')

  const bridgeInfo = () => ({ base: '', token: bridgeToken, setup: `${PREFIX}/setup` })
  const bridgeStatus = () => ({
    webAttached,
    tokenPersisted: bridgeToken.length >= 32,
    routes: [`${PREFIX}/setup`, `${PREFIX}/callback`, `${PREFIX}/api/*`],
  })

  /* ---------------- HTTP surface ---------------- */

  async function handleSetup(request, response) {
    const state = gh.beginManifest()
    const origin = requestOrigin(request)
    const manifest = buildManifestFor(origin)
    const action = `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`
    const html = `<!doctype html><meta charset="utf-8"><title>注册 GitHub App</title>
<body style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:#f6f7f9;margin:0;padding:48px 16px">
<div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e3e6ea;border-radius:12px;padding:26px 30px">
<h2 style="margin:0 0 10px;font-size:19px">正在跳转到 GitHub 创建 App</h2>
<p style="color:#57606a;font-size:13px;line-height:1.7">GitHub 页面上只需点一次 <b>Create GitHub App</b>，回调地址已预填为 <code>${escapeHtml(origin + PREFIX + '/callback')}</code>。若页面没有自动跳转，点下面的按钮。</p>
<form id="dgh-form" method="post" action="${escapeHtml(action)}">
  <input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
  <button type="submit" style="margin-top:16px;padding:9px 18px;border:0;border-radius:8px;background:#3E6FD8;color:#fff;font-size:14px;cursor:pointer">打开 GitHub 创建页</button>
</form>
<script>document.getElementById('dgh-form').submit()</script>
</div></body>`
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    response.end(html)
  }

  function buildManifestFor(origin) {
    const suffix = crypto.randomBytes(3).toString('hex')
    return {
      name: cfg.appName || `DSH GitHub Console ${suffix}`,
      url: 'https://github.com/deepseek-ai/deepseek-harness',
      description: 'DeepSeek Harness GitHub console: repository tools and plugin publishing.',
      redirect_url: `${origin}${PREFIX}/callback`,
      public: false,
      request_oauth_on_install: false,
      default_permissions: {
        metadata: 'read',
        contents: 'write',

        pull_requests: 'write',
        issues: 'write',
        actions: 'write',
        workflows: 'write',
      },
      default_events: [],
    }
  }

  async function handleCallback(request, response, url) {
    const code = url.searchParams.get('code')
    const state = url.searchParams.get('state')
    const error = url.searchParams.get('error')
    if (error || !code) {
      sendHtml(response, 400, '注册中断', error || '没有收到 code，请回到侧栏重新发起注册。')
      return
    }
    try {
      const result = await gh.completeManifest(code, state)
      const installUrl = result.slug ? `https://github.com/apps/${result.slug}/installations/new` : 'https://github.com/apps'
      sendHtml(
        response,
        200,
        'GitHub App 已创建',
        '私钥已写入 DSH 凭据服务。下一步把 App 安装到你的账号或组织，安装完成后回到 DSH 侧栏。',
        `<p style="margin:14px 0 0"><a href="${escapeHtml(installUrl)}" style="display:inline-block;padding:8px 16px;border-radius:8px;background:#3E6FD8;color:#fff;text-decoration:none;font-size:13px">安装 App</a></p>` +
          `<p style="color:#8c959f;font-size:12px;margin-top:12px">App ID ${escapeHtml(result.appId)}</p>`,
      )
    } catch (failure) {
      sendHtml(response, 400, '换取 App 凭据失败', errorMessage(failure))
    }
  }

  // One click instead of "Settings → Plugins → market sources → paste": the
  // plugin-market service owns that list, and it is reachable from the Host.
  function webOrigin() {
    const webServer = ctx.get('webServer')
    if (webServer && typeof webServer.getOrigin === 'function') {
      try {
        return String(webServer.getOrigin()).replace(/\/+$/, '')
      } catch {
        /* not bound yet */
      }
    }
    return String(process.env.DSH_WEB_URL || '').replace(/\/+$/, '')
  }

  async function attachIndexToMarket(input = {}) {
    const record = await gh.readRecord(INDEX_CRED).catch(() => undefined)
    if (!record || typeof record.body !== 'string') {
      return { attached: false, reason: '还没有生成市场索引：先在「市场」页点「生成 / 更新市场索引」' }
    }
    const origin = webOrigin()
    const url = input.url || (origin ? `${origin}${PREFIX}/market/index.json` : '')
    if (!url) {
      return { attached: false, reason: '拿不到本机 web 地址：请在参数里明确传 url' }
    }
    const service = ctx.get('pluginMarket')
    if (!service || typeof service.setIndexes !== 'function') {
      return {
        attached: false,
        url,
        reason: '当前 profile 没有挂载 plugin-market 服务（官方市场 bundle 未启用），无法自动写入市场源',
        manual: '设置 → 插件 → 发现 / 市场源 → 粘贴上面这个地址',
      }
    }
    try {
      const before = typeof service.listIndexes === 'function' ? await service.listIndexes() : []
      const urls = before
        .map((item) => (typeof item === 'string' ? item : item && item.url))
        .filter((item) => typeof item === 'string' && item)
      if (!urls.includes(url)) urls.push(url)
      await service.setIndexes(urls)
      const after = typeof service.listIndexes === 'function' ? await service.listIndexes() : urls
      // Read it back through the market service itself: this is what Discover
      // does, so a successful search proves the index is readable end to end.
      let verification = null
      if (typeof service.search === 'function') {
        try {
          const page = await service.search(url, { sort: { kind: 'index' }, offset: 0, limit: 5 })
          const entries = page && Array.isArray(page.entries) ? page.entries : []
          verification = {
            ok: true,
            total: page && typeof page.total === 'number' ? page.total : entries.length,
            indexTitle: page ? page.title : null,
            entries: entries.map((item) => ({
              name: item.name,
              defaultVersion: item.defaultVersion || null,
              status: item.installation ? item.installation.status : null,
            })),
          }
        } catch (failure) {
          verification = { ok: false, reason: errorMessage(failure) }
        }
      }
      return { attached: true, url, added: !before.some((item) => (item && item.url) === url), indexes: after, verification }
    } catch (failure) {
      return { attached: false, url, reason: errorMessage(failure), manual: '设置 → 插件 → 发现 / 市场源 → 粘贴上面这个地址' }
    }
  }

  async function dispatchApi(request, response, url, body) {
    const route = `${request.method} ${url.pathname}`
    const args = body && typeof body === 'object' ? body : {}

    if (route === 'POST /github-console/api/auth/device/start') {
      return sendJson(response, 200, await gh.deviceStart())
    }
    if (route === 'POST /github-console/api/auth/device/poll') {
      return sendJson(response, 200, await gh.devicePoll(args.deviceCode))
    }
    if (route === 'POST /github-console/api/auth/oauth/start') {
      return sendJson(response, 200, await gh.beginOAuth(requestOrigin(request)))
    }
    if (route === 'POST /github-console/api/auth/oauth/clear') {
      await gh.clearOAuth()
      await appendAudit({ action: 'auth.oauth-clear', account: '', ok: true })
      return sendJson(response, 200, { ok: true })
    }
    if (route === 'POST /github-console/api/auth/use') {
      const auth = await gh.useConnection(args.kind)
      await appendAudit({ action: 'auth.use', account: auth.account || auth.fingerprint || '', detail: args.kind })
      return sendJson(response, 200, { active: auth.kind, ok: true })
    }
    if (route === 'POST /github-console/api/auth/pat') {
      const result = await gh.setPat(args.token)
      await appendAudit({ action: 'auth.pat-set', account: result.login, detail: result.fingerprint })
      return sendJson(response, 200, { ok: true, login: result.login, fingerprint: result.fingerprint, scopes: result.scopes })
    }
    if (route === 'POST /github-console/api/auth/pat/clear') {
      await gh.clearPat()
      await appendAudit({ action: 'auth.pat-clear', account: '', detail: '' })
      return sendJson(response, 200, { ok: true })
    }
    if (route === 'POST /github-console/api/status') {
      return sendJson(response, 200, { ...(await gh.status()), bridge: bridgeStatus() })
    }
    if (route === 'POST /github-console/api/auth/register') {
      // Re-registering throws away the current App (and its private key) and
      // drops the chosen installation, so require an explicit reset flag. The
      // panel otherwise offers the install page instead of a second App.
      const existing = await gh.appConfigured()
      if (existing && args.reset !== true) {
        return sendJson(response, 409, {
          error: '已经注册过 GitHub App：要沿用就打开安装页，确实要重来请用状态页的「重新注册」',
          code: 'APP_EXISTS',
        })
      }
      const origin = requestOrigin(request)
      const state = gh.beginManifest()
      return sendJson(response, 200, {
        setupUrl: `${origin}${PREFIX}/setup`,
        state,
        note: '打开 setupUrl 完成 GitHub 侧注册；回调成功后回到这里刷新',
      })
    }
    if (route === 'POST /github-console/api/auth/reset') {
      return sendJson(response, 200, await gh.resetApp())
    }
    if (route === 'POST /github-console/api/installations') {
      return sendJson(response, 200, { items: await gh.installations() })
    }
    if (route === 'POST /github-console/api/installations/select') {
      return sendJson(response, 200, await gh.selectInstallation(args.id))
    }
    if (route === 'POST /github-console/api/repos') {
      return sendJson(response, 200, await gh.listRepositories(args.q))
    }
    if (route === 'POST /github-console/api/tree') {
      return sendJson(response, 200, await gh.readTree(args.owner, args.name, args.ref))
    }
    if (route === 'POST /github-console/api/file/read') {
      return sendJson(response, 200, await gh.readFile(args.owner, args.name, args.path, args.ref))
    }
    if (route === 'POST /github-console/api/file/write') {
      await requireWrite('repoWrite')
      return sendJson(
        response,
        200,
        await audited('file.write', `${args.owner}/${args.name}:${args.path}`, () =>
          gh.writeFile(args.owner, args.name, args.path, args.text, args.message, args.sha, args.ref),
        ),
      )
    }
    if (route === 'POST /github-console/api/ui') {
      // The panel polls this; a tool call bumps the nonce so the panel switches
      // once and never fights a user who clicks a tab afterwards.
      if (typeof args.tab === 'string' && args.tab) {
        uiTabState = { ...uiTabState, tab: args.tab, nonce: Date.now() }
      }
      if (typeof args.privacy === 'boolean') {
        uiTabState = { ...uiTabState, privacy: args.privacy, nonce: Date.now() }
      }
      return sendJson(response, 200, { ...uiTabState, tabs: ['status', 'repos', 'inbox', 'publish', 'market', 'board', 'audit'] })
    }
    if (route === 'POST /github-console/api/board') {
      return sendJson(response, 200, await gh.board(args.owner, args.name))
    }
    if (route === 'POST /github-console/api/batch') {
      return sendJson(response, 200, await gh.runBatch(args))
    }
    if (route === 'POST /github-console/api/audit') {
      const items = await readAudit(args)
      return sendJson(response, 200, {
        path: auditPath(),
        summary: await auditSummary(),
        returned: items.length,
        items,
      })
    }
    if (route === 'POST /github-console/api/notifications') {
      return sendJson(response, 200, await gh.listNotifications(args))
    }
    if (route === 'POST /github-console/api/notifications/read') {
      return sendJson(
        response,
        200,
        await audited('notifications.read', args.all ? 'all' : (args.ids || []).join(','), () => gh.markNotificationsRead(args)),
      )
    }
    if (route === 'POST /github-console/api/search/code') {
      return sendJson(response, 200, await gh.searchCode(args.q, args))
    }
    if (route === 'POST /github-console/api/releases') {
      return sendJson(response, 200, await gh.listReleases(args.owner, args.name))
    }
    if (route === 'POST /github-console/api/commits') {
      return sendJson(response, 200, await gh.listCommits(args.owner, args.name, args))
    }
    if (route === 'POST /github-console/api/compare') {
      return sendJson(response, 200, await gh.compareRefs(args.owner, args.name, args.base, args.head))
    }
    if (route === 'POST /github-console/api/pull/detail') {
      return sendJson(response, 200, await gh.pullDetail(args.owner, args.name, args.number))
    }
    if (route === 'POST /github-console/api/pull/comment') {
      await requireWrite('pullWrite')
      return sendJson(
        response,
        200,
        await audited('pull.comment', `${args.owner}/${args.name}#${args.number}`, () =>
          gh.addPullComment(args.owner, args.name, args.number, args.body, args.path ? { path: args.path, number: args.line } : null),
        ),
      )
    }
    if (route === 'POST /github-console/api/pull/review') {
      await requireWrite('pullWrite')
      return sendJson(
        response,
        200,
        await audited('pull.review', `${args.owner}/${args.name}#${args.number} ${args.event}`, () =>
          gh.submitReview(args.owner, args.name, args.number, args.event, args.body),
        ),
      )
    }
    if (route === 'POST /github-console/api/pull/merge') {
      await requireWrite('pullWrite')
      if (args.confirm !== true) return sendJson(response, 400, { error: '合并需要 confirm: true', code: 'INVALID' })
      return sendJson(
        response,
        200,
        await audited('pull.merge', `${args.owner}/${args.name}#${args.number} ${args.method || 'squash'}`, () =>
          gh.mergePull(args.owner, args.name, args.number, args.method),
        ),
      )
    }
    if (route === 'POST /github-console/api/issue/update') {
      await requireWrite('issueWrite')
      const patch = {}
      for (const key of ['title', 'body', 'state', 'labels', 'assignees', 'milestone']) {
        if (args[key] !== undefined) patch[key] = args[key]
      }
      return sendJson(
        response,
        200,
        await audited('issue.update', `${args.owner}/${args.name}#${args.number}`, () =>
          gh.updateIssue(args.owner, args.name, args.number, patch),
        ),
      )
    }
    if (route === 'POST /github-console/api/actions/log') {
      return sendJson(response, 200, await gh.runLog(args.owner, args.name, args.runId, args.tailLines || 120))
    }
    if (route === 'POST /github-console/api/workflows') {
      return sendJson(response, 200, await gh.listWorkflows(args.owner, args.name))
    }
    if (route === 'POST /github-console/api/workflows/dispatch') {
      await requireWrite('workflowsWrite')
      return sendJson(
        response,
        200,
        await audited('workflow.dispatch', `${args.owner}/${args.name}:${args.workflow}`, () =>
          gh.dispatchNamedWorkflow(args.owner, args.name, args.workflow, args.ref, args.inputs),
        ),
      )
    }
    if (route === 'POST /github-console/api/issues') {
      return sendJson(response, 200, await gh.listIssues(args.owner, args.name, args.state))
    }
    if (route === 'POST /github-console/api/pulls') {
      return sendJson(response, 200, await gh.listPulls(args.owner, args.name, args.state))
    }
    if (route === 'POST /github-console/api/actions') {
      return sendJson(response, 200, await gh.listRuns(args.owner, args.name))
    }
    if (route === 'POST /github-console/api/release/asset') {
      const dir = resolveDir(args.dir)
      const pkg = await readLocalPackage(dir)
      const collected = await collectFiles(dir, cfg.maxPushBytes)
      const fileName =
        args.fileName || `${pkg.name.replace(/^@[^/]+\//, '')}-${pkg.version}.tgz`
      const asset = await attachReleaseAsset(
        gh,
        args.owner,
        args.repo,
        args.version || pkg.version,
        fileName,
        buildTarball(collected.files),
      )
      const ref = await gh
        .call(`/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}/git/ref/heads/${encodeURIComponent(cfg.publishBranch)}`)
        .catch(() => null)
      return sendJson(response, 200, {
        package: `${pkg.name}@${pkg.version}`,
        files: collected.files.length,
        asset,
        gitInstall: ref && ref.object ? `git+https://github.com/${args.owner}/${args.repo}.git#${ref.object.sha}` : '',
      })
    }
    if (route === 'POST /github-console/api/npm/status') {
      return sendJson(
        response,
        200,
        await npmPublishState(gh, cfg, {
          owner: args.owner,
          repo: args.repo,
          dir: resolveDir(args.dir),
        }),
      )
    }
    if (route === 'POST /github-console/api/market/readiness') {
      return sendJson(response, 200, await marketReadiness(gh, cfg, { owner: args.owner, repo: args.repo, dir: resolveDir(args.dir) }))
    }
    if (route === 'POST /github-console/api/market/attach') {
      return sendJson(
        response,
        200,
        await attachIndexToMarket({ url: args.url || `${requestOrigin(request)}${PREFIX}/market/index.json` }),
      )
    }
    if (route === 'POST /github-console/api/npm/prepare') {
      const pkg = await readLocalPackage(resolveDir(args.dir))
      const branch = args.branch || cfg.publishBranch
      const prepared = await ensurePublishWorkflow(gh, args.owner, args.repo, branch, cfg.npmWorkflow)
      return sendJson(response, 200, {
        ...prepared,
        branch,
        package: `${pkg.name}@${pkg.version}`,
        hint:
          '首次发布前：到 npmjs.com 手动发一次该版本（或给仓库加 NPM_TOKEN secret）；随后在包设置里把 Trusted Publisher 指向本仓库与本 workflow。',
      })
    }
    if (route === 'POST /github-console/api/npm/dispatch') {
      const since = Date.now()
      await dispatchWorkflow(gh, args.owner, args.repo, cfg.npmWorkflow, args.branch || cfg.publishBranch, args.dryRun ? { dry_run: 'true' } : undefined)
      const run = await waitForWorkflowRun(gh, args.owner, args.repo, cfg.npmWorkflow, since, cfg.npmPollSeconds * 1000)
      return sendJson(response, 200, { run })
    }
    if (route === 'POST /github-console/api/market/index') {
      const dir = resolveDir(args.dir)
      const pkg = await readLocalPackage(dir)
      const branch = args.branch || cfg.publishBranch
      const repoPath = `/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}`
      const ref = await gh.call(`${repoPath}/git/ref/heads/${encodeURIComponent(branch)}`)
      const commit = ref.object ? ref.object.sha : ''
      if (!commit) return sendJson(response, 400, { error: `读不到 ${branch} 的最新提交，请先发布一次` })
      const existing = await repoFile(gh, args.owner, args.repo, cfg.marketIndexPath, branch)
      const doc = marketIndexDocument({
        pkg,
        owner: args.owner,
        repo: args.repo,
        commit,
        entryTitle: args.title,
        entryDescription: args.description,
        iconPath: await detectLocalIcon(dir),
        previous: parseIndexFile(existing),
        entries: args.entries,
      })
      await gh.writeFile(
        args.owner,
        args.repo,
        cfg.marketIndexPath,
        JSON.stringify(doc, null, 2) + '\n',
        `chore: update market index for v${pkg.version}`,
        existing ? existing.sha : undefined,
        branch,
      )
      // Keep a copy locally so this machine can serve the index even when its
      // network cannot reach raw.githubusercontent.com, and so the next publish
      // does not push the previous version back over it.
      await persistLocalIndex(dir, doc).catch(() => {})
      await gh
        .writeRecord(INDEX_CRED, { owner: args.owner, repo: args.repo, path: cfg.marketIndexPath, body: JSON.stringify(doc, null, 2) })
        .catch(() => {})
      return sendJson(response, 200, {
        url: `https://raw.githubusercontent.com/${args.owner}/${args.repo}/${branch}/${cfg.marketIndexPath}`,
        localUrl: `${PREFIX}/market/index.json`,
        commit,
        installSpec: `git+https://github.com/${args.owner}/${args.repo}.git#${commit}`,
        index: doc,
      })
    }
    if (route === 'POST /github-console/api/publish/preflight') {
      return sendJson(response, 200, await preflight(resolveDir(args.dir), gh, cfg))
    }
    if (route === 'POST /github-console/api/discover') {
      return sendJson(response, 200, await discover(args.root))
    }
    if (route === 'POST /github-console/api/publish/run') {
      await requireWrite('repoWrite')
      const dir = resolveDir(args.dir)
      const job = jobs.create({ dir, owner: args.owner, repo: args.repo })
      await appendAudit({ action: 'publish.run', target: `${args.owner}/${args.repo}`, ok: true })
      void runPublish({ job, gh, cfg, dir, owner: args.owner, repo: args.repo, version: args.version, notes: args.notes, opts: args })
      return sendJson(response, 200, { jobId: job.id })
    }
    if (route === 'POST /github-console/api/publish/job') {
      const job = jobs.get(args.jobId)
      if (!job) return sendJson(response, 404, { error: '没有这个任务' })
      return sendJson(response, 200, job)
    }
    if (route === 'POST /github-console/api/publish/jobs') {
      return sendJson(response, 200, { items: jobs.list() })
    }
    if (route === 'POST /github-console/api/market/probe') {
      return sendJson(
        response,
        200,
        await probeMarket(
          { name: args.name, owner: args.owner, repo: args.repo, version: args.version },
          gh,
          cfg,
        ),
      )
    }
    return sendJson(response, 404, { error: `no route for ${route}` })
  }

  async function handlePanelHttp(request, response, url) {
    try {
      if (url.pathname === `${PREFIX}/setup`) {
        await handleSetup(request, response)
        return
      }
      if (url.pathname === `${PREFIX}/callback`) {
        await handleCallback(request, response, url)
        return
      }
      if (url.pathname === `${PREFIX}/oauth/callback`) {
        const code = url.searchParams.get('code')
        const state = url.searchParams.get('state')
        if (!code) {
          sendHtml(response, 400, '授权失败', url.searchParams.get('error_description') || '没有收到 code')
          return
        }
        try {
          await gh.completeOAuth(code, state, requestOrigin(request))
          await appendAudit({ action: 'auth.oauth', account: '', ok: true })
          sendHtml(response, 200, '已授权', 'App 的用户授权已保存，可以关闭此页面回到 DSH：现在可以读取通知与做代码搜索了。')
        } catch (failure) {
          sendHtml(response, 400, '授权未完成', errorMessage(failure))
        }
        return
      }
      if (url.pathname === `${PREFIX}/device`) {
        // A plain HTML page: the panel may be stale or a popup blocked, but this
        // URL always shows the code and the verification link.
        try {
          const started = await gh.deviceStart()
          const checkUrl = `${PREFIX}/device/check?code=${encodeURIComponent(started.deviceCode)}`
          sendHtml(
            response,
            200,
            'GitHub 设备码授权',
            `在 GitHub 打开下面的页面，输入这个码并确认（${Math.round(started.expiresIn / 60)} 分钟内有效）：`,
            `<p style="font:600 30px/1.3 ui-monospace,Consolas,monospace;letter-spacing:3px;margin:14px 0 6px">` +
              `${escapeHtml(started.userCode)}</p>` +
              `<p style="margin:0 0 16px"><a href="${escapeHtml(started.verificationUri)}" target="_blank" rel="noreferrer" ` +
              `style="display:inline-block;padding:9px 18px;border-radius:8px;background:#3E6FD8;color:#fff;text-decoration:none;font-size:14px">` +
              `打开 ${escapeHtml(started.verificationUri)}</a></p>` +
              `<p style="font-size:13px;color:#57606a">输入码并点 Authorize 之后，回到这里点下面的按钮确认：</p>` +
              `<p><a href="${escapeHtml(checkUrl)}" style="display:inline-block;padding:8px 16px;border:1px solid #3E6FD8;` +
              `border-radius:8px;color:#3E6FD8;text-decoration:none;font-size:13px">我已授权，检查状态</a></p>`,
          )
        } catch (failure) {
          const appRecord = await gh.readRecord(APP_CRED).catch(() => undefined)
          const appSlug = appRecord && appRecord.slug ? appRecord.slug : ''
          sendHtml(
            response,
            200,
            '拿不到设备码',
            errorMessage(failure),
            `<p style="font-size:13px;color:#57606a;line-height:1.8">· 若是「App 没有启用 Device Flow」：到 ` +
              `<a href="${escapeHtml(appSlug ? `https://github.com/settings/apps/${appSlug}` : 'https://github.com/settings/apps')}">` +
              `GitHub App 设置页</a> 勾选 Enable Device Flow → 底部 Save changes。<br>` +
              `· 若是网络错误：这台机器连 GitHub 不稳定，请在网络正常时重试。</p>`,
          )
        }
        return
      }
      if (url.pathname === `${PREFIX}/device/check`) {
        const code = url.searchParams.get('code') || ''
        try {
          const result = await gh.devicePoll(code)
          if (result.status === 'ok') {
            sendHtml(response, 200, '授权成功', '已保存用户令牌，并切换为「App 用户授权」连接。可以关闭此页面。')
          } else if (result.status === 'pending') {
            sendHtml(response, 200, '还在等待确认', 'GitHub 那边还没点 Authorize，稍等几秒再点一次检查。')
          } else if (result.status === 'expired') {
            sendHtml(response, 200, '设备码已过期', '重新打开 /github-console/device 生成新码。')
          } else {
            sendHtml(response, 200, '授权被拒绝', '你在 GitHub 上取消了授权。')
          }
        } catch (failure) {
          sendHtml(response, 200, '检查失败', errorMessage(failure))
        }
        return
      }
      if (url.pathname === `${PREFIX}/locale/panel-en.json`) {
        // UI copy for the Client locale service; no secrets, so no bearer.
        try {
          const file = await fs.readFile(path.join(PLUGIN_DIR, 'locale', 'panel-en.json'), 'utf8')
          response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
          response.end(file)
        } catch {
          sendJson(response, 404, { error: 'no dictionary' })
        }
        return
      }
      if (url.pathname === `${PREFIX}/icon.svg`) {
        // The index references ../icon.svg relative to /github-console/market/index.json.
        const svg = await fs.readFile(path.join(PLUGIN_DIR, 'icon.svg')).catch(() => null)
        if (!svg) {
          sendJson(response, 404, { error: 'icon.svg 不存在' })
          return
        }
        response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' })
        response.end(svg)
        return
      }
      if (url.pathname === `${PREFIX}/market/index.json`) {
        // Anonymous by design: a market reader fetches its index without
        // credentials. Only the generated index document is served here.
        const record = await gh.readRecord(INDEX_CRED).catch(() => undefined)
        if (!record || typeof record.body !== 'string') {
          sendJson(response, 404, { error: '还没有生成市场索引：在面板「市场」页点「生成 / 更新市场索引」' })
          return
        }
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        response.end(record.body)
        return
      }
      if (url.pathname.startsWith(`${PREFIX}/api/`)) {
        const expected = await tokenPromise
        if (!expected || bearerToken(request) !== expected) {
          sendJson(response, 401, { error: 'unauthorized' })
          return
        }
        const raw = request.method === 'POST' ? await readBody(request) : ''
        let body = {}
        if (raw) {
          try {
            body = JSON.parse(raw)
          } catch {
            sendJson(response, 400, { error: '请求体不是合法 JSON' })
            return
          }
        }
        await dispatchApi(request, response, url, body)
        return
      }
      sendJson(response, 404, { error: 'not found' })
    } catch (error) {
      // Keep the structured code: the panel maps it to a recovery action, and a
      // bare 500 would make 401/403/429/409 indistinguishable.
      const status = Number(error.status) >= 400 && Number(error.status) <= 599 ? Number(error.status) : 500
      sendJson(response, status, { error: errorMessage(error), code: error.code || 'INTERNAL' })
    }
  }

  const attachWeb = (webServer) => {
    if (!webServer || webAttached) return
    webAttached = true
    if (typeof webServer.register === 'function') {
      ctx.effect(() =>
        webServer.register({
          kind: 'prefix',
          path: PREFIX,
          handler: (request, response) => handlePanelHttp(request, response, new URL(request.url || '/', 'http://127.0.0.1')),
        }),
      )
    }
    if (typeof webServer.tapIndex === 'function') {
      ctx.effect(() =>
        webServer.tapIndex((html) => {
          const payload = JSON.stringify(bridgeInfo()).replace(/</g, '\\u003c')
          const script = `<script>window.__DGH_BRIDGE__=${payload}</script>`
          return html.includes('</head>') ? html.replace('</head>', `${script}</head>`) : `${html}${script}`
        }),
      )
    }
  }

  const existingWeb = ctx.get('webServer')
  if (existingWeb) attachWeb(existingWeb)
  else if (typeof ctx.inject === 'function') {
    ctx.effect(() =>
      ctx.inject(['webServer'], (scoped) => {
        attachWeb(scoped.webServer)
      }),
    )
  }

  // The index-inject event is the documented way to publish a window global for
  // the client half; keep it as well because tapIndex is not always available.
  ctx.effect(() =>
    ctx.on('webserver/index-inject', (table) => {
      const info = bridgeInfo()
      if (info.token) table.push({ kind: 'global', name: '__DGH_BRIDGE__', value: info })
    }),
  )

  /* ---------------- tools ---------------- */

  const register = (definition) => ctx.effect(() => ctx.tools.register(definition))

  register({
    name: 'gh_status',
    description:
      'Show GitHub console state: whether a GitHub App is registered, the selected installation, token expiry, repository count, and publish defaults. Read-only, never returns secrets.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute() {
      return { ...(await gh.status()), bridge: bridgeStatus() }
    },
  })

  register({
    name: 'gh_auth',
    description:
      'GitHub connection management. action=start registers a GitHub App; installations/select manage App installations; use switches the active connection (app | oauth | pat | env); pat-set stores a user access token in the credential service and makes it active; pat-clear removes it; device-start/device-poll run the GitHub App device flow (no callback URL, works with any local port) and oauth-start/oauth-clear manage the callback-based user authorization; capabilities reports what the active connection may do (code search needs a user token; notifications need a PAT or environment token, GitHub does not expose them to App tokens).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'installations', 'select', 'use', 'pat-set', 'pat-clear', 'oauth-start', 'oauth-clear', 'device-start', 'device-poll', 'capabilities'],
        },
        installationId: { type: 'string', description: 'Installation id, for action=select' },
        mode: { type: 'string', enum: ['app', 'oauth', 'pat', 'env'], description: 'Connection kind, for action=use' },
        token: { type: 'string', description: 'User access token (PAT), for action=pat-set. Stored in the credential service only.' },
        deviceCode: { type: 'string', description: 'device_code from action=device-start, for action=device-poll' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.action === 'start') {
        const base = String(process.env.DSH_WEB_URL || '').replace(/\/+$/, '')
        const state = gh.beginManifest()
        void state
        return {
          setupUrl: base ? `${base}${PREFIX}/setup` : `${PREFIX}/setup`,
          next: base
            ? '在浏览器打开 setupUrl，GitHub 页面点一次 Create GitHub App，再点 Install；完成后回到 gh_status'
            : '侧栏「GitHub 控制台 → 状态 → 注册 GitHub App」是可靠入口（本进程没有 DSH_WEB_URL）',
        }
      }
      if (args.action === 'installations') return { items: await gh.installations() }
      if (args.action === 'select') return gh.selectInstallation(args.installationId)
      if (args.action === 'use') {
        const auth = await gh.useConnection(args.mode)
        await appendAudit({ action: 'auth.use', account: auth.account || auth.fingerprint || '', detail: args.mode })
        return { active: auth.kind, capabilities: gh.capabilitiesOf(auth) }
      }
      if (args.action === 'pat-set') {
        if (!args.token) throw new Error('action=pat-set 需要 token')
        const result = await gh.setPat(args.token)
        await appendAudit({ action: 'auth.pat-set', account: result.login, detail: result.fingerprint })
        return { ...result, next: 'PAT 已保存并设为当前连接；不需要时用 action=pat-clear 删除' }
      }
      if (args.action === 'pat-clear') {
        await gh.clearPat()
        await appendAudit({ action: 'auth.pat-clear', account: '', detail: '' })
        return { ok: true }
      }
      if (args.action === 'oauth-start') {
        // Registers the App's OAuth callback, then returns the authorize URL.
        const origin = webOrigin()
        if (!origin) throw new Error('拿不到本机 web 地址：请在面板「状态 → 连接方式」里点授权')
        const result = await gh.beginOAuth(origin)
        return { ...result, next: '打开 url 授权；回调页会保存用户令牌，然后 action=use mode=oauth' }
      }
      if (args.action === 'oauth-clear') {
        await gh.clearOAuth()
        await appendAudit({ action: 'auth.oauth-clear', account: '', ok: true })
        return { ok: true }
      }
      if (args.action === 'device-start') {
        const result = await gh.deviceStart()
        return {
          ...result,
          next: `在浏览器打开 ${result.verificationUri}，输入 ${result.userCode}；然后反复调用 action=device-poll（同一个 deviceCode），直到 status=ok`,
        }
      }
      if (args.action === 'device-poll') {
        if (!args.deviceCode) throw new Error('action=device-poll 需要 deviceCode')
        const result = await gh.devicePoll(args.deviceCode)
        if (result.status === 'ok') {
          await appendAudit({ action: 'auth.device', account: '', ok: true })
        }
        return result
      }
      if (args.action === 'capabilities') {
        const state = await gh.status()
        return { auth: state.auth, connections: state.connections, authMode: state.authMode }
      }
      throw new Error(`未知 action：${args.action}`)
    },
  })

  register({
    name: 'gh_audit',
    description:
      'Read the local audit trail of write actions this plugin performed: time, action, account, target and result. Newest last. Files stay on this machine.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'How many recent entries, default 50' },
        ok: { type: 'boolean', description: 'true for successful writes, false for refused or failed ones' },
        action: { type: 'string', description: 'Filter by action text, for example POST or a repository path' },
        since: { type: 'string', description: 'Only entries at or after this ISO timestamp' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      const items = await readAudit(args)
      return { path: auditPath(), summary: await auditSummary(), returned: items.length, items }
    },
  })

  register({
    name: 'gh_repos',
    description:
      'List repositories the GitHub App installation can access. Optional q filters by full name. Requires a registered App and a selected installation.',
    parameters: {
      type: 'object',
      properties: { q: { type: 'string', description: 'Case-insensitive substring filter on owner/name' } },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listRepositories(args.q)
    },
  })

  register({
    name: 'gh_tree',
    description: 'List the file tree of a repository branch (flat paths). Use owner/name from gh_repos.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        ref: { type: 'string', description: 'Branch or ref, default the repository default branch' },
      },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.readTree(args.owner, args.name, args.ref)
    },
  })

  register({
    name: 'gh_file_read',
    description: 'Read one text file from a repository. Returns the file sha, which a later write must carry.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        path: { type: 'string', description: 'Path inside the repository, for example src/index.js' },
        ref: { type: 'string' },
      },
      required: ['owner', 'name', 'path'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) => [
        {
          type: 'text',
          text: `${value.path} · sha ${value.sha} · ${value.size} B\n\n${String(value.text || '')}`,
        },
      ],
    },
    async execute(args) {
      return gh.readFile(args.owner, args.name, args.path, args.ref)
    },
  })

  register({
    name: 'gh_file_write',
    description:
      'Create or update one file in a repository through the contents API. Pass the sha from gh_file_read to update; a stale sha fails with REF_CONFLICT instead of overwriting.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        path: { type: 'string' },
        text: { type: 'string', description: 'Full new file content' },
        message: { type: 'string', description: 'Commit message' },
        sha: { type: 'string', description: 'Current blob sha for an update' },
        ref: { type: 'string', description: 'Branch, default the repository default branch' },
      },
      required: ['owner', 'name', 'path', 'text'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.writeFile(args.owner, args.name, args.path, args.text, args.message, args.sha, args.ref)
    },
  })

  register({
    name: 'gh_issues',
    description: 'List repository issues (pull requests are flagged, not filtered out).',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
      },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listIssues(args.owner, args.name, args.state)
    },
  })

  register({
    name: 'gh_issue_create',
    description: 'Create an issue in a repository.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
      },
      required: ['owner', 'name', 'title'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.createIssue(args.owner, args.name, args.title, args.body)
    },
  })

  register({
    name: 'gh_issue_comment',
    description: 'Comment on an issue or pull request.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1 },
        body: { type: 'string' },
      },
      required: ['owner', 'name', 'number', 'body'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.commentIssue(args.owner, args.name, args.number, args.body)
    },
  })

  register({
    name: 'gh_pulls',
    description: 'List pull requests of a repository with head/base branches and mergeable state.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
      },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listPulls(args.owner, args.name, args.state)
    },
  })

  register({
    name: 'gh_pull_create',
    description: 'Open a pull request from an existing head branch into a base branch.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        head: { type: 'string', description: 'Source branch, for example feature/x' },
        base: { type: 'string', description: 'Target branch, for example main' },
        title: { type: 'string' },
        body: { type: 'string' },
      },
      required: ['owner', 'name', 'head', 'base', 'title'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.createPull(args.owner, args.name, args.head, args.base, args.title, args.body)
    },
  })

  register({
    name: 'gh_pull_merge',
    description:
      'Merge a pull request. Irreversible on the remote: confirm with the user first and pass confirm: true. Method defaults to squash.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1 },
        method: { type: 'string', enum: ['merge', 'squash', 'rebase'] },
        confirm: { type: 'boolean', description: 'Must be true' },
      },
      required: ['owner', 'name', 'number', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.confirm !== true) throw new Error('合并 PR 必须显式确认：传 confirm: true')
      return gh.mergePull(args.owner, args.name, args.number, args.method)
    },
  })

  register({
    name: 'gh_actions',
    description: 'List recent GitHub Actions workflow runs of a repository.',
    parameters: {
      type: 'object',
      properties: { owner: { type: 'string' }, name: { type: 'string' } },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listRuns(args.owner, args.name)
    },
  })

  register({
    name: 'gh_actions_rerun',
    description: 'Re-run a workflow run by id. Confirm with the user first; pass confirm: true.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        runId: { type: 'integer', minimum: 1 },
        confirm: { type: 'boolean' },
      },
      required: ['owner', 'name', 'runId', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.confirm !== true) throw new Error('重跑 CI 必须显式确认：传 confirm: true')
      return gh.rerunWorkflow(args.owner, args.name, args.runId)
    },
  })

  register({
    name: 'plugin_discover',
    description:
      'Find publishable DSH plugin directories on this machine without any GitHub sign-in: scans the session workspace and the current process directory for package.json files declaring dsh.bundle.patch or dsh.client. Returns each directory with name, version, and a suggested repository name. Use it before plugin_preflight or plugin_publish when the user has not named the directory.',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Optional extra absolute directory to scan first' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return discover(args.root)
    },
  })

  register({
    name: 'plugin_preflight',
    description:
      'Static checks on a local DSH plugin directory before publishing: manifest and bundle patch, entry files, README/LICENSE/.gitignore, hardcoded secrets, local absolute paths, and npm name collisions. Never executes package scripts.',
    parameters: {
      type: 'object',
      properties: { dir: { type: 'string', description: 'Plugin directory; relative paths resolve against the workspace' } },
      required: ['dir'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      return preflight(resolveDir(args.dir, exec), gh, cfg)
    },
  })

  register({
    name: 'plugin_publish',
    description:
      'Publish a local DSH plugin to an existing GitHub repository: preflight, commit every bundled file through the Git Data API, merge the dsh-plugin topic, create the v<version> Release, then probe npm and market indexes. The repository must already exist and be authorized for the App. Returns a job id; poll with plugin_publish_status.',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Local plugin directory' },
        owner: { type: 'string', description: 'Repository owner (user or org)' },
        repo: { type: 'string', description: 'Repository name; create it on GitHub first if missing' },
        version: { type: 'string', description: 'Version for the tag; defaults to package.json version' },
        branch: { type: 'string', description: 'Target branch, default from plugin config (main)' },
        message: { type: 'string', description: 'Commit message' },
        notes: { type: 'string', description: 'Release notes body' },
      },
      required: ['dir', 'owner', 'repo'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      const dir = resolveDir(args.dir, exec)
      const job = jobs.create({ dir, owner: args.owner, repo: args.repo })
      await runPublish({
        job,
        gh,
        cfg,
        dir,
        owner: args.owner,
        repo: args.repo,
        version: args.version,
        notes: args.notes,
        opts: args,
      })
      return {
        jobId: job.id,
        ok: job.ok,
        steps: job.steps.map((item) => ({ id: item.id, title: item.title, state: item.state, detail: item.detail })),
        releaseUrl: job.releaseUrl || null,
        market: job.market ? job.market.summary : null,
      }
    },
  })

  register({
    name: 'plugin_npm_publish',
    description:
      'Publish the plugin to npm through GitHub Actions. Writes (or updates) .github/workflows/publish.yml, dispatches it on the publish branch, and waits for the run to finish. Needs confirm: true. npm cannot attach a trusted publisher to a package that does not exist yet, so the very first version must be published once by hand (or with an NPM_TOKEN repository secret); every version after that runs tokenless over OIDC.',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Local plugin directory' },
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string', description: 'Branch that dispatches the workflow; default the publish branch' },
        dryRun: { type: 'boolean', description: 'Ask the workflow to run npm publish --dry-run' },
        confirm: { type: 'boolean', description: 'Must be true' },
      },
      required: ['dir', 'owner', 'repo', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      if (args.confirm !== true) throw new Error('触发 npm 发布需要确认：传 confirm: true')
      const dir = resolveDir(args.dir, exec)
      const pkg = await readLocalPackage(dir)
      const branch = args.branch || cfg.publishBranch
      const prepared = await ensurePublishWorkflow(gh, args.owner, args.repo, branch, cfg.npmWorkflow)
      const since = Date.now()
      await dispatchWorkflow(
        gh,
        args.owner,
        args.repo,
        cfg.npmWorkflow,
        branch,
        args.dryRun ? { dry_run: 'true' } : undefined,
      )
      const run = await waitForWorkflowRun(gh, args.owner, args.repo, cfg.npmWorkflow, since, cfg.npmPollSeconds * 1000)
      const state = await npmPublishState(gh, cfg, { owner: args.owner, repo: args.repo, dir }).catch(() => null)
      return {
        package: `${pkg.name}@${pkg.version}`,
        workflow: prepared.path,
        workflowChanged: prepared.changed,
        branch,
        dryRun: args.dryRun === true,
        run,
        npmState: state,
        next:
          args.dryRun === true
            ? run.conclusion === 'success'
              ? 'dry-run 通过：真实发布前仍需跨过「首次发布」这一步（面板里按 npmState.steps 做）。'
              : 'dry-run 未通过，看 run 日志。'
            : run.conclusion === 'success'
              ? 'npm 已发布，可到 npmjs.com 查看 provenance。'
              : run.status === 'timeout'
                ? `运行仍在进行，打开 run 页面查看：${run.url || ''}`
                : '运行失败时看 run 日志：首次发布需要先手动发一次该版本，或在仓库 Secrets 里加 NPM_TOKEN。',
      }
    },
  })

  register({
    name: 'plugin_market_index',
    description:
      'Generate or refresh a self-hosted format-1 plugin market index for this repository and commit it (default market/index.json). Returns the raw URL to add to DSH plugin market sources, plus the commit-pinned install spec. The index pins the current branch head commit, so publish first and then refresh the index.',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Local plugin directory' },
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string', description: 'Branch to pin; default the publish branch' },
        title: { type: 'string', description: 'Display title for the entry; defaults to the package name' },
        description: { type: 'string', description: 'Display description; defaults to package.json description' },
      },
      required: ['dir', 'owner', 'repo'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      const dir = resolveDir(args.dir, exec)
      const pkg = await readLocalPackage(dir)
      const branch = args.branch || cfg.publishBranch
      const repoPath = `/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}`
      const ref = await gh.call(`${repoPath}/git/ref/heads/${encodeURIComponent(branch)}`)
      const commit = ref.object ? ref.object.sha : ''
      if (!commit) throw new Error(`读不到 ${branch} 的最新提交：请先发布一次`)
      const existing = await repoFile(gh, args.owner, args.repo, cfg.marketIndexPath, branch)
      const doc = marketIndexDocument({
        pkg,
        owner: args.owner,
        repo: args.repo,
        commit,
        entryTitle: args.title,
        entryDescription: args.description,
        iconPath: await detectLocalIcon(dir),
        previous: parseIndexFile(existing),
        entries: args.entries,
      })
      await gh.writeFile(
        args.owner,
        args.repo,
        cfg.marketIndexPath,
        JSON.stringify(doc, null, 2) + '\n',
        `chore: update market index for v${pkg.version}`,
        existing ? existing.sha : undefined,
        branch,
      )
      await persistLocalIndex(dir, doc).catch(() => {})
      await gh
        .writeRecord(INDEX_CRED, { owner: args.owner, repo: args.repo, path: cfg.marketIndexPath, body: JSON.stringify(doc, null, 2) })
        .catch(() => {})
      return {
        url: `https://raw.githubusercontent.com/${args.owner}/${args.repo}/${branch}/${cfg.marketIndexPath}`,
        localUrl: `${PREFIX}/market/index.json`,
        localUrlNote: '本机直接可读的地址（前面要加 DSH 的 web 地址）；适用于 raw.githubusercontent.com 或 CDN 在本机不可达的情况',
        path: cfg.marketIndexPath,
        commit,
        version: pkg.version,
        installSpec: `git+https://github.com/${args.owner}/${args.repo}.git#${commit}`,
        next: '把 url 加进 DSH 的插件市场源（设置 → 插件 → 发现/市场源），即可在 Discover 里看到它',
        index: doc,
      }
    },
  })

  register({
    name: 'plugin_market_attach',
    description:
      'Add this plugin\'s own market index to the DSH plugin market sources with one call, by writing the plugin-market index list. Falls back to instructions when the profile has no plugin-market service mounted. Generate the index first with plugin_market_index.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Index URL to attach; defaults to the local route of this DSH instance',
        },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return attachIndexToMarket({ url: args.url })
    },
  })

  register({
    name: 'plugin_release_asset',
    description:
      'Package the plugin directory into a .tgz and attach it to the GitHub Release for that version, so the plugin can be distributed without npm. Returns the download URL and the commit-pinned git install spec. Use this instead of npm when the user has no npm passkey or token.',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Local plugin directory' },
        owner: { type: 'string' },
        repo: { type: 'string' },
        version: { type: 'string', description: 'Release version to attach to; defaults to package.json version' },
        fileName: { type: 'string', description: 'Asset file name; defaults to <name>-<version>.tgz' },
      },
      required: ['dir', 'owner', 'repo'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      const dir = resolveDir(args.dir, exec)
      const pkg = await readLocalPackage(dir)
      const collected = await collectFiles(dir, cfg.maxPushBytes)
      const version = args.version || pkg.version
      const fileName = args.fileName || `${pkg.name.replace(/^@[^/]+\//, '')}-${version}.tgz`
      const asset = await attachReleaseAsset(gh, args.owner, args.repo, version, fileName, buildTarball(collected.files))
      let commit = ''
      try {
        const ref = await gh.call(
          `/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}/git/ref/heads/${encodeURIComponent(cfg.publishBranch)}`,
        )
        commit = ref && ref.object ? ref.object.sha : ''
      } catch {
        commit = ''
      }
      return {
        package: `${pkg.name}@${version}`,
        files: collected.files.length,
        asset,
        gitInstall: commit ? `git+https://github.com/${args.owner}/${args.repo}.git#${commit}` : '',
        howToUse: [
          '下载 .tgz 解压后，用 Plugins → Add plugin 指向解压出来的目录；',
          '或直接把 gitInstall 那串交给 dsh plugin add；',
          '市场索引里已经用同一套 git 源，Discover 安装同样不需要 npm。',
        ],
      }
    },
  })

  register({
    name: 'plugin_market_readiness',
    description:
      'Check whether this plugin meets the awesome-dsh-plugin (dshmarket catalog) listing rules: repository older than one day, dsh.bundle declared, @deepseek-ai packages only in peerDependencies, a GitHub-hosted PNG icon, and a version-free .tgz on the latest release. Also returns a ready-to-paste entry (url/name/category/icon/tarball).',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Local plugin directory' },
        owner: { type: 'string' },
        repo: { type: 'string' },
      },
      required: ['dir', 'owner', 'repo'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      return marketReadiness(gh, cfg, { owner: args.owner, repo: args.repo, dir: resolveDir(args.dir, exec) })
    },
  })

  register({
    name: 'gh_ui',
    description:
      'Drive the open GitHub console panel: switch it to a tab (status, repos, inbox, publish, market, board, audit). Used for documentation screenshots and for pointing the user at the right place. Changes no GitHub data. The panel must already be open in the app.',
    parameters: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          enum: ['status', 'repos', 'inbox', 'publish', 'market', 'board', 'audit'],
        },
        privacy: {
          type: 'boolean',
          description: 'Mask local paths and local plugin names in the open panel, so a screenshot is safe to publish',
        },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (typeof args.tab === 'string' && args.tab) {
        uiTabState = { ...uiTabState, tab: args.tab, nonce: Date.now() }
      }
      if (typeof args.privacy === 'boolean') {
        uiTabState = { ...uiTabState, privacy: args.privacy, nonce: Date.now() }
      }
      return { ...uiTabState, tabs: ['status', 'repos', 'inbox', 'publish', 'market', 'board', 'audit'] }
    },
  })

  register({
    name: 'gh_board',
    description:
      'Read-only board view of a repository: open issues, open pull requests, recently closed issues and merged pull requests, plus counts, how many open items have been idle for two weeks, and the most active authors.',
    parameters: {
      type: 'object',
      properties: { owner: { type: 'string' }, name: { type: 'string' } },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.board(args.owner, args.name)
    },
  })

  register({
    name: 'gh_batch',
    description:
      'Run one action over many issues, pull requests or workflow runs, sequentially with a short delay. Every item goes through the same read-only guard, capability check and audit trail; a failing item never aborts the rest. At most 50 targets per call. Confirm with the user first: pass confirm: true.',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['label', 'close', 'reopen', 'comment', 'rerun'] },
        targets: {
          type: 'array',
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              owner: { type: 'string' },
              name: { type: 'string' },
              number: { type: 'integer', description: 'Issue or pull request number' },
              runId: { type: 'integer', description: 'Workflow run id, for op=rerun' },
            },
            required: ['owner', 'name'],
          },
        },
        params: {
          type: 'object',
          properties: {
            labels: { type: 'array', items: { type: 'string' } },
            body: { type: 'string' },
          },
        },
        delayMs: { type: 'integer', minimum: 0, maximum: 2000, description: 'Pause between items, default 300' },
        confirm: { type: 'boolean', description: 'Must be true' },
      },
      required: ['op', 'targets', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.confirm !== true) throw new Error('批量操作需要确认：传 confirm: true')
      return gh.runBatch(args)
    },
  })

  register({
    name: 'gh_pull_detail',
    description:
      'Read one pull request with its per-file diff patches, review state and mergeability. Use it before reviewing or merging; the patches are plain unified diff text.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1 },
      },
      required: ['owner', 'name', 'number'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.pullDetail(args.owner, args.name, args.number)
    },
  })

  register({
    name: 'gh_pull_comment',
    description:
      'Comment on a pull request. Pass path plus line for an inline review comment on the right side of the diff; omit them for a conversation comment.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1 },
        body: { type: 'string' },
        path: { type: 'string', description: 'File path for an inline comment' },
        line: { type: 'integer', minimum: 1, description: 'Line number in the new file, for an inline comment' },
      },
      required: ['owner', 'name', 'number', 'body'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      await requireWrite('pullWrite')
      return audited('pull.comment', `${args.owner}/${args.name}#${args.number}`, () =>
        gh.addPullComment(args.owner, args.name, args.number, args.body, args.path ? { path: args.path, number: args.line } : null),
      )
    },
  })

  register({
    name: 'gh_pull_review',
    description:
      'Submit a pull request review: APPROVE, REQUEST_CHANGES (needs a reason) or COMMENT. Confirm with the user before approving or requesting changes when it is not their own request.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1 },
        event: { type: 'string', enum: ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'] },
        body: { type: 'string' },
      },
      required: ['owner', 'name', 'number', 'event'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      await requireWrite('pullWrite')
      return audited('pull.review', `${args.owner}/${args.name}#${args.number} ${args.event}`, () =>
        gh.submitReview(args.owner, args.name, args.number, args.event, args.body),
      )
    },
  })

  register({
    name: 'gh_issue_update',
    description:
      'Update an issue or pull request: title, body, state (open/closed), labels, assignees, milestone. Only the fields you pass are changed.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1 },
        title: { type: 'string' },
        body: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed'] },
        labels: { type: 'array', items: { type: 'string' } },
        assignees: { type: 'array', items: { type: 'string' } },
        milestone: { type: 'integer', description: 'Milestone number, or null to clear' },
      },
      required: ['owner', 'name', 'number'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      await requireWrite('issueWrite')
      const patch = { ...args }
      delete patch.owner
      delete patch.name
      delete patch.number
      return audited('issue.update', `${args.owner}/${args.name}#${args.number}`, () =>
        gh.updateIssue(args.owner, args.name, args.number, patch),
      )
    },
  })

  register({
    name: 'gh_workflows',
    description: 'List the repository workflows and their state, so a workflow can be dispatched by file name.',
    parameters: {
      type: 'object',
      properties: { owner: { type: 'string' }, name: { type: 'string' } },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listWorkflows(args.owner, args.name)
    },
  })

  register({
    name: 'gh_workflow_dispatch',
    description:
      'Manually trigger a workflow (workflow_dispatch) with optional inputs. Needs workflows: write and the workflow must declare workflow_dispatch. Confirm with the user first.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        workflow: { type: 'string', description: 'Workflow file name (publish.yml) or id' },
        ref: { type: 'string', description: 'Branch or tag, default main' },
        inputs: { type: 'object', description: 'Inputs the workflow declares' },
        confirm: { type: 'boolean', description: 'Must be true' },
      },
      required: ['owner', 'name', 'workflow', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.confirm !== true) throw new Error('触发 workflow 需要确认：传 confirm: true')
      await requireWrite('workflowsWrite')
      return audited('workflow.dispatch', `${args.owner}/${args.name}:${args.workflow}`, () =>
        gh.dispatchNamedWorkflow(args.owner, args.name, args.workflow, args.ref, args.inputs),
      )
    },
  })

  register({
    name: 'gh_actions_log',
    description:
      'Read the end of a workflow run log (the archive is unzipped and the step log tail is returned). Works with every connection kind, not only an App installation token. Useful to explain why a run failed.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        runId: { type: 'integer', minimum: 1 },
        tailLines: { type: 'integer', minimum: 10, maximum: 2000, description: 'How many trailing lines, default 120' },
      },
      required: ['owner', 'name', 'runId'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => [{ type: 'text', text: String(value.tail || value.name || '') }] },
    async execute(args) {
      return gh.runLog(args.owner, args.name, args.runId, args.tailLines || 120)
    },
  })

  register({
    name: 'gh_notifications',
    description:
      'List GitHub notifications (mentions, review requests, CI failures, assigned issues). Requires a user connection (App user authorization, PAT or environment token): an installation token cannot read notifications. Set all=true for read threads too.',
    parameters: {
      type: 'object',
      properties: {
        all: { type: 'boolean', description: 'Include already-read threads' },
        participating: { type: 'boolean', description: 'Only threads you participate in' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listNotifications(args)
    },
  })

  register({
    name: 'gh_notifications_read',
    description: 'Mark notifications read: pass ids for selected threads, or all=true to mark everything read. Writes are audited.',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Notification thread ids' },
        all: { type: 'boolean', description: 'Mark every thread read' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return audited('notifications.read', args.all ? 'all' : (args.ids || []).join(','), () => gh.markNotificationsRead(args))
    },
  })

  register({
    name: 'gh_code_search',
    description:
      'Search code across GitHub or inside one repository. Requires a user connection (an installation token cannot use the code search API). Rate limited to about 10 requests per minute.',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search terms, GitHub code search syntax' },
        owner: { type: 'string', description: 'Restrict to this owner' },
        name: { type: 'string', description: 'Restrict to this repository' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['q'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.searchCode(args.q, args)
    },
  })

  register({
    name: 'gh_releases',
    description: 'List repository releases with their assets and download URLs.',
    parameters: {
      type: 'object',
      properties: { owner: { type: 'string' }, name: { type: 'string' } },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listReleases(args.owner, args.name)
    },
  })

  register({
    name: 'gh_commits',
    description: 'List recent commits of a branch or ref with author, date and message subject.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        ref: { type: 'string', description: 'Branch, tag or sha; default the repository default branch' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listCommits(args.owner, args.name, args)
    },
  })

  register({
    name: 'gh_compare',
    description: 'Compare two refs: ahead/behind counts, commits and changed files. Use it to review a branch before opening a pull request.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        base: { type: 'string', description: 'Base ref, for example main' },
        head: { type: 'string', description: 'Head ref, for example feature/x' },
      },
      required: ['owner', 'name', 'base', 'head'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.compareRefs(args.owner, args.name, args.base, args.head)
    },
  })

  register({
    name: 'plugin_publish_status',
    description: 'Read a publish job by id, including each step state and detail.',
    parameters: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      const job = jobs.get(args.jobId)
      if (!job) throw new Error(`没有任务 ${args.jobId}`)
      return job
    },
  })

  register({
    name: 'plugin_market_probe',
    description:
      'Check whether a plugin is published and indexed: npm package, the GitHub dsh-plugin topic, the release tag, and any configured market index URLs. A failed probe reports unknown, never absent.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'npm package name' },
        owner: { type: 'string' },
        repo: { type: 'string' },
        version: { type: 'string' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return probeMarket(args, gh, cfg)
    },
  })
}
