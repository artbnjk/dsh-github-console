/**
 * Line-level diff for the panel's side-by-side view (F-09b).
 *
 * Pure: no `node:fs`, no `node:path`, no host, no repository. Both sides arrive as
 * bytes and leave as rows, which is what lets the algorithm — the part with the
 * worst failure mode — be unit-tested with nothing but strings. Reading the two
 * sides (HEAD's blob, the index's blob, the worktree file) is the caller's job;
 * lib/git-local.mjs does it for the panel.
 *
 * Output is **aligned rows, not a unified patch**:
 *
 *   { type: 'context' | 'del' | 'add', left: { line, text } | null, right: … | null }
 *
 * A `del` row has an empty right side and an `add` row an empty left side, so a UI
 * can render two columns by reading one array instead of parsing a patch string it
 * did not write. Line numbers are 1-based, per side.
 *
 * Three answers, never a silent one:
 *
 *   { binary: true }                          a NUL byte: not text, not compared
 *   { binary: false, tooLarge: true, … }      over a limit: **not compared**, and
 *                                             says which limit and the real size
 *   { binary: false, tooLarge: false, rows }  compared
 *
 * "Not compared" is deliberately a different answer from "no differences": the
 * panel must be able to say 「文件过大未比对」 instead of showing an empty diff,
 * which reads as "identical". Nothing here truncates a comparison halfway.
 *
 * CRLF: each line loses one trailing `\r` before comparison, so a file checked out
 * with `core.autocrlf=true` (git-for-windows' default, and this machine) diffs
 * against the LF blob it was committed from **line by line**, not as "every line
 * deleted, every line added". The same bytes-vs-blob problem is why
 * `lib/git-read.mjs:blobMatches()` accepts both forms.
 */

/** Limits in one place, so a test and the panel quote the same numbers. */
export const DIFF_LIMITS = Object.freeze({
  // Per side. Past this the answer is "not compared", not a partial diff.
  maxBytes: 1024 * 1024,
  maxLines: 4000,
  // Edits (insertions + deletions) the Myers walk may spend. Common prefix and
  // suffix are trimmed first, so a one-line change in a 4,000-line file costs 2.
  // A file that is *wholly* different is not a useful side-by-side diff anyway;
  // saying so beats spending 10^7 steps to draw it.
  maxEdits: 1500,
})

/**
 * A side as an array of lines, CRLF folded to LF. An empty side is zero lines —
 * not one empty line — so "empty file" cannot read as "one line changed". The
 * final newline is not modelled (a file's last line is a line either way), which
 * is why `\ No newline at end of file` has no counterpart here.
 */
