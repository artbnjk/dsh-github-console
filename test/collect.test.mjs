import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { MAX_FILES, collectFiles } from '../lib/collect.mjs'

async function fixture(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dgc-fixture-'))
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(dir, relative)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, content)
  }
  return dir
}

test('collectFiles refuses credential files and keeps the rest', async () => {
  const dir = await fixture({
    'package.json': '{"name":"x"}',
    'index.js': 'export {}',
    '.env': 'TOKEN=1',
    '.npmrc': '//registry',
    'nested/server.pem': 'PEM',
    'node_modules/dep/index.js': 'ignored',
  })
  const collected = await collectFiles(dir, 4 * 1024 * 1024)
  const paths = collected.files.map((file) => file.path).sort()
  assert.deepEqual(paths, ['index.js', 'package.json'])
  assert.deepEqual(collected.denied.sort(), ['.env', '.npmrc', 'nested/server.pem'])
  await fs.rm(dir, { recursive: true, force: true })
})

test('collectFiles marks truncation instead of dropping files silently', async () => {
  const files = {}
  for (let i = 0; i < 8; i++) files[`f${i}.js`] = 'x'
  const dir = await fixture(files)
  const collected = await collectFiles(dir, 4 * 1024 * 1024, { maxFiles: 3 })
  assert.equal(collected.files.length, 3)
  assert.equal(collected.truncated, true)
  await fs.rm(dir, { recursive: true, force: true })
})

test('collectFiles routes oversized files into assets instead of dropping them', async () => {
  // D-06: a file over the tree budget used to increment an invisible `skipped`
  // counter while preflight still said "ready". It is now a Release asset.
  const dir = await fixture({ 'big.bin': 'x'.repeat(2048), 'small.js': 'ok' })
  const collected = await collectFiles(dir, 4 * 1024 * 1024, { maxRepoFileBytes: 1024 })
  assert.deepEqual(collected.files.map((file) => file.path), ['small.js'])
  assert.deepEqual(collected.assets.map((file) => file.path), ['big.bin'])
  assert.equal(collected.skipped, undefined, 'the silent counter must be gone')
  assert.equal(collected.complete, true)
  assert.equal(collected.totals.assets, 1)
  await fs.rm(dir, { recursive: true, force: true })
})

test('size is the only asset criterion: a small binary stays a repository file', async () => {
  // The regression this test exists for: classifying by extension threw a
  // README icon and every market screenshot out of the repository.
  const dir = await fixture({
    'assets/logo.png': 'not-really-a-png',
    'docs/manual.pdf': 'not-really-a-pdf',
    'icon.svg': '<svg/>',
    'index.js': 'export {}',
  })
  const collected = await collectFiles(dir, 4 * 1024 * 1024)
  assert.deepEqual(collected.files.map((file) => file.path).sort(), [
    'assets/logo.png',
    'docs/manual.pdf',
    'icon.svg',
    'index.js',
  ])
  assert.deepEqual(collected.assets, [], 'a 12-byte "png" is not an asset')
  await fs.rm(dir, { recursive: true, force: true })
})

test('a multi-megabyte file is still a repository file under the default 20 MiB threshold', async () => {
  const dir = await fixture({ 'blob.png': 'x'.repeat(2 * 1024 * 1024), 'index.js': 'export {}' })
  const collected = await collectFiles(dir, Number.POSITIVE_INFINITY)
  assert.deepEqual(collected.files.map((file) => file.path).sort(), ['blob.png', 'index.js'])
  assert.deepEqual(collected.assets, [])
  assert.ok(collected.totals.bytes > 2 * 1024 * 1024)
  await fs.rm(dir, { recursive: true, force: true })
})

test('a finite byte budget reports every dropped file and marks the collection incomplete', async () => {
  const dir = await fixture({ 'a.js': 'x'.repeat(10), 'b.js': 'y'.repeat(10), 'c.js': 'z'.repeat(10) })
  const collected = await collectFiles(dir, 12)
  assert.deepEqual(collected.files.map((file) => file.path), ['a.js'])
  assert.deepEqual(collected.droppedByBudget.map((item) => item.path), ['b.js', 'c.js'])
  assert.equal(collected.complete, false)
  await fs.rm(dir, { recursive: true, force: true })
})

