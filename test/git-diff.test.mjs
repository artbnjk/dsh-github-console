/**
 * F-09b · the line diff behind the panel's side-by-side view.
 *
 * Pure function, pure test: no fixture repository, no host, two strings. That is
 * the point of moving the algorithm into lib/git-diff.mjs (and of putting it in
 * `PURE_MODULES`) — the part that can produce a wrong-but-plausible diff is the
 * part that needs no I/O to exercise.
 *
 * Every test asserts on the *shape the UI reads* (aligned rows with both line
 * numbers), not on a unified patch string, because re-parsing a patch in the
 * client is exactly the work this module exists to remove. The invariants that
 * matter are asserted for every case: the non-`add` rows reproduce the left side
 * verbatim, the non-`del` rows reproduce the right side.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { DIFF_LIMITS, diffSides, splitLines } from '../lib/git-diff.mjs'

const leftText = (diff) => diff.rows.filter((row) => row.type !== 'add').map((row) => row.left)
const rightText = (diff) => diff.rows.filter((row) => row.type !== 'del').map((row) => row.right)

/** Both sides must be reconstructible from the rows alone. */
function assertAligned(diff, left, right) {
  const leftLines = splitLines(left)
  const rightLines = splitLines(right)
  const leftSide = leftText(diff)
  const rightSide = rightText(diff)
  assert.equal(leftSide.length, leftLines.length)
  assert.equal(rightSide.length, rightLines.length)
  leftSide.forEach((entry, index) => {
    assert.equal(entry.text, leftLines[index])
    assert.equal(entry.line, index + 1)
  })
  rightSide.forEach((entry, index) => {
    assert.equal(entry.text, rightLines[index])
    assert.equal(entry.line, index + 1)
  })
}

test('an added line is one add row that leaves the left column empty', () => {
  const diff = diffSides('a\nb\n', 'a\nx\nb\n')
  assert.equal(diff.tooLarge, false)
  assert.equal(diff.identical, false)
  assert.deepEqual(diff.counts, { add: 1, del: 0, context: 2 })
  assert.deepEqual(diff.rows[1], { type: 'add', left: null, right: { line: 2, text: 'x' } })
  assertAligned(diff, 'a\nb\n', 'a\nx\nb\n')
})

test('a deleted line is one del row that leaves the right column empty', () => {
  const diff = diffSides('a\nb\nc\n', 'a\nc\n')
  assert.deepEqual(diff.counts, { add: 0, del: 1, context: 2 })
  assert.deepEqual(diff.rows[1], { type: 'del', left: { line: 2, text: 'b' }, right: null })
  // The right column keeps counting from its own side: `c` is line 2 there, not 3.
  assert.deepEqual(diff.rows[2], { type: 'context', left: { line: 3, text: 'c' }, right: { line: 2, text: 'c' } })
})

test('a modification pairs a del row with an add row, so the columns stay aligned', () => {
  const diff = diffSides('a\nb\nc\n', 'a\nB\nc\n')
  assert.deepEqual(diff.rows.map((row) => row.type), ['context', 'del', 'add', 'context'])
  assertAligned(diff, 'a\nb\nc\n', 'a\nB\nc\n')
})

test('a mixed edit is minimal: the unchanged middle is context, not delete-then-add', () => {
  const left = 'one\ntwo\nthree\nfour\nfive\n'
  const right = 'one\nTWO\nthree\nfour\nfive\nsix\n'
  const diff = diffSides(left, right)
  // Two edits, two context blocks: `two`→`TWO` and the appended `six`.
  assert.deepEqual(diff.counts, { add: 2, del: 1, context: 4 })
  assertAligned(diff, left, right)
})

test('CRLF against LF is not a whole-file rewrite', () => {
  // This machine's checkout is CRLF (git-for-windows defaults `core.autocrlf=true`)
  // while the blob in `.git/` is LF, so the *normal* case for this panel is one
  // side with CRLF and one without. A byte-wise comparison would report every line
  // deleted and every line added; that is the defect this test pins.
  const crlf = 'alpha\r\nbeta\r\ngamma\r\n'
  const lf = 'alpha\nbeta\ngamma\n'
  const diff = diffSides(crlf, lf)
  assert.equal(diff.identical, true)
  assert.deepEqual(diff.counts, { add: 0, del: 0, context: 3 })

  const edited = diffSides(crlf, 'alpha\nBETA\ngamma\n')
  assert.deepEqual(edited.counts, { add: 1, del: 1, context: 2 })
  // The text carried to the UI has no stray \r either.
  assert.equal(edited.rows[0].left.text, 'alpha')
})