export function splitLines(value) {
  const text = typeof value === 'string' ? value : Buffer.isBuffer(value) ? value.toString('utf8') : ''
  if (!text) return []
  const parts = text.split('\n')
  if (parts[parts.length - 1] === '') parts.pop()
  return parts.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

function bytesOf(value) {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
  if (Buffer.isBuffer(value)) return value.length
  return 0
}

function isBinary(value) {
  if (Buffer.isBuffer(value)) return value.includes(0)
  if (typeof value === 'string') return value.includes('\0')
  return false
}

const emptySide = (bytes) => ({ binary: false, tooLarge: true, bytes, lines: 0 })

/**
 * Myers' O((N+M)D) greedy walk over the differing middle. Returns `null` when the
 * edit budget is exhausted — never a guess. The trace is stored per `d` as a
 * window wide enough for that step (`2d+3` ints), so memory stays O(D²) *of the
 * trimmed region only* instead of O((N+M)·D).
 */
function editScript(left, right, maxEdits) {
  const n = left.length
  const m = right.length
  const max = n + m
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace = []
  let done = -1
  for (let d = 0; d <= max && done < 0; d += 1) {
    if (d > maxEdits) return null
    trace.push(v.slice(offset - d - 1, offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
      // Step right (an insertion) unless the diagonal below is strictly better.
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1
      let y = x - k
      while (x < n && y < m && left[x] === right[y]) {
        x += 1
        y += 1
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        done = d
        break
      }
    }
  }
  if (done < 0) return null

  // Walk the trace back, longest common subsequence first.
  const steps = []
  let x = n
  let y = m
  for (let d = trace.length - 1; d >= 0; d -= 1) {
    const window = trace[d]
    const at = (k) => window[k + d + 1]
    const k = x - y
    const previousK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const previousX = at(previousK)
    const previousY = previousX - previousK
    while (x > previousX && y > previousY) {
      steps.push('=')
      x -= 1
      y -= 1
    }
    if (d === 0) break
    if (x === previousX) {
      steps.push('+')
      y -= 1
    } else {
      steps.push('-')
      x -= 1
    }
  }
  while (x > 0 && y > 0) {
    steps.push('=')
    x -= 1
    y -= 1
  }
  while (x > 0) {
    steps.push('-')
    x -= 1
  }
  while (y > 0) {
    steps.push('+')
    y -= 1
  }
  return steps.reverse()
}

/**
 * The two sides as aligned rows. `options` may lower the limits (tests use it to
 * reach each boundary without building a megabyte), never raise them.
 */
export function diffSides(left, right, options = {}) {
  if (isBinary(left) || isBinary(right)) return { binary: true }
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : DIFF_LIMITS.maxBytes
  const maxLines = Number.isFinite(options.maxLines) ? options.maxLines : DIFF_LIMITS.maxLines
  const maxEdits = Number.isFinite(options.maxEdits) ? options.maxEdits : DIFF_LIMITS.maxEdits
  const leftBytes = bytesOf(left)
  const rightBytes = bytesOf(right)
  if (leftBytes > maxBytes) return { ...emptySide(leftBytes), side: 'left', reason: 'bytes', limit: maxBytes }
  if (rightBytes > maxBytes) return { ...emptySide(rightBytes), side: 'right', reason: 'bytes', limit: maxBytes }
  const leftLines = splitLines(left)
  const rightLines = splitLines(right)
  if (leftLines.length > maxLines) return { ...emptySide(leftBytes), lines: leftLines.length, side: 'left', reason: 'lines', limit: maxLines }
  if (rightLines.length > maxLines) {
    return { ...emptySide(rightBytes), lines: rightLines.length, side: 'right', reason: 'lines', limit: maxLines }
  }

  // Trim what both sides already share, so the walk (and its trace) sees only the
  // edited region. Without this a single append to a 4,000-line file would walk
  // 4,000 diagonals to say what the first comparison already knew.
  const head = Math.min(leftLines.length, rightLines.length)
  let prefix = 0
  while (prefix < head && leftLines[prefix] === rightLines[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < head - prefix &&
    leftLines[leftLines.length - 1 - suffix] === rightLines[rightLines.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const middleLeft = leftLines.slice(prefix, leftLines.length - suffix)
  const middleRight = rightLines.slice(prefix, rightLines.length - suffix)
  const steps = middleLeft.length === 0 && middleRight.length === 0 ? [] : editScript(middleLeft, middleRight, maxEdits)
  if (steps === null) {
    return {
      binary: false,
      tooLarge: true,
      reason: 'edits',
      limit: maxEdits,
      bytes: leftBytes + rightBytes,
      lines: leftLines.length + rightLines.length,
    }
  }

  const rows = []
  const counts = { add: 0, del: 0, context: 0 }
  let before = 0
  for (; before < prefix; before += 1) {
    rows.push({ type: 'context', left: { line: before + 1, text: leftLines[before] }, right: { line: before + 1, text: leftLines[before] } })
    counts.context += 1
  }
  let leftAt = prefix
  let rightAt = prefix
  for (const step of steps) {
    if (step === '=') {
      rows.push({ type: 'context', left: { line: leftAt + 1, text: leftLines[leftAt] }, right: { line: rightAt + 1, text: rightLines[rightAt] } })
      counts.context += 1
      leftAt += 1
      rightAt += 1
    } else if (step === '-') {
      rows.push({ type: 'del', left: { line: leftAt + 1, text: leftLines[leftAt] }, right: null })
      counts.del += 1
      leftAt += 1
    } else {
      rows.push({ type: 'add', left: null, right: { line: rightAt + 1, text: rightLines[rightAt] } })
      counts.add += 1
      rightAt += 1
    }
  }
  for (let at = leftLines.length - suffix; at < leftLines.length; at += 1) {
    const rightLine = rightLines[rightAt]
    rows.push({ type: 'context', left: { line: at + 1, text: leftLines[at] }, right: { line: rightAt + 1, text: rightLine } })
    counts.context += 1
    rightAt += 1
  }
  return {
    binary: false,
    tooLarge: false,
    rows,
    counts,
    identical: counts.add === 0 && counts.del === 0,
    lines: { left: leftLines.length, right: rightLines.length },
    bytes: { left: leftBytes, right: rightBytes },
  }
}
