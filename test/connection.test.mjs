/**
 * D-14, two defects found after 0.10.0 shipped:
 *
 * 1. The catalog entry was merged with a warning because this bundle registers
 *    webServer routes without asking the host's `connection` fence. Every private
 *    route must now answer the fence's rejection (403 untrusted Host/Origin, 401
 *    unauthenticated) before doing anything; the market index stays public because
 *    the host-side market reader fetches it without a browser session.
 *
 * 2. An expired OAuth token was offered as the active connection, and every call
 *    then failed with GitHub's opaque "Bad credentials". resolveAuth() must skip it
 *    and status must say "expired".
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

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

/** A fake host whose connection service answers the fence with `rejection`. */
function hostWithFence(rejection, credentials = {}) {
  const { ctx, store } = fakeCtx({ credentials })
  const original = ctx.get
  ctx.get = (name) => (name === 'connection' ? { requestRejection: () => rejection } : original.call(ctx, name))
  return { ctx, store }
}

function panelFor(ctx, transport) {
  const cfg = normalizeConfig(CONFIG)
  const gh = createGithub(ctx, cfg, transport)
  const app = { transport, ui: {}, bridge: { token: 'x'.repeat(64), tokenPromise: null, attached: false } }
  const panel = createPanel({ ctx, cfg, gh, compat: null, jobs: createJobStore(), app, resolveDir: () => '', discover: () => [], transport })
  return { panel, gh, cfg, app }
}

test('a private route answers the connection fence before anything else', async () => {
  const { ctx } = hostWithFence(403)
  const { panel } = panelFor(ctx, fakeTransport([]))
  const response = recorder()
  await panel.handleHttp({ method: 'GET', url: '/github-console/api/status', headers: {} }, response, new URL('http://127.0.0.1/github-console/api/status'))
  assert.equal(response.state.status, 403)
  assert.match(response.state.body, /HOST_UNTRUSTED/)
})

test('an unauthenticated peer is answered 401 by the fence, not by the bridge token', async () => {
  const { ctx } = hostWithFence(401)
  const { panel } = panelFor(ctx, fakeTransport([]))
  const response = recorder()
  await panel.handleHttp({ method: 'POST', url: '/github-console/api/status', headers: {} }, response, new URL('http://127.0.0.1/github-console/api/status'))
  assert.equal(response.state.status, 401)
  assert.match(response.state.body, /UNAUTHORIZED/)
})

test('without a connection service the panel degrades to the bridge token and says so', async () => {
  const { ctx } = fakeCtx()
  const { panel } = panelFor(ctx, fakeTransport([]))
  const response = recorder()
  await panel.handleHttp({ method: 'GET', url: '/github-console/market/index.json', headers: {} }, response, new URL('http://127.0.0.1/github-console/market/index.json'))
  assert.equal(panel.bridgeStatus().admission, 'none')

  const privateResponse = recorder()
  await panel.handleHttp({ method: 'POST', url: '/github-console/api/status', headers: {} }, privateResponse, new URL('http://127.0.0.1/github-console/api/status'))
  assert.equal(privateResponse.state.status, 401)
})

test('the market index stays anonymous for the host-side reader', async () => {
  const { ctx, store } = hostWithFence(403, {
    'github-console/index': { kind: 'grant', payload: { body: JSON.stringify({ format: 1, plugins: [] }) } },
  })
  const { panel } = panelFor(ctx, fakeTransport([]))
  assert.ok(store.has('github-console/index'))
  const response = recorder()
  await panel.handleHttp({ method: 'GET', url: '/github-console/market/index.json', headers: {} }, response, new URL('http://127.0.0.1/github-console/market/index.json'))
  assert.equal(response.state.status, 200)
  assert.match(response.state.body, /"format":1/)
})

test('an expired OAuth token is skipped instead of being offered to call()', async () => {
  const expiredAt = Date.now() - 14 * 60 * 60 * 1000
  const credentials = {
    'github-console/oauth': { kind: 'grant', payload: { accessToken: 'gho_expired', refreshToken: '', expiresAt: expiredAt, addedAt: '2026-12-06T00:00:00.000Z' } },
    'github-console/active': { kind: 'grant', payload: { kind: 'oauth' } },
    'github-console/pat': { kind: 'grant', payload: { token: 'ghp_fallback' } },
  }
  const { ctx } = fakeCtx({ credentials })
  const cfg = normalizeConfig(CONFIG)
  const transport = fakeTransport([])
  const gh = createGithub(ctx, cfg, transport)

  const auth = await gh.resolveAuth()
  // Falls through to the PAT instead of handing the expired token to GitHub.
  assert.equal(auth.kind, 'pat')

  const oauth = await gh.oauthStatus()
  assert.equal(oauth.configured, true)
  assert.equal(oauth.expired, true)
  assert.equal(oauth.refreshable, false)
  assert.equal(oauth.reason, 'no-refresh-token')
  assert.deepEqual(transport.calls, [])
})

test('a live OAuth token is still used, and status says it is fine', async () => {
  const credentials = {
    'github-console/oauth': { kind: 'grant', payload: { accessToken: 'gho_live', refreshToken: 'r', expiresAt: Date.now() + 6 * 60 * 60 * 1000 } },
    'github-console/active': { kind: 'grant', payload: { kind: 'oauth' } },
  }
  const { ctx } = fakeCtx({ credentials })
  const gh = createGithub(ctx, normalizeConfig(CONFIG), fakeTransport([]))
  const auth = await gh.resolveAuth()
  assert.equal(auth.kind, 'oauth')
  assert.equal(auth.token, 'gho_live')
  const oauth = await gh.oauthStatus()
  assert.equal(oauth.expired, false)
  assert.equal(oauth.reason, '')
})

test('switching to an expired OAuth connection explains the fix instead of a 401 later', async () => {
  const credentials = {
    'github-console/oauth': { kind: 'grant', payload: { accessToken: 'gho_expired', refreshToken: '', expiresAt: Date.now() - 1000 } },
  }
  const { ctx } = fakeCtx({ credentials })
  const gh = createGithub(ctx, normalizeConfig(CONFIG), fakeTransport([]))
  await assert.rejects(() => gh.useConnection('oauth'), /过期/)
})
