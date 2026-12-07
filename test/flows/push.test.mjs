/**
 * D-02 · flow 3: the Git Data push chain (`pushFiles`, index.js:2568-2704).
 *
 * Three first-publish shapes have to stay distinguishable, because getting them
 * wrong is silent data loss rather than an error:
 *
 *   - a branch that answers 404: the repository exists but the branch does not,
 *     so the first commit starts a new ref (POST /git/refs, no `base_tree`);
 *   - a repository that answers 409 "Git Repository is empty.": the Git Data API
 *     cannot create blobs there, so one file is seeded through the contents API
 *     and the tree is built on top of that commit;
 *   - a branch with history: `base_tree` MUST be the remote tree, or the new
 *     tree replaces the whole repository and every file not in the push vanishes;
 *     files that are gone locally become `sha: null` entries, except the paths
 *     this plugin owns remotely.
 *
 * The last test also pins the executable bit into the tree entry and its
 * read-back verification.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createGithub, pushFiles } from '../../index.js'
import { collectFiles } from '../../lib/collect.mjs'
import { MAX_BYTES_PER_COMMIT, MAX_FILES_PER_COMMIT, chunkFiles } from '../../lib/chunk.mjs'
import { PUSH_BATCH_PAUSE_MS } from '../../lib/publish.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from '../support/fake-ctx.mjs'
import { fakeTransport } from '../support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'

const FILES = [
  { path: 'package.json', content: Buffer.from('{"name":"plugin"}'), mode: '100644' },
  { path: 'bin/run.sh', content: Buffer.from('#!/bin/sh\necho hi\n'), mode: '100755' },
]

function handler(script) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)
  return { fake, host, gh }
}

/** One blob sha per call, so the tree can be checked against them. */
const blobs = {
  method: 'POST',
  match: `${REPO}/git/blobs`,
  reply: (calls) => ({
    body: { sha: `blob-${calls.filter((call) => call.pathname.endsWith('/git/blobs')).length}` },
  }),
}

test('the first batch into a missing branch has no base_tree and creates the ref', async () => {
  const { fake, gh } = handler([
    { method: 'GET', match: `${REPO}/git/ref/heads/main`, reply: { status: 404, body: { message: 'Not Found' } } },
    { ...blobs, times: FILES.length },
    { method: 'POST', match: `${REPO}/git/trees`, reply: { body: { sha: 'tree-1' } } },
    { method: 'POST', match: `${REPO}/git/commits`, reply: { body: { sha: 'commit-1' } } },
    { method: 'POST', match: `${REPO}/git/refs`, reply: { body: { ref: 'refs/heads/main', object: { sha: 'commit-1' } } } },
    // bin/run.sh is executable, so the committed tree is read back to check the
    // mode GitHub actually stored (index.js:2684-2697).
    {
      method: 'GET',
      match: `${REPO}/git/trees/commit-1`,
      reply: { body: { tree: [{ path: 'bin/run.sh', type: 'blob', mode: '100755' }] } },
    },
  ])

  const result = await pushFiles(gh, 'me', 'plugin', 'main', FILES, 'feat: first push')

  assert.deepEqual(fake.sequence(), [
    `GET ${REPO}/git/ref/heads/main`,
    `POST ${REPO}/git/blobs`,
    `POST ${REPO}/git/blobs`,
    `POST ${REPO}/git/trees`,
    `POST ${REPO}/git/commits`,
    `POST ${REPO}/git/refs`,
    `GET ${REPO}/git/trees/commit-1`,
  ])

  const [tree] = fake.bodies('POST', `${REPO}/git/trees`)
  assert.equal('base_tree' in tree, false, 'a first batch must not carry base_tree')
  assert.deepEqual(
    tree.tree.map((entry) => [entry.path, entry.mode, entry.sha]),
    [
      ['package.json', '100644', 'blob-1'],
      ['bin/run.sh', '100755', 'blob-2'],
    ],
  )

  const [commit] = fake.bodies('POST', `${REPO}/git/commits`)
  assert.equal('parents' in commit, false, 'a first commit has no parent')
  assert.equal(commit.tree, 'tree-1')

  // The ref did not exist: it is created, never patched.
  assert.equal(fake.count('PATCH'), 0)
  assert.deepEqual(fake.bodies('POST', `${REPO}/git/refs`)[0], { ref: 'refs/heads/main', sha: 'commit-1' })
  assert.equal(result.commit, 'commit-1')
  assert.equal(result.files, 2)
  assert.equal(result.firstCommit, false)
  assert.equal(result.deleted, 0)
  assert.equal(result.modeChecked, 1)
  assert.equal(result.modeMismatch, 0)
  assert.deepEqual(fake.unscripted, [])
})

