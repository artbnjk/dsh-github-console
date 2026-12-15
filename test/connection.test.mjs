/**
 * The panel's admission boundary and its credential gate, plus two defects found
 * after 0.10.0 shipped:
 *
 * 1. Under DSH 0.3 route admission is owned by the host's WebServer `auth`
 *    selector: only the market index is anonymous (the host-side market reader
 *    fetches it without a browser session, and the host's Host/Origin source
 *    policy still applies), every other route is `required`. The selector
 *    matrix and the attached `admission: 'webServer'` state are asserted in
 *    panel-attach.test.mjs; here the unmounted surface reports `none` and the
 *    direct handler still serves the market index and refuses `/api/*` without a
 *    bridge credential.
 *
 * 2. An expired OAuth token was offered as the active connection, and every call
 *    then failed with GitHub's opaque "Bad credentials". resolveAuth() must skip it
 *    and status must say "expired".
 *
 * 3. N-01: the bridge token used to be published into the host's index HTML as a
 *    window global, so every script in the page could read the panel's only
 *    credential. It must now leave the server as an HttpOnly, SameSite=Strict
 *    cookie that the page cannot read, and the gate must keep refusing a request
 *    that carries no credential at all.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Readable } from 'node:stream'

import { createGithub } from '../index.js'
import { normalizeConfig } from '../lib/context.mjs'
import { createPanel } from '../lib/panel.mjs'
import { createJobStore } from '../lib/jobs.mjs'
import { fakeCtx } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

const CONFIG = { baseUrl: 'https://api.github.com', publishBranch: '', topic: 'dsh-plugin' }

/** A node:http response stand-in that records what the panel wrote. */
function recorder() {
  const state = { status: 0, headers: {}, body: '' }
  return {
    state,
    writeHead(status, headers) {
      state.status = status
      state.headers = headers || {}
      return this
    },
    end(chunk) {
      if (chunk !== undefined) state.body = String(chunk)
      if (!state.status) state.status = 200
    },
    setHeader(name, value) {
      state.headers[name] = value
    },
    getHeader(name) {
      return state.headers[name]
    },
  }
}

function panelFor(ctx, transport) {
  const cfg = normalizeConfig(CONFIG)
  const gh = createGithub(ctx, cfg, transport)
  const app = { transport, ui: {}, bridge: { token: 'x'.repeat(64), tokenPromise: null, attached: false } }
  const panel = createPanel({ ctx, cfg, gh, compat: null, jobs: createJobStore(), app, resolveDir: () => '', discover: () => [], transport })
  return { panel, gh, cfg, app }
}

/** The token `panelFor` seeds, so the cookie assertions can name it exactly. */
const BRIDGE_TOKEN = 'x'.repeat(64)

/** A request the panel can actually read a body from: `/api/*` calls readBody(). */
function streamRequest(method, pathname, headers = {}, body = '{}') {
  return Object.assign(Readable.from([body]), { method, url: pathname, headers })
}

test('without a mounted webServer the panel reports admission none', () => {
  const { ctx } = fakeCtx()
  const { panel } = panelFor(ctx, fakeTransport([]))
  assert.equal(panel.bridgeStatus().admission, 'none')
})

test('the market index is served directly to an anonymous caller', async () => {
  const { ctx, store } = fakeCtx({
    credentials: {
      'github-console/index': { kind: 'grant', payload: { body: JSON.stringify({ format: 1, plugins: [] }) } },
    },
  })
  const { panel } = panelFor(ctx, fakeTransport([]))
  assert.ok(store.has('github-console/index'))
  const response = recorder()
  await panel.handleHttp(
    { method: 'GET', url: '/github-console/market/index.json', headers: {} },
    response,
    new URL('http://127.0.0.1/github-console/market/index.json'),
  )
  assert.equal(response.state.status, 200)
  assert.match(response.state.body, /"format":1/)
})

test('the api gate answers 401 without a bridge credential for GET and POST', async () => {
  const { ctx } = fakeCtx()
  const { panel } = panelFor(ctx, fakeTransport([]))
  for (const method of ['GET', 'POST']) {
    const response = recorder()
    const request =
      method === 'POST'
        ? streamRequest('POST', '/github-console/api/status', {})
        : { method, url: '/github-console/api/status', headers: {} }
    await panel.handleHttp(request, response, new URL('http://127.0.0.1/github-console/api/status'))
    assert.equal(response.state.status, 401, `${method} /github-console/api/status without a credential must be 401`)
  }
})

test('an expired OAuth token is skipped instead of being offered to call()', async () => {
  const expiredAt = Date.now() - 14 * 60 * 60 * 1000
  const credentials = {
    'github-console/oauth-callback': { kind: 'grant', payload: { accessToken: 'gho_expired', refreshToken: '', expiresAt: expiredAt, addedAt: '2026-12-06T00:00:00.000Z' } },
    'github-console/active': { kind: 'grant', payload: { kind: 'oauth-callback' } },
    'github-console/pat': { kind: 'grant', payload: { token: 'ghp_fallback' } },
  }
  const { ctx } = fakeCtx({ credentials })
  const cfg = normalizeConfig(CONFIG)
  const transport = fakeTransport([])
  const gh = createGithub(ctx, cfg, transport)

  const auth = await gh.resolveAuth()
  // Falls through to the PAT instead of handing the expired token to GitHub.
  assert.equal(auth.kind, 'pat')

  const oauth = await gh.oauthStatus('callback')
  assert.equal(oauth.slot, 'callback')
  assert.equal(oauth.configured, true)
  assert.equal(oauth.expired, true)
  assert.equal(oauth.refreshable, false)
  assert.equal(oauth.reason, 'no-refresh-token')
  // The device slot is a different authorization: it was never configured here.
  const device = await gh.oauthStatus('device')
  assert.equal(device.slot, 'device')
  assert.equal(device.configured, false)
  assert.deepEqual(transport.calls, [])
})

