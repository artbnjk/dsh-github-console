/**
 * The file writes F-05 added: `gh_files#delete` and `gh_files#commit`.
 *
 * Every test here exists for one of the three claims the feature makes, and each
 * claim fails in a way that used to be invisible:
 *
 *   1. **A delete cannot remove a version you did not read.** The sha is required
 *      and reaches GitHub; a stale one is REF_CONFLICT, not a silent removal.
 *   2. **A rename is one commit, not two requests.** A rename that is a write
 *      followed by a delete has a window where the file exists twice or not at
 *      all, so the tree sent to GitHub is asserted to carry *both* entries.
 *   3. **Nothing is written when a guard refuses.** The stale-sha test asserts the
 *      absence of every write call (blob, tree, commit, ref), because "it threw"
 *      and "it threw before writing anything" are different promises.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createGithub } from '../index.js'
import { createApprovalGate } from '../lib/approval.mjs'
import { levelOf } from '../lib/destructive.mjs'
import { readAudit } from '../lib/gh.mjs'
import { createTools } from '../lib/tools.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'

/** The tool registry over a real `createGithub`, so the audit row is the real one. */
function toolsOver(script, config = {}) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat', ...config }), fake)
  const tools = createTools({
    gh,
    cfg: testConfig({ authMode: 'pat', ...config }),
    jobs: {},
    compat: () => ({}),
    app: { ui: {} },
    resolveDir: (dir) => dir,
    discover: async () => ({}),
    transport: {},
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
  return { fake, tool: (name) => tools.find((item) => item.name === name) }
}

// Any branch: `commit` asks about the branch it is about to move, not `main`.
const unprotected = { method: 'GET', match: /\/protection$/, reply: { status: 404, body: { message: 'Not Found' } } }

test('a delete sends the sha GitHub needs to refuse a blind removal', async () => {
  const { fake, tool } = toolsOver([
    unprotected,
    { method: 'DELETE', match: `${REPO}/contents/a.txt`, reply: { body: { commit: { sha: 'c1' } } } },
  ])
  const result = await tool('gh_files').execute({ action: 'delete', owner: 'me', name: 'plugin', path: 'a.txt', sha: 'blob1', ref: 'main', confirm: true })
  assert.deepEqual({ path: result.path, deleted: result.deleted, commit: result.commit }, { path: 'a.txt', deleted: true, commit: 'c1' })
  const sent = fake.bodies('DELETE', `${REPO}/contents/a.txt`)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].sha, 'blob1')
  // The audit row is the endpoint, not the tool: that is what makes a delete
  // visible after the fact even though the file is gone.
  assert.equal((await readAudit({ action: 'contents/a.txt', ok: true, limit: 10 })).length, 1)
  assert.deepEqual(fake.unscripted, [])
})

test('a delete without a sha is refused before any request', async () => {
  const { fake, tool } = toolsOver([unprotected])
  await assert.rejects(
    () => tool('gh_files').execute({ action: 'delete', owner: 'me', name: 'plugin', path: 'a.txt', ref: 'main', confirm: true }),
    /sha/,
  )
  assert.deepEqual(fake.calls, [])
})

test('a delete without confirm, and one onto a protected branch, send nothing', async () => {
  const noConfirm = toolsOver([unprotected])
  await assert.rejects(
    () => noConfirm.tool('gh_files').execute({ action: 'delete', owner: 'me', name: 'plugin', path: 'a.txt', sha: 'b', ref: 'main' }),
    /confirm/,
  )
  assert.deepEqual(noConfirm.fake.calls, [])

  const protectedBranch = toolsOver([
    { method: 'GET', match: `${REPO}/branches/main/protection`, reply: { body: { required_status_checks: {} } } },
  ])
  await assert.rejects(
    () => protectedBranch.tool('gh_files').execute({ action: 'delete', owner: 'me', name: 'plugin', path: 'a.txt', sha: 'b', ref: 'main', confirm: true }),
    (error) => {
      assert.equal(error.code, 'BRANCH_PROTECTED')
      return true
    },
  )
  assert.equal(protectedBranch.fake.calls.filter((call) => call.method === 'DELETE').length, 0)
})

test('a stale sha on a delete arrives as REF_CONFLICT, not as a removal', async () => {
  const { fake, tool } = toolsOver([
    unprotected,
    { method: 'DELETE', match: `${REPO}/contents/a.txt`, reply: { status: 409, body: { message: 'sha does not match' } } },
  ])
  await assert.rejects(
    () => tool('gh_files').execute({ action: 'delete', owner: 'me', name: 'plugin', path: 'a.txt', sha: 'stale', ref: 'main', confirm: true }),
    (error) => {
      assert.equal(error.code, 'REF_CONFLICT')
      assert.equal(error.status, 409)
      return true
    },
  )
  // The refusal is in the audit trail too, with ok: false.
  const rows = await readAudit({ action: 'contents/a.txt', ok: false, limit: 10 })
  assert.equal(rows.length, 1)
  assert.match(String(rows[0].detail || ''), /REF_CONFLICT/)
})

/* ---------------- action=commit ---------------- */