test('a lone \\r inside a line is content, not a line ending', () => {
  const diff = diffSides('a\rb\n', 'a\rb\n')
  assert.equal(diff.identical, true)
  assert.equal(diff.rows[0].left.text, 'a\rb')
})

test('a file with a NUL byte is binary and is not compared at all', () => {
  assert.deepEqual(diffSides(Buffer.from([0x61, 0x00, 0x62]), 'text'), { binary: true })
  assert.deepEqual(diffSides('text', 'a\u0000b'), { binary: true })
  // Binary is answered before the size limits: a 2 MiB binary is still "binary".
  const big = Buffer.concat([Buffer.alloc(2 * 1024 * 1024, 0x61), Buffer.from([0])])
  assert.equal(diffSides(big, '').binary, true)
})

test('two empty files are identical and produce no rows', () => {
  const diff = diffSides('', '')
  assert.deepEqual(diff.rows, [])
  assert.equal(diff.identical, true)
  assert.deepEqual(diff.lines, { left: 0, right: 0 })
})

test('an empty file against one line is one add, and an empty line is a line', () => {
  const added = diffSides('', 'x\n')
  assert.deepEqual(added.rows, [{ type: 'add', left: null, right: { line: 1, text: 'x' } }])
  // `\n` is one empty line, not zero lines: an emptied file must not read as empty.
  const blank = diffSides('', '\n')
  assert.deepEqual(blank.rows, [{ type: 'add', left: null, right: { line: 1, text: '' } }])
  assert.equal(diffSides('a\n', 'a\n').identical, true)
})

test('a missing final newline does not change the last line', () => {
  const diff = diffSides('a\nb', 'a\nb\n')
  assert.equal(diff.identical, true)
  assert.equal(diff.rows[1].left.text, 'b')
  // Single-line, no newline either side.
  assert.equal(diffSides('only', 'only').identical, true)
})

test('over the line limit the answer is "not compared", never a truncated diff', () => {
  const many = `${Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n')}\n`
  const diff = diffSides(many, 'line 0\n', { maxLines: 10 })
  assert.equal(diff.tooLarge, true)
  assert.equal(diff.reason, 'lines')
  assert.equal(diff.limit, 10)
  assert.equal(diff.lines, 12)
  assert.equal(diff.rows, undefined)
  assert.equal(diff.binary, false)
})

test('over the byte limit the answer is "not compared", and says which side', () => {
  const big = 'x'.repeat(64)
  const diff = diffSides(big, 'y', { maxBytes: 32 })
  assert.equal(diff.tooLarge, true)
  assert.equal(diff.reason, 'bytes')
  assert.equal(diff.side, 'left')
  assert.equal(diff.bytes, 64)
  assert.equal(diff.rows, undefined)
})

test('a wholly different file is refused by the edit budget, not drawn as 4,000 rows', () => {
  const left = Array.from({ length: 20 }, (_, i) => `a${i}`).join('\n')
  const right = Array.from({ length: 20 }, (_, i) => `b${i}`).join('\n')
  const diff = diffSides(left, right, { maxEdits: 5 })
  assert.equal(diff.tooLarge, true)
  assert.equal(diff.reason, 'edits')
  assert.equal(diff.limit, 5)
})

test('the edit budget is spent on the edited middle only, so a big file with one change passes', () => {
  // 4,000 identical lines with one edit in the middle: the prefix/suffix trim means
  // the walk sees three lines, not four thousand. Without the trim this would hit
  // the default budget and report "not compared" for a one-line change.
  const lines = Array.from({ length: DIFF_LIMITS.maxLines }, (_, i) => `line ${i}`)
  const edited = lines.slice()
  edited[2000] = 'changed'
  const diff = diffSides(`${lines.join('\n')}\n`, `${edited.join('\n')}\n`)
  assert.equal(diff.tooLarge, false)
  assert.deepEqual(diff.counts, { add: 1, del: 1, context: DIFF_LIMITS.maxLines - 1 })
})

test('the default limits are the ones the panel quotes', () => {
  assert.equal(DIFF_LIMITS.maxBytes, 1024 * 1024)
  assert.equal(DIFF_LIMITS.maxLines, 4000)
  assert.ok(DIFF_LIMITS.maxEdits > 0 && DIFF_LIMITS.maxEdits < DIFF_LIMITS.maxLines)
})

test('the module stays pure: no import at all', async () => {
  const fs = await import('node:fs')
  const source = fs.readFileSync(new URL('../lib/git-diff.mjs', import.meta.url), 'utf8')
  assert.equal(/^\s*import\s/m.test(source), false)
})
