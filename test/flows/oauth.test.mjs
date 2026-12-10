/**
 * D-02 · flow 1: the App user-authorization exchange (`beginOAuth` /
 * `completeOAuth`, index.js:1249-1338).
 *
 * Three things this pins down, all of which used to be reachable only by
 * clicking through the panel with a real GitHub App:
 *   - the code is exchanged exactly once, with the App's client id/secret and
 *     the redirect URI the callback expects;
 *   - the token lands in the credentials record and the next `resolveAuth()`
 *     answers from the store or the 30s cache instead of asking GitHub again;
 *   - a refused exchange writes nothing, and the pending state survives so the
 *     same callback can be retried (the code retires the state only after the
 *     exchange succeeded).
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'
import { createGithub } from '../../index.js'
import { fakeCtx, testConfig, useTempAuditHome } from '../support/fake-ctx.mjs'
import { fakeTransport } from '../support/fake-transport.mjs'

useTempAuditHome()

// A real RSA key: `appJwt()` signs with crypto.createSign, so a placeholder
// string would make every `auth: 'app'` request throw before it reaches the
// transport and quietly turn `beginOAuth` into its "not registered" branch.
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' })

const ORIGIN = 'http://127.0.0.1:62086'
const CALLBACK = `${ORIGIN}/github-console/oauth/callback`

const APP = {
  appId: '1234',
  pem: PEM,
  clientId: 'Iv1.client',
  clientSecret: 'client-secret-value',
  slug: 'dsh-console',
  name: 'dsh-console',
  owner: 'me',
}

function handler(script, config = {}) {
  const fake = fakeTransport(script)
  const credentials = fakeCtx({ credentials: { 'github-console/app': APP } })
  const gh = createGithub(credentials.ctx, testConfig({ authMode: 'oauth-callback', ...config }), fake)
  return { fake, credentials, gh }
}

test('oauth exchange makes one POST, stores the token, and the next read asks nobody', async () => {
  const { fake, credentials, gh } = handler([
    // beginOAuth() registers the App's callback URL first.
    { method: 'GET', match: '/app', reply: { body: { callback_urls: [] } } },
    { method: 'PATCH', match: '/app', reply: { body: {} } },
    {
      method: 'POST',
      match: '/login/oauth/access_token',
      reply: { body: { access_token: 'gho_once', scope: 'repo,read:user', expires_in: 28800 } },
    },
  ])

  const begun = await gh.beginOAuth(ORIGIN)
  assert.equal(new URL(begun.url).searchParams.get('client_id'), 'Iv1.client')
  assert.equal(new URL(begun.url).searchParams.get('redirect_uri'), CALLBACK)
  assert.match(begun.state, /^[0-9a-f]{32}$/)
  assert.equal(begun.callbackRegistered, true)

  await gh.completeOAuth('the-one-time-code', begun.state, ORIGIN)

  // Exactly one POST, and it carries what GitHub's token endpoint requires.
  assert.equal(fake.count('POST'), 1)
  const [sent] = fake.bodies('POST', '/login/oauth/access_token')
  assert.equal(sent.client_id, 'Iv1.client')
  assert.equal(sent.client_secret, 'client-secret-value')
  assert.equal(sent.code, 'the-one-time-code')
  assert.equal(sent.redirect_uri, CALLBACK)

  assert.equal(credentials.writeCount('github-console/oauth-callback'), 1)
  assert.equal(credentials.payload('github-console/oauth-callback').accessToken, 'gho_once')
  assert.equal(credentials.payload('github-console/oauth-callback').scope, 'repo,read:user')

  // The second read reuses the cache: no request at all, not even a cheap one.
  const before = fake.calls.length
  const first = await gh.resolveAuth()
  const second = await gh.resolveAuth()
  assert.equal(first.kind, 'oauth-callback')
  assert.equal(first.token, 'gho_once')
  assert.equal(second.token, 'gho_once')
  assert.deepEqual(fake.calls.slice(before), [])
  assert.deepEqual(fake.unscripted, [])
})

test('a stored oauth token is used without calling the token endpoint', async () => {
  const fake = fakeTransport([])
  const credentials = fakeCtx({
    credentials: { 'github-console/oauth-callback': { accessToken: 'gho_cached', expiresAt: Date.now() + 3600 * 1000 } },
  })
  const gh = createGithub(credentials.ctx, testConfig({ authMode: 'oauth-callback' }), fake)

  const auth = await gh.resolveAuth()
  assert.equal(auth.kind, 'oauth-callback')
  assert.equal(auth.token, 'gho_cached')
  // No token endpoint call, no /user sweep: the record is the answer.
  assert.deepEqual(fake.calls, [])
})

test('a refused exchange stores nothing and leaves the state retryable', async () => {
  const { fake, credentials, gh } = handler([
    { method: 'GET', match: '/app', reply: { body: { callback_urls: [CALLBACK] } } },
    {
      method: 'POST',
      match: '/login/oauth/access_token',
      times: 1,
      reply: { body: { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' } },
    },
    {
      method: 'POST',
      match: '/login/oauth/access_token',
      times: 1,
      reply: { body: { access_token: 'gho_after_retry', expires_in: 28800 } },
    },
  ])

  const begun = await gh.beginOAuth(ORIGIN)
  assert.equal(begun.callbackRegistered, true) // already registered: no PATCH

  await assert.rejects(() => gh.completeOAuth('expired-code', begun.state, ORIGIN), /code passed is incorrect/)
  assert.equal(credentials.payload('github-console/oauth-callback'), undefined)
  assert.equal(credentials.writeCount('github-console/oauth-callback'), 0)

  // The same state still works: the callback is the only way back after a
  // mistyped/expired code, and retiring the state on failure would force the
  // user to start the whole registration again.
  await gh.completeOAuth('fresh-code', begun.state, ORIGIN)
  assert.equal(credentials.payload('github-console/oauth-callback').accessToken, 'gho_after_retry')
  assert.equal(fake.count('POST', '/login/oauth/access_token'), 2)
})

test('an unknown oauth state is refused before any request is made', async () => {
  const { fake, gh } = handler([])
  await assert.rejects(() => gh.completeOAuth('code', 'deadbeef', ORIGIN), /state 不匹配或已过期/)
  assert.deepEqual(fake.calls, [])
  assert.deepEqual(fake.unscripted, [])
})
