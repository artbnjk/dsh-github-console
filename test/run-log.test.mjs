/**
 * The run-log download must not carry the token across a host boundary.
 *
 * `GET /actions/runs/{id}/logs` answers 302 to a signed
 * `objects.githubusercontent.com` URL. That URL is already authorised by its
 * own signature, and it belongs to a different host — so the Authorization
 * header has to be dropped on the hop, or the token goes to a third party.
 *
 * Why this file exists: `3af034e` moved `runLog`'s shaping half into
 * `lib/gh-actions.mjs` and left the byte-fetching half in `lib/gh.mjs` as
 * `readRunLogArchive`, because that half needs `resolveAuth`, `install.token`,
 * `cfg.baseUrl` and `transport`. The redirect logic lives in the seam, so a
 * later edit to the seam could drop the header rule without any other test
 * noticing: every existing log assertion scripts a plain 200.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import zlib from 'node:zlib'

import { createGithub } from '../index.js'
import { normalizeConfig } from '../lib/context.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const BASE = 'https://api.github.com'
const SIGNED = 'https://objects.githubusercontent.com/signed/run-logs.zip?X-Amz-Signature=abc'

/** A minimal ZIP with one stored entry, enough for `unzipEntries` to read. */
function buildZip(name, text) {
  const nameBuf = Buffer.from(name, 'utf8')
  const raw = Buffer.from(text, 'utf8')
  const data = zlib.deflateRawSync(raw)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(8, 8) // deflate
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(raw.length, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  const header = Buffer.alloc(46)
  header.writeUInt32LE(0x02014b50, 0)
  header.writeUInt16LE(20, 4)
  header.writeUInt16LE(20, 6)
  header.writeUInt16LE(8, 10)
  header.writeUInt32LE(data.length, 20)
  header.writeUInt32LE(raw.length, 24)
  header.writeUInt16LE(nameBuf.length, 28)
  header.writeUInt32LE(0, 42)
  const body = Buffer.concat([local, nameBuf, data])
  const central = Buffer.concat([header, nameBuf])
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(body.length, 16)
  return Buffer.concat([body, central, eocd])
}

function github() {
  const { ctx } = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_secret' } } })
  const cfg = normalizeConfig({ ...testConfig({ authMode: 'pat' }) })
  const transport = fakeTransport([
    { method: 'GET', match: /\/actions\/runs\/7\/logs$/, reply: { status: 302, headers: { location: SIGNED } } },
    { method: 'GET', url: SIGNED, reply: { status: 200, headers: {}, body: buildZip('0_build.txt', 'line one\nline two') } },
  ])
  return { gh: createGithub(ctx, cfg, transport), calls: transport.calls }
}

test('the log download drops Authorization on the hop to the signed URL', async () => {
  const { gh, calls } = github()
  const result = await gh.runLog('o', 'r', 7)
  assert.match(result.tail, /line one/)

  const first = calls.find((call) => /\/actions\/runs\/7\/logs$/.test(call.pathname || call.url || ''))
  const second = calls.find((call) => String(call.url || call.pathname || '').includes('objects.githubusercontent.com'))
  assert.ok(first, 'the logs endpoint was never called')
  assert.ok(second, 'the redirect was not followed through the transport')
  // The signature authorises the second hop; the token must not ride along.
  assert.equal(first.headers.Authorization, 'Bearer ghp_secret')
  assert.equal(second.headers.Authorization, undefined, 'the token was sent to the signed URL host')
})

test('a same-host redirect keeps the Authorization header', async () => {
  // GitHub can answer with a same-host redirect (GHES / proxied setups). The
  // rule is "drop on host change", not "drop on redirect" — dropping here would
  // break those deployments, so this is the other half of the same property.
  const { ctx } = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_secret' } } })
  const cfg = normalizeConfig({ ...testConfig({ authMode: 'pat' }) })
  const transport = fakeTransport([
    { method: 'GET', match: /\/actions\/runs\/8\/logs$/, reply: { status: 302, headers: { location: `${BASE}/internal/redirected/8` } } },
    { method: 'GET', match: /\/internal\/redirected\/8$/, reply: { status: 200, headers: {}, body: buildZip('0_build.txt', 'ok') } },
  ])
  const gh = createGithub(ctx, cfg, transport)
  await gh.runLog('o', 'r', 8)
  const followUp = transport.calls.find((call) => String(call.url || call.pathname || '').includes('/internal/redirected/8'))
  assert.ok(followUp, 'the same-host redirect was not followed')
  assert.equal(followUp.headers.Authorization, 'Bearer ghp_secret', 'a same-host redirect must keep the credential')
})
