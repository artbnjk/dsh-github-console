/**
 * `secret-set` (F-07b) — the write that needed a sealed box, end to end.
 *
 * The evidence this file carries, and why each piece is here:
 *
 *   - **what goes on the wire is a real sealed box of exactly the value.** The
 *     fake transport records the PUT body; the test opens `encrypted_value` with
 *     the private half of the key pair it published as the repository key and
 *     compares it to the value. That checks the whole chain — base64, the seal,
 *     the body keys — instead of trusting that some ciphertext was sent.
 *   - **the plaintext reaches neither the answer, the audit file nor an error.**
 *     The audit rows come from `gh.call()` and the value is only ever in a
 *     request body, so this reads the real `audit.ndjson`.
 *   - **an existing name is refused, not overwritten.** The tool body asks GitHub
 *     whether the name is there (the gate cannot, docs/decisions/0003 §1.2), and
 *     the refusal has to say what an overwrite costs.
 *   - **readOnly and a missing `confirm` send nothing at all.**
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { generateKeyPairSync } from 'node:crypto'
import { createGithub } from '../index.js'
import { createApprovalGate } from '../lib/approval.mjs'
import { asksForEntries, levelOf } from '../lib/destructive.mjs'
import { auditPath } from '../lib/gh.mjs'
import { open, rawPublicKey } from '../lib/nacl-sealed.mjs'
import { createTools } from '../lib/tools.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'
const SECRETS = `${REPO}/actions/secrets`
const PUBLIC_KEY = `${SECRETS}/public-key`
/** The value written in most tests. It says what it is, so a leak is grep-able. */
const VALUE = 'value-that-must-never-be-echoed-2f7c'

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

/** The audit trail as text — the evidence test reads the real file. */
const auditText = () => (fs.existsSync(auditPath()) ? fs.readFileSync(auditPath(), 'utf8') : '')

/** A repository key pair, published as the `public-key` answer. */
function repositoryKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return { privateKey, published: rawPublicKey(publicKey).toString('base64') }
}

/** What the sealed bytes say, decrypted with the key the fake published. */
const openValue = (privateKey, sealed) => {
  const opened = open(privateKey, sealed)
  return opened === null ? null : opened.toString('utf8')
}

const listing = (names) => ({ method: 'GET', match: SECRETS, reply: { body: { total_count: names.length, secrets: names.map((name) => ({ name })) } } })
const publicKey = (key) => ({ method: 'GET', match: PUBLIC_KEY, reply: { body: { key, key_id: 'key-2026' } } })
const put = { method: 'PUT', match: `${SECRETS}/NPM_TOKEN`, reply: { status: 204 } }

test('the value leaves as a sealed box that the repository private key opens', async () => {
  const keys = repositoryKeys()
  const { tool, fake } = surface({
    script: [
      listing([]),
      publicKey(keys.published),
      put,
    ],
  })
  const answer = await tool.execute({
    action: 'secret-set', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', secretValue: VALUE, confirm: true,
  })
  // The receipt: whether it created or replaced, and how many bytes — no value,
  // no ciphertext. (`resolved` is the workspace default the shared `scoped`
  // wrapper adds to every answer.)
  assert.deepEqual(Object.keys(answer).sort(), ['bytes', 'created', 'name', 'overwritten', 'owner', 'resolved', 'secret', 'written'])
  assert.equal(answer.created, true)
  assert.equal(answer.overwritten, false)
  assert.equal(answer.bytes, Buffer.byteLength(VALUE))
  const printed = JSON.stringify(answer)
  assert.ok(!printed.includes(VALUE), 'the value came back in the answer')
  assert.ok(!printed.includes('encrypted_value'), 'the ciphertext came back in the answer')

  const [body] = fake.bodies('PUT')
  assert.deepEqual(Object.keys(body).sort(), ['encrypted_value', 'key_id'], 'the PUT body is not exactly the two fields GitHub accepts')
  assert.equal(body.key_id, 'key-2026')
  const sealed = Buffer.from(body.encrypted_value, 'base64')
  // 32 ephemeral public key + 16 tag + the message: the sealed box, not a
  // digest and not the plaintext.
  assert.equal(sealed.length, 48 + Buffer.byteLength(VALUE))
  const opened = openValue(keys.privateKey, sealed)
  assert.equal(opened, VALUE, 'the bytes sent are not a sealed box of the value')
  // The sequence is the read-then-write the design describes: does the name
  // exist, what is the key, then the PUT.
  assert.deepEqual(fake.sequence(), [`GET ${SECRETS}`, `GET ${SECRETS}/public-key`, `PUT ${SECRETS}/NPM_TOKEN`])
})

