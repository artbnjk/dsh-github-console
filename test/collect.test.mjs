import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { collectFiles } from '../lib/collect.mjs'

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

test('collectFiles counts oversized files as skipped', async () => {
  const dir = await fixture({ 'big.bin': 'x'.repeat(2048), 'small.js': 'ok' })
  const collected = await collectFiles(dir, 4 * 1024 * 1024, { maxFileBytes: 1024 })
  assert.deepEqual(collected.files.map((file) => file.path), ['small.js'])
  assert.equal(collected.skipped, 1)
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
