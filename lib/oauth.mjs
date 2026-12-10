/**
 * The App user-authorization cluster, moved out of lib/gh.mjs (0.10.1 registered
 * that split as the way back under the old ceiling; see scripts/check.mjs).
 *
 * Everything here is user-to-server OAuth: the browser callback exchange, the
 * refresh grant, the token/status pair the status page reads, and the device
 * flow. It is deliberately *not* routed through gh.call(): the four endpoints
 * below are github.com/login/oauth/* and github.com/login/device/code, not
 * GitHub API endpoints, so the readOnly check, the capability matrix and the
 * audit trail do not apply to them (the same exception the calls had while they
 * lived in lib/gh.mjs).
 *
 * The factory owns the one piece of state the cluster keeps — `oauthStale`, one
 * per createGithub() instance — and receives the seams it used to close over.
 * `pendingManifests` is the *shared* state → startedAt map: the OAuth flow keys
 * it as `oauth:<state>` next to the App manifest flow, so the map itself stays
 * in lib/gh.mjs. `invalidateAuth` is the old `authCache = null`.
 *
 * B 方案 (docs/decisions/0005): the callback exchange and the device flow no
 * longer share one credential key. Each has its own slot — `callback` and
 * `device` — with its own expiry, refresh token and stale marker, so clearing
 * the callback authorization cannot take the device-code one with it. A profile
 * written before the split is migrated lazily, the first time a slot is read,
 * and the old key is never deleted (see readSlot below).
 */
import crypto from 'node:crypto'
import { AUTH_CRED, OAUTH_CALLBACK_CRED, OAUTH_CRED, OAUTH_DEVICE_CRED, PREFIX } from './context.mjs'

/** The two slots, and the key each one owns. */
const SLOT_KEYS = { callback: OAUTH_CALLBACK_CRED, device: OAUTH_DEVICE_CRED }

/** What the user calls each slot in an error message. */
const SLOT_LABELS = { callback: 'OAuth 回调授权', device: '设备码授权' }

