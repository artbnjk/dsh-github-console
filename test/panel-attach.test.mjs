/**
 * The mount that nothing ever performed: `apply()` handing the panel routes to a
 * host's `webServer`.
 *
 * Why this file exists. `index.js:132-159` (`attachWeb`) had no caller anywhere
 * in the suite: every panel test builds `createPanel()` itself and drives
 * `handleHttp`, and `scripts/tools-snapshot.mjs` — the only test that runs
 * `apply()` — supplies a host with no `webServer` and no `inject`, so both
 * branches of `index.js:151` were unreachable. A `register({ kind, path,
 * handler })` whose shape or argument order is wrong presents as a 404 in a real
 * DSH window and as a fully green suite here, which is the same class of defect
 * as the `client.js` TDZ crash (`8560a4c`): 343 tests and 22 gates parsed it
 * without executing it.
 *
 * Two compositions, because the plugin supports both:
 *   A. the host already had `webServer` when `apply()` ran (index.js:151-152);
 *   B. it mounts later and `ctx.inject(['webServer'], cb)` is called back
 *      (index.js:153-159), possibly more than once.
 *
 * Only what a host can observe is asserted: how many times `register` was
 * called, with which config, and whether the handler it received really answers
 * a request. `features.panelRoutes` is asserted true with such a host, because
 * in every other test the probe was permanently false — which is also why
 * `index.js:97`'s `createProposals` branch had never run.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { apply } from '../index.js'
import { probeHost } from '../lib/compat.mjs'
import { BRIDGE_CRED, PREFIX } from '../lib/context.mjs'
import { createProposals } from '../lib/proposals.mjs'
import { fakeCtx, useTempAuditHome } from './support/fake-ctx.mjs'

// `createProposals` and `appendAudit` write under `$DSH_HOME`; without this the
// suite would depend on whatever the developer's profile happens to contain.
useTempAuditHome()

/**
 * A host that answers what `apply()` asks for, and records what it is asked to
 * do. The credentials and approval services come from `fake-ctx.mjs` unchanged;
 * what this adds is exactly what that fixture lacks — a `webServer` that may or
 * may not exist yet, an `inject` seam, and an `effect()` that *runs* its body and
 * keeps the disposer (the real host keeps it until the plugin unloads, so
 * running it is what makes `register` observable at all).
 */
function panelHost({ webServer = null, injectable = false } = {}) {
  const { ctx: base, payload } = fakeCtx({})
  const effects = []
  const registrations = []
  const injects = []
  let mounted = webServer
  const ctx = {
    get: (name) => (name === 'webServer' ? mounted : base.get(name)),
    effect(fn) {
      const disposer = fn()
      effects.push(disposer)
      return disposer
    },
    on: () => () => {},
    tools: { register: (definition) => registrations.push(definition) },
  }
  if (injectable) {
    ctx.inject = (services, callback) => {
      injects.push({ services, callback })
      return () => {}
    }
  }
  return { ctx, effects, registrations, injects, payload }
}

/**
 * The smallest `webServer` `lib/compat.mjs:28` accepts: `register` and
 * `getOrigin`, and nothing else. `calls` records the config and the disposer
 * `register` returned, so the test can both inspect the config and check that
 * the disposer reached `ctx.effect`.
 */
function webServer() {
  const calls = []
  return {
    calls,
    getOrigin: () => 'http://127.0.0.1:53121',
    register(config) {
      const disposer = () => {}
      calls.push({ config, disposer })
      return disposer
    },
  }
}

/** A response that records the status it was given; 0 means "nothing wrote". */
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
    },
  }
}

/** Let the bridge-token promise settle, so the panel has a credential to check. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

/* ------------------------------------------------------------------ */
/* A · the host already has webServer when apply() runs                */
/* ------------------------------------------------------------------ */

