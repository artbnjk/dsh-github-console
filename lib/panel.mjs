/**
 * The `/github-console` HTTP surface: host route admission, the bridge token and
 * the order in which a request is judged. The route bodies live elsewhere — the
 * page routes in lib/panel-pages.mjs, the `/api/*` dispatch table in
 * lib/panel-routes.mjs.
 *
 * Why the split: this file had reached 950/950 lines because five route batches
 * (V-05, V-07, N-01, Z-04, G-06) each added arms to the one table sitting next
 * to the auth decision. Raising the ceiling only postpones the same red one batch
 * later, so the surface splits instead. What stays here is exactly what cannot
 * be judged from another module: `PUBLIC_ROUTES` (the single source the
 * WebServer route-auth selector in index.js reads), the bridge token transport,
 * the `/api/*` credential check, the `usingApproval('panel-nonce', …)` wrapper
 * and `app.ui.nonce`.
 *
 * Route admission under DSH 0.3 is owned by the host's WebServer route auth:
 * index.js registers the prefix with an `auth` selector that marks only the
 * exact market-index path `anonymous` and every other path `required`. Anonymous
 * is credential-free, not exempt from the host's Connection Host/Origin source
 * policy; this module runs no admission branch of its own.
 *
 * The order below is 0004 §6.1's invariant and must not be rearranged: the
 * credential check (bearer **or** HttpOnly bridge cookie, both constant time)
 * answers 401 *before* `usingApproval('panel-nonce', …)` runs. Swapping them
 * would let an unauthenticated request burn a proposal's nonce attempts, which
 * turns §4.4's five-try ceiling into a denial of service anyone can trigger.
 *
 * Every route still reaches GitHub only through `gh` (the `call()` gate) and
 * every write route still asks `requireWrite()` first. The factory receives the
 * app context instead of closing over apply(), so no module boundary holds a
 * second, hidden owner for shared state (D-03 S0).
 */
import crypto from 'node:crypto'
import { usingApproval } from './approval.mjs'
import { BRIDGE_CRED, INDEX_CRED, PREFIX, UI_SUBS, UI_VIEWS } from './context.mjs'
import { appendAudit } from './gh.mjs'
import { bearerToken, errorMessage, readBody, sendJson } from './http.mjs'
import { safeEqual } from './secure.mjs'
import { createPanelPages } from './panel-pages.mjs'
import { createPanelRoutes } from './panel-routes.mjs'
import { createPanelWriteNonces } from './panel-nonce.mjs'
import { connectionSnapshot } from './proposals.mjs'

/**
 * The one route the host's WebServer route-auth selector marks `anonymous`: the
 * market index is fetched by the host-side market reader without a browser
 * session, and the document holds no secret (it is the same JSON the repository
 * publishes). Guarding it would break the local-market-source feature this
 * plugin advertises. Anonymous is still subject to the host's Connection
 * Host/Origin source policy — it is credential-free, not unchecked. This is the
 * single source of truth shared by index.js's selector and the panel.
 */
export const PUBLIC_ROUTES = new Set([`${PREFIX}/market/index.json`])