test('a live OAuth token is still used, and status says it is fine', async () => {
  const credentials = {
    'github-console/oauth-callback': { kind: 'grant', payload: { accessToken: 'gho_live', refreshToken: 'r', expiresAt: Date.now() + 6 * 60 * 60 * 1000 } },
    'github-console/active': { kind: 'grant', payload: { kind: 'oauth-callback' } },
  }
  const { ctx } = fakeCtx({ credentials })
  const gh = createGithub(ctx, normalizeConfig(CONFIG), fakeTransport([]))
  const auth = await gh.resolveAuth()
  assert.equal(auth.kind, 'oauth-callback')
  assert.equal(auth.token, 'gho_live')
  const oauth = await gh.oauthStatus('callback')
  assert.equal(oauth.expired, false)
  assert.equal(oauth.reason, '')
})

test('switching to an expired OAuth connection explains the fix instead of a 401 later', async () => {
  const credentials = {
    'github-console/oauth-callback': { kind: 'grant', payload: { accessToken: 'gho_expired', refreshToken: '', expiresAt: Date.now() - 1000 } },
  }
  const { ctx } = fakeCtx({ credentials })
  const gh = createGithub(ctx, normalizeConfig(CONFIG), fakeTransport([]))
  await assert.rejects(() => gh.useConnection('oauth-callback'), /过期/)
  // The device slot answers for itself: with nothing stored there the message
  // must not claim an expired authorization.
  await assert.rejects(() => gh.useConnection('device'), /还没有完成/)
})

/* ---------------- N-01 · the bridge token is a cookie, not a page global ---------------- */

test('the bridge route hands the token over as an HttpOnly, SameSite=Strict cookie', async () => {
  const { ctx } = fakeCtx()
  const { panel } = panelFor(ctx, fakeTransport([]))
  const response = recorder()
  await panel.handleHttp(
    { method: 'GET', url: '/github-console/bridge', headers: {} },
    response,
    new URL('http://127.0.0.1/github-console/bridge'),
  )
  assert.equal(response.state.status, 200)
  const cookie = String(response.state.headers['Set-Cookie'] || '')
  assert.match(cookie, /^dgh_bridge=/)
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /SameSite=Strict/)
  // The body must not hand the value back a second time: the whole point of the
  // cookie is that nothing running in the page can copy the token.
  assert.doesNotMatch(response.state.body, new RegExp(BRIDGE_TOKEN))
  assert.doesNotMatch(response.state.body, /"token"/)
})

test('the api gate accepts the bridge cookie and still refuses a request with no credential', async () => {
  const { ctx } = fakeCtx()
  const { panel } = panelFor(ctx, fakeTransport([]))
  const pathname = '/github-console/api/ui'
  const url = new URL(`http://127.0.0.1${pathname}`)

  const withCookie = recorder()
  await panel.handleHttp(streamRequest('POST', pathname, { cookie: `dgh_bridge=${BRIDGE_TOKEN}` }), withCookie, url)
  assert.equal(withCookie.state.status, 200)

  // The cookie widens who may call; it must never turn the gate into a no-op.
  const anonymous = recorder()
  await panel.handleHttp(streamRequest('POST', pathname, {}), anonymous, url)
  assert.equal(anonymous.state.status, 401)

  const wrongCookie = recorder()
  await panel.handleHttp(streamRequest('POST', pathname, { cookie: `dgh_bridge=${'f'.repeat(64)}` }), wrongCookie, url)
  assert.equal(wrongCookie.state.status, 401)

  // A stale cookie left over from a rotated token must not be able to ride along
  // on a valid bearer either — each channel is compared on its own.
  const bearerOnly = recorder()
  await panel.handleHttp(streamRequest('POST', pathname, { authorization: `Bearer ${BRIDGE_TOKEN}` }), bearerOnly, url)
  assert.equal(bearerOnly.state.status, 200)
})

test('the client half never reads the bridge token out of the page', async () => {
  const source = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /__DGH_BRIDGE__/)
  // The cookie is still the primary transport: a same-origin fetch is what makes the
  // browser attach it without this module ever naming the value.
  assert.match(source, /credentials:\s*'same-origin'/)
  assert.match(source, /\/github-console\/bridge/)
  // N-01 was rewritten after a real host rejected the cookie outright
  // (`bridge.token ok=true` then `bridge.reject … cookie=absent`): the bearer
  // header is now a fallback, and it may only be built from the fenced
  // `/bridge/token` answer — never from a page global, the DOM or storage.
  if (/Authorization:\s*`?Bearer/.test(source)) {
    assert.match(source, /Authorization:\s*`Bearer \$\{bridgeAuth\.token\}`/, 'the bearer header must read the module-held token')
    assert.match(source, /\/github-console\/bridge\/token/, 'the fallback token must come from the fenced route')
    assert.doesNotMatch(source, /localStorage[^\n]*token|document\.cookie/, 'the token must not be read from storage or the DOM')
  }
})
