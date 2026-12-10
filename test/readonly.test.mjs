/**
 * V-07 · the read-only gate is a fence, not a preference.
 *
 * The defect this file exists for: the guard used to test `enabled === false`
 * **and** the source, so a no-op `{enabled: true}` against a configured fence
 * rewrote `readOnlySource` from `'config'` to `'panel'` — and the next
 * `{enabled: false}` then passed the guard. A deployment that deliberately
 * declared `readOnly: true` could be turned off in two requests, while the
 * comment above the guard claimed the opposite.
 *
 * The second test is the regression for that defect: it is the only one that can
 * fail when the guard is written the old way, so a green run without it proves
 * nothing.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createGithub } from '../index.js'
import { normalizeConfig } from '../lib/context.mjs'
import { createPanel } from '../lib/panel.mjs'
import { createJobStore } from '../lib/jobs.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

/** A node:http response stand-in that records what the panel wrote. */
function recorder() {
  const state = { status: 0, body: '' }
  return {
    state,
    writeHead(status) {
      state.status = status
      return this
    },
    end(chunk) {
      if (chunk !== undefined) state.body = String(chunk)
    },
  }
}

/** The panel over a real createGithub, so `cfg` is the object the write gate reads. */
function panelWith(config) {
  const { ctx } = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const cfg = normalizeConfig({ ...testConfig({ authMode: 'pat' }), ...config })
  const transport = fakeTransport([])
  const gh = createGithub(ctx, cfg, transport)
  const app = { ui: {}, bridge: { token: BRIDGE_TOKEN, tokenPromise: null, attached: false } }
  const panel = createPanel({ ctx, cfg, gh, compat: null, jobs: createJobStore(), app, resolveDir: () => '', discover: () => [], transport })
  return { panel, gh, cfg, transport }
}

const BRIDGE_TOKEN = 'x'.repeat(64)

/**
 * `/api/*` sits behind the credential check (N-01: a bearer header or the bridge
 * cookie, both constant time), so an unauthenticated request would answer 401 and
 * never reach the guard this file is about.
 */
async function post(panel, body) {
  const { Readable } = await import('node:stream')
  const response = recorder()
  const request = Object.assign(Readable.from([JSON.stringify(body)]), {
    method: 'POST',
    url: '/github-console/api/readonly',
    headers: { authorization: `Bearer ${BRIDGE_TOKEN}` },
  })
  await panel.handleHttp(request, response, new URL('http://127.0.0.1/github-console/api/readonly'))
  return { status: response.state.status, json: JSON.parse(response.state.body || '{}') }
}

test('a deployment that declared readOnly keeps it: the panel may not switch it off', async () => {
  const { panel } = panelWith({ readOnly: true })
  const refused = await post(panel, { enabled: false })
  assert.equal(refused.status, 409)
  assert.equal(refused.json.code, 'READ_ONLY_CONFIGURED')
})

test('a no-op {enabled:true} cannot launder the source and unlock the next request', async () => {
  const { panel, cfg } = panelWith({ readOnly: true })
  // This is the defect: it used to answer 200 while rewriting 'config' → 'panel'.
  const noop = await post(panel, { enabled: true })
  assert.equal(noop.status, 200)
  assert.equal(noop.json.source, 'config', 'the source was rewritten by a request that changed nothing')
  assert.equal(cfg.readOnlySource, 'config')

  const second = await post(panel, { enabled: false })
  assert.equal(second.status, 409, 'the configured fence was turned off in two requests')
  assert.equal(second.json.code, 'READ_ONLY_CONFIGURED')
  assert.equal(cfg.readOnly, true)
})

test('without a configured fence the panel may switch it on and off freely', async () => {
  const { panel, cfg } = panelWith({ readOnly: false })
  assert.equal(cfg.readOnlySource, '')

  const on = await post(panel, { enabled: true })
  assert.equal(on.status, 200)
  assert.deepEqual(on.json, { readOnly: true, source: 'panel' })

  const off = await post(panel, { enabled: false })
  assert.equal(off.status, 200)
  assert.deepEqual(off.json, { readOnly: false, source: '' })
})

test('a non-boolean is rejected before the guard, so it can never move the source', async () => {
  const { panel, cfg } = panelWith({ readOnly: true })
  const bad = await post(panel, { enabled: 'false' })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.code, 'INVALID')
  assert.equal(cfg.readOnlySource, 'config')
})

test('the switch really moves the single write gate, for tools as well as routes', async () => {
  const { panel, gh, transport } = panelWith({ readOnly: false })
  await post(panel, { enabled: true })
  // `call()` is the one exit every GitHub request goes through, so refusing here
  // is what makes the top-bar switch mean anything.
  await assert.rejects(() => gh.call('/repos/me/plugin/issues', { method: 'POST', body: { title: 'x' } }), (error) => {
    assert.equal(error.code, 'READ_ONLY')
    return true
  })
  assert.deepEqual(transport.calls, [], 'a write reached GitHub while read-only was on')

  await post(panel, { enabled: false })
  await assert.rejects(() => gh.call('/repos/me/plugin/issues', { method: 'POST', body: { title: 'x' } }), (error) => {
    assert.notEqual(error.code, 'READ_ONLY')
    return true
  })
})
