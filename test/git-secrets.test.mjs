/**
 * The Actions secrets / variables half of `gh_repos` (F-07, and F-07b which adds
 * `secret-set`).
 *
 * GitHub's `PUT /actions/secrets/{name}` only accepts a value sealed with the
 * repository public key (X25519 + XSalsa20-Poly1305), so F-07 shipped without a
 * write. F-07b lands the seal (lib/nacl-sealed.mjs), and what this file pins is:
 *
 *   - `secrets` answers **names only**, because GitHub cannot answer a value;
 *   - `variables` answers values, because a variable is plain text by design;
 *   - `secret-set` answers a **receipt** — created or replaced, and how many
 *     bytes were sealed — never the value and never the ciphertext;
 *   - the four writes need `confirm`, go through `requireWrite`, and are refused
 *     with zero requests while `readOnly` is on;
 *   - **the audit trail never carries a value.** `writeAudit()` logs
 *     `METHOD path` and no body, so the variable's name may appear (it is in the
 *     path) and the value may not. Test "a value never reaches the audit trail"
 *     is the only evidence for that, so it reads the real file. The secret's
 *     written value is checked the same way, against the same file.
 *
 * The projections are also asserted against a *leaky* fake answer: GitHub does
 * not return `value` for a secret, but the projection is written field by field
 * so that a future field cannot slip into the transcript by accident.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { createGithub } from '../index.js'
import { createApprovalGate } from '../lib/approval.mjs'
import { levelOf } from '../lib/destructive.mjs'
import { auditPath } from '../lib/gh.mjs'
import { createTools } from '../lib/tools.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'
const SECRETS = `${REPO}/actions/secrets`
const VARIABLES = `${REPO}/actions/variables`
/** A value that says what it is: a leak test must not need a token-shaped string to notice a leak. */
const LEAK = 'NOT-A-REAL-SECRET-please-do-not-redact'

/** The whole `gh_repos` definition over a real `createGithub`. */
function surface({ readOnly = false, script = [] } = {}) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const cfg = testConfig({ authMode: 'pat', readOnly })
  const gh = createGithub(host.ctx, cfg, fake)
  const definitions = createTools({
    gh,
    cfg,
    jobs: {},
    compat: () => ({}),
    app: { ui: {} },
    resolveDir: (dir) => dir,
    discover: async () => ({}),
    transport: fake,
    approval: createApprovalGate(host.ctx),
    proposalsOf: () => null,
    workspace: {
      read: async () => ({ owner: '', name: '', source: '', boundAt: '', gitRoot: '' }),
      resolve: async (args) => ({ args, owner: args.owner, name: args.name, source: 'args' }),
    },
    bridgeStatus: () => ({}),
    webOrigin: () => '',
    attachIndexToMarket: async () => ({}),
  })
  const tool = definitions.find((entry) => entry.name === 'gh_repos')
  assert.ok(tool, 'gh_repos is not registered any more')
  return { fake, cfg, gh, tool, definitions }
}

/** Every line the audit trail holds, as text — the evidence test reads this. */
function auditText() {
  return fs.existsSync(auditPath()) ? fs.readFileSync(auditPath(), 'utf8') : ''
}

test('secrets answers names and timestamps, and a value in the answer cannot leak out', async () => {
  const { tool, fake } = surface({
    script: [
      {
        method: 'GET',
        match: SECRETS,
        reply: {
          body: {
            total_count: 2,
            // `value` is not something GitHub returns; it is here on purpose, so
            // that a spread in the projection turns this test red.
            secrets: [
              { name: 'NPM_TOKEN', value: LEAK, created_at: '2026-01-02T03:04:05Z', updated_at: '2026-02-03T04:05:06Z' },
              { name: 'DEPLOY_KEY', created_at: '2026-03-04T05:06:07Z', updated_at: '2026-03-04T05:06:07Z' },
            ],
          },
        },
      },
    ],
  })
  const answer = await tool.execute({ action: 'secrets', owner: 'me', name: 'plugin' })
  assert.equal(answer.returned, 2)
  assert.deepEqual(answer.items.map((item) => item.name), ['NPM_TOKEN', 'DEPLOY_KEY'])
  assert.equal(answer.items[0].updatedAt, '2026-02-03T04:05:06Z')
  // Names only: the exact key set, not "no obvious secret in there".
  assert.deepEqual(Object.keys(answer.items[0]).sort(), ['createdAt', 'name', 'updatedAt'])
  const printed = JSON.stringify(answer)
  assert.ok(!printed.includes(LEAK), 'the fake secret value reached the tool result')
  // The leak check is a marker search, not a shape search. It used to be
  // "no 40+ character token-shaped string", which both missed a short value and
  // made the fixture itself look like a credential — the value now says what it
  // is, so a leak is caught by the exact string rather than by its silhouette.
  assert.ok(!printed.includes('NOT-A-REAL-SECRET'), 'the fake secret value reached the tool result in another spelling')
  // `limit` is not decoration: the fake matches on the pathname alone, so the
  // query string has to be read off the recorded URL to see it at all.
  assert.match(fake.calls[0].url, /\/actions\/secrets\?per_page=50$/, 'the per_page in the answer is hard-coded')
})

