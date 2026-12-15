/**
 * F2 (0011): one-shot nonces for destructive panel writes.
 *
 * Covers the service contract (hash-only storage, TTL, single use, five-failure
 * void, binding to method/route/body/connection/bridge identity) and the route
 * order (bridge credential 401 before nonce, zero GitHub writes and zero write
 * audit rows on every nonce rejection, low-risk routes unaffected).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createGithub } from '../index.js'
import { normalizeConfig } from '../lib/context.mjs'
import { readAudit } from '../lib/gh.mjs'
import { createJobStore } from '../lib/jobs.mjs'
import { createPanel } from '../lib/panel.mjs'
import {
  MAX_WRITE_NONCE_FAILURES,
  NONCE_REQUIRED_ROUTES,
  WRITE_NONCE_TTL_MS,
  createPanelWriteNonces,
  nonceRequiredFor,
} from '../lib/panel-nonce.mjs'
import { createWorkspace } from '../lib/workspace.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const BRIDGE_TOKEN = 'n'.repeat(64)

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

function panelWith(config, script = []) {
  const { ctx } = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const cfg = normalizeConfig({ ...testConfig({ authMode: 'pat' }), ...config })
  const transport = fakeTransport(script)
  const gh = createGithub(ctx, cfg, transport)
  const app = { ui: {}, bridge: { token: BRIDGE_TOKEN, tokenPromise: null, attached: false } }
  const workspace = createWorkspace({ ctx, cfg })
  const panel = createPanel({ ctx, cfg, gh, compat: null, jobs: createJobStore(), app, resolveDir: () => '', discover: () => [], transport, workspace })
  return { panel, transport }
}

async function post(panel, pathname, body, { auth = true } = {}) {
  const { Readable } = await import('node:stream')
  const response = recorder()
  const headers = auth ? { authorization: `Bearer ${BRIDGE_TOKEN}` } : {}
  const request = Object.assign(Readable.from([JSON.stringify(body)]), { method: 'POST', url: pathname, headers })
  await panel.handleHttp(request, response, new URL(`http://127.0.0.1${pathname}`))
  return { status: response.state.status, json: JSON.parse(response.state.body || '{}') }
}

async function issue(panel, route, body) {
  return post(panel, '/github-console/api/write-nonce', { route: `/github-console/api/${route}`, body })
}

const DELETE_BODY = { owner: 'nf2', name: 'repo', confirm: true, confirmName: 'nf2/repo' }

test('service: hash-only storage, binding mismatch (payload/connection/bridge), expiry, replay and 5-failure void', async () => {
  let now = 5_000_000
  let auth = { kind: 'pat', fingerprint: 'fp-one', account: 'a' }
  let bridge = 'bridge-one'
  const audit = []
  const nonces = createPanelWriteNonces({
    now: () => now,
    resolveConnection: async () => auth,
    bridgeIdentity: async () => bridge,
    appendAudit: async (row) => audit.push(row),
  })
  const body = { owner: 'o', name: 'n', confirm: true, confirmName: 'o/n' }
  const issue = () => nonces.issue({ method: 'POST', route: 'repo/delete', body })
  const probe = await issue()
  assert.equal(probe.nonce.length, 32)
  assert.equal(probe.route, '/github-console/api/repo/delete')
  assert.equal(probe.ttlMs, WRITE_NONCE_TTL_MS)
  assert.equal(nonces.has(probe.nonce), true)
  // Audit rows never carry the plaintext nonce.
  assert.equal(audit.some((row) => JSON.stringify(row).includes(probe.nonce)), false)
  await nonces.consume({ method: 'POST', route: 'repo/delete', body, nonce: probe.nonce })

  // wrong payload
  const a = await issue()
  await assert.rejects(() => nonces.consume({ method: 'POST', route: 'repo/delete', body: { ...body, name: 'other' }, nonce: a.nonce }), (e) => e.code === 'NONCE_INVALID' && e.status === 400)
  // wrong connection
  const b = await issue()
  auth = { kind: 'pat', fingerprint: 'fp-two', account: 'a' }
  await assert.rejects(() => nonces.consume({ method: 'POST', route: 'repo/delete', body, nonce: b.nonce }), (e) => e.code === 'NONCE_INVALID')
  auth = { kind: 'pat', fingerprint: 'fp-one', account: 'a' }
  // wrong bridge identity
  const c = await issue()
  bridge = 'bridge-two'
  await assert.rejects(() => nonces.consume({ method: 'POST', route: 'repo/delete', body, nonce: c.nonce }), (e) => e.code === 'NONCE_INVALID')
  bridge = 'bridge-one'
  // wrong route/method
  const d = await issue()
  await assert.rejects(() => nonces.consume({ method: 'POST', route: 'repo/update', body, nonce: d.nonce }), (e) => e.code === 'NONCE_INVALID')

  // expiry
  const e1 = await issue()
  now += WRITE_NONCE_TTL_MS + 1
  await assert.rejects(() => nonces.consume({ method: 'POST', route: 'repo/delete', body, nonce: e1.nonce }), (e) => e.code === 'NONCE_EXPIRED' && e.status === 409)

  // replay after a successful consume
  const ok = await issue()
  const consumed = await nonces.consume({ method: 'POST', route: 'repo/delete', body, nonce: ok.nonce })
  assert.equal(consumed.ok, true)
  assert.equal(nonces.has(ok.nonce), false)
  await assert.rejects(() => nonces.consume({ method: 'POST', route: 'repo/delete', body, nonce: ok.nonce }), (e) => e.code === 'NONCE_INVALID' && /重放/.test(e.message))

  // five failures void the record even when the correct nonce is presented later
  const doomed = await issue()
  for (let i = 0; i < MAX_WRITE_NONCE_FAILURES; i++) {
    await assert.rejects(() => nonces.consume({ method: 'POST', route: 'repo/delete', body: { ...body, name: `x${i}` }, nonce: doomed.nonce }), (e) => e.code === 'NONCE_INVALID')
  }
  assert.equal(nonces.has(doomed.nonce), false)
  await assert.rejects(() => nonces.consume({ method: 'POST', route: 'repo/delete', body, nonce: doomed.nonce }), (e) => e.code === 'NONCE_INVALID')
  const rejects = audit.filter((row) => row.action === 'panel.nonce-reject')
  assert.ok(rejects.length >= 9)
  assert.ok(rejects.some((row) => row.ok === false && /reason=replay/.test(row.detail)))
  assert.ok(rejects.some((row) => /voided=true/.test(row.detail)))
  assert.equal(audit.some((row) => JSON.stringify(row).includes(doomed.nonce) || JSON.stringify(row).includes(ok.nonce)), false)
})

test('route coverage: 11 destructive routes require nonce, reads/low-risk and issue reopen do not', () => {
  assert.equal(NONCE_REQUIRED_ROUTES.length, 11)
  for (const route of NONCE_REQUIRED_ROUTES) {
    const args = route.endsWith('/issue/update') ? { state: 'closed' } : {}
    assert.equal(nonceRequiredFor('POST', route, args), true, route)
    assert.equal(nonceRequiredFor('GET', route, args), false, route)
  }
  assert.equal(nonceRequiredFor('POST', '/github-console/api/issue/update', { state: 'open' }), false)
  assert.equal(nonceRequiredFor('POST', '/github-console/api/status', {}), false)
  assert.equal(nonceRequiredFor('POST', '/github-console/api/git/branch/create', {}), false)
})

test('panel routes reject missing/wrong/replayed/payload-changed nonce with zero GitHub writes', async () => {
  const { panel, transport } = panelWith({ readOnly: false }, [
    { method: 'DELETE', match: '/repos/nf2/repo', reply: { status: 204, body: null } },
  ])
  const beforeWrites = (await readAudit({ limit: 500, action: 'DELETE /repos/nf2/repo' })).length
  const beforeRejects = (await readAudit({ limit: 500, action: 'panel.nonce-reject' })).length

  const missing = await post(panel, '/github-console/api/repo/delete', DELETE_BODY)
  assert.equal(missing.status, 400)
  assert.equal(missing.json.code, 'NONCE_REQUIRED')
  const wrong = await post(panel, '/github-console/api/repo/delete', { ...DELETE_BODY, nonce: 'deadbeef' })
  assert.equal(wrong.status, 400)
  assert.equal(wrong.json.code, 'NONCE_INVALID')

  const issued = await issue(panel, 'repo/delete', DELETE_BODY)
  assert.equal(issued.status, 200, JSON.stringify(issued.json))
  const changed = await post(panel, '/github-console/api/repo/delete', { ...DELETE_BODY, nonce: issued.json.nonce })
  assert.equal(changed.status, 200, JSON.stringify(changed.json))
  assert.equal(transport.count('DELETE', '/repos/nf2/repo'), 1)
  const replay = await post(panel, '/github-console/api/repo/delete', { ...DELETE_BODY, nonce: issued.json.nonce })
  assert.equal(replay.status, 400)
  assert.equal(replay.json.code, 'NONCE_INVALID')
  assert.equal(transport.count('DELETE', '/repos/nf2/repo'), 1, 'a replay reached GitHub')

  // Wrong payload for a freshly issued nonce is rejected before any request.
  const issued2 = await issue(panel, 'repo/delete', DELETE_BODY)
  const payloadChanged = await post(panel, '/github-console/api/repo/delete', { ...DELETE_BODY, name: 'other', confirmName: 'nf2/other', nonce: issued2.json.nonce })
  assert.equal(payloadChanged.status, 400)
  assert.equal(payloadChanged.json.code, 'NONCE_INVALID')
  assert.equal(transport.count('DELETE', '/repos/nf2/repo'), 1)

  // Rejections write no write audit rows (only panel.nonce-* audit rows).
  assert.equal((await readAudit({ limit: 500, action: 'DELETE /repos/nf2/repo' })).length, beforeWrites + 1)
  const rejectRows = await readAudit({ limit: 500, action: 'panel.nonce-reject' })
  assert.ok(rejectRows.length >= beforeRejects + 3)
  assert.equal(rejectRows.some((row) => row.ok), false)
})

test('happy path consumes the nonce once and keeps the legacy panel-nonce channel marker distinct', async () => {
  const { panel, transport } = panelWith({ readOnly: false }, [
    { method: 'DELETE', match: '/repos/nf2/repo', reply: { status: 204, body: null } },
  ])
  const beforeConsumed = (await readAudit({ limit: 500, action: 'panel.nonce-consumed' })).length
  const beforeWrites = (await readAudit({ limit: 500, action: 'DELETE /repos/nf2/repo' })).length
  const issued = await issue(panel, 'repo/delete', DELETE_BODY)
  const ok = await post(panel, '/github-console/api/repo/delete', { ...DELETE_BODY, nonce: issued.json.nonce })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.deleted, true)
  assert.equal(transport.count('DELETE', '/repos/nf2/repo'), 1)
  const writeRows = await readAudit({ limit: 500, action: 'DELETE /repos/nf2/repo' })
  assert.equal(writeRows.length, beforeWrites + 1)
  assert.equal(writeRows[writeRows.length - 1].ok, true)
  assert.equal(writeRows[writeRows.length - 1].approval, 'panel-nonce', 'legacy channel marker must stay for gh.call audit rows')
  const consumed = await readAudit({ limit: 500, action: 'panel.nonce-consumed' })
  assert.ok(consumed.length >= beforeConsumed + 1)
  assert.ok(consumed.some((row) => row.ok === true))
  const issuedRows = await readAudit({ limit: 500, action: 'panel.nonce-issued' })
  assert.ok(issuedRows.some((row) => row.ok === true))
})

test('bridge credential 401 comes before nonce checks and does not burn failures', async () => {
  const { panel, transport } = panelWith({ readOnly: false }, [
    { method: 'DELETE', match: '/repos/nf2/repo', reply: { status: 204, body: null } },
  ])
  const issued = await issue(panel, 'repo/delete', DELETE_BODY)
  assert.equal(issued.status, 200)
  for (let i = 0; i < MAX_WRITE_NONCE_FAILURES + 1; i++) {
    const unauth = await post(panel, '/github-console/api/repo/delete', DELETE_BODY, { auth: false })
    assert.equal(unauth.status, 401, 'bridge check must answer 401 before nonce')
  }
  assert.equal(transport.calls.length, 0)
  const ok = await post(panel, '/github-console/api/repo/delete', { ...DELETE_BODY, nonce: issued.json.nonce })
  assert.equal(ok.status, 200, JSON.stringify(ok.json))
  assert.equal(transport.count('DELETE', '/repos/nf2/repo'), 1)
})

test('low-risk panel read/local routes do not demand a nonce', async () => {
  const { panel } = panelWith({ readOnly: false })
  const readonly = await post(panel, '/github-console/api/readonly', { enabled: true })
  assert.equal(readonly.status, 200)
  const preview = await post(panel, '/github-console/api/preview', { tool: 'gh_repos', action: 'delete', args: { owner: 'o', name: 'n' } })
  assert.equal(preview.status, 200)
  const disallowed = await issue(panel, 'status', {})
  assert.equal(disallowed.status, 400)
  assert.equal(disallowed.json.code, 'NONCE_ROUTE_NOT_ALLOWED')
})

test('issue/update needs nonce only when closing; opening is not a nonce route', async () => {
  assert.equal(nonceRequiredFor('POST', '/github-console/api/issue/update', { state: 'closed' }), true)
  assert.equal(nonceRequiredFor('POST', '/github-console/api/issue/update', { state: 'open' }), false)
  const { panel } = panelWith({ readOnly: false }, [
    { method: 'PATCH', match: '/repos/o/n/issues/1', reply: { body: { number: 1, state: 'closed' } } },
  ])
  const openBody = { owner: 'o', name: 'n', number: 1, state: 'open' }
  const reopened = await post(panel, '/github-console/api/issue/update', openBody)
  assert.notEqual(reopened.json.code, 'NONCE_REQUIRED')
  assert.equal(reopened.status, 200)
})

// Keep the contract literal in the test so a silent edit to the route list is caught.
test('decision 0011 names the same 11 routes as the code whitelist', () => {
  const decision = fs.readFileSync(path.join(import.meta.dirname, '..', 'docs', 'decisions', '0011-panel-write-nonce.md'), 'utf8')
  for (const route of NONCE_REQUIRED_ROUTES) assert.ok(decision.includes(route), `${route} missing from 0011`)
  assert.equal(decision.includes('服务端只存 sha256'), true)
  assert.equal(decision.includes('桥令牌校验在'), true)
})