test('a host that already has a webServer is registered on the real prefix, exactly once', () => {
  const server = webServer()
  // No `inject`: this is the composition whose host needs no late mount at all.
  const host = panelHost({ webServer: server })

  apply(host.ctx, {})

  assert.equal(server.calls.length, 1, 'register must be called exactly once')
  const { config } = server.calls[0]
  assert.equal(config.kind, 'prefix', 'the host must treat the handler as a prefix router')
  assert.equal(config.path, PREFIX, 'the prefix must be the one the routes and the client agree on')
  assert.equal(typeof config.handler, 'function', 'the host calls this; it must be a function')
  assert.equal(typeof config.auth, 'function', 'the host calls this selector per request; it must be a function')

  // DSH 0.3 route auth matrix: only the exact market index is anonymous, under
  // any method and with or without a query string; every other route is required.
  const auth = config.auth
  for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
    for (const pathname of [`${PREFIX}/market/index.json`, `${PREFIX}/market/index.json?refresh=1`]) {
      assert.equal(auth({ method, url: new URL(`http://127.0.0.1${pathname}`) }), 'anonymous', `${method} ${pathname} must stay anonymous`)
    }
  }
  const requiredPaths = [
    `${PREFIX}/api/status`,
    `${PREFIX}/setup`,
    `${PREFIX}/callback`,
    `${PREFIX}/oauth/callback`,
    `${PREFIX}/device`,
    `${PREFIX}/bridge`,
    `${PREFIX}/bridge/token`,
    `${PREFIX}/locale/panel-en.json`,
    `${PREFIX}/`,
    `${PREFIX}/unknown`,
  ]
  for (const pathname of requiredPaths) {
    for (const method of ['GET', 'POST']) {
      assert.equal(auth({ method, url: new URL(`http://127.0.0.1${pathname}`) }), 'required', `${method} ${pathname} must require host auth`)
    }
  }
})

test('the handler the host received answers a real request instead of 404ing', async () => {
  const server = webServer()
  const host = panelHost({ webServer: server })
  apply(host.ctx, {})

  const { handler } = server.calls[0].config

  // 1. A private route with no bridge credential: the token gate must answer
  //    401. This is only reachable if the handler rebuilt the URL from
  //    `request.url` — the 404 arm is what a dropped or malformed URL produces
  //    instead.
  const denied = recorder()
  await assert.doesNotReject(
    async () => handler({ url: `${PREFIX}/api/status`, method: 'GET', headers: {} }, denied),
    'a panel route must not throw out of the host handler',
  )
  assert.equal(denied.state.status, 401, `an unauthenticated ${PREFIX}/api/status must be 401, not ${denied.state.status}`)

  // 2. The bridge route that proves the surface is really mounted: /bridge
  //    hands out the HttpOnly cookie (the host's route auth admits it before
  //    the handler runs). A 0 here means the handler never wrote, i.e. it is
  //    not wired to `panel.handleHttp` at all.
  const bridge = recorder()
  await assert.doesNotReject(async () => handler({ url: `${PREFIX}/bridge`, method: 'GET', headers: {} }, bridge))
  assert.equal(bridge.state.status, 200, `GET ${PREFIX}/bridge must answer 200, not ${bridge.state.status}`)
  assert.match(String(bridge.state.headers['Set-Cookie'] || ''), /HttpOnly/, 'the token must leave as an HttpOnly cookie')
})

test('the disposer register() returns is handed to ctx.effect, so a reload removes the routes', () => {
  const server = webServer()
  const host = panelHost({ webServer: server })
  apply(host.ctx, {})

  const { disposer } = server.calls[0]
  assert.ok(
    host.effects.includes(disposer),
    'register() must be called inside ctx.effect(() => …), or nothing ever unregisters the prefix',
  )
})

test('a host with webServer gets the proposal ledger, not the degraded null', async () => {
  const server = webServer()
  const host = panelHost({ webServer: server })
  apply(host.ctx, {})
  await settle()

  // index.js:97 builds the ledger from `features.panelRoutes` *at apply time*.
  // With a real webServer that probe is true, so the route must answer a list.
  // 503 PANEL_UNAVAILABLE is what `proposals === null` produces, and no test
  // could tell the two apart before this one.
  const token = host.payload(BRIDGE_CRED)
  assert.equal(typeof (token && token.token), 'string', 'the bridge token should have been persisted by now')

  const response = recorder()
  await server.calls[0].config.handler(
    { url: `${PREFIX}/api/proposals`, method: 'GET', headers: { authorization: `Bearer ${token.token}` } },
    response,
  )
  assert.equal(response.state.status, 200, `the ledger must exist, not answer ${response.state.status}`)
  assert.deepEqual(JSON.parse(response.state.body).items, [], 'a fresh ledger has nothing in it')
})

/* ------------------------------------------------------------------ */
/* B · the host mounts webServer after apply()                         */
/* ------------------------------------------------------------------ */

test('a webServer mounted after apply is requested through inject and attached once', () => {
  const server = webServer()
  const host = panelHost({ injectable: true })

  apply(host.ctx, {})
  assert.equal(server.calls.length, 0, 'nothing is mounted yet, so nothing can be registered yet')
  assert.equal(host.injects.length, 1, 'the plugin must ask the host for webServer exactly once')
  assert.deepEqual(host.injects[0].services, ['webServer'], 'inject must name the service it waits for')

  // The host may call the callback again (a re-mount, a reload of the service);
  // `app.bridge.attached` is the guard that keeps the prefix from being
  // registered twice — which the host answers with two routers on one path.
  host.injects[0].callback({ webServer: server })
  host.injects[0].callback({ webServer: server })

  assert.equal(server.calls.length, 1, 'a second mount must not register the prefix again')
  assert.equal(server.calls[0].config.kind, 'prefix')
  assert.equal(server.calls[0].config.path, PREFIX)
})

