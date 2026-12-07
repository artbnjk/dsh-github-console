/**
 * D-06 · the batch partition (`lib/chunk.mjs`).
 *
 * The partition is the contract that makes a hinted in several commits safe:
 * every file appears exactly once, every batch stays under both GitHub limits, a
 * single file larger than a whole batch gets a batch of its own instead of an
 * endless flush, and the same input always produces the same batches (a report
 * that says "push 2/3" has to mean something on the next run too).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { MAX_BYTES_PER_COMMIT, MAX_FILES_PER_COMMIT, chunkFiles, chunkSummary } from '../lib/chunk.mjs'

function file(filePath, bytes = 10) {
  return { path: filePath, content: Buffer.alloc(bytes, 'x'), mode: '100644' }
}

test('exactly at the file limit stays one batch, one more file starts a second', () => {
  const exact = Array.from({ length: MAX_FILES_PER_COMMIT }, (_, index) => file(`f${index}.js`))
  assert.equal(chunkFiles(exact).length, 1)

  const over = [...exact, file('one-more.js')]
  assert.equal(chunkFiles(over).length, 2)
  assert.equal(chunkFiles(over)[1].files.length, 1)
})

test('exactly at the byte limit stays one batch, one more byte starts a second', () => {
  const half = Math.floor(MAX_BYTES_PER_COMMIT / 2)
  const pair = [file('a.bin', half), file('b.bin', MAX_BYTES_PER_COMMIT - half)]
  assert.equal(pair[0].content.length + pair[1].content.length, MAX_BYTES_PER_COMMIT)
  const one = chunkFiles(pair)
  assert.equal(one.length, 1)
  assert.equal(one[0].bytes, MAX_BYTES_PER_COMMIT)

  const two = chunkFiles([...pair, file('c.bin', 1)])
  assert.equal(two.length, 2)
  assert.equal(two[1].files.length, 1)
})

test('files are aggregated by directory and the partition is order-stable', () => {
  const files = [file('src/b.js'), file('src/a.js'), file('README.md'), file('src/nested/c.js'), file('.github/workflows/ci.yml')]
  const chunks = chunkFiles(files, { maxFilesPerCommit: 2 })
  // Directories sorted by codepoint order: '' (root) → '.github/workflows' →
  // 'src' → 'src/nested'. With a cap of two files, the root file and the workflow
  // share the first batch; files inside one directory keep their input order.
  assert.deepEqual(
    chunks.map((chunk) => chunk.files.map((item) => item.path)),
    [['README.md', '.github/workflows/ci.yml'], ['src/b.js', 'src/a.js'], ['src/nested/c.js']],
  )
  // Same input, same partition, in a second independent call.
  assert.deepEqual(
    chunkFiles(files, { maxFilesPerCommit: 2 }).map((chunk) => chunk.files.map((item) => item.path)),
    chunks.map((chunk) => chunk.files.map((item) => item.path)),
  )
})

test('1200 files keep every file and stay under both caps', () => {
  const files = Array.from({ length: 1200 }, (_, index) => file(`src/d${String(index % 12).padStart(2, '0')}/f${index}.js`, 100))
  const chunks = chunkFiles(files)
  assert.equal(chunks.length, Math.ceil(1200 / MAX_FILES_PER_COMMIT))
  const seen = new Set()
  for (const chunk of chunks) {
    assert.ok(chunk.files.length <= MAX_FILES_PER_COMMIT, `batch of ${chunk.files.length} files`)
    assert.ok(chunk.bytes <= MAX_BYTES_PER_COMMIT, `batch of ${chunk.bytes} bytes`)
    for (const item of chunk.files) {
      assert.equal(seen.has(item.path), false, `duplicate ${item.path}`)
      seen.add(item.path)
    }
  }
  assert.equal(seen.size, 1200, 'every file is in exactly one batch')
  assert.equal(chunkSummary(chunks).files, 1200)
  assert.equal(chunkSummary(chunks).batches, chunks.length)
})

test('a single file larger than the byte budget gets its own batch', () => {
  const huge = file('huge.bin', MAX_BYTES_PER_COMMIT + 1)
  const chunks = chunkFiles([file('small.js'), huge, file('also-small.js')])
  assert.equal(chunks.length, 3)
  assert.deepEqual(chunks[1].files.map((item) => item.path), ['huge.bin'])
  assert.equal(chunks[1].bytes, MAX_BYTES_PER_COMMIT + 1)
})

test('an empty input produces no batches', () => {
  assert.deepEqual(chunkFiles([]), [])
  assert.deepEqual(chunkFiles(undefined), [])
})
