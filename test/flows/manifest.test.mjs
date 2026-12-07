/**
 * D-02 · flow 2: the App-manifest callback (`beginManifest` / `completeManifest`,
 * index.js:1107-1168).
 *
 * The manifest flow turns a one-time `code` plus a locally generated `state`
 * into an App id and a private key. Two rules are security-relevant and neither
 * was testable before: the state is single-use (a replayed callback must not
 * cost a second remote call or a second key write), and the private key is
 * written exactly once.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createGithub } from '../../index.js'
import { fakeCtx, testConfig, useTempAuditHome } from '../support/fake-ctx.mjs'
import { fakeTransport } from '../support/fake-transport.mjs'

useTempAuditHome()

// Assembled at runtime on purpose: a literal "-----BEGIN … PRIVATE KEY-----" in a
// test file trips preflight's secret scan on this repository — it did, and blocked
// a publish. The manifest flow only needs a PEM-shaped string, not a real key.
const PEM_MARKER = 'RSA PRIVATE KEY-----'
const PEM = `${['-----BEGIN', PEM_MARKER].join(' ')}\nMOCK-KEY-BODY\n${['-----END', PEM_MARKER].join(' ')}`
const CONVERSION = { method: 'POST', match: /^\/app-manifests\/[^/]+\/conversions$/, times: 1 }
const CONVERTED = {
  body: {
    id: 987654,
    slug: 'dsh-console-abc',
    name: 'dsh-console',
    html_url: 'https://github.com/apps/dsh-console-abc',
    pem: PEM,
    client_id: 'Iv1.manifest',
    client_secret: 'manifest-secret',
    owner: { login: 'me' },
  },
}

function handler(script, credentials = {}) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials })
  const gh = createGithub(host.ctx, testConfig(), fake)
  return { fake, host, gh }
}

test('manifest callback converts the code once and writes the key once', async () => {
  const { fake, host, gh } = handler([{ ...CONVERSION, reply: CONVERTED }], {
    'github-console/install': { id: 42, account: 'me' },
  })

  const state = gh.beginManifest()
  const result = await gh.completeManifest('one-time-code', state)

  assert.deepEqual(fake.sequence(), ['POST /app-manifests/one-time-code/conversions'])
  assert.equal(result.appId, '987654')
  assert.equal(result.slug, 'dsh-console-abc')

  // The private key is the credential that matters: exactly one write, with the
  // values GitHub returned.
  assert.equal(host.writeCount('github-console/app'), 1)
  const app = host.payload('github-console/app')
  assert.equal(app.appId, '987654')
  assert.equal(app.pem, PEM)
  assert.equal(app.clientId, 'Iv1.manifest')
  // A new App invalidates the old installation selection.
  assert.deepEqual(host.deletes, ['github-console/install'])
  assert.equal(host.payload('github-console/install'), undefined)
})

test('a replayed manifest callback costs no second call and no second key write', async () => {
  const { fake, host, gh } = handler([{ ...CONVERSION, reply: CONVERTED }])
  const state = gh.beginManifest()
  await gh.completeManifest('one-time-code', state)

  await assert.rejects(() => gh.completeManifest('one-time-code', state), /state 不匹配或已过期/)
  assert.equal(fake.calls.length, 1)
  assert.equal(host.writeCount('github-console/app'), 1)
  assert.deepEqual(fake.unscripted, [])
})

test('a manifest callback with an unknown state never reaches GitHub', async () => {
  const { fake, host, gh } = handler([])
  await assert.rejects(() => gh.completeManifest('code', 'not-a-state'), /state 不匹配或已过期/)
  assert.deepEqual(fake.calls, [])
  assert.equal(host.writeCount('github-console/app'), 0)
})

test('a refused conversion reports the HTTP status and stores nothing', async () => {
  const { fake, host, gh } = handler([
    { ...CONVERSION, times: 2, reply: { status: 400, body: { message: 'code is invalid' } } },
  ])
  const state = gh.beginManifest()

  await assert.rejects(() => gh.completeManifest('bad-code', state), /HTTP 400.*code is invalid/s)
  assert.equal(host.writeCount('github-console/app'), 0)
  assert.deepEqual(host.keys(), [])

  // The state is retired only after a successful exchange, so a retry is a real
  // retry: it reaches GitHub again rather than being refused locally.
  await assert.rejects(() => gh.completeManifest('bad-code', state), /HTTP 400/)
  assert.equal(fake.count('POST'), 2)
})
