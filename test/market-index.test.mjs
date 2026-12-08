/**
 * The local copy of the market index (D-09/D-16).
 *
 * 0.10.0 and 0.10.1 shipped a `persistLocalIndex` that was an empty wrapper around
 * an inner function reading `cfg` without receiving it: every call threw
 * "cfg is not defined" and both call sites swallowed it, so the repository copy
 * advanced while the local file kept the previous release's pin. These tests exist
 * so that class of bug cannot come back silently: they call the exported function
 * and read the bytes back.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { persistLocalIndex } from '../lib/market.mjs'
import { normalizeConfig } from '../lib/context.mjs'

const DOC = {
  format: 1,
  title: 'index',
  plugins: [{ name: 'demo', versions: [{ version: '1.2.3', source: { type: 'git', commit: 'b8ed57d' } }] }],
}

test('persistLocalIndex writes <dir>/<marketIndexPath> with the given document', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dgh-index-'))
  const cfg = normalizeConfig({})
  const target = await persistLocalIndex(cfg, dir, DOC)
  assert.equal(target, path.join(dir, cfg.marketIndexPath))
  const written = JSON.parse(await fs.readFile(target, 'utf8'))
  assert.deepEqual(written, DOC)
  // A trailing newline keeps the committed file and the local copy byte-identical.
  const raw = await fs.readFile(target, 'utf8')
  assert.ok(raw.endsWith('\n'), 'file ends with a newline')
  await fs.rm(dir, { recursive: true, force: true })
})

test('persistLocalIndex creates a missing nested directory', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dgh-index-'))
  const cfg = normalizeConfig({ marketIndexPath: 'nested/deeper/index.json' })
  const target = await persistLocalIndex(cfg, dir, DOC)
  assert.equal(target, path.join(dir, 'nested', 'deeper', 'index.json'))
  assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), DOC)
  await fs.rm(dir, { recursive: true, force: true })
})

test('persistLocalIndex is a single function, not a wrapper around a broken inner one', async () => {
  // The bug shape: the exported symbol was an outer function with an empty body
  // that returned the inner function's undefined result. Calling it must now either
  // write the file or throw — never resolve to undefined.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dgh-index-'))
  const cfg = normalizeConfig({})
  const result = await persistLocalIndex(cfg, dir, DOC)
  assert.equal(typeof result, 'string')
  assert.notEqual(result, undefined)
  // A missing cfg is a programming error and must reject, not silently no-op.
  await assert.rejects(() => persistLocalIndex(undefined, dir, DOC))
  await fs.rm(dir, { recursive: true, force: true })
})
