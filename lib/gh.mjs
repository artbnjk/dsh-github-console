/**
 * The GitHub side: authentication (App manifest, installation token, PAT, OAuth,
 * device flow), the single write gate `call()`, the capability matrix, the audit
 * trail, and the repository / issue / pull request / Actions reads.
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
import { capabilityFor, repoScope, unzipEntries } from './pure.mjs'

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



  /**
   * One write audit row, from the single place that writes them.
   *
   * D-12 adds the channel that allowed the write as an optional `approval` field
   * (`allowed-once` / `unavailable` / `panel-nonce`); a row written before this
   * field existed still reads fine. A panel click merges `via=panel` into the
   * existing detail instead of taking a field of its own.
   */
  function writeAudit(method, pathname, ok, detail, auth) {
    const approval = approvalMarker()
    const merged = auditDetail(detail, approval)
    return appendAudit({
      action: `${method} ${pathname}`,
      ok,
      ...(merged ? { detail: merged } : {}),
      account: auth ? auth.kind : '',
      ...(approval ? { approval } : {}),
    })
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
        await writeAudit(method, pathname, false, 'readOnly')
        throw new GhError(403, 'READ_ONLY', '只读模式已开启（readOnly: true），写操作已拒绝')
      }
      const needed = capabilityFor(pathname, method)
      if (needed && auth === 'auto') {
        const current = await resolveAuth()
        if (current.kind !== 'none') {
          writeAuth = current
          const capabilities = capabilitiesOf(current)
          if (!capabilities[needed]) {
            await writeAudit(method, pathname, false, `missing ${needed}`)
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
      init.headers.Authorization = `Bearer ${await install.token(repoScope(pathname))}`
    } else if (auth !== 'auto') {
      init.headers.Authorization = `Bearer ${auth}`
    } else {
      const current = await resolveAuth()
      if (current.kind === 'app') {
        // The repository in the path decides which installation mints the token.
        init.headers.Authorization = `Bearer ${await install.token(repoScope(pathname))}`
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
        await writeAudit(method, pathname, false, `${response.status} ${code}`, writeAuth)
      }
      throw new GhError(response.status, code, `${message}${suffix}`, data)
    }
    if (isWrite) {
      await writeAudit(method, pathname, true, '', writeAuth)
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
  // Who the current connection belongs to, for links that live under a user name
  // (the npm token page). Ten minutes is plenty: the login only changes when the
  // user switches connection, which clears this cache explicitly.
  let viewerLoginCache = null

/**
 * Set when an expired OAuth token was refused instead of being handed to call()
 * (D-14). `status()` reports it so a broken connection is visible as "expired"
 * rather than as an opaque "Bad credentials" on every request.
 */
let oauthStale = null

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
    const expiresAt = Number(record.expiresAt) || 0
    if (expiresAt && Date.now() > expiresAt - 120000) {
      const fresh = await refreshOAuth().catch(() => null)
      if (fresh && fresh.accessToken) {
        oauthStale = null
        return fresh.accessToken
      }
      // An expired user token must not reach call(): GitHub answers it with an
      // opaque "Bad credentials", which looks like a broken App and hides the only
      // useful fix (sign in again). Refuse here and let resolveAuth() fall through
      // to the next connection; status() reports why.
      oauthStale = {
        at: Date.now(),
        expiresAt,
        reason: record.refreshToken ? 'refresh-failed' : 'no-refresh-token',
      }
      return ''
    }
    oauthStale = null
    return record.accessToken
  }

  /**
   * The OAuth connection as the status page and the CLI should describe it. Kept
   * separate from oauthToken() because that one is a hot path inside every request.
   */
  async function oauthStatus() {
    const record = await readRecord(OAUTH_CRED).catch(() => undefined)
    const accessToken = record && typeof record.accessToken === 'string' ? record.accessToken : ''
    const expiresAt = record && Number(record.expiresAt) ? Number(record.expiresAt) : 0
    const expired = Boolean(accessToken && expiresAt && Date.now() > expiresAt - 120000)
    const refreshExpiresAt = record && record.refreshExpiresAt ? Number(record.refreshExpiresAt) : 0
    const refreshable = Boolean(
      record && record.refreshToken && (!refreshExpiresAt || Date.now() < refreshExpiresAt),
    )
    const stale = oauthStale && expired ? oauthStale : null
    return {
      configured: Boolean(accessToken),
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      expired,
      refreshable,
      reason: stale ? stale.reason : expired ? (refreshable ? 'expired' : 'no-refresh-token') : '',
    }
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
    // A remembered choice is a preference, not a lock. It used to narrow the order
    // to that one connection, so an expired OAuth token left the console with no
    // connection at all and every call answered "Bad credentials"; now that kind is
    // tried first and the others stay as fallbacks. `authMode` is the explicit pin,
    // and it keeps its exclusive meaning.
    const DEFAULT_ORDER = ['app', 'oauth', 'pat', 'env']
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
    const oauthSummary = await oauthStatus().catch(() => null)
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
        readOnlyReason: cfg.readOnly
          ? '配置里把 readOnly 设成了 true'
          : !capabilities.repoWrite
            ? '当前连接没有写权限（App 只读安装，或令牌是只读的）'
            : '',
      },
      connections: {
        app: Boolean(app),
        oauth: {
          configured: Boolean(oauthSummary && oauthSummary.configured),
          expiresAt: oauthSummary ? oauthSummary.expiresAt : null,
          // An expired user token used to be offered as the active connection and
          // then answered "Bad credentials" for every call; say "expired" instead.
          expired: Boolean(oauthSummary && oauthSummary.expired),
          refreshable: Boolean(oauthSummary && oauthSummary.refreshable),
          reason: oauthSummary ? oauthSummary.reason : '',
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
      if (!['app', 'oauth', 'pat', 'env'].includes(kind)) throw new Error(`未知连接类型：${kind}`)
      if (kind === 'app') {
        const app = await readApp()
        if (!app) throw new Error('还没有注册 GitHub App')
        const installation = await install.session()
        if (!installation) throw new Error('App 还没有安装到任何账号')
      }
      if (kind === 'oauth' && !(await oauthToken().catch(() => ''))) {
        // Distinguish "never authorized" from "authorized but expired": the second
        // one has a one-click fix (authorize again) and used to surface as a 401
        // from GitHub on the next call instead of here.
        throw new Error(
          oauthStale && oauthStale.reason === 'no-refresh-token'
            ? 'App 用户授权已过期且没有刷新令牌：在面板「状态 → 设备码授权」重新授权一次'
            : oauthStale
              ? 'App 用户授权的刷新令牌已失效：请重新授权一次'
              : '还没有完成 App 用户授权',
        )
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
    clearOAuth: async () => {
      await deleteRecord(OAUTH_CRED)
      oauthStale = null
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
