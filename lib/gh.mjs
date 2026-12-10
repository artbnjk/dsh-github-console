/**
 * The GitHub side: authentication (App manifest, installation token, PAT, OAuth,
 * device flow), the single write gate `call()`, the capability matrix, the audit
 * trail, and the repository / file / notification / search reads. The issue and
 * pull request conversation face is lib/gh-conversation.mjs and the Actions face
 * lib/gh-actions.mjs, both wired below with `call` and `repoPath` injected.
 *
 * Every outbound request goes through `call()`: the readOnly check, capabilityFor()
 * and the audit append live there, so neither a tool nor a panel route can bypass
 * them.
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { APP_CRED, AUTH_CRED, INSTALL_CRED, OAUTH_CRED, PAT_CRED, PREFIX } from './context.mjs'
import { approvalMarker, auditDetail } from './approval.mjs'
import { GhError, PLUGIN_VERSION, base64url, describeDns, describeFetchFailure, errorMessage, jsonSafe } from './http.mjs'
import { createInstallations } from './install.mjs'
import { createConversation } from './gh-conversation.mjs'
import { createActions } from './gh-actions.mjs'
import { createOAuth } from './oauth.mjs'
import { seal as sealBox } from './nacl-sealed.mjs'
import { capabilityFor, repoScope } from './pure.mjs'

export const MANIFEST_TTL_MS = 60 * 60 * 1000

// The installation cache margins moved with the resolution rules (D-07); they are
// re-exported here because this module was their published home.
export { INSTALL_TOKEN_MARGIN_MS, RESOLUTION_TTL_MS } from './install.mjs'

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

export function createGithub(ctx, cfg, transport) {
  const pendingManifests = new Map() // state -> startedAt
  // D-07: installation resolution, the per-id token cache and the credential
  // book-keeping live in lib/install.mjs. `call` below is the single write gate,
  // so the read-only check, the capability matrix and the audit trail still cover
  // every lookup that module makes; the two record helpers are its only other seam.
  const install = createInstallations({ call, readRecord, writeRecord })
  // The two faces this file used to hold: same `call()` exit, same `repoPath()`,
  // same returned object — only the closure they live in moved.
  const conversation = createConversation({ call, repoPath })
  const actions = createActions({ call, repoPath, readRunLogArchive })

  function store() {
    return ctx.get('credentials')
  }

  async function readRecord(key) {
    const credentials = store()
    if (!credentials) return undefined
    const record = await credentials.readRecord(key).catch(() => undefined)
    return record && record.payload && typeof record.payload === 'object' ? record.payload : undefined
  }

  /**
   * The same read, but a failure is a failure. The OAuth migration has to tell
   * "there is no legacy record" (→ rewrite the remembered kind) from "the read
   * threw" (→ leave it alone), and readRecord() above deliberately cannot.
   */
  async function readRecordStrict(key) {
    const credentials = store()
    if (!credentials) return undefined
    const record = await credentials.readRecord(key)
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



  /**
   * One write audit row, from the single place that writes them.
   *
   * D-12 adds the channel that allowed the write as an optional `approval` field
   * (`allowed-once` / `unavailable` / `panel-nonce`); a row written before this
   * field existed still reads fine. A panel click merges `via=panel` into the
   * existing detail instead of taking a field of its own.
   */
  function writeAudit(method, pathname, ok, detail, auth, meta) {
    const approval = approvalMarker()
    const merged = auditDetail(detail, approval)
    // F-13: the two facts that make a row evidence rather than a claim — GitHub's
    // own request id (what their support asks for) and how long it took. Both are
    // absent on a refused write, which never reached the network.
    const extra = meta || {}
    return appendAudit({
      action: `${method} ${pathname}`,
      ok,
      ...(merged ? { detail: merged } : {}),
      account: auth ? auth.kind : '',
      ...(approval ? { approval } : {}),
      ...(extra.requestId ? { requestId: extra.requestId } : {}),
      ...(typeof extra.ms === 'number' ? { ms: extra.ms } : {}),
    })
  }

  async function call(pathname, options = {}) {
    const { method = 'GET', body, auth = 'auto', headers = {}, rawBody = false, capability, label, kind, scope } = options
    // `capability` / `label` exist for the one path that cannot say what it does:
    // `/graphql` carries a thread resolve and an issue write on one URL, so the
    // caller narrows the capability and names the mutation. Both default to today's
    // answer — no check is relaxed, the label only renames the audit row.
    //
    // `kind` and `scope` (0006 §2.2/§2.4, 0002 §8.3) are what a GraphQL call adds:
    //   - `kind: 'query'` says "this POST is a read", so readOnly does not refuse it,
    //     no capability is demanded and no audit row is written. It is declared by
    //     the caller and never guessed from the query text: GraphQL lets `query` be
    //     omitted, so "does the body say mutation" is not a reliable test.
    //   - `scope` is the repository the call is aimed at. `/graphql` names none, so
    //     `repoScope('/graphql')` is `{}` and `install.token({})` falls back to the
    //     pinned installation — the wrong token, not a missing permission. A
    //     GraphQL call without it is refused rather than guessed.
    if (kind !== undefined && kind !== 'query' && kind !== 'mutation') {
      throw new GhError(422, 'INVALID', `call(): kind 只能是 'query' 或 'mutation'（收到 ${JSON.stringify(kind)}）`)
    }
    if (kind !== undefined && !(scope && String(scope.owner || '').trim() && String(scope.repo || '').trim())) {
      throw new GhError(422, 'INVALID', 'call(): GraphQL 调用必须显式给 scope { owner, repo }——/graphql 里没有仓库名，回落到 pinned 安装会用错令牌')
    }
    const logged = label || pathname
    // The single exit for every GitHub request: readOnly and capability checks live
    // here so no caller (tool or route) can bypass them, and every write is logged.
    const isWrite = method !== 'GET' && method !== 'HEAD' && kind !== 'query'
    let writeAuth = null
    if (isWrite) {
      if (cfg.readOnly) {
        await writeAudit(method, logged, false, 'readOnly')
        throw new GhError(403, 'READ_ONLY', '只读模式已开启（readOnly: true），写操作已拒绝')
      }
      const needed = capability || capabilityFor(pathname, method)
      if (needed && auth === 'auto') {
        const current = await resolveAuth()
        if (current.kind !== 'none') {
          writeAuth = current
          const capabilities = capabilitiesOf(current)
          if (!capabilities[needed]) {
            await writeAudit(method, logged, false, `missing ${needed}`)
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
      init.headers.Authorization = `Bearer ${await install.token(scope || repoScope(pathname))}`
    } else if (auth !== 'auto') {
      init.headers.Authorization = `Bearer ${auth}`
    } else {
      const current = await resolveAuth()
      if (current.kind === 'app') {
        // The repository in the path decides which installation mints the token;
        // an explicit `scope` overrides it for the one path that names none.
        init.headers.Authorization = `Bearer ${await install.token(scope || repoScope(pathname))}`
      } else if (current.kind === 'pat' || current.kind === 'env' || current.kind === 'oauth-callback' || current.kind === 'device') {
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
    // F-14: a conditional read. Only reads, and only when the caller did not opt
    // out (`options.etag === false`), because a cached answer must never stand in
    // for a state a write depends on — every write path passes through unchained.
    const cacheable = method === 'GET' && options.etag !== false
    const cacheKey = `${method} ${target}`
    if (cacheable) {
      const hit = etagCache.get(cacheKey)
      if (hit) init.headers['If-None-Match'] = hit.etag
    }
    const startedAt = Date.now()
    stats.requests += 1
    // F-13: what the successful/failed row can honestly add — GitHub's request id
    // and the round-trip time. A refused write has no response, so it passes none.
    const auditMeta = (withResponse) => ({
      ms: Date.now() - startedAt,
      requestId: withResponse && withResponse.headers ? withResponse.headers['x-github-request-id'] || '' : '',
    })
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
    // 304 carries no body at all, so it is answered before anything tries to parse
    // one. The cache is the only reason we could have sent If-None-Match.
    if (response.status === 304) {
      const hit = etagCache.get(cacheKey)
      if (hit) {
        stats.notModified += 1
        return hit.data
      }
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
        await writeAudit(method, logged, false, `${response.status} ${code}`, writeAuth, auditMeta())
      }
      if (code === 'RATE_LIMITED') stats.rateLimited += 1
      throw new GhError(response.status, code, `${message}${suffix}`, data)
    }
    if (isWrite) {
      // A GraphQL rejection is an HTTP 200 with an `errors` array: no success row
      // for one, because "ok" for a resolve GitHub refused is worse than no trail.
      const rejected = data && Array.isArray(data.errors) && data.errors.length > 0
      await writeAudit(method, logged, !rejected, rejected ? 'graphql errors' : '', writeAuth, auditMeta(response))
      if (rejected) throw new GhError(422, 'INVALID', data.errors.map((item) => item.message || 'GraphQL 错误').join('；'), data)
    }
    // F-14: remember the validator so the next read of this path can ask "has it
    // changed" instead of paying for the whole body again. Bounded, because a
    // console that lists a thousand paths must not grow a cache forever.
    if (cacheable && response.headers && response.headers.etag) {
      if (etagCache.size >= ETAG_CACHE_LIMIT) etagCache.delete(etagCache.keys().next().value)
      etagCache.set(cacheKey, { etag: response.headers.etag, data })
    }
    return data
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
    install.forget()
    return { appId: String(data.id), slug: data.slug || '', htmlUrl: data.html_url || '' }
  }

  async function resetApp() {
    await deleteRecord(APP_CRED)
    await deleteRecord(INSTALL_CRED)
    install.forget()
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
  // F-14: conditional reads. Keyed by method+URL and bounded, so a console that
  // visits many paths cannot grow a cache without limit; `stats` is what the
  // panel shows instead of a silent saving.
  const ETAG_CACHE_LIMIT = 120
  const etagCache = new Map()
  const stats = { requests: 0, notModified: 0, rateLimited: 0 }
  // Who the current connection belongs to, for links that live under a user name
  // (the npm token page). Ten minutes is plenty: the login only changes when the
  // user switches connection, which clears this cache explicitly.
  let viewerLoginCache = null

  // The App user-authorization cluster (callback exchange, refresh, token/status,
  // device flow) lives in lib/oauth.mjs. The factory owns `oauthStale` — one per
  // createGithub() instance, exactly as before the move — and gets the seams it
  // used to close over; `invalidateAuth` is the old `authCache = null`.
  const oauth = createOAuth({
    transport,
    call,
    readApp,
    readRecord,
    readRecordStrict,
    writeRecord,
    deleteRecord,
    pendingManifests,
    invalidateAuth: () => {
      authCache = null
    },
  })
  const { beginOAuth, completeOAuth, oauthToken, oauthStatus, deviceStart, devicePoll, clearOAuth } = oauth

  /**
   * The signed-in GitHub login, or '' when there is nobody to ask. Dispatch on the
   * connection kind first: an App installation token answers 403 to GET /user, so
   * asking it would burn a request every cache window and the failure branch
   * would never be reached. User tokens reuse whoAmI() instead of a second /user
   * implementation. Never throws: a link that cannot be personalised has to
   * degrade to the generic page.
   */
  async function viewerLogin() {
    const ttl = viewerLoginCache && viewerLoginCache.login ? 10 * 60 * 1000 : 30 * 1000
    if (viewerLoginCache && Date.now() - viewerLoginCache.at < ttl) return viewerLoginCache.login
    let login = ''
    try {
      const auth = await resolveAuth()
      const kind = auth && typeof auth.kind === 'string' ? auth.kind : 'none'
      if (kind === 'app') {
        // No user token exists here; /user would be a guaranteed 403. The saved
        // installation's account is the nearest identity (a user installation is
        // the person, an org installation is not), then the App's registration
        // owner, then nothing.
        const installation = await readRecord(INSTALL_CRED).catch(() => undefined)
        login = installation && typeof installation.account === 'string' ? installation.account.trim() : ''
        if (!login) {
          const app = await readApp().catch(() => undefined)
          login = app && app.owner ? String(app.owner).trim() : ''
        }
      } else if (auth && typeof auth.token === 'string' && auth.token) {
        const me = await whoAmI(auth.token)
        login = me && typeof me.login === 'string' ? me.login : ''
      }
    } catch {
      login = ''
    }
    viewerLoginCache = { at: Date.now(), login }
    return login
  }

  /**
   * Pick the connection to use. Order is App → PAT → environment unless the
   * profile pins one; the active choice is remembered in credentials.
   */
  async function resolveAuth() {
    if (authCache && Date.now() - authCache.at < 30000) return authCache.value
    const stored = await readRecord(AUTH_CRED).catch(() => undefined)
    const storedKind = stored && typeof stored.kind === 'string' ? stored.kind : ''
    // A remembered choice is a preference, not a lock. It used to narrow the order
    // to that one connection, so an expired OAuth token left the console with no
    // connection at all and every call answered "Bad credentials"; now that kind is
    // tried first and the others stay as fallbacks. `authMode` is the explicit pin,
    // and it keeps its exclusive meaning.
    const DEFAULT_ORDER = ['app', 'oauth-callback', 'device', 'pat', 'env']
    const order =
      cfg.authMode !== 'auto'
        ? [cfg.authMode]
        : storedKind && storedKind !== 'auto' && DEFAULT_ORDER.includes(storedKind)
          ? [storedKind, ...DEFAULT_ORDER.filter((kind) => kind !== storedKind)]
          : DEFAULT_ORDER
    let value = { kind: 'none' }
    for (const kind of order) {
      if (kind === 'app') {
        const app = await readApp()
        if (!app) continue
        // Owner-less start: pinned → last resolved repository → the only
        // installation (D-07). A resolved repository always wins later, because
        // call() hands installationToken() the repository in the path.
        const installation = await install.session()
        if (!installation) continue
        value = {
          kind: 'app',
          account: installation.account,
          installationId: installation.id,
          permissions: installation.permissions || {},
        }
        break
      }
      if (kind === 'oauth-callback' || kind === 'device') {
        const token = await oauthToken(kind === 'device' ? 'device' : 'callback').catch(() => '')
        if (!token) continue
        value = { kind, token, fingerprint: fingerprint(token) }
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
    if (auth.kind === 'oauth-callback' || auth.kind === 'device') {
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
      ? await install.list().catch((error) => {
          installError.push(errorMessage(error))
          if (error && error.code === 'NETWORK') networkFailure = error
          return []
        })
      : []
    const installation = app
      ? await install.session().catch((error) => {
          installError.push(errorMessage(error))
          if (error && error.code === 'NETWORK') networkFailure = error
          return undefined
        })
      : undefined
    // Where the current installation came from (D-07): the last repository match,
    // otherwise the saved hard pin, otherwise the only installation.
    const installRecord = app ? await install.record().catch(() => null) : null
    const installationMatch = (() => {
      if (!app) return null
      const resolved = install.match()
      if (resolved) {
        return {
          owner: resolved.owner,
          repo: resolved.repo,
          id: resolved.id,
          account: resolved.account || '',
          source: resolved.source,
        }
      }
      if (installRecord && installRecord.pinned && installRecord.id) {
        return { owner: '', repo: '', id: installRecord.id, account: installRecord.account || '', source: 'pinned' }
      }
      if (installationsList.length === 1) {
        return { owner: '', repo: '', id: installationsList[0].id, account: installationsList[0].account || '', source: 'single' }
      }
      return null
    })()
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
    // Whether this process stopped honouring hosts for this host, and why: the
    // user has to be able to see a decision that overrides their own settings.
    network.bypass = Boolean(transport.state.bypassReason)
    network.bypassReason = transport.state.bypassReason || ''
    // A bypass that was tried and failed says so too: "skipped" and "tried and
    // could not" used to look identical on this page (0002 §8.9).
    network.bypassFailed = transport.state.bypassFailed || ''
    // The hosts hijack only matters when we could NOT route around it.
    if (network.localRedirect) {
      network.hint =
        network.route === 'direct:public-dns'
          ? `${host} 在 hosts 里被指向本机地址，已自动改用公共 DNS 直连（当前线路 ${network.route}）。若想彻底干净，可以关掉加速工具或清理 hosts 中的 GitHub 条目。`
          : network.hint
    } else {
      network.hint = ''
    }
    // One token per installation: report the one in use, not "some token exists".
    const tokenInfo = install.tokenInfo(installation ? installation.id : 0)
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
    // One summary per slot, never one slot's answer standing in for the other:
    // the two authorizations expire and refresh independently.
    const oauthCallbackSummary = await oauthStatus('callback').catch(() => null)
    const oauthDeviceSummary = await oauthStatus('device').catch(() => null)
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
      // F-14: what the last hour of requests actually cost. `notModified` is the
      // saving (a conditional read that returned 304) and `cached` is how many
      // endpoints currently hold a validator; both are counters, never guesses.
      stats: { ...stats, cached: etagCache.size },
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
        // '' unless this installation was resolved for a repository (D-07).
        resolvedFor: item.resolvedFor || '',
      })),
      installationCount: installationsList.length,
      installation: installation
        ? { id: installation.id, account: installation.account, permissions: installation.permissions || {} }
        : null,
      // "auto(repo)" / "pinned(manual)" / "single": the panel shows where the
      // current installation came from instead of leaving it a mystery.
      installationMatch,
      installationToken: tokenInfo ? { expiresAt: tokenInfo.expiresAt, valid: tokenInfo.valid } : null,
      publish: { branch: cfg.publishBranch, topic: cfg.topic, marketIndexUrls: cfg.marketIndexUrls },
      authMode: cfg.authMode,
      auth: {
        kind: authState.kind,
        account: login,
        scopes: tokenScopes,
        capabilities,
        readOnly: cfg.readOnly || !capabilities.repoWrite,
        // The gate alone, and who set it: a connection without write capability
        // also reads as read-only, and the panel switch must not pretend it can
        // fix that by flipping the gate off.
        readOnlyGate: cfg.readOnly,
        readOnlySource: cfg.readOnlySource || '',
        readOnlyReason: cfg.readOnly
          ? cfg.readOnlySource === 'panel'
            ? '面板顶栏打开了只读闸门'
            : '配置里把 readOnly 设成了 true'
          : !capabilities.repoWrite
            ? '当前连接没有写权限（App 只读安装，或令牌是只读的）'
            : '',
      },
      connections: {
        app: Boolean(app),
        // The slot namespace (`oauth-*`), deliberately not the `mode` names:
        // `mode` says which connection kind to use, these two say which
        // credential slot exists and what state it is in.
        'oauth-callback': {
          configured: Boolean(oauthCallbackSummary && oauthCallbackSummary.configured),
          expiresAt: oauthCallbackSummary ? oauthCallbackSummary.expiresAt : null,
          // An expired user token used to be offered as the active connection and
          // then answered "Bad credentials" for every call; say "expired" instead.
          expired: Boolean(oauthCallbackSummary && oauthCallbackSummary.expired),
          refreshable: Boolean(oauthCallbackSummary && oauthCallbackSummary.refreshable),
          reason: oauthCallbackSummary ? oauthCallbackSummary.reason : '',
        },
        'oauth-device': {
          configured: Boolean(oauthDeviceSummary && oauthDeviceSummary.configured),
          expiresAt: oauthDeviceSummary ? oauthDeviceSummary.expiresAt : null,
          expired: Boolean(oauthDeviceSummary && oauthDeviceSummary.expired),
          refreshable: Boolean(oauthDeviceSummary && oauthDeviceSummary.refreshable),
          reason: oauthDeviceSummary ? oauthDeviceSummary.reason : '',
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
        installationToken: (() => {
          const fresh = install.tokenInfo(installation.id)
          return fresh ? { expiresAt: fresh.expiresAt, valid: fresh.valid } : null
        })(),
        repositoryCount: typeof viewer.total_count === 'number' ? viewer.total_count : null,
      }
    } catch (error) {
      return { ...base, error: errorMessage(error) }
    }
  }

  async function listRepositories(query, limit) {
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
    // `per_page` stays at 100 (one request, no pagination loop); `limit` is a
    // client-side cut on top of the name filter, and `matched` says what the
    // cut hid so a caller never reads "12 returned" as "only 12 exist".
    const capped = Number.isFinite(limit) && limit > 0 ? filtered.slice(0, limit) : filtered
    return { total: json.total_count || items.length, matched: filtered.length, returned: capped.length, items: capped }
  }

  function repoPath(owner, name) {
    if (!owner || !name) throw new Error('需要 owner 与 name')
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  }

  async function readTree(owner, name, ref, limit) {
    const repo = repoPath(owner, name)
    const meta = await call(repo)
    const branch = ref || meta.default_branch || 'main'
    const tree = await call(`${repo}/git/trees/${encodeURIComponent(branch)}`)
    // The 1000 cap predates `limit` and stays the hard ceiling: a caller asking
    // for more must not be told it got everything when the tree was cut.
    const cap = Number.isFinite(limit) && limit > 0 ? Math.min(1000, limit) : 1000
    const all = Array.isArray(tree.tree) ? tree.tree : []
    const entries = all
      .slice(0, cap)
      .map((entry) => ({ path: entry.path, type: entry.type, size: entry.size ?? null, sha: entry.sha }))
    return { owner, name, ref: branch, truncated: Boolean(tree.truncated) || all.length > cap, returned: entries.length, entries }
  }

  /** The branch list of a repository, with the protection flag GitHub reports. */
  async function listBranches(owner, name) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/branches?per_page=100`)
    const items = (Array.isArray(json) ? json : []).map((branch) => ({
      name: branch.name,
      protected: Boolean(branch.protected),
      sha: branch.commit ? branch.commit.sha : '',
    }))
    return { returned: items.length, items }
  }

  /**
   * The repository's Actions secrets — **names only**, never a value (F-07).
   *
   * GitHub cannot return a secret's value: it stores the value sealed with the
   * repository public key, so `GET /actions/secrets` answers `name`/`created_at`/
   * `updated_at` and nothing else. The projection is written field by field
   * rather than spread, so an answer that ever carries more cannot leak it into
   * the tool result by accident.
   */
  async function listSecrets(owner, name, limit) {
    const cap = Number.isFinite(limit) && limit > 0 ? Math.min(100, limit) : 50
    const json = await call(`${repoPath(owner, name)}/actions/secrets?per_page=${cap}`)
    const all = json && Array.isArray(json.secrets) ? json.secrets : []
    const items = all.slice(0, cap).map((secret) => ({
      name: secret.name,
      createdAt: secret.created_at || '',
      updatedAt: secret.updated_at || '',
    }))
    return { returned: items.length, total: json && Number(json.total_count) >= 0 ? Number(json.total_count) : all.length, items }
  }

  /**
   * Delete one Actions secret.
   *
   * Nothing is read first, because there is nothing to read: GitHub holds only
   * the sealed bytes. That is what makes this the batch's single `A` row
   * (docs/decisions/0003 §2) — the value is gone for good, and this plugin has no
   * `secret-set` to write a new one with (the value must be sealed with the
   * repository public key first, which is the half F-07 has not landed).
   */
  async function deleteSecret(owner, name, secret) {
    const target = String(secret || '').trim()
    if (!target) throw new GhError(400, 'INVALID', '需要 secret 名称')
    await call(`${repoPath(owner, name)}/actions/secrets/${encodeURIComponent(target)}`, { method: 'DELETE' })
    return { owner, name, secret: target, deleted: true }
  }

  /**
   * Write one Actions secret: seal the value with the repository public key and
   * PUT the sealed bytes (F-07b).
   *
   * The value never leaves this function in readable form. It is sealed into
   * `encrypted_value`, sent in a request body (which `writeAudit()` never logs),
   * and it is not in the return value, the error messages or the audit row — the
   * audit row is `PUT /repos/o/n/actions/secrets/NAME`, and the name is public
   * (GitHub lists secrets by name). The return value is a receipt: whether this
   * created or replaced, and how many bytes were sealed, never the bytes.
   *
   * **The existence read is the judgement, not a convenience.** Overwriting a
   * name that already exists destroys a value that is structurally unreadable —
   * GitHub never returns it, so nobody, GitHub included, can put the old one
   * back. Creating a name destroys nothing. The approval gate only sees
   * `exec.arguments` and cannot know which case it is, so — exactly like
   * BRANCH_PROTECTED (docs/decisions/0003 §1.2) — the condition that needs a
   * request is decided here, in the tool body, and the caller's `overwrite` flag
   * is what lets the gate judge the destructive half.
   *
   * A list that came back short (`total_count` > what was returned) is treated as
   * "it exists": refusing an unnecessary write is recoverable, refusing to warn
   * is not.
   */
  async function setSecret(owner, name, secret, value, options = {}) {
    const target = String(secret || '').trim()
    if (!target) throw new GhError(400, 'INVALID', '需要 secret 名称')
    if (typeof value !== 'string') throw new GhError(400, 'INVALID', '需要 secret 的值（字符串）')
    const repo = repoPath(owner, name)
    const listed = await call(`${repo}/actions/secrets?per_page=100`)
    const known = listed && Array.isArray(listed.secrets) ? listed.secrets.map((entry) => entry.name) : []
    const complete = listed && Number(listed.total_count) >= 0 ? Number(listed.total_count) <= known.length : false
    const exists = known.includes(target) || !complete
    if (exists && options.overwrite !== true) {
      throw new GhError(
        409,
        'SECRET_EXISTS',
        `secret ${target} 已存在。覆盖它会永久丢失当前值，且无法恢复：GitHub 从不回传 secret 的值，本插件也读不出旧的密文，没有任何一方能把旧值拿回来。确认覆盖请传 overwrite: true`,
      )
    }
    const published = await call(`${repo}/actions/secrets/public-key`)
    const publicKey = Buffer.from(String((published && published.key) || ''), 'base64')
    if (publicKey.length !== 32) {
      throw new GhError(502, 'PUBLIC_KEY', '仓库公钥不是 32 字节的 X25519 公钥，无法封装——换一个连接或稍后重试')
    }
    const bytes = Buffer.byteLength(value, 'utf8')
    const sealed = sealBox(publicKey, Buffer.from(value, 'utf8'))
    await call(`${repo}/actions/secrets/${encodeURIComponent(target)}`, {
      method: 'PUT',
      body: { encrypted_value: sealed.toString('base64'), key_id: String((published && published.key_id) || '') },
    })
    return { owner, name, secret: target, created: !exists, overwritten: exists, written: true, bytes }
  }

  /**
   * The repository's Actions variables — names **and** values.
   *
   * A variable is configuration, not a credential: GitHub returns `value` in the
   * list payload on purpose (the web UI shows it to whoever may edit the
   * repository). The value may therefore appear in the answer; what must never
   * carry it is the audit trail, which is why every write below sends it in the
   * request body only — `writeAudit()` logs `METHOD path` and never a body.
   */
  async function listVariables(owner, name, limit) {
    const cap = Number.isFinite(limit) && limit > 0 ? Math.min(100, limit) : 50
    const json = await call(`${repoPath(owner, name)}/actions/variables?per_page=${cap}`)
    const all = json && Array.isArray(json.variables) ? json.variables : []
    const items = all.slice(0, cap).map((variable) => ({
      name: variable.name,
      value: variable.value === undefined ? '' : String(variable.value),
      createdAt: variable.created_at || '',
      updatedAt: variable.updated_at || '',
    }))
    return { returned: items.length, total: json && Number(json.total_count) >= 0 ? Number(json.total_count) : all.length, items }
  }

  /**
   * Create or replace one Actions variable, reporting the value it replaced.
   *
   * `GET .../variables/{name}` decides between PATCH and POST instead of a
   * PATCH-then-POST retry: the 404 of a PATCH on a missing variable would have
   * left a *failed write* row in the audit trail for a call that did nothing.
   * The read is also the undo — `previous` is what restores the old value.
   */
  async function setVariable(owner, name, variable, value) {
    const target = String(variable || '').trim()
    if (!target) throw new GhError(400, 'INVALID', '需要变量名')
    const repo = repoPath(owner, name)
    const body = { name: target, value: String(value === undefined || value === null ? '' : value) }
    const existing = await call(`${repo}/actions/variables/${encodeURIComponent(target)}`).catch((error) => {
      if (error && error.status === 404) return null
      throw error
    })
    if (existing) {
      await call(`${repo}/actions/variables/${encodeURIComponent(target)}`, { method: 'PATCH', body })
      return { owner, name, variable: target, created: false, previous: existing.value === undefined ? '' : String(existing.value) }
    }
    await call(`${repo}/actions/variables`, { method: 'POST', body })
    return { owner, name, variable: target, created: true, previous: null }
  }

  /**
   * Delete one Actions variable, answering the value it removed.
   *
   * The read comes first because that value *is* the undo: `variable-set` with it
   * restores the variable, which is what keeps this a `C` row rather than an `A`
   * one. A variable that is not there is refused before any DELETE, so a typo
   * leaves no failed write in the trail.
   */
  async function deleteVariable(owner, name, variable) {
    const target = String(variable || '').trim()
    if (!target) throw new GhError(400, 'INVALID', '需要变量名')
    const repo = repoPath(owner, name)
    const existing = await call(`${repo}/actions/variables/${encodeURIComponent(target)}`).catch((error) => {
      if (error && error.status === 404) throw new GhError(404, 'NOT_FOUND', `变量不存在：${target}`)
      throw error
    })
    await call(`${repo}/actions/variables/${encodeURIComponent(target)}`, { method: 'DELETE' })
    return { owner, name, variable: target, deleted: true, previous: existing && existing.value !== undefined ? String(existing.value) : '' }
  }

  /** One commit with its per-file patches, the read behind `gh_commits#diff`. */
  async function commitDiff(owner, name, sha) {
    const repo = repoPath(owner, name)
    const target = String(sha || '').trim()
    if (!target) throw new Error('需要提交 sha')
    const json = await call(`${repo}/commits/${encodeURIComponent(target)}`)
    return {
      sha: json.sha,
      short: String(json.sha || '').slice(0, 7),
      message: json.commit ? String(json.commit.message || '') : '',
      author: json.commit && json.commit.author ? json.commit.author.name : '',
      date: json.commit && json.commit.author ? json.commit.author.date : '',
      htmlUrl: json.html_url,
      stats: json.stats ? { additions: json.stats.additions, deletions: json.stats.deletions, total: json.stats.total } : null,
      files: (Array.isArray(json.files) ? json.files : []).map((file) => ({
        path: file.filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        // Same cut as pullDetail(): a patch is context, not a file download.
        patch: file.patch ? String(file.patch).slice(0, 6000) : '',
      })),
    }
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

  /**
   * Delete one file. `sha` is required: the contents API deletes by replacing the
   * file, so without the sha a delete would be a blind write of "nothing" over
   * whatever landed in the meantime. A stale sha answers 409 → REF_CONFLICT.
   */
  async function deleteFile(owner, name, filePath, message, sha, branch) {
    const repo = repoPath(owner, name)
    if (!String(sha || '').trim()) throw new GhError(400, 'INVALID', '删除文件必须带 sha：先用 action=read 读一次，把它一并传回来')
    const body = { message: message || `chore: delete ${filePath}`, sha }
    if (branch) body.branch = branch
    const json = await call(`${repo}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}`, {
      method: 'DELETE',
      body,
    })
    return { path: filePath, deleted: true, commit: json && json.commit ? json.commit.sha : null }
  }

  /**
   * Several file changes as **one** commit (F-05), through the Git Data API.
   *
   * A rename is a delete plus a write, and as two requests it has a window where the
   * file exists twice or not at all; here both are entries in one tree. Every delete
   * and rename is checked against the branch's current tree *before* a blob exists (a
   * stale sha is REF_CONFLICT naming the file), and the ref moves with `force: false`,
   * so a concurrent push is a 422, not a clobber.
   *
   * @param {Array<{path: string, text?: string}>} writes full content per path
   * @param {Array<{path: string, sha: string}>} deletes
   * @param {Array<{from: string, to: string, sha: string}>} renames content and mode preserved
   */
  async function commitFiles(owner, name, branch, writes, deletes, renames, message) {
    const repo = repoPath(owner, name)
    if (!writes.length && !deletes.length && !renames.length) throw new GhError(400, 'INVALID', '没有要提交的改动')
    const encodePath = (filePath) => String(filePath).split('/').map(encodeURIComponent).join('/')
    const ref = await call(`${repo}/git/ref/heads/${encodePath(branch)}`)
    const parent = ref && ref.object ? ref.object.sha : ''
    if (!parent) throw new GhError(404, 'NOT_FOUND', `分支 ${branch} 还没有提交，先写第一个文件`)
    const base = await call(`${repo}/git/commits/${parent}`)
    const baseTree = base && base.tree ? base.tree.sha : ''
    const listing = await call(`${repo}/git/trees/${baseTree}?recursive=1`)
    const current = new Map()
    for (const item of listing && Array.isArray(listing.tree) ? listing.tree : []) {
      if (item.type === 'blob') current.set(item.path, item)
    }
    // Verify before writing anything: a half-applied batch is worse than a refusal.
    const expect = (filePath, sha) => {
      const entry = current.get(filePath)
      if (!entry) throw new GhError(404, 'NOT_FOUND', `${filePath} 在 ${branch} 上不存在`)
      if (String(entry.sha) !== String(sha)) {
        throw new GhError(409, 'REF_CONFLICT', `${filePath} 已经被改过（当前 sha ${entry.sha}，你给的是 ${sha}）：重新读一次再提交`)
      }
      return entry
    }
    // The destructive half: every path this commit removes must carry the sha the
    // caller read, and it is checked against one tree listing instead of N reads.
    const removing = [...deletes, ...renames.map((pair) => ({ path: pair.from, sha: pair.sha }))]
    for (const item of removing) expect(item.path, item.sha)
    for (const pair of renames) {
      if (current.has(pair.to)) throw new GhError(409, 'REF_CONFLICT', `重命名的目标 ${pair.to} 已存在：先删除它，或用写覆盖`)
    }
    const entries = []
    for (const file of writes) {
      const blob = await call(`${repo}/git/blobs`, {
        method: 'POST',
        body: { content: Buffer.from(String(file.text), 'utf8').toString('base64'), encoding: 'base64' },
      })
      entries.push({ path: file.path, mode: (current.get(file.path) || {}).mode || '100644', type: 'blob', sha: blob.sha })
    }
    for (const pair of renames) {
      // Reuse the existing blob: a rename must not rewrite the bytes it moves.
      const entry = current.get(pair.from)
      entries.push({ path: pair.to, mode: entry.mode || '100644', type: 'blob', sha: entry.sha })
    }
    for (const item of removing) entries.push({ path: item.path, mode: '100644', type: 'blob', sha: null })
    const tree = await call(`${repo}/git/trees`, { method: 'POST', body: { base_tree: baseTree, tree: entries } })
    const commit = await call(`${repo}/git/commits`, {
      method: 'POST',
      body: { message: message || `chore: update ${entries.length} files`, tree: tree.sha, parents: [parent] },
    })
    await call(`${repo}/git/refs/heads/${encodePath(branch)}`, { method: 'PATCH', body: { sha: commit.sha, force: false } })
    return {
      commit: commit.sha,
      branch,
      written: writes.map((file) => file.path),
      deleted: deletes.map((item) => item.path),
      renamed: renames.map((pair) => `${pair.from} → ${pair.to}`),
    }
  }

  const BATCH_OPS = ['label', 'close', 'reopen', 'comment', 'rerun']

  /**
   * Sequential batch execution. Every item goes through call(), so the readOnly
   * guard, the capability check and the audit trail apply exactly as they do for
   * a single action; one failing target never aborts the rest.
   */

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

  /**
   * The compensating write for a `done` proposal (0004 §7.2). Both rows go through
   * the same `call()` as every other write, so the read-only gate, the capability
   * matrix and the audit row still apply to the undo itself.
   */
  async function undoProposal(record, row) {
    const args = record.args && typeof record.args === 'object' ? record.args : {}
    if (row.undo === 'issue.reopen') {
      // 0003 §2 row 4 is "部分" for exactly this reason: PATCH state=open does not
      // carry the old `state_reason` back, so `completed` / `not_planned` are lost.
      return updateIssue(args.owner, args.name, args.number, { state: 'open' })
    }
    // 0003 §2 row 5: only the targets that actually closed are reopened. The label
    // runBatch writes is what links a result back to a target, so nothing is parsed
    // out of a string that was only ever meant to be read.
    const closed = new Set(
      (record.result && Array.isArray(record.result.results) ? record.result.results : [])
        .filter((item) => item && item.ok)
        .map((item) => String(item.target || '')),
    )
    const targets = (Array.isArray(args.targets) ? args.targets : []).filter((target) =>
      closed.has(`${target.owner}/${target.name}#${target.number}`),
    )
    // runBatch refuses an empty target list, and "nothing was closed" is a real
    // answer rather than a failure.
    if (!targets.length) return { op: 'reopen', total: 0, ok: 0, failed: 0, results: [] }
    return runBatch({ op: 'reopen', targets, delayMs: args.delayMs })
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

  async function listReleases(owner, name, options = {}) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/releases?per_page=${Math.min(100, options.limit || 30)}`)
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
    // `path` is the file-scoped history: GitHub filters server-side, so the
    // answer is the real history of that path and not a client-side guess.
    if (options.path) query.set('path', options.path)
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

  /**
   * The repository's own activity stream (`GET /repos/{owner}/{repo}/events`).
   *
   * Deliberately not the audit trail: `audit.ndjson` records what *this plugin*
   * wrote, which is what you read when a write went wrong. The activity view
   * answers "what happened in this repository", whoever did it, so it reads
   * GitHub's event feed instead. GitHub keeps at most 300 events and 90 days, so
   * a quiet repository legitimately answers with fewer rows than were asked for.
   */
  async function listEvents(owner, name, options = {}) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/events?per_page=${Math.min(100, options.limit || 30)}`)
    const items = (Array.isArray(json) ? json : []).map((item) => {
      const payload = item.payload && typeof item.payload === 'object' ? item.payload : {}
      // The event type alone says little; the payload's own subject is what a
      // reader scans for, and every branch below is a field GitHub documents.
      const subject = payload.issue
        ? `#${payload.issue.number} ${payload.issue.title || ''}`
        : payload.pull_request
          ? `#${payload.pull_request.number} ${payload.pull_request.title || ''}`
          : payload.ref
            ? `${payload.ref_type || 'ref'} ${payload.ref}`
            : payload.release
              ? payload.release.name || payload.release.tag_name || ''
              : ''
      return {
        id: String(item.id || ''),
        type: String(item.type || ''),
        action: typeof payload.action === 'string' ? payload.action : '',
        actor: item.actor ? item.actor.login : '',
        createdAt: item.created_at || '',
        subject: String(subject).trim(),
      }
    })
    return { returned: items.length, items }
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

  /** The binary read behind `gh.runLog()`: the 302 to a signed objects host needs
   * the installation token and the resilient transport, so it stays in the module
   * that owns `cfg`. lib/gh-actions.mjs shapes the answer. */
  async function readRunLogArchive(repo, runId) {
    // A log download is a read of the run, so it must work with any connection,
    // not only an App installation token.
    const current = await resolveAuth()
    const token = current.kind === 'app' ? await install.token() : current.token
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
    return response.buffer
  }

  return {
    call,
    installToken: install.token,
    status,
    installations: install.list,
    // The installation a connection-less call starts from (pinned → last →
    // single); `resolveInstallation(owner, repo)` is the per-repository form.
    selectedInstallation: install.session,
    resolveInstallation: install.resolve,
    installationMatch: install.match,
    installationTokenInfo: install.tokenInfo,
    resolveAuth,
    oauthStatus,
    capabilitiesOf,
    whoAmI,
    viewerLogin,
    fingerprint,
    useConnection: async (kind) => {
      if (!['auto', 'app', 'pat', 'env', 'oauth-callback', 'device'].includes(kind)) throw new Error(`未知连接类型：${kind}`)
      if (kind === 'app') {
        const app = await readApp()
        if (!app) throw new Error('还没有注册 GitHub App')
        const installation = await install.session()
        if (!installation) throw new Error('App 还没有安装到任何账号')
      }
      if (kind === 'oauth-callback' || kind === 'device') {
        const slot = kind === 'device' ? 'device' : 'callback'
        if (!(await oauthToken(slot).catch(() => ''))) {
          // Distinguish "never authorized" from "authorized but expired": the second
          // one has a one-click fix (authorize again) and used to surface as a 401
          // from GitHub on the next call instead of here. The way back differs per
          // slot, so the message has to name the right one.
          const stale = oauth.stale(slot)
          const entry = slot === 'device' ? '面板「状态 → 设备码授权」' : '面板「状态 → App 用户授权」'
          throw new Error(
            stale && stale.reason === 'no-refresh-token'
              ? `App 用户授权已过期且没有刷新令牌：到${entry}重新授权一次`
              : stale
                ? `App 用户授权的刷新令牌已失效：到${entry}重新授权一次`
                : `还没有完成 App 用户授权：到${entry}授权一次`,
          )
        }
      }
      if (kind === 'pat' && !(await readPat())) throw new Error('还没有保存个人访问令牌')
      if (kind === 'env' && !process.env[cfg.patEnvName]) throw new Error(`环境变量 ${cfg.patEnvName} 没有设置`)
      await writeRecord(AUTH_CRED, { kind })
      authCache = null
      viewerLoginCache = null
      return resolveAuth()
    },
    setPat: async (token) => {
      const value = String(token || '').trim()
      if (!value) throw new Error('令牌不能为空')
      const me = await whoAmI(value)
      await writeRecord(PAT_CRED, { token: value, login: me.login, scopes: me.scopes, addedAt: new Date().toISOString() })
      await writeRecord(AUTH_CRED, { kind: 'pat' })
      authCache = null
      viewerLoginCache = null
      return { login: me.login, fingerprint: fingerprint(value), scopes: me.scopes }
    },
    clearPat: async () => {
      await deleteRecord(PAT_CRED)
      const stored = await readRecord(AUTH_CRED).catch(() => undefined)
      if (stored && stored.kind === 'pat') await writeRecord(AUTH_CRED, { kind: 'app' })
      authCache = null
      return { ok: true }
    },
    selectInstallation: (id) => install.select(id),
    beginManifest,
    completeManifest,
    deviceStart,
    devicePoll,
    beginOAuth,
    completeOAuth,
    clearOAuth,
    resetApp,
    appConfigured: async () => Boolean(await readApp()),
    waitForCredentials,
    readRecord,
    writeRecord,
    listRepositories,
    readTree,
    listBranches,
    // F-07 asked for the half that needs no encryption: secret *names*, and
    // variables with their values. F-07b adds `secret-set`, which seals the value
    // with the repository public key (lib/nacl-sealed.mjs) because that is the
    // only shape PUT /actions/secrets accepts.
    listSecrets,
    setSecret,
    deleteSecret,
    listVariables,
    setVariable,
    deleteVariable,
    commitDiff,
    readFile,
    writeFile,
    deleteFile,
    commitFiles,
    listIssues: conversation.listIssues,
    createIssue: conversation.createIssue,
    commentIssue: conversation.commentIssue,
    listPulls: conversation.listPulls,
    createPull: conversation.createPull,
    mergePull: conversation.mergePull,
    listRuns: actions.listRuns,
    rerunWorkflow: actions.rerunWorkflow,
    pullDetail: conversation.pullDetail,
    addPullComment: conversation.addPullComment,
    submitReview: conversation.submitReview,
    updateIssue: conversation.updateIssue,
    mergeGate: conversation.mergeGate,
    updateBranch: conversation.updateBranch,
    listWorkflows: actions.listWorkflows,
    dispatchNamedWorkflow: actions.dispatchNamedWorkflow,
    runLog: actions.runLog,
    listNotifications,
    markNotificationsRead,
    searchCode,
    listReleases,
    listCommits,
    listEvents,
    compareRefs,
    runBatch,
    undoProposal,
    board: conversation.board,
  }
}

/**
 * The audit seam and the write gate's front check, both moved out of apply().
 *
 * `audited` stays a thin wrapper: audit records are written by gh.call(), the
 * single exit for GitHub requests, so an entry point no longer decides whether to
 * log. `requireWrite` refuses a write action up front when the active connection
 * cannot write, so the panel shows one clear error instead of a GitHub 403.
 */
export const audited = async (action, target, run) => {
  void action
  void target
  return run()
}

export const requireWrite = async (gh, cfg, capability = 'repoWrite') => {
  // V-07: the gate can now be switched on from the panel, so naming the config
  // as the only possible source would be a lie the user cannot act on.
  if (cfg.readOnly) {
    throw new Error(
      cfg.readOnlySource === 'panel'
        ? '只读模式已开启（面板顶栏打开的），写操作已禁用'
        : '只读模式已开启（配置 readOnly: true），写操作已禁用',
    )
  }
  const auth = await gh.resolveAuth()
  const capabilities = gh.capabilitiesOf(auth)
  if (!capabilities[capability]) {
    throw new Error(
      `当前连接（${auth.kind}）没有 ${capability} 权限：到「状态 → 连接方式」换一个带写权限的连接，或给 App 补权限`,
    )
  }
  return auth
}
