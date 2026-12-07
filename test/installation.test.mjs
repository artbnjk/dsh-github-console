/**
 * D-07 · which installation serves which repository.
 *
 * The old code had one `installationTokenCache` slot and one selected
 * installation, so a session that touched a personal repository and an
 * organisation repository re-selected by hand, and a second token evicted the
 * first. The four documented ways to land on an installation are pinned here:
 *
 *   1. `GET /repos/{owner}/{repo}/installation` answers 200 → that is the answer,
 *      and `owner → id` is remembered in the install credential;
 *   2. it answers 404/403 → match `account.login` in the installation list,
 *      ignoring case;
 *   3. still nothing → a saved hard pin (`pinned: true`) wins;
 *   4. nothing at all → `AUTH_INSTALLATION_UNMATCHED`, listing the candidates.
 *
 * The App JWT is signed for real here (a generated RSA key), because both lookups
 * above refuse an installation token: that is a property of the calls, not a
 * detail a stub would catch.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'
import { createGithub } from '../index.js'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

// One key per test run: RSA keygen costs ~100 ms, signing is what appJwt() does.
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' })

const INSTALL = 'github-console/install'
const LIST = '/app/installations'

function expiresSoon(minutes = 60) {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString()
}

function handler(script, credentials = {}) {
  const fake = fakeTransport(script)
  const host = fakeCtx({
    credentials: { 'github-console/app': { appId: '12345', pem: PEM }, ...credentials },
  })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'app' }), fake)
  return { fake, host, gh }
}

/** The installation as GitHub returns it inside `GET /app/installations`. */
const installationBody = (id, login, extra = {}) => ({
  id,
  account: { login, type: extra.accountType || 'Organization' },
  repository_selection: extra.repositorySelection || 'selected',
  permissions: extra.permissions || { contents: 'write' },
})

/** The same object as the body of `GET /repos/{owner}/{repo}/installation`. */
const installationReply = (id, login, extra = {}) => ({ body: installationBody(id, login, extra) })

test('a repository-scoped lookup wins and remembers owner → installation', async () => {
  const { fake, host, gh } = handler([
    { method: 'GET', match: '/repos/acme/widgets/installation', reply: installationReply(11, 'acme') },
    { method: 'GET', match: LIST, reply: { body: [installationBody(11, 'acme')] } },
  ])

  const installation = await gh.resolveInstallation('acme', 'widgets')

  assert.equal(installation.id, 11)
  assert.equal(installation.account, 'acme')
  // "auto" is the source the panel shows as auto(repo).
  assert.equal(installation.source, 'auto')
  assert.deepEqual(await gh.installations().then((list) => list[0].resolvedFor), 'acme/widgets')
  assert.deepEqual(fake.sequence(), ['GET /repos/acme/widgets/installation', `GET ${LIST}`])

  const record = host.payload(INSTALL)
  assert.deepEqual(record.byOwner, { acme: 11 })
  assert.equal(record.id, 11)
  // An automatic match must never become a hard pin.
  assert.equal(record.pinned, false)
  assert.deepEqual(gh.installationMatch(), {
    owner: 'acme',
    repo: 'widgets',
    id: 11,
    account: 'acme',
    source: 'auto',
    at: gh.installationMatch().at,
  })
})

test('without a repository answer the owner is matched against account.login, ignoring case', async () => {
  const { fake, gh } = handler([
    { method: 'GET', match: '/repos/acme/widgets/installation', reply: { status: 404, body: { message: 'Not Found' } } },
    { method: 'GET', match: LIST, reply: { body: [installationBody(31, 'AcMe', { accountType: 'User', repositorySelection: 'all' })] } },
  ])

  const installation = await gh.resolveInstallation('acme', 'widgets')

  assert.equal(installation.id, 31)
  assert.equal(installation.account, 'AcMe')
  assert.equal(installation.source, 'auto')
  assert.deepEqual(fake.sequence(), ['GET /repos/acme/widgets/installation', `GET ${LIST}`])
})