test('an empty repository is bootstrapped through the contents API before blobs', async () => {
  const files = [
    { path: 'readme.md', content: Buffer.from('# plugin'), mode: '100644' },
    { path: 'index.js', content: Buffer.from('export {}'), mode: '100644' },
  ]
  const { fake, gh } = handler([
    {
      method: 'GET',
      match: `${REPO}/git/ref/heads/main`,
      times: 1,
      reply: { status: 409, body: { message: 'Git Repository is empty.' } },
    },
    { method: 'PUT', match: `${REPO}/contents/readme.md`, reply: { body: { content: { sha: 'seeded' } } } },
    { method: 'GET', match: REPO, reply: { body: { default_branch: 'main' } } },
    {
      method: 'GET',
      match: `${REPO}/git/ref/heads/main`,
      times: 1,
      reply: { body: { object: { sha: 'seed-commit' } } },
    },
    { method: 'GET', match: `${REPO}/git/commits/seed-commit`, reply: { body: { tree: { sha: 'seed-tree' } } } },
    { ...blobs, times: files.length },
    // The seeded tree is read before building on it, so stale files can go.
    { method: 'GET', match: `${REPO}/git/trees/seed-tree`, reply: { body: { tree: [] } } },
    { method: 'POST', match: `${REPO}/git/trees`, reply: { body: { sha: 'tree-2' } } },
    { method: 'POST', match: `${REPO}/git/commits`, reply: { body: { sha: 'commit-2' } } },
    { method: 'PATCH', match: `${REPO}/git/refs/heads/main`, reply: { body: { object: { sha: 'commit-2' } } } },
  ])

  const result = await pushFiles(gh, 'me', 'plugin', 'main', files, 'feat: bootstrap')

  assert.deepEqual(fake.sequence(), [
    `GET ${REPO}/git/ref/heads/main`,
    `PUT ${REPO}/contents/readme.md`,
    `GET ${REPO}`,
    `GET ${REPO}/git/ref/heads/main`,
    `GET ${REPO}/git/commits/seed-commit`,
    `POST ${REPO}/git/blobs`,
    `POST ${REPO}/git/blobs`,
    `GET ${REPO}/git/trees/seed-tree`,
    `POST ${REPO}/git/trees`,
    `POST ${REPO}/git/commits`,
    `PATCH ${REPO}/git/refs/heads/main`,
  ])
  assert.equal(fake.bodies('PUT', `${REPO}/contents/readme.md`)[0].content, Buffer.from('# plugin').toString('base64'))
  assert.equal(result.firstCommit, true)
  // Built on the seeded commit: base_tree and parent both point at it.
  assert.equal(fake.bodies('POST', `${REPO}/git/trees`)[0].base_tree, 'seed-tree')
  assert.deepEqual(fake.bodies('POST', `${REPO}/git/commits`)[0].parents, ['seed-commit'])
})