export function createPanel(deps) {
  const { ctx, cfg, gh, compat, jobs, app, resolveDir, discover, transport, proposalsOf, workspace, toolDefinitions } = deps

  async function withToken() {
    if (!app.bridge.token) {
      const credentials = await gh.waitForCredentials()
      if (!credentials) return crypto.randomBytes(32).toString('hex')
      const record = await credentials.readRecord(BRIDGE_CRED).catch(() => undefined)
      const saved = record && record.payload && typeof record.payload.token === 'string' ? record.payload.token : ''
      if (saved.length >= 32) return saved
      const token = crypto.randomBytes(32).toString('hex')
      await credentials.modifyRecord(BRIDGE_CRED, async () => ({ kind: 'grant', payload: { token } }))
      return token
    }
    return app.bridge.token
  }

  app.bridge.tokenPromise = withToken()
    .then((token) => {
      app.bridge.token = token
      return token
    })
    .catch(() => '')
  const tokenPromise = app.bridge.tokenPromise

  /**
   * F2 (0011): one-shot write nonces for destructive panel routes. Issuance and
   * validation both sit behind the `/api/*` bridge credential check in
   * handlePanelHttp, so an unauthenticated request never reaches this service or
   * burns a failure count. The bridge token is bound by hash only.
   */
  const writeNonces = createPanelWriteNonces({
    resolveConnection: async () => connectionSnapshot(await gh.resolveAuth()),
    bridgeIdentity: async () => (await tokenPromise) || '',
    appendAudit,
  })

  const bridgeStatus = () => ({
    webAttached: app.bridge.attached,
    tokenPersisted: app.bridge.token.length >= 32,
    routes: [`${PREFIX}/setup`, `${PREFIX}/callback`, `${PREFIX}/bridge`, `${PREFIX}/api/*`],
    admission: app.bridge.attached ? 'webServer' : 'none',
  })

  /* ---------------- bridge token transport (N-01) ----------------
   * The token used to be published as a window global inside the host's index
   * HTML, so every script in the page — including anything an XSS or a browser
   * extension injected — could read it and call the panel from anywhere. It now
   * leaves the server only as an HttpOnly cookie: the browser still proves it is
   * the same origin, but nothing running in the page can copy the value out.
   *
   * No `Secure` on purpose: the panel is served over loopback http, and a Secure
   * cookie is never sent back over http, so the panel would lock itself out.
   * `SameSite=Strict` is what keeps a cross-site page from riding the cookie.
   */
  const BRIDGE_COOKIE = 'dgh_bridge'

  function bridgeCookie(request) {
    const header = String((request.headers && request.headers.cookie) || '')
    for (const part of header.split(';')) {
      const split = part.indexOf('=')
      if (split < 0 || part.slice(0, split).trim() !== BRIDGE_COOKIE) continue
      const raw = part.slice(split + 1).trim()
      try {
        return decodeURIComponent(raw)
      } catch {
        return raw
      }
    }
    return ''
  }

  // A session cookie, not a persistent one: the token itself is long-lived in the
  // credential store, and a second copy sitting in the browser's on-disk cookie
  // jar would be a second place for it to leak from.
  function bridgeCookieHeader(token) {
    return `${BRIDGE_COOKIE}=${encodeURIComponent(token)}; Path=${PREFIX}; HttpOnly; SameSite=Strict`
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

  /* ---------------- the split surfaces ----------------
   * Both factories take what apply() used to close over as parameters, and both
   * are handed only what their routes read. Neither receives `app`, so neither
   * can touch `app.ui` or the bridge token: the credential stays in this file.
   */
  const pages = createPanelPages({ gh, cfg })
  const routes = createPanelRoutes({
    cfg,
    gh,
    compat,
    ctx,
    jobs,
    resolveDir,
    discover,
    transport,
    proposalsOf,
    workspace,
    bridgeStatus,
    attachIndexToMarket,
    nonces: writeNonces,
    // F-01: passed through unchanged — the panel never judges the registry, it
    // only serves the catalog generated from it.
    toolDefinitions,
  })

  /**
   * `POST /api/ui` is the one arm that stays out of lib/panel-routes.mjs: it is
   * the only route that writes `app.ui`, and 0004 §6.3 pins that object to this
   * file. Every other arm is delegated unchanged, so the table's order (exact
   * matches first, the proposal regex last) is preserved by the module that owns
   * it.
   */
  async function dispatchApi(request, response, url, body) {
    if (`${request.method} ${url.pathname}` !== 'POST /github-console/api/ui') {
      return routes.dispatch(request, response, url, body)
    }
    const args = body && typeof body === 'object' ? body : {}
    // The panel polls this; a tool call bumps the nonce so the panel switches
    // once and never fights a user who clicks a view afterwards. `sub` only
    // means something under `view=settings`, so a view change without one
    // clears it instead of leaving a stale sub-page behind.
    if (typeof args.view === 'string' && UI_VIEWS.includes(args.view)) {
      app.ui.view = args.view
      app.ui.sub = ''
      app.ui.nonce = Date.now()
    }
    if (typeof args.sub === 'string' && UI_SUBS.includes(args.sub)) {
      app.ui.sub = args.sub
      app.ui.nonce = Date.now()
    }
    if (typeof args.privacy === 'boolean') {
      app.ui.privacy = args.privacy
      app.ui.nonce = Date.now()
    }
    return sendJson(response, 200, { ...app.ui, views: UI_VIEWS, subs: UI_SUBS })
  }

  /* ---------------- route admission (DSH 0.3) ----------------
   * Admission is not judged here: index.js hands WebServer an `auth` selector
   * built from the module-level `PUBLIC_ROUTES` export above. Only the exact
   * `/github-console/market/index.json` path is `anonymous` (the host-side market
   * reader fetches it without a browser session, and the document holds no
   * secret); every other path — including /setup, /callback, /oauth/callback,
   * /device, /bridge, /bridge/token and `/api/*` — is `required`, so the host
   * authenticates the browser session before this handler runs. Anonymous routes
   * still pass the host's Connection Host/Origin source policy.
   */

  async function handlePanelHttp(request, response, url) {
    try {
      // The host's route auth has already admitted the request before this
      // handler runs. The page routes (setup, callback, oauth/callback, device,
      // locale, icon and the public market index) answer here, in that order,
      // exactly as they did inline; `/bridge`, `/bridge/token` and `/api/*` are
      // judged after them.
      if (await pages.page(request, response, url)) return
      if (url.pathname === `${PREFIX}/bridge`) {
        // N-01: the only place the cookie is handed out. Under DSH 0.3 this route
        // is host route auth `required` like every other private route, and the
        // answer carries no token in its body — the browser keeps it in the cookie
        // jar, unreadable from the page. 503 rather than 401 here: a panel that
        // loaded before the credential store answered should retry, not show
        // "unauthorized".
        const expected = await tokenPromise
        if (!expected) {
          await appendAudit({ action: 'bridge.pending', ok: false, account: '', detail: 'token not ready' }).catch(() => {})
          sendJson(response, 503, { error: '桥令牌还没准备好，请稍后重试', code: 'BRIDGE_PENDING' })
          return
        }
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Set-Cookie': bridgeCookieHeader(expected),
        })
        // Evidence that the token was handed out at all: without this row a rejected
        // `/api/*` cannot be told apart from a panel that never got its cookie.
        await appendAudit({ action: 'bridge.token', ok: true, account: '', detail: `len=${expected.length} path=${PREFIX}` }).catch(() => {})
        response.end(JSON.stringify({ base: '', setup: `${PREFIX}/setup` }))
        return
      }
      if (url.pathname === `${PREFIX}/bridge/token`) {
        // N-01 fallback, added after real evidence: the panel can run inside a
        // host surface whose document has an opaque origin, and there a
        // `SameSite=Strict` cookie is neither stored nor sent — `/bridge` answers
        // 200 and every later `/api/*` arrives with `cookie=absent` (see the
        // `bridge.reject` rows). Without this route the whole panel is dead 401 in
        // such a host, so the token is handed to the *admitted* caller as well:
        // under DSH 0.3 this route is host route auth `required`, so the host has
        // already authenticated the browser session before the handler runs — the
        // same trust the pre-N-01 window global relied on. It is asked only after
        // the cookie path failed, and every handout is audited.
        const expected = await tokenPromise
        if (!expected) {
          await appendAudit({ action: 'bridge.pending', ok: false, account: '', detail: 'token not ready (bearer)' }).catch(() => {})
          sendJson(response, 503, { error: '桥令牌还没准备好，请稍后重试', code: 'BRIDGE_PENDING' })
          return
        }
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        await appendAudit({ action: 'bridge.token-bearer', ok: true, account: '', detail: `len=${expected.length} cookieFallback` }).catch(() => {})
        response.end(JSON.stringify({ token: expected, base: '', setup: `${PREFIX}/setup` }))
        return
      }
      if (url.pathname.startsWith(`${PREFIX}/api/`)) {
        const expected = await tokenPromise
        // D-08: constant time. The token itself is still a 32-byte random value
        // (withToken() refuses anything shorter), so this only removes the
        // byte-by-byte oracle a `!==` comparison offered.
        //
        // N-01: the panel now proves itself with the HttpOnly cookie /bridge set,
        // while the bearer header stays for callers that already hold the token
        // (the A08 probe, and anything that is not a browser). Both sides compare
        // constant time and a request carrying neither still answers 401, so the
        // gate is wider than before, never narrower.
        const authorized =
          safeEqual(bearerToken(request), expected) || safeEqual(bridgeCookie(request), expected)
        if (!expected || !authorized) {
          // A 401 here used to be a dead end: the panel shows "unauthorized" and
          // neither side can say whether the cookie was missing, stale or never
          // sent. The row records **presence and length only** — never a value —
          // so a real host can be diagnosed by reading `gh_audit { filter: "bridge" }`
          // instead of guessing at SameSite, Path or a restarted process.
          await appendAudit({
            action: 'bridge.reject',
            ok: false,
            account: '',
            detail: [
              `route=${request.method} ${url.pathname}`,
              `cookie=${bridgeCookie(request) ? 'present' : 'absent'}`,
              `header=${bearerToken(request) ? 'present' : 'absent'}`,
              `expectedLen=${expected ? String(expected).length : 0}`,
              `cookieLen=${String(bridgeCookie(request) || '').length}`,
              `host=${String(request.headers.host || '')}`,
            ].join(' '),
          }).catch(() => {})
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
        // D-12: a panel write has no agent, so the host's `ask` can never reach
        // it. The marker records that the user clicked here: the audit row gets
        // `approval: 'panel-nonce'` plus `via=panel` in its detail (row shape
        // unchanged). Reads write no row, so marking the whole dispatch is free.
        // 0004 §6: the marker means "a person clicked, behind the panel credential
        // and the host's WebServer route auth (`required`)". The credential is a bearer header or the
        // HttpOnly bridge cookie, both constant time (N-01), checked *before* this
        // dispatch. The proposal routes add a per-proposal nonce on top: the two are
        // not interchangeable — the credential proves "you are the panel", the nonce
        // proves "this click is about this proposal", and the order never changes.
        // `app.ui.nonce` (tab switching) is unrelated to both.
        await usingApproval('panel-nonce', () => dispatchApi(request, response, url, body))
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

  return {
    handleHttp: handlePanelHttp,
    bridgeStatus,
    webOrigin,
    attachIndexToMarket,
  }
}