test('an existing name is refused with zero writes, and the refusal says what an overwrite costs', async () => {
  const keys = repositoryKeys()
  const { tool, fake } = surface({ script: [listing(['NPM_TOKEN']), publicKey(keys.published), put] })
  await assert.rejects(
    () => tool.execute({ action: 'secret-set', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', secretValue: VALUE, confirm: true }),
    (error) => {
      assert.equal(error.code, 'SECRET_EXISTS')
      // The card is the only warning the caller sees, so the message has to name
      // the loss and the way through.
      assert.match(error.message, /永久丢失/, 'the refusal does not say the old value is lost for good')
      assert.match(error.message, /无法恢复/, 'the refusal does not say it cannot be undone')
      assert.match(error.message, /overwrite: true/, 'the refusal does not name the flag that allows it')
      assert.ok(!error.message.includes(VALUE), 'the refusal echoes the value')
      return true
    },
  )
  assert.equal(fake.count('PUT'), 0, 'a refused overwrite still wrote')
  assert.equal(fake.count('GET'), 1, 'the refusal read more than the list')
})

test('overwrite: true replaces the secret, and the receipt says it replaced rather than created', async () => {
  const keys = repositoryKeys()
  const { tool, fake } = surface({ script: [listing(['NPM_TOKEN']), publicKey(keys.published), put] })
  const answer = await tool.execute({
    action: 'secret-set', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', secretValue: VALUE, overwrite: true, confirm: true, confirmName: 'me/plugin',
  })
  assert.equal(answer.created, false)
  assert.equal(answer.overwritten, true)
  assert.equal(fake.count('PUT'), 1)
  assert.equal(openValue(keys.privateKey, Buffer.from(fake.bodies('PUT')[0].encrypted_value, 'base64')), VALUE)
})

test('a list that came back short counts as "it exists": refusing to warn is the wrong side to err on', async () => {
  const keys = repositoryKeys()
  const { tool, fake } = surface({
    script: [
      // total_count says 150, the page carries 2 — the name could be on page 2.
      { method: 'GET', match: SECRETS, reply: { body: { total_count: 150, secrets: [{ name: 'OTHER' }, { name: 'ANOTHER' }] } } },
      publicKey(keys.published),
      put,
    ],
  })
  await assert.rejects(
    () => tool.execute({ action: 'secret-set', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', secretValue: VALUE, confirm: true }),
    /SECRET_EXISTS|已存在/,
  )
  assert.equal(fake.count('PUT'), 0)
})

test('readOnly refuses with zero requests, and so does a write without confirm', async () => {
  const readOnly = surface({ readOnly: true, script: [listing([]), publicKey(repositoryKeys().published), put] })
  await assert.rejects(
    () => readOnly.tool.execute({ action: 'secret-set', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', secretValue: VALUE, confirm: true }),
    /只读模式/,
  )
  // `requireWrite` answers first, so the refusal costs no request at all — not
  // even the existence read.
  assert.deepEqual(readOnly.fake.calls, [], 'readOnly refused the write after a request it did not need')

  const noConfirm = surface({ script: [listing([]), publicKey(repositoryKeys().published), put] })
  await assert.rejects(
    () => noConfirm.tool.execute({ action: 'secret-set', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', secretValue: VALUE }),
    /必须显式确认/,
  )
  assert.deepEqual(noConfirm.fake.calls, [], 'a write refused for a missing confirm still reached GitHub')
})

test('a missing secretValue is refused before any request, and names the parameter', async () => {
  for (const args of [
    { action: 'secret-set', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', confirm: true },
    { action: 'secret-set', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', value: VALUE, confirm: true },
  ]) {
    const { tool, fake } = surface({ script: [listing([])] })
    await assert.rejects(() => tool.execute(args), /secretValue/)
    assert.deepEqual(fake.calls, [], `${args.action} reached GitHub without a secretValue`)
  }
})

test('a repository public key that is not 32 bytes is refused, and the value is not in that error', async () => {
  const { tool, fake } = surface({ script: [listing([]), publicKey(Buffer.alloc(16).toString('base64')), put] })
  await assert.rejects(
    () => tool.execute({ action: 'secret-set', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', secretValue: VALUE, confirm: true }),
    (error) => {
      assert.match(error.message, /32 字节/)
      assert.ok(!error.message.includes(VALUE))
      return true
    },
  )
  assert.equal(fake.count('PUT'), 0)
})

test('the audit trail names the secret and carries neither the value nor the ciphertext', async () => {
  const keys = repositoryKeys()
  const { tool, fake } = surface({ script: [listing([]), publicKey(keys.published), put] })
  await tool.execute({ action: 'secret-set', owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', secretValue: VALUE, confirm: true })
  const cipher = fake.bodies('PUT')[0].encrypted_value
  const trail = auditText()
  assert.ok(trail.includes(`PUT ${SECRETS}/NPM_TOKEN`), 'the audit row does not name the write')
  assert.ok(!trail.includes(VALUE), 'the value reached the audit trail')
  assert.ok(!trail.includes(cipher), 'the ciphertext reached the audit trail')
  for (const line of trail.trim().split('\n')) {
    assert.ok(!('body' in JSON.parse(line)), 'an audit row carries a request body')
  }
})

test('the judgement table asks only when a value is about to be destroyed', () => {
  const base = { owner: 'me', name: 'plugin', secret: 'NPM_TOKEN', confirm: true, action: 'secret-set' }
  // overwrite: true destroys a value nobody can read back → the approval card.
  assert.equal(levelOf('gh_repos', { ...base, overwrite: true }), 'A')
  // A fresh name destroys nothing, so confirmation is the whole control.
  assert.equal(levelOf('gh_repos', base), 'C')
  // Without `confirm` the destructive row does not fire — a dry run is not an
  // execution — and the C row is what is left, which never reaches a card.
  assert.notEqual(levelOf('gh_repos', { ...base, overwrite: true, confirm: false }), 'A')
  // And the card is offered to the agent under the exact spelling the gate judges.
  const entries = asksForEntries([{ name: 'gh_repos', parameters: { properties: { action: { enum: ['secret-set'] } } } }])
  assert.ok(entries.includes('gh_repos#secret-set:overwrite=true'), `asksFor lacks the secret-set card: ${entries.join(', ')}`)
})