test('a branch with history keeps base_tree, deletes stale files, and spares protected paths', async () => {
  const { fake, gh } = handler([
    { method: 'GET', match: `${REPO}/git/ref/heads/main`, reply: { body: { object: { sha: 'base-commit' } } } },
    { method: 'GET', match: `${REPO}/git/commits/base-commit`, reply: { body: { tree: { sha: 'base-tree' } } } },
    {
      method: 'GET',
      match: `${REPO}/git/trees/base-tree`,
      reply: {
        body: {
          tree: [
            { path: 'package.json', type: 'blob', mode: '100644' },
            { path: 'old.txt', type: 'blob', mode: '100644' },
            { path: 'config/.env', type: 'blob', mode: '100644' },
            { path: '.github/workflows/publish.yml', type: 'blob', mode: '100644' },
            { path: 'bin', type: 'tree', mode: '040000' },
          ],
        },
      },
    },
    { ...blobs, times: FILES.length },
    { method: 'POST', match: `${REPO}/git/trees`, reply: { body: { sha: 'tree-3' } } },
    { method: 'POST', match: `${REPO}/git/commits`, reply: { body: { sha: 'commit-3' } } },
    { method: 'PATCH', match: `${REPO}/git/refs/heads/main`, reply: { body: { object: { sha: 'commit-3' } } } },
    // Read-back of the committed tree: GitHub decides what mode really landed.
    {
      method: 'GET',
      match: `${REPO}/git/trees/commit-3`,
      reply: {
        body: {
          tree: [
            { path: 'package.json', type: 'blob', mode: '100644' },
            { path: 'bin/run.sh', type: 'blob', mode: '100755' },
          ],
        },
      },
    },
  ])

  const result = await pushFiles(gh, 'me', 'plugin', 'main', FILES, 'feat: update')

  const [tree] = fake.bodies('POST', `${REPO}/git/trees`)
  // The dangerous one: without this the repository is replaced by two files.
  assert.equal(tree.base_tree, 'base-tree')
  assert.equal(fake.bodies('POST', `${REPO}/git/commits`)[0].parents[0], 'base-commit')
  assert.deepEqual(fake.bodies('PATCH', `${REPO}/git/refs/heads/main`)[0], { sha: 'commit-3', force: false })

  // Only the file that is genuinely gone becomes a deletion.
  const deletions = tree.tree.filter((entry) => entry.sha === null).map((entry) => entry.path)
  assert.deepEqual(deletions, ['old.txt'])
  assert.equal(tree.tree.some((entry) => entry.path === '.github/workflows/publish.yml'), false)
  assert.equal(tree.tree.some((entry) => entry.path === 'config/.env'), false)

  // Executable bit survives into the tree entry, and the read-back confirms it.
  assert.equal(tree.tree.find((entry) => entry.path === 'bin/run.sh').mode, '100755')
  assert.deepEqual(fake.sequence().slice(-1), [`GET ${REPO}/git/trees/commit-3`])
  assert.equal(result.modeChecked, 1)
  assert.equal(result.modeMismatch, 0)
  assert.equal(result.deleted, 1)
  assert.deepEqual(fake.unscripted, [])
})

/* ------------------------------------------------------------------ */
/* D-06: several batches, chained base_tree / parents / ref updates     */
/* ------------------------------------------------------------------ */

/** Reply helpers that number each call, so a chain can be asserted step by step. */
function counters() {
  return {
    blobs: {
      method: 'POST',
      match: `${REPO}/git/blobs`,
      reply: (calls) => ({ body: { sha: `blob-${calls.filter((call) => call.pathname === `${REPO}/git/blobs`).length}` } }),
    },
    trees: (times) => ({
      method: 'POST',
      match: `${REPO}/git/trees`,
      ...(times === undefined ? {} : { times }),
      reply: (calls) => ({ body: { sha: `tree-${calls.filter((call) => call.pathname === `${REPO}/git/trees`).length}` } }),
    }),
    commits: {
      method: 'POST',
      match: `${REPO}/git/commits`,
      reply: (calls) => ({ body: { sha: `commit-${calls.filter((call) => call.pathname === `${REPO}/git/commits`).length}` } }),
    },
  }
}

const FIVE = Array.from({ length: 5 }, (_, index) => ({
  path: `f${index + 1}.js`,
  content: Buffer.from(`export const value${index} = ${index}\n`),
  mode: '100644',
}))