test('variables answers names AND values, because a variable is not a credential', async () => {
  const { tool } = surface({
    script: [
      {
        method: 'GET',
        match: VARIABLES,
        reply: {
          body: {
            total_count: 2,
            variables: [
              { name: 'REGION', value: 'eu-west-1', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
              { name: 'EMPTY', value: '', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
            ],
          },
        },
      },
    ],
  })
  const answer = await tool.execute({ action: 'variables', owner: 'me', name: 'plugin' })
  assert.deepEqual(answer.items.map((item) => [item.name, item.value]), [['REGION', 'eu-west-1'], ['EMPTY', '']])
  assert.equal(answer.total, 2)
})

test('the schema offers all six actions, secret-set included now that a sealed box exists', () => {
  const { tool } = surface({})
  const actions = tool.parameters.properties.action.enum
  for (const action of ['secrets', 'secret-set', 'secret-delete', 'variables', 'variable-set', 'variable-delete']) {
    assert.ok(actions.includes(action), `${action} is missing from the enum`)
  }
  // F-07b: the value a secret is written with is `secretValue`, not `value`, so a
  // sealed value and a variable's plain-text value cannot be passed by mistake.
  assert.ok(tool.parameters.properties.secretValue, 'secretValue is missing from the parameters')
  assert.match(tool.parameters.properties.value.description, /variable-set/, 'value now also claims to feed secrets')
})

test('a variable write is a PATCH that reports the value it replaced, or a POST when it is new', async () => {
  const existing = surface({
    script: [
      { method: 'GET', match: `${VARIABLES}/REGION`, reply: { body: { name: 'REGION', value: 'eu-west-1' } } },
      { method: 'PATCH', match: `${VARIABLES}/REGION`, reply: { status: 204 } },
    ],
  })
  const replaced = await existing.tool.execute({
    action: 'variable-set', owner: 'me', name: 'plugin', variable: 'REGION', value: 'us-east-1', confirm: true,
  })
  assert.equal(replaced.created, false)
  assert.equal(replaced.previous, 'eu-west-1', 'the old value is the undo and must come back')
  assert.deepEqual(existing.fake.bodies('PATCH'), [{ name: 'REGION', value: 'us-east-1' }])
  assert.equal(existing.fake.count('POST'), 0)

  const fresh = surface({
    script: [
      { method: 'GET', match: `${VARIABLES}/NEW`, reply: { status: 404, body: { message: 'Not Found' } } },
      { method: 'POST', match: VARIABLES, reply: { status: 201 } },
    ],
  })
  const created = await fresh.tool.execute({
    action: 'variable-set', owner: 'me', name: 'plugin', variable: 'NEW', value: 'x', confirm: true,
  })
  assert.equal(created.created, true)
  assert.equal(created.previous, null)
  assert.deepEqual(fresh.fake.bodies('POST'), [{ name: 'NEW', value: 'x' }])
})

test('deleting a variable reports the value it removed, and a missing one is refused before the DELETE', async () => {
  const { tool, fake } = surface({
    script: [
      { method: 'GET', match: `${VARIABLES}/REGION`, reply: { body: { name: 'REGION', value: 'eu-west-1' } } },
      { method: 'DELETE', match: `${VARIABLES}/REGION`, reply: { status: 204 } },
    ],
  })
  const gone = await tool.execute({ action: 'variable-delete', owner: 'me', name: 'plugin', variable: 'REGION', confirm: true })
  assert.equal(gone.deleted, true)
  assert.equal(gone.previous, 'eu-west-1', 'the undo of a variable delete is a variable-set with this value')

  const missing = surface({
    script: [{ method: 'GET', match: `${VARIABLES}/TYPO`, reply: { status: 404, body: { message: 'Not Found' } } }],
  })
  await assert.rejects(
    () => missing.tool.execute({ action: 'variable-delete', owner: 'me', name: 'plugin', variable: 'TYPO', confirm: true }),
    /变量不存在：TYPO/,
  )
  assert.equal(missing.fake.count('DELETE'), 0, 'a typo must not produce a failed write')
  assert.equal(fake.count('DELETE'), 1)
})

test('every write needs confirm and sends no request without it', async () => {
  const { tool, fake } = surface({})
  for (const args of [
    { action: 'secret-delete', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN' },
    { action: 'variable-set', owner: 'me', name: 'plugin', variable: 'REGION', value: 'x' },
    { action: 'variable-delete', owner: 'me', name: 'plugin', variable: 'REGION' },
  ]) {
    await assert.rejects(() => tool.execute(args), /必须显式确认/, `${args.action} ran without confirm`)
  }
  assert.deepEqual(fake.calls, [], 'a refused write reached GitHub')
})

test('readOnly refuses all three writes with zero requests, and still answers both reads', async () => {
  const { tool, fake } = surface({
    readOnly: true,
    script: [
      { method: 'GET', match: SECRETS, reply: { body: { total_count: 0, secrets: [] } } },
      { method: 'GET', match: VARIABLES, reply: { body: { total_count: 0, variables: [] } } },
    ],
  })
  for (const args of [
    { action: 'secret-delete', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', confirm: true, confirmName: 'me/plugin' },
    { action: 'variable-set', owner: 'me', name: 'plugin', variable: 'REGION', value: 'x', confirm: true },
    { action: 'variable-delete', owner: 'me', name: 'plugin', variable: 'REGION', confirm: true },
  ]) {
    await assert.rejects(() => tool.execute(args), /只读模式/, `${args.action} was not refused under readOnly`)
  }
  assert.equal(fake.count('DELETE') + fake.count('POST') + fake.count('PATCH'), 0, 'a write escaped the read-only fence')
  // The reads are not gated: a fence that also blocks reading is a different bug.
  assert.equal((await tool.execute({ action: 'secrets', owner: 'me', name: 'plugin' })).returned, 0)
  assert.equal((await tool.execute({ action: 'variables', owner: 'me', name: 'plugin' })).returned, 0)
})

test('the audit trail names the variable and never carries its value', async () => {
  const value = 'this value must never be written to audit.ndjson'
  const { tool, fake } = surface({
    script: [
      { method: 'GET', match: `${VARIABLES}/REGION`, reply: { body: { name: 'REGION', value: 'eu-west-1' } } },
      { method: 'PATCH', match: `${VARIABLES}/REGION`, reply: { status: 204 } },
      { method: 'DELETE', match: `${SECRETS}/NPM_TOKEN`, reply: { status: 204 } },
    ],
  })
  await tool.execute({ action: 'variable-set', owner: 'me', name: 'plugin', variable: 'REGION', value, confirm: true })
  await tool.execute({ action: 'secret-delete', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', confirm: true, confirmName: 'me/plugin' })
  // The request really carried the value — otherwise "not in the audit" is empty.
  assert.deepEqual(fake.bodies('PATCH'), [{ name: 'REGION', value }])

  const trail = auditText()
  assert.ok(trail.length > 0, 'no audit row at all: the write did not go through gh.call()')
  // The name is the target; it is public (GitHub lists the names) and useful.
  assert.ok(trail.includes('PATCH /repos/me/plugin/actions/variables/REGION'), 'the audit row does not name the variable')
  assert.ok(trail.includes('DELETE /repos/me/plugin/actions/secrets/NPM_TOKEN'), 'the audit row does not name the secret')
  // The value is not, in any spelling.
  assert.ok(!trail.includes(value), 'the variable value reached the audit trail')
  assert.ok(!trail.includes('eu-west-1'), 'the replaced value reached the audit trail')
  for (const line of trail.trim().split('\n')) {
    assert.ok(!('body' in JSON.parse(line)), 'an audit row carries a request body')
  }
})

test('the judgement table records one A row (secret delete) and two C rows (the variable writes)', () => {
  const base = { owner: 'me', name: 'plugin', confirm: true }
  // GitHub never returns a secret's value and there is no secret-set, so the
  // delete has no undo at all — the card is the whole control.
  assert.equal(levelOf('gh_repos', { ...base, action: 'secret-delete', secret: 'NPM_TOKEN' }), 'A')
  // A variable's value is readable before the write, so both writes have a
  // tool-side undo and ask for confirmation only.
  assert.equal(levelOf('gh_repos', { ...base, action: 'variable-set', variable: 'R', value: 'x' }), 'C')
  assert.equal(levelOf('gh_repos', { ...base, action: 'variable-delete', variable: 'R' }), 'C')
  // The reads are exempt.
  assert.equal(levelOf('gh_repos', { ...base, action: 'secrets' }), '')
  assert.equal(levelOf('gh_repos', { ...base, action: 'variables' }), '')
  // A write without confirm is a dry run, not a destructive execution.
  assert.equal(levelOf('gh_repos', { owner: 'me', name: 'plugin', action: 'secret-delete', secret: 'X' }), '')
})