const HEAD = [
  unprotected,
  { method: 'GET', match: `${REPO}/git/ref/heads/release`, reply: { body: { object: { sha: 'par1' } } } },
  { method: 'GET', match: `${REPO}/git/commits/par1`, reply: { body: { tree: { sha: 'tree1' } } } },
  {
    method: 'GET',
    match: `${REPO}/git/trees/tree1`,
    reply: {
      body: {
        tree: [
          { path: 'old.txt', type: 'blob', sha: 'blobOld', mode: '100644' },
          { path: 'keep.txt', type: 'blob', sha: 'blobKeep', mode: '100644' },
        ],
      },
    },
  },
]

const LANDING = [
  { method: 'POST', match: `${REPO}/git/blobs`, reply: { body: { sha: 'blobNew' } } },
  { method: 'POST', match: `${REPO}/git/trees`, reply: { body: { sha: 'tree2' } } },
  { method: 'POST', match: `${REPO}/git/commits`, reply: { body: { sha: 'commit2' } } },
  { method: 'PATCH', match: `${REPO}/git/refs/heads/release`, reply: { body: { object: { sha: 'commit2' } } } },
]

const bodyOf = (fake, method, match) => {
  const bodies = fake.bodies(method, match)
  assert.equal(bodies.length, 1, `expected one ${method} ${match}`)
  return bodies[0]
}

test('a rename and a write land as one tree, one commit and one ref move', async () => {
  const { fake, tool } = toolsOver([...HEAD, ...LANDING])
  const result = await tool('gh_files').execute({
    action: 'commit',
    owner: 'me',
    name: 'plugin',
    ref: 'release',
    confirm: true,
    message: 'refactor: move old.txt',
    files: [{ path: 'new/dir/app.js', text: 'console.log(1)\n' }],
    renames: [{ from: 'old.txt', to: 'moved.txt', sha: 'blobOld' }],
  })
  assert.equal(result.commit, 'commit2')
  assert.deepEqual(result.renamed, ['old.txt → moved.txt'])
  // Exactly one commit: the contents API is never touched, so there is no window
  // where the file is in two places.
  assert.equal(fake.calls.filter((call) => call.method === 'POST' && call.pathname.endsWith('/git/trees')).length, 1)
  assert.equal(fake.calls.filter((call) => call.pathname.includes('/contents/')).length, 0)
  const tree = bodyOf(fake, 'POST', `${REPO}/git/trees`)
  assert.equal(tree.base_tree, 'tree1')
  assert.deepEqual(
    tree.tree.map((entry) => [entry.path, entry.sha]),
    [
      ['new/dir/app.js', 'blobNew'],
      ['moved.txt', 'blobOld'],
      ['old.txt', null],
    ],
  )
  // A rename reuses the blob it moves: no second upload of the same bytes.
  assert.equal(fake.calls.filter((call) => call.method === 'POST' && call.pathname.endsWith('/git/blobs')).length, 1)
  // force: false is what turns a concurrent push into a 422 instead of a clobber.
  assert.equal(bodyOf(fake, 'PATCH', `${REPO}/git/refs/heads/release`).force, false)
  assert.deepEqual(bodyOf(fake, 'POST', `${REPO}/git/commits`).parents, ['par1'])
  assert.deepEqual(fake.unscripted, [])
})

test('a stale sha anywhere in the batch writes nothing at all', async () => {
  const { fake, tool } = toolsOver([...HEAD, ...LANDING])
  await assert.rejects(
    () =>
      tool('gh_files').execute({
        action: 'commit',
        owner: 'me',
        name: 'plugin',
        ref: 'release',
        confirm: true,
        files: [{ path: 'app.js', text: 'x' }],
        deletes: [{ path: 'keep.txt', sha: 'blobStale' }],
      }),
    (error) => {
      assert.equal(error.code, 'REF_CONFLICT')
      assert.match(String(error.message), /keep\.txt/)
      return true
    },
  )
  // The whole point: verified before the first blob, so no half-applied batch.
  const writes = fake.calls.filter((call) => ['POST', 'PATCH', 'DELETE', 'PUT'].includes(call.method))
  assert.deepEqual(writes.map((call) => `${call.method} ${call.pathname}`), [])
})

test('a rename onto an existing path is refused instead of silently overwriting it', async () => {
  const { fake, tool } = toolsOver([...HEAD, ...LANDING])
  await assert.rejects(
    () =>
      tool('gh_files').execute({
        action: 'commit',
        owner: 'me',
        name: 'plugin',
        ref: 'release',
        confirm: true,
        renames: [{ from: 'old.txt', to: 'keep.txt', sha: 'blobOld' }],
      }),
    (error) => {
      assert.equal(error.code, 'REF_CONFLICT')
      assert.match(String(error.message), /keep\.txt/)
      return true
    },
  )
  assert.deepEqual(fake.calls.filter((call) => call.method !== 'GET'), [])
})

test('an empty commit is refused, and both new actions are C (undoable) in the table', async () => {
  const { fake, tool } = toolsOver([...HEAD, ...LANDING])
  await assert.rejects(
    () => tool('gh_files').execute({ action: 'commit', owner: 'me', name: 'plugin', ref: 'release', confirm: true }),
    /改动/,
  )
  assert.deepEqual(fake.calls.filter((call) => call.method !== 'GET'), [])
  // 0003 §1.7: both are reversible (read the old sha and text, write them back),
  // so the gate never opens an approval card for either one.
  assert.equal(levelOf('gh_files', { action: 'delete' }), 'C')
  assert.equal(levelOf('gh_files', { action: 'commit' }), 'C')
})