test('a multi-batch push chains base_tree, parents and one ref update per batch', async () => {
  const { fake, gh } = handler([
    { method: 'GET', match: `${REPO}/git/ref/heads/main`, reply: { body: { object: { sha: 'base-commit' } } } },
    { method: 'GET', match: `${REPO}/git/commits/base-commit`, reply: { body: { tree: { sha: 'base-tree' } } } },
    {
      method: 'GET',
      match: `${REPO}/git/trees/base-tree`,
      // One file that is gone locally: it must be deleted exactly once, in batch 1,
      // and computed against the whole local list (not against batch 1's paths).
      reply: { body: { tree: [{ path: 'old.txt', type: 'blob', mode: '100644' }] } },
    },
    counters().blobs,
    counters().trees(),
    counters().commits,
    { method: 'PATCH', match: `${REPO}/git/refs/heads/main`, reply: { body: { object: {} } } },
  ])

  // Two files per commit → 5 files become 3 batches. The pause is switched off
  // here; PUSH_BATCH_PAUSE_MS is asserted separately.
  const seen = []
  const result = await pushFiles(gh, 'me', 'plugin', 'main', FIVE, 'feat: five files', {
    maxFilesPerCommit: 2,
    batchPauseMs: 0,
    progress: (info) => seen.push([info.index, info.total, info.files]),
  })

  // This is what the job step prints as "push 2/3：本批 2 个文件".
  assert.deepEqual(seen, [
    [1, 3, 2],
    [2, 3, 2],
    [3, 3, 1],
  ])

  assert.equal(result.ok, true)
  assert.equal(result.batches, 3)
  assert.deepEqual(result.batchSizes, [2, 2, 1])
  assert.deepEqual(result.commits, ['commit-1', 'commit-2', 'commit-3'])
  assert.equal(result.commit, 'commit-3')
  assert.equal(result.files, 5)
  assert.equal(result.deleted, 1)

  const trees = fake.bodies('POST', `${REPO}/git/trees`)
  // Batch 1 inherits the remote tree; batch 2 inherits batch 1's tree; batch 3
  // inherits batch 2's. Anything else either replaces the repository (batch 1) or
  // drops the files of the previous batches (later ones).
  assert.deepEqual(
    trees.map((body) => body.base_tree),
    ['base-tree', 'tree-1', 'tree-2'],
  )
  assert.deepEqual(
    trees.map((body) => body.tree.filter((entry) => entry.sha !== null).length),
    [2, 2, 1],
  )
  // The stale remote file is deleted once, in the first batch only.
  assert.deepEqual(
    trees.map((body) => body.tree.filter((entry) => entry.sha === null).map((entry) => entry.path)),
    [['old.txt'], [], []],
  )

  const commits = fake.bodies('POST', `${REPO}/git/commits`)
  assert.deepEqual(
    commits.map((body) => body.parents),
    [['base-commit'], ['commit-1'], ['commit-2']],
  )
  // Batch numbering is visible in the history, and a conventional-commit prefix
  // survives it.
  assert.deepEqual(
    commits.map((body) => body.message),
    ['feat: five files (1/3)', 'feat: five files (2/3)', 'feat: five files (3/3)'],
  )

  const patches = fake.bodies('PATCH', `${REPO}/git/refs/heads/main`)
  assert.deepEqual(
    patches.map((body) => body.sha),
    ['commit-1', 'commit-2', 'commit-3'],
  )
  assert.equal(fake.count('PATCH'), 3, 'one ref update per batch')
  assert.equal(fake.count('POST', `${REPO}/git/refs`), 0, 'the branch already existed')
  // Every file lands exactly once.
  assert.deepEqual(
    trees.flatMap((body) => body.tree.filter((entry) => entry.sha !== null).map((entry) => entry.path)),
    FIVE.map((file) => file.path),
  )
  // The diff of the remote tree happens once, not once per batch.
  assert.equal(fake.count('GET', `${REPO}/git/trees/base-tree`), 1)
  // The whole call order, batch by batch: blobs → tree → commit → ref, three times,
  // with the value read once before the first batch.
  assert.deepEqual(fake.sequence(), [
    `GET ${REPO}/git/ref/heads/main`,
    `GET ${REPO}/git/commits/base-commit`,
    `POST ${REPO}/git/blobs`,
    `POST ${REPO}/git/blobs`,
    `GET ${REPO}/git/trees/base-tree`,
    `POST ${REPO}/git/trees`,
    `POST ${REPO}/git/commits`,
    `PATCH ${REPO}/git/refs/heads/main`,
    `POST ${REPO}/git/blobs`,
    `POST ${REPO}/git/blobs`,
    `POST ${REPO}/git/trees`,
    `POST ${REPO}/git/commits`,
    `PATCH ${REPO}/git/refs/heads/main`,
    `POST ${REPO}/git/blobs`,
    `POST ${REPO}/git/trees`,
    `POST ${REPO}/git/commits`,
    `PATCH ${REPO}/git/refs/heads/main`,
  ])
  assert.deepEqual(fake.unscripted, [])
})