test('a late-mounting host gets the routes and the proposal ledger', async () => {
  const server = webServer()
  const host = panelHost({ injectable: true })
  let built = 0
  // The factory is replaced only so this test can count constructions; the
  // ledger itself is the real one. `apply`'s third argument is a node:test seam
  // and nothing a host can pass.
  apply(host.ctx, {}, { createProposals: (options) => (built += 1, createProposals(options)) })
  assert.equal(built, 0, 'nothing is mounted yet, so nothing may be built yet')
  host.injects[0].callback({ webServer: server })
  await settle()

  // The routes were always mounted here; the ledger used to be decided once at
  // apply time, before the mount, so `GET /api/proposals` answered 503 forever
  // while the panel — the only approver — was sitting right there. 0004 §6.3's
  // rule ("no panel ⇒ no ledger") does not apply to this composition at all.
  const token = host.payload(BRIDGE_CRED)
  const response = recorder()
  await server.calls[0].config.handler(
    { url: `${PREFIX}/api/proposals`, method: 'GET', headers: { authorization: `Bearer ${token.token}` } },
    response,
  )
  assert.equal(response.state.status, 200, `the ledger must exist once the panel is mounted, not answer ${response.state.status}`)
  assert.deepEqual(JSON.parse(response.state.body).items, [], 'a fresh ledger has nothing in it')
  assert.equal(built, 1, 'the first use after the mount builds exactly one ledger')
})

/* ------------------------------------------------------------------ */
/* D · the ledger is built on first use, once, and never without a panel */
/* ------------------------------------------------------------------ */

test('the ledger is built once and later uses reuse it', async () => {
  const server = webServer()
  const host = panelHost({ webServer: server })
  let built = 0
  apply(host.ctx, {}, { createProposals: (options) => (built += 1, createProposals(options)) })
  await settle()
  // Even with the panel present at apply time nothing is built before a use:
  // "built on first use" is one rule, not one rule per host shape.
  assert.equal(built, 0, 'apply() alone must not build the ledger')

  const token = host.payload(BRIDGE_CRED)
  const list = async () => {
    const response = recorder()
    await server.calls[0].config.handler(
      { url: `${PREFIX}/api/proposals`, method: 'GET', headers: { authorization: `Bearer ${token.token}` } },
      response,
    )
    return response.state.status
  }
  assert.equal(await list(), 200)
  assert.equal(await list(), 200)

  // The agent-side use point shares the same ledger. A second instance would
  // read the same file but lose the in-memory plaintext nonces, so a proposal
  // made on the first could never be approved on the second.
  const approvals = host.registrations.find((item) => item.name === 'gh_approvals')
  const queue = await approvals.execute({ action: 'list' }, {})
  assert.equal(queue.returned, 0, 'a fresh queue is empty, not unavailable')
  assert.equal(built, 1, 'three uses must share one ledger, not build three')
})

test('a host that can never mount a panel never builds a ledger', async () => {
  // No webServer now and no `inject`: 0004 §6.3's composition. The rule is not
  // "answer null" — a guard answers null too — but "createProposals is never
  // called", so the factory is counted rather than the result inspected.
  const host = panelHost()
  let built = 0
  apply(host.ctx, {}, { createProposals: (options) => (built += 1, createProposals(options)) })
  await settle()

  const approvals = host.registrations.find((item) => item.name === 'gh_approvals')
  await assert.rejects(() => approvals.execute({ action: 'list' }, {}), /PANEL_UNAVAILABLE/)

  // gh_status reads the same queue through the same getter, so it must report it
  // unavailable — and both reads must leave the count at zero.
  const status = await host.registrations.find((item) => item.name === 'gh_status').execute({}, {})
  assert.equal(status.proposals.available, false, 'the overview must say unavailable, not "no proposals"')
  assert.equal(built, 0, 'createProposals must not be called at all, not merely return null')
})

test('a webServer object that cannot mount is not an approver', async () => {
  // A webServer exists and no mount can happen. Both the probe and `attached`
  // say no — for different reasons — and this case is kept separate from the
  // bare host on purpose: reachability must never become
  // `Boolean(ctx.get('webServer'))`, or the object's existence would stand in
  // for a route that was never registered.
  const host = panelHost({ webServer: webServerWithoutRegister() })
  let built = 0
  apply(host.ctx, {}, { createProposals: (options) => (built += 1, createProposals(options)) })
  await settle()

  const approvals = host.registrations.find((item) => item.name === 'gh_approvals')
  await assert.rejects(() => approvals.execute({ action: 'list' }, {}), /PANEL_UNAVAILABLE/)
  assert.equal(built, 0, 'no route was registered, so no ledger may exist')
})