test('a saved hard pin is used when no installation matches the owner', async () => {
  // A record that only carries an `id` predates D-07 and meant "this one".
  const { gh, host } = handler(
    [
      { method: 'GET', match: '/repos/acme/widgets/installation', reply: { status: 404, body: { message: 'Not Found' } } },
      {
        method: 'GET',
        match: LIST,
        reply: { body: [installationBody(41, 'someone-else'), installationBody(42, 'mine')] },
      },
    ],
    { [INSTALL]: { id: 42, account: 'mine' } },
  )

  const installation = await gh.resolveInstallation('acme', 'widgets')

  assert.equal(installation.id, 42)
  assert.equal(installation.source, 'pinned')
  // Reading the legacy record did not rewrite it into a different shape...
  assert.equal(host.writeCount(INSTALL), 0)
})

test('two installations and no match list every candidate in the error', async () => {
  const { gh } = handler([
    { method: 'GET', match: '/repos/gamma/tools/installation', reply: { status: 404, body: { message: 'Not Found' } } },
    {
      method: 'GET',
      match: LIST,
      reply: { body: [installationBody(51, 'alpha'), installationBody(52, 'beta', { repositorySelection: 'all' })] },
    },
  ])

  await assert.rejects(
    () => gh.resolveInstallation('gamma', 'tools'),
    (error) => {
      assert.equal(error.code, 'AUTH_INSTALLATION_UNMATCHED')
      assert.match(error.message, /gamma/)
      assert.deepEqual(
        error.detail.candidates.map((item) => [item.id, item.account, item.accountType, item.repositorySelection]),
        [
          [51, 'alpha', 'Organization', 'selected'],
          [52, 'beta', 'Organization', 'all'],
        ],
      )
      return true
    },
  )
})

test('an installation token is cached per installation id, not per session', async () => {
  const { fake, gh } = handler([
    { method: 'GET', match: '/repos/acme/widgets/installation', reply: installationReply(11, 'acme') },
    { method: 'GET', match: '/repos/beta/tools/installation', reply: installationReply(22, 'beta') },
    { method: 'POST', match: '/app/installations/11/access_tokens', reply: { body: { token: 'tok-11', expires_at: expiresSoon() } } },
    { method: 'POST', match: '/app/installations/22/access_tokens', reply: { body: { token: 'tok-22', expires_at: expiresSoon() } } },
  ])

  const first = await gh.installToken({ owner: 'acme', repo: 'widgets' })
  const second = await gh.installToken({ owner: 'beta', repo: 'tools' })
  // Asking again for either owner must reuse its own token: the second owner must
  // not evict the first one, which is exactly what a single slot used to do.
  const againAcme = await gh.installToken({ owner: 'acme', repo: 'widgets' })
  const againBeta = await gh.installToken({ owner: 'beta', repo: 'tools' })

  assert.equal(first, 'tok-11')
  assert.equal(second, 'tok-22')
  assert.equal(againAcme, 'tok-11')
  assert.equal(againBeta, 'tok-22')
  assert.equal(fake.count('POST', '/app/installations/11/access_tokens'), 1)
  assert.equal(fake.count('POST', '/app/installations/22/access_tokens'), 1)
  assert.equal(fake.count('GET', '/repos/acme/widgets/installation'), 1, 'the resolution is cached')
  assert.equal(gh.installationTokenInfo(22).valid, true)
})

test('a pin written by an explicit selection stays a pin and keeps the learned owners', async () => {
  const { fake, gh, host } = handler(
    [
      { method: 'GET', match: LIST, reply: { body: [installationBody(41, 'someone-else'), installationBody(42, 'mine')] } },
    ],
    // Learned earlier by an automatic match, and pinned by hand afterwards.
    { [INSTALL]: { id: 41, pinned: false, byOwner: { acme: 41 } } },
  )

  const selected = await gh.selectInstallation('42')
  assert.equal(selected.id, 42)

  const record = host.payload(INSTALL)
  assert.equal(record.pinned, true)
  assert.equal(record.id, 42)
  assert.deepEqual(record.byOwner, { acme: 41 })
  assert.deepEqual(gh.installationMatch().source, 'pinned')
  assert.equal(fake.unscripted.length, 0)
})