test('a failing batch reports the commits that landed and where to resume', async () => {
  const { fake, gh } = handler([
    { method: 'GET', match: `${REPO}/git/ref/heads/main`, reply: { body: { object: { sha: 'base-commit' } } } },
    { method: 'GET', match: `${REPO}/git/commits/base-commit`, reply: { body: { tree: { sha: 'base-tree' } } } },
    { method: 'GET', match: `${REPO}/git/trees/base-tree`, reply: { body: { tree: [] } } },
    counters().blobs,
    counters().trees(1),
    {
      // GitHub's real answer when one tree carries too many blobs. A 422 is not a
      // 5xx, so gitWrite() gives up at once instead of retrying a doomed request.
      method: 'POST',
      match: `${REPO}/git/trees`,
      reply: { status: 422, body: { message: 'Tree SHA cannot be created: Consider building the tree incrementally' } },
    },
    counters().commits,
    { method: 'PATCH', match: `${REPO}/git/refs/heads/main`, reply: { body: { object: {} } } },
  ])

  const result = await pushFiles(gh, 'me', 'plugin', 'main', FIVE, 'feat: five files', {
    maxFilesPerCommit: 2,
    batchPauseMs: 0,
  })

  assert.equal(result.ok, false)
  assert.deepEqual(result.completedCommits, ['commit-1'])
  assert.equal(result.resumeFrom, 'commit-1')
  assert.equal(result.batches, 3)
  // The message names the batch and the resume point instead of hiding half a push.
  assert.match(result.error, /第 2\/3 批/)
  assert.match(result.error, /commit-1/)
  assert.match(result.error, /Consider building the tree incrementally/)
  assert.equal(fake.count('PATCH'), 1, 'only the completed batch moved the ref')
  assert.deepEqual(fake.unscripted, [])
})

/* ------------------------------------------------------------------ */
/* D-06: the large fixture (no fixture files in the repository)         */
/* ------------------------------------------------------------------ */

test('batches are spaced by at least the one second GitHub asks for', async () => {
  // The pause itself is switched off in the batch tests above (they would add two
  // seconds each); the constant is what the product uses, so it is pinned here.
  assert.ok(PUSH_BATCH_PAUSE_MS >= 1000, `pause=${PUSH_BATCH_PAUSE_MS}`)
  assert.ok(MAX_FILES_PER_COMMIT > 0 && MAX_BYTES_PER_COMMIT > 0)
})

test('a 420-file / 12 MB directory is collected complete and chunked into several batches', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dgc-big-'))
  try {
    // 420 files, 30 KiB each → 12.3 MB. Written into a throw-away directory: the
    // repository must not carry fixture blobs (the point of the case is that the
    // size alone no longer truncates a publish). Every file is well under the
    // 20 MiB asset threshold, so all of them belong in the tree.
    const perFile = 30 * 1024
    const body = 'x'.repeat(perFile)
    for (let index = 0; index < 420; index += 1) {
      const relative = path.join('src', `d${String(index % 12).padStart(2, '0')}`, `f${String(index).padStart(3, '0')}.js`)
      await fs.mkdir(path.dirname(path.join(dir, relative)), { recursive: true })
      await fs.writeFile(path.join(dir, relative), body)
    }

    const collected = await collectFiles(dir, Number.POSITIVE_INFINITY, { maxFiles: Number.POSITIVE_INFINITY })
    assert.equal(collected.files.length, 420)
    assert.deepEqual(collected.assets, [], 'no file is big enough to become an asset')
    assert.equal(collected.truncated, false, 'the push path must never truncate')
    assert.equal(collected.complete, true)
    assert.deepEqual(collected.droppedByBudget, [])
    assert.ok(collected.totals.bytes > 12 * 1024 * 1024, `collected ${collected.totals.bytes} bytes`)

    const chunks = chunkFiles(collected.files)
    assert.ok(chunks.length >= 2, `chunks=${chunks.length}`)
    const paths = []
    for (const chunk of chunks) {
      assert.ok(chunk.files.length <= MAX_FILES_PER_COMMIT)
      paths.push(...chunk.files.map((file) => file.path))
    }
    assert.equal(paths.length, 420, 'no file is lost between batches')
    assert.equal(new Set(paths).size, 420, 'no file appears twice')
    assert.deepEqual(paths.slice().sort(), collected.files.map((file) => file.path).sort())
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