/* ------------------------------------------------------------------ */
/* C · a host whose webServer cannot register is not "attached"        */
/* ------------------------------------------------------------------ */

/**
 * What a host hands over when it has a webServer object but no way to add a
 * prefix to it: `getOrigin` alone satisfies `lib/compat.mjs:28`'s `panelRoutes`
 * probe, so `apply()` takes the attach path and then finds nothing to call.
 */
function webServerWithoutRegister() {
  return { getOrigin: () => 'http://127.0.0.1:53121' }
}

/**
 * The only observable `app.bridge.attached` has: `gh_status` (lib/tools.mjs:114)
 * reports `bridge: bridgeStatus()`, and `bridgeStatus()` (lib/panel.mjs:60-61)
 * is a getter over `attached`. Asserting on the tool rather than on an internal
 * field is deliberate — it is the number the panel and the agent actually see.
 */
async function bridgeOf(host) {
  const definition = host.registrations.find((item) => item.name === 'gh_status')
  assert.ok(definition, 'gh_status must be registered, or bridge status is unobservable')
  const value = await definition.execute({}, {})
  return value.bridge
}

test('a webServer without register() is not reported as attached, because nothing was mounted', async () => {
  const host = panelHost({ webServer: webServerWithoutRegister() })
  apply(host.ctx, {})

  // `index.js:134-136` used to claim `attached = true` *before* checking for
  // `register`, so this host — which can never be mounted — still answered
  // `webAttached: true`. That is the defect this test exists for: the status
  // claimed a mount that did not happen.
  const bridge = await bridgeOf(host)
  assert.equal(bridge.webAttached, false, 'a host with no register() was never mounted, so webAttached must be false')
  assert.equal(bridge.admission, 'none', 'without a mounted webServer the only admission state is none')
})

test('a failed mount does not consume the attempt: a working webServer later still attaches', async () => {
  const host = panelHost({ injectable: true })
  apply(host.ctx, {})

  // First callback: the host has a webServer it cannot register into.
  host.injects[0].callback({ webServer: webServerWithoutRegister() })
  assert.equal((await bridgeOf(host)).webAttached, false, 'still nothing mounted after the broken callback')

  // Second callback: the host replaced it with a real one. The guard at
  // `index.js:133` reads `attached`, so a premature `true` would have refused
  // this attempt and left the panel permanently unmounted with no way back.
  const server = webServer()
  host.injects[0].callback({ webServer: server })

  assert.equal(server.calls.length, 1, 'the retry after a broken mount must still register the prefix')
  assert.equal(server.calls[0].config.path, PREFIX)
  assert.equal((await bridgeOf(host)).webAttached, true, 'and only now is the mount reported')
})

test('a webServer that does register is still reported as attached', async () => {
  // The regression side of the fix: moving the assignment must not make a real
  // mount report false. `panel-attach` test A asserts `register` was called; this
  // asserts the status field agrees with it.
  const server = webServer()
  const host = panelHost({ webServer: server })
  apply(host.ctx, {})

  assert.equal(server.calls.length, 1)
  const bridge = await bridgeOf(host)
  assert.equal(bridge.webAttached, true, 'a real mount must still read as attached')
  assert.equal(bridge.admission, 'webServer', 'a real mount reports admission webServer')
})


/* ------------------------------------------------------------------ */
/* The probe the ledger is built from                                  */
/* ------------------------------------------------------------------ */

test('the panelRoutes probe is alive: it is false without a webServer and true with one', () => {
  // The whole point: this feature was false in every existing test, so an
  // always-false probe and a working one were indistinguishable. Both directions
  // are asserted so neither constant answers.
  const bare = panelHost()
  const full = panelHost({ webServer: webServer() })

  assert.equal(probeHost(bare.ctx).features.panelRoutes, false, 'no webServer means no panelRoutes')
  assert.equal(probeHost(full.ctx).features.panelRoutes, true, 'register + getOrigin must satisfy panelRoutes')
  assert.deepEqual(
    probeHost(bare.ctx).missing.map((item) => item.service),
    ['webServer', 'workspaceRegistry', 'pluginMarket'],
    'a bare host must report the services it lacks — credentials it does have',
  )
  assert.deepEqual(
    probeHost(full.ctx).missing.map((item) => item.service),
    ['workspaceRegistry', 'pluginMarket'],
    'webServer must drop out of the missing list once it is registered and has getOrigin',
  )
})
