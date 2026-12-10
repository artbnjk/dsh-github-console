/**
 * `call()`'s GraphQL mode (docs/decisions/0006 §2.2/§2.4, 0002 §8.3).
 *
 * Every request in this bundle leaves through one exit, and that exit judged
 * writes by the HTTP method alone: `isWrite = method !== 'GET' && method !== 'HEAD'`.
 * `/graphql` breaks that in both directions, and both failures are silent:
 *
 *   1. **A GraphQL read is a POST.** Under `readOnly: true` the read was refused
 *      with READ_ONLY, every read wrote an audit row, and every read demanded a
 *      write capability. `kind: 'query'` is the caller's explicit "this is a read"
 *      — never guessed from the query text, because GraphQL lets `query` be omitted.
 *   2. **`/graphql` names no repository.** `repoScope('/graphql')` is `{}`, so the
 *      installation token fell back to the pinned one: with two installations that
 *      is the wrong token, not a missing permission. `scope` is therefore required
 *      and a GraphQL call without it is refused rather than guessed.
 *
 * The third thing pinned here is the audit row's spelling: `call()` prefixes the
 * method, so a label that already says `POST` used to read back as
 * `POST POST graphql …`. The row has to name the operation exactly once.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createGithub } from '../index.js'
import { readAudit } from '../lib/gh.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const SCOPE = { owner: 'me', repo: 'plugin' }

function github(script, config = {}) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat', ...config }), fake)
  return { fake, gh }
}

const answer = (data) => ({ body: { data } })

test('a GraphQL query is a read: readOnly does not refuse it and it writes no audit row', async () => {
  const { fake, gh } = github([{ method: 'POST', match: '/graphql', reply: answer({ viewer: { login: 'me' } }) }], {
    readOnly: true,
  })
  const data = await gh.call('/graphql', {
    method: 'POST',
    body: { query: 'query { viewer { login } }' },
    kind: 'query',
    scope: SCOPE,
    label: 'graphql QueryOne',
  })
  // `call()` answers the GraphQL envelope unchanged; a module unwraps `.data`.
  assert.equal(data.data.viewer.login, 'me')
  assert.equal(fake.count('POST', '/graphql'), 1)
  // A read must not be logged as a write — that is what made the audit file grow
  // by one row per page load.
  assert.deepEqual(await readAudit({ action: 'QueryOne', limit: 10 }), [])
  assert.deepEqual(fake.unscripted, [])
})

test('a GraphQL mutation is a write: readOnly refuses it and the refusal is audited', async () => {
  const { fake, gh } = github([{ method: 'POST', match: '/graphql', reply: answer({}) }], { readOnly: true })
  await assert.rejects(
    () =>
      gh.call('/graphql', {
        method: 'POST',
        body: { query: 'mutation { closeDiscussion(input: { discussionId: "D_1" }) { discussion { id } } }' },
        kind: 'mutation',
        scope: SCOPE,
        label: 'graphql MutationOne',
      }),
    (error) => error.code === 'READ_ONLY',
  )
  // Refused before the network: no request, one refused row.
  assert.equal(fake.count('POST', '/graphql'), 0)
  const rows = await readAudit({ action: 'MutationOne', limit: 10 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, false)
  assert.equal(rows[0].detail, 'readOnly')
})

test('the audit row names the operation, and the method appears exactly once', async () => {
  const { fake, gh } = github([{ method: 'POST', match: '/graphql', reply: answer({ closeDiscussion: { discussion: { id: 'D_1' } } }) }])
  await gh.call('/graphql', {
    method: 'POST',
    body: { query: 'mutation { closeDiscussion(input: { discussionId: "D_1" }) { discussion { id } } }' },
    kind: 'mutation',
    scope: SCOPE,
    label: 'graphql MutationTwo',
    capability: 'repoWrite',
  })
  const rows = await readAudit({ action: 'graphql MutationTwo', limit: 10 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, true)
  // `POST graphql MutationTwo`, not `POST POST graphql MutationTwo`: the caller
  // names the operation and `call()` owns the method.
  assert.equal(rows[0].action, 'POST graphql MutationTwo')
  assert.equal(fake.count('POST', '/graphql'), 1)
})

test('a GraphQL call without scope is refused before anything is sent', async () => {
  const { fake, gh } = github([{ method: 'POST', match: '/graphql', reply: answer({}) }])
  await assert.rejects(
    () =>
      gh.call('/graphql', {
        method: 'POST',
        body: { query: 'query { viewer { login } }' },
        kind: 'query',
        label: 'graphql MutationThree',
      }),
    (error) => error.code === 'INVALID' && /scope/.test(error.message),
  )
  await assert.rejects(
    () =>
      gh.call('/graphql', {
        method: 'POST',
        body: { query: 'mutation { x }' },
        kind: 'mutation',
        scope: { owner: 'me', repo: ' ' },
        label: 'graphql MutationThree',
      }),
    (error) => error.code === 'INVALID' && /scope/.test(error.message),
  )
  assert.equal(fake.count('POST', '/graphql'), 0)
  assert.deepEqual(await readAudit({ action: 'MutationThree', limit: 10 }), [])
})

test('kind is validated instead of guessed', async () => {
  const { fake, gh } = github([{ method: 'POST', match: '/graphql', reply: answer({}) }])
  await assert.rejects(
    () =>
      gh.call('/graphql', {
        method: 'POST',
        body: { query: '{ viewer { login } }' },
        // `{ viewer { login } }` is a legal query with no keyword to look for, which
        // is exactly why the caller declares the kind and the exit refuses a typo.
        kind: 'Query',
        scope: SCOPE,
      }),
    (error) => error.code === 'INVALID' && /kind/.test(error.message),
  )
  assert.equal(fake.count('POST', '/graphql'), 0)
})

test('a 200 carrying errors[] is a refusal, not a success', async () => {
  const { fake, gh } = github([
    {
      method: 'POST',
      match: '/graphql',
      reply: { body: { data: null, errors: [{ message: 'Could not resolve to a node with the global id of D_1' }] } },
    },
  ])
  await assert.rejects(
    () =>
      gh.call('/graphql', {
        method: 'POST',
        body: { query: 'mutation { closeDiscussion(input: { discussionId: "D_1" }) { discussion { id } } }' },
        kind: 'mutation',
        scope: SCOPE,
        label: 'graphql MutationFour',
        capability: 'repoWrite',
      }),
    (error) => error.code === 'INVALID' && /Could not resolve/.test(error.message),
  )
  const rows = await readAudit({ action: 'MutationFour', limit: 10 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, false, 'a mutation GitHub refused must never be logged as a success')
  assert.equal(rows[0].detail, 'graphql errors')
  assert.equal(fake.count('POST', '/graphql'), 1)
})