export function createOAuth({
  transport,
  call,
  readApp,
  readRecord,
  readRecordStrict,
  writeRecord,
  deleteRecord,
  pendingManifests,
  invalidateAuth,
}) {
  /**
   * Set when an expired OAuth token was refused instead of being handed to call()
   * (D-14). `status()` reports it so a broken connection is visible as "expired"
   * rather than as an opaque "Bad credentials" on every request. One marker per
   * slot: the two authorizations expire independently.
   */
  const oauthStale = { callback: null, device: null }

  /**
   * Per-slot migration state (0005 §2, §4.7):
   *   'pending'  — the legacy key has not been consulted for this slot yet;
   *   'done'     — the slot is authoritative now; the legacy key is not read again;
   *   'fallback' — the copy into the new key failed, so this slot keeps answering
   *                from the legacy key (rule 4: a failed migration must not break
   *                anything, and must not be retried on every read).
   * A slot is migrated at most once per instance, and only the slot whose shape
   * the legacy record actually matches — reading one slot must never move the
   * other slot's record (rule 3).
   */
  const migration = { callback: 'pending', device: 'pending' }

  let activeKindChecked = false

  function slotKey(slot) {
    const key = SLOT_KEYS[slot]
    if (!key) throw new Error(`未知授权槽：${slot}`)
    return key
  }

  /**
   * Rule 5: `AUTH_CRED` may still say `kind: 'oauth'`, which no longer exists.
   * Rewrite it to the slot the legacy record actually belongs to. A read failure
   * leaves it alone — `resolveAuth()` then falls back to the default order
   * because `oauth` is not in it, which is a working connection, not a lock.
   */
  async function migrateActiveKind() {
    if (activeKindChecked) return
    activeKindChecked = true
    const stored = await readRecord(AUTH_CRED).catch(() => undefined)
    if (!stored || stored.kind !== 'oauth') return
    let legacy
    try {
      legacy = await readRecordStrict(OAUTH_CRED)
    } catch {
      // Rule 5: a read that throws must leave `oauth` alone. resolveAuth() then
      // falls back to the default order, which is a working connection.
      return
    }
    const next = !legacy ? 'app' : legacy.via === 'device' ? 'device' : 'oauth-callback'
    await writeRecord(AUTH_CRED, { kind: next }).catch(() => {})
  }

  /**
   * The one entry point for reading a slot. New key first; only when that misses
   * does the legacy key get a look, and only for the slot its shape matches.
   * Nothing here calls GitHub: a migration is two credential operations, so a
   * cold start never turns "read a local credential" into a network request.
   */
  async function readSlot(slot) {
    const key = slotKey(slot)
    await migrateActiveKind()
    const fresh = await readRecord(key)
    if (fresh) return fresh
    const state = migration[slot]
    if (state === 'done') return undefined
    let legacy
    try {
      legacy = await readRecordStrict(OAUTH_CRED)
    } catch {
      // Nothing to migrate from and nothing to say; try again on the next read.
      return undefined
    }
    if (!legacy) {
      migration[slot] = 'done'
      return undefined
    }
    // Rule 3: an explicit slot read is strict. A `via: 'device'` record belongs
    // to the device slot and must never answer a callback read — and must not be
    // moved, and the legacy key must not be touched.
    if ((slot === 'device') !== (legacy.via === 'device')) {
      migration[slot] = 'done'
      return undefined
    }
    if (state === 'fallback') return legacy
    // `via` is deprecated (0005 §4.1): the slot name is the source now, so the
    // copy carries the payload without it. The legacy record keeps its own.
    const { via, ...payload } = legacy
    try {
      await writeRecord(key, payload)
      migration[slot] = 'done'
      return payload
    } catch {
      // Rule 4: a write that throws (no credentials service, a refusing
      // modifyRecord) must not surface. Keep answering from the legacy key.
      migration[slot] = 'fallback'
      return legacy
    }
  }

  async function writeSlot(slot, payload) {
    await writeRecord(slotKey(slot), payload)
    migration[slot] = 'done'
  }

  async function deleteSlot(slot) {
    await deleteRecord(slotKey(slot))
    // A cleared slot must not resurrect itself from the legacy key on the next
    // read; the old record stays where it is, it is simply no longer consulted.
    migration[slot] = 'done'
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
    await writeSlot('callback', {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || '',
      expiresAt: now + Number(data.expires_in || 28800) * 1000,
      refreshExpiresAt: data.refresh_token_expires_in ? now + Number(data.refresh_token_expires_in) * 1000 : null,
      scope: data.scope || '',
      addedAt: new Date().toISOString(),
    })
    invalidateAuth()
    return { ok: true }
  }

  /** A refresh never crosses slots: a device refresh token only ever buys a device access token. */
  async function refreshOAuth(slot) {
    const record = await readSlot(slot)
    if (!record || !record.refreshToken) {
      throw new Error(`用户授权已失效且没有 refresh token，请重新授权（${SLOT_LABELS[slot]}）`)
    }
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
    await writeSlot(slot, {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || record.refreshToken,
      expiresAt: now + Number(data.expires_in || 28800) * 1000,
      refreshExpiresAt: data.refresh_token_expires_in ? now + Number(data.refresh_token_expires_in) * 1000 : record.refreshExpiresAt,
      scope: record.scope || '',
      addedAt: record.addedAt || new Date().toISOString(),
    })
    return readSlot(slot)
  }

  async function oauthToken(slot) {
    const record = await readSlot(slot)
    if (!record || !record.accessToken) return ''
    const expiresAt = Number(record.expiresAt) || 0
    if (expiresAt && Date.now() > expiresAt - 120000) {
      const fresh = await refreshOAuth(slot).catch(() => null)
      if (fresh && fresh.accessToken) {
        oauthStale[slot] = null
        return fresh.accessToken
      }
      // An expired user token must not reach call(): GitHub answers it with an
      // opaque "Bad credentials", which looks like a broken App and hides the only
      // useful fix (sign in again). Refuse here and let resolveAuth() fall through
      // to the next connection; status() reports why.
      oauthStale[slot] = {
        at: Date.now(),
        expiresAt,
        reason: record.refreshToken ? 'refresh-failed' : 'no-refresh-token',
      }
      return ''
    }
    oauthStale[slot] = null
    return record.accessToken
  }

  /**
   * One slot's connection as the status page and the CLI should describe it. Kept
   * separate from oauthToken() because that one is a hot path inside every
   * request, and per slot because the two authorizations expire independently.
   */
  async function oauthStatus(slot) {
    const record = await readSlot(slot).catch(() => undefined)
    const accessToken = record && typeof record.accessToken === 'string' ? record.accessToken : ''
    const expiresAt = record && Number(record.expiresAt) ? Number(record.expiresAt) : 0
    const expired = Boolean(accessToken && expiresAt && Date.now() > expiresAt - 120000)
    const refreshExpiresAt = record && record.refreshExpiresAt ? Number(record.refreshExpiresAt) : 0
    const refreshable = Boolean(
      record && record.refreshToken && (!refreshExpiresAt || Date.now() < refreshExpiresAt),
    )
    const stale = oauthStale[slot] && expired ? oauthStale[slot] : null
    return {
      slot,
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
      // No `via` field any more: the slot name is the source (0005 §1.3).
      await writeSlot('device', {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || '',
        expiresAt: now + Number(data.expires_in || 28800) * 1000,
        refreshExpiresAt: data.refresh_token_expires_in ? now + Number(data.refresh_token_expires_in) * 1000 : null,
        scope: data.scope || '',
        addedAt: new Date().toISOString(),
      })
      pendingDevices.delete(deviceCode)
      await writeRecord(AUTH_CRED, { kind: 'device' })
      invalidateAuth()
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
   * Clears one slot. The default — and the only one any entry point calls — is
   * `callback`; the device slot has no clear action of its own (0005 §7.3), so
   * this must never reach across and take it with the callback one.
   */
  async function clearOAuth(slot = 'callback') {
    await deleteSlot(slot)
    oauthStale[slot] = null
    const stored = await readRecord(AUTH_CRED).catch(() => undefined)
    if (stored && stored.kind === (slot === 'device' ? 'device' : 'oauth-callback')) {
      await writeRecord(AUTH_CRED, { kind: 'app' }).catch(() => {})
    } else if (stored && stored.kind === 'oauth') {
      // An un-migrated profile: which slot does that legacy `oauth` point at?
      const legacy = await readRecord(OAUTH_CRED).catch(() => undefined)
      const pointsAtDevice = Boolean(legacy && legacy.via === 'device')
      if (pointsAtDevice === (slot === 'device')) await writeRecord(AUTH_CRED, { kind: 'app' }).catch(() => {})
    }
    invalidateAuth()
    // deleteRecord swallows its own failures, so `{ ok: true }` alone would not
    // say whether anything was really removed; read the key back and say so.
    const left = await readRecord(slotKey(slot)).catch(() => undefined)
    const device = await readSlot('device').catch(() => undefined)
    return {
      ok: true,
      slot,
      removed: !left,
      deviceKept: Boolean(device && device.accessToken),
    }
  }

  return {
    beginOAuth,
    completeOAuth,
    oauthToken,
    oauthStatus,
    deviceStart,
    devicePoll,
    clearOAuth,
    /** The current stale marker of one slot, or null; read by useConnection() in lib/gh.mjs. */
    stale: (slot) => oauthStale[slot],
  }
}