test('maxFiles: Infinity never truncates, which is what the push path uses', async () => {
  const files = {}
  for (let index = 0; index < MAX_FILES + 5; index += 1) files[`f${String(index).padStart(4, '0')}.js`] = 'x'
  const dir = await fixture(files)
  const collected = await collectFiles(dir, Number.POSITIVE_INFINITY, { maxFiles: Number.POSITIVE_INFINITY })
  assert.equal(collected.files.length, MAX_FILES + 5)
  assert.equal(collected.truncated, false)
  assert.equal(collected.complete, true)
  await fs.rm(dir, { recursive: true, force: true })
})

test('collectFiles keeps the executable bit', { skip: process.platform === 'win32' ? 'chmod is a no-op on Windows' : false }, async () => {
  const dir = await fixture({ 'bin/run.sh': '#!/bin/sh\necho hi\n', 'index.js': 'export {}' })
  await fs.chmod(path.join(dir, 'bin/run.sh'), 0o755)
  const collected = await collectFiles(dir, 4 * 1024 * 1024)
  const script = collected.files.find((file) => file.path === 'bin/run.sh')
  const entry = collected.files.find((file) => file.path === 'index.js')
  assert.equal(script.mode, '100755')
  assert.equal(entry.mode, '100644')
  await fs.rm(dir, { recursive: true, force: true })
})

test('collectFiles refuses every credential file name the publish rules list', async () => {
  // Matched by name (lib/pure.mjs:12-21), never by content: a key file with an
  // unusual body is still a key file.
  const denied = [
    '.env',
    '.env.production',
    '.npmrc',
    '.netrc',
    'id_rsa',
    'id_ed25519.pub',
    'server.pem',
    'release.p12',
    'keystore.jks',
    'credentials.json',
    'secrets.yaml',
  ]
  const files = { 'index.js': 'export {}', 'README.md': '# x' }
  for (const name of denied) files[name] = 'placeholder body'
  const dir = await fixture(files)
  const collected = await collectFiles(dir, 4 * 1024 * 1024)
  assert.deepEqual(collected.files.map((file) => file.path).sort(), ['README.md', 'index.js'])
  assert.deepEqual(collected.denied.slice().sort(), denied.slice().sort())
  assert.equal(collected.truncated, false)
  await fs.rm(dir, { recursive: true, force: true })
})

test('a large credential file is denied first, never demoted to a release asset', async () => {
  // Classification order is fixed (D-06): sensitive name → size → budget.
  const dir = await fixture({ 'huge.pem': 'x'.repeat(4096), 'index.js': 'export {}' })
  const collected = await collectFiles(dir, 4 * 1024 * 1024, { maxRepoFileBytes: 1024 })
  assert.deepEqual(collected.denied, ['huge.pem'])
  assert.deepEqual(collected.assets, [])
  await fs.rm(dir, { recursive: true, force: true })
})

test('collectFiles stops at the default file cap and reports truncation', async () => {
  // The cap is a hard stop, not a silent slice: `truncated` is what preflight
  // turns into a visible warning.
  const files = {}
  for (let index = 0; index < MAX_FILES + 2; index += 1) files[`f${String(index).padStart(4, '0')}.js`] = 'x'
  const dir = await fixture(files)
  const collected = await collectFiles(dir, 64 * 1024 * 1024)
  assert.equal(collected.files.length, MAX_FILES)
  assert.equal(collected.truncated, true)
  // Alphabetical walk order: the first MAX_FILES in name order survive.
  assert.equal(collected.files[0].path, 'f0000.js')
  assert.equal(collected.files[MAX_FILES - 1].path, `f${String(MAX_FILES - 1).padStart(4, '0')}.js`)
  await fs.rm(dir, { recursive: true, force: true })
})
