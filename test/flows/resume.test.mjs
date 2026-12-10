/**
 * The resume path of the Git Data push (`plugin_publish#resume`, 0002 §5).
 *
 * A failed publish reports `resumeFrom` — the commit the last completed batch
 * left behind. Before this batch that value was decoration: `pushFiles` always
 * started again from the branch ref, so "resume" would have re-sent every batch
 * and could have re-created work that already landed.
 *
 * Three things are asserted, because each one is a way to lose data silently:
 * the ref is never read in resume mode, a batch counts as done only when *every*
 * file in it matches the resumed tree (sha and mode), and the first batch that
 * is actually sent still carries `base_tree` so it cannot replace the repository.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'
import { createGithub, pushFiles } from '../../index.js'
import { fakeCtx, testConfig, useTempAuditHome } from '../support/fake-ctx.mjs'
import { fakeTransport } from '../support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'

const FIVE = Array.from({ length: 5 }, (_, index) => ({
  path: `f${index + 1}.js`,
  content: Buffer.from(`export const value${index} = ${index}\n`),
  mode: '100644',
}))

/** The sha GitHub would store for these bytes — the same formula git uses. */
function blobSha(content) {
  return crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${content.length}\0`), content])).digest('hex')
}

/** The remote tree entry for a local file, as GitHub would report it. */
const landed = (file) => ({ path: file.path, type: 'blob', mode: file.mode, sha: blobSha(file.content) })

function handler(script) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)
  return { fake, gh }
}

const counters = () => ({
  blobs: {
    method: 'POST',
    match: `${REPO}/git/blobs`,
    reply: (calls) => ({ body: { sha: `blob-${calls.filter((call) => call.pathname === `${REPO}/git/blobs`).length}` } }),
  },
  trees: {
    method: 'POST',
    match: `${REPO}/git/trees`,
    reply: (calls) => ({ body: { sha: `tree-${calls.filter((call) => call.pathname === `${REPO}/git/trees`).length}` } }),
  },
  commits: {
    method: 'POST',
    match: `${REPO}/git/commits`,
    reply: (calls) => ({ body: { sha: `commit-${calls.filter((call) => call.pathname === `${REPO}/git/commits`).length}` } }),
  },
})

/** Two files per commit → 5 files become 3 batches: [1,2] [3,4] [5]. */
const CHUNK = { maxFilesPerCommit: 2, batchPauseMs: 0 }

test('a resume skips the batches that already landed and continues the chain', async () => {
  const { fake, gh } = handler([
    { method: 'GET', match: `${REPO}/git/commits/resume-commit`, reply: { body: { tree: { sha: 'resume-tree' } } } },
    // Read twice: once to recognise the finished batch, once to diff the stale
    // remote files before the first batch this call actually sends.
    { method: 'GET', match: `${REPO}/git/trees/resume-tree`, reply: { body: { tree: [landed(FIVE[0]), landed(FIVE[1])] } } },
    counters().blobs,
    counters().trees,
    counters().commits,
    { method: 'PATCH', match: `${REPO}/git/refs/heads/main`, reply: { body: { object: {} } } },
  ])

  const seen = []
  const result = await pushFiles(gh, 'me', 'plugin', 'main', FIVE, 'feat: five files', {
    ...CHUNK,
    resumeFrom: 'resume-commit',
    progress: (info) => seen.push([info.index, info.total, info.files]),
  })

  assert.equal(result.ok, true)
  assert.equal(result.resumedBatches, 1)
  // Batch numbering continues the interrupted publish instead of restarting it.
  assert.deepEqual(seen, [
    [2, 3, 2],
    [3, 3, 1],
  ])
  // The ref is never read: resuming must continue the chain, not start a new one.
  assert.equal(fake.count('GET', `${REPO}/git/ref/heads/main`), 0)
  assert.deepEqual(fake.sequence(), [
    `GET ${REPO}/git/commits/resume-commit`,
    `GET ${REPO}/git/trees/resume-tree`,
    `POST ${REPO}/git/blobs`,
    `POST ${REPO}/git/blobs`,
    `GET ${REPO}/git/trees/resume-tree`,
    `POST ${REPO}/git/trees`,
    `POST ${REPO}/git/commits`,
    `PATCH ${REPO}/git/refs/heads/main`,
    `POST ${REPO}/git/blobs`,
    `POST ${REPO}/git/trees`,
    `POST ${REPO}/git/commits`,
    `PATCH ${REPO}/git/refs/heads/main`,
  ])
  // The first batch this call sends builds on the resumed tree, and its commit
  // hangs off the resumed commit: without base_tree it would replace the repo.
  const trees = fake.bodies('POST', `${REPO}/git/trees`)
  assert.deepEqual(trees.map((body) => body.base_tree), ['resume-tree', 'tree-1'])
  const commits = fake.bodies('POST', `${REPO}/git/commits`)
  assert.deepEqual(commits.map((body) => body.parents), [['resume-commit'], ['commit-1']])
  // Only the files that were not landed yet are sent.
  assert.deepEqual(
    trees.flatMap((body) => body.tree.map((entry) => entry.path)),
    ['f3.js', 'f4.js', 'f5.js'],
  )
  assert.deepEqual(fake.unscripted, [])
})

test('a half-landed batch is pushed again, never mistaken for a finished one', async () => {
  const { fake, gh } = handler([
    { method: 'GET', match: `${REPO}/git/commits/resume-commit`, reply: { body: { tree: { sha: 'resume-tree' } } } },
    {
      method: 'GET',
      match: `${REPO}/git/trees/resume-tree`,
      // f1 matches, f2 does not: the batch as a whole did not land.
      reply: {
        body: [
          landed(FIVE[0]),
          { path: FIVE[1].path, type: 'blob', mode: '100644', sha: 'a-different-blob' },
        ],
      },
    },
    counters().blobs,
    counters().trees,
    counters().commits,
    { method: 'PATCH', match: `${REPO}/git/refs/heads/main`, reply: { body: { object: {} } } },
  ])

  const result = await pushFiles(gh, 'me', 'plugin', 'main', FIVE, 'feat: five files', { ...CHUNK, resumeFrom: 'resume-commit' })
  assert.equal(result.ok, true)
  assert.equal(result.resumedBatches, 0)
  assert.equal(fake.count('POST', `${REPO}/git/trees`), 3, 'every batch is sent again')
})

test('a resume whose batches are all landed sends nothing and keeps the commit', async () => {
  const { fake, gh } = handler([
    { method: 'GET', match: `${REPO}/git/commits/resume-commit`, reply: { body: { tree: { sha: 'resume-tree' } } } },
    { method: 'GET', match: `${REPO}/git/trees/resume-tree`, reply: { body: { tree: FIVE.map(landed) } } },
  ])

  const result = await pushFiles(gh, 'me', 'plugin', 'main', FIVE, 'feat: five files', { ...CHUNK, resumeFrom: 'resume-commit' })
  assert.equal(result.ok, true)
  assert.equal(result.resumedBatches, 3)
  assert.equal(result.commit, 'resume-commit')
  assert.equal(fake.count('POST'), 0, 'nothing may be re-sent when everything already landed')
  assert.deepEqual(fake.unscripted, [])
})

test('an unreadable resume commit fails as a result instead of pushing from the ref', async () => {
  const { fake, gh } = handler([
    { method: 'GET', match: `${REPO}/git/commits/gone`, reply: { status: 404, body: { message: 'Not Found' } } },
  ])
  const result = await pushFiles(gh, 'me', 'plugin', 'main', FIVE, 'feat: five files', { ...CHUNK, resumeFrom: 'gone' })
  assert.equal(result.ok, false)
  assert.match(result.error, /read-resume-commit/)
  // The dangerous fallback is reading the branch head and starting over.
  assert.equal(fake.count('GET', `${REPO}/git/ref/heads/main`), 0)
})
