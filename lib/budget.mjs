/**
 * F-15: a ceiling on what one tool call hands back.
 *
 * Why this exists at all: the host imposes no byte limit on a tool result, and
 * the DSL documentation says so explicitly ("PTC intermediate values are not
 * capped"). One `gh_repos#tree` of a large repository or one `gh_actions#log`
 * tail can therefore arrive as megabytes and cost the whole conversation its
 * context. F-15 called this the highest value-per-line item, and it is: the tool
 * is not changed, the answer is.
 *
 * The rules, all of them deliberate:
 *
 * 1. **Shrink, do not guess.** Arrays lose their tail, long strings lose their
 *    tail — largest slot first, by binary search — until the answer fits. Nothing
 *    is reordered, renamed or summarized, so a caller still reads every field
 *    name the tool promised.
 * 2. **Say what was cut.** The answer grows a `truncated` key carrying the limit,
 *    the final size, the original size and one entry per cut slot with `kept` and
 *    `had`. `had` is the length of the page that arrived; it is **not** the total
 *    on the server, and `total: null` says so rather than inventing a number.
 * 3. **The note counts against the ceiling.** A budget that ignores the size of
 *    its own explanation overshoots exactly when it matters. Every measurement
 *    here is of the finished answer, note included.
 * 4. **The projection is JSON.** The caller receives JSON anyway, so measuring a
 *    JSON tree is measuring the answer. A value JSON cannot express (a cycle, a
 *    BigInt) is returned unchanged instead of being destroyed.
 * 5. **Never throw.** An overrun degrades the answer, not the call.
 *
 * No imports at all, so the boundary cases are unit-testable with no host and no
 * network (test/output-budget.test.mjs).
 */

/** 24 KB: large enough for a page of issues, small enough to stay cheap. */
export const DEFAULT_BUDGET_BYTES = 24 * 1024
/** Below this a string is not worth cutting; above it, its tail is. */
const STRING_FLOOR = 400
/** How deep the walker looks for cuttable slots. */
const MAX_DEPTH = 4
/** Rounds of "cut the biggest slot" before giving up (a bound, not a target). */
const MAX_ROUNDS = 64

function bytesOf(value) {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? 0 : Buffer.byteLength(text, 'utf8')
  } catch {
    return 0
  }
}

/** A JSON-safe copy: exactly what the caller would have received. */
function toJson(value) {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? null : JSON.parse(text)
  } catch {
    return null
  }
}

function readAt(root, path) {
  let node = root
  for (const step of path) {
    if (node === null || typeof node !== 'object') return undefined
    node = node[step]
  }
  return node
}

/** Does this slot still hold something cuttable, or was it emptied earlier? */
function cuttable(tree, slot) {
  const current = readAt(tree, slot.path)
  if (slot.kind === 'array') return Array.isArray(current) && current.length > 1
  return typeof current === 'string' && current.length > 0
}

/** Every candidate slot with its byte weight, largest first. */
function slotsOf(root) {
  const slots = []
  const walk = (node, path, depth) => {
    if (depth > MAX_DEPTH || node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      if (node.length > 1) slots.push({ path, kind: 'array', size: node.length, weight: bytesOf(node) })
      // An array of objects is walked through its first element only: cutting the
      // array is what saves bytes, and 500 siblings would add 500 identical paths.
      if (node.length) walk(node[0], [...path, 0], depth + 1)
      return
    }
    for (const [key, child] of Object.entries(node)) {
      if (typeof child === 'string' && child.length > STRING_FLOOR) {
        slots.push({ path: [...path, key], kind: 'string', size: child.length, weight: bytesOf(child) })
      } else {
        walk(child, [...path, key], depth + 1)
      }
    }
  }
  walk(root, [], 0)
  return slots.sort((a, b) => b.weight - a.weight)
}

/** A copy of `tree` whose slot is cut to `keep` elements or characters. */
function projected(tree, slot, keep) {
  const original = readAt(tree, slot.path)
  if (slot.kind === 'array') {
    if (!Array.isArray(original)) return tree
    const cut = original.slice(0, keep)
    // The root slot has no holder: the cut list *is* the new tree.
    if (!slot.path.length) return cut
    const copy = structuredClone(tree)
    const holder = readAt(copy, slot.path.slice(0, -1))
    if (!holder || typeof holder !== 'object') return tree
    holder[slot.path[slot.path.length - 1]] = cut
    return copy
  }
  if (typeof original !== 'string') return tree
  if (!slot.path.length) return original.slice(0, keep)
  const copy = structuredClone(tree)
  const holder = readAt(copy, slot.path.slice(0, -1))
  if (!holder || typeof holder !== 'object') return tree
  holder[slot.path[slot.path.length - 1]] = original.slice(0, keep)
  return copy
}

/** The largest keep-size for one slot whose finished answer still fits. */
function bestKept(tree, slot, limit, envelopeOf) {
  const original = readAt(tree, slot.path)
  const size = original.length
  let low = 0
  let high = size
  let best = 0
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    if (bytesOf(envelopeOf(projected(tree, slot, mid))) <= limit) {
      best = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return best
}

/**
 * The public entry point: the value to return, and the note that travelled with
 * it (`null` when nothing was cut). The note is inside the returned value, so the
 * caller usually wants `value` alone — see `withBudgetNote`.
 */
export function applyBudget(result, limit = DEFAULT_BUDGET_BYTES) {
  const tree = toJson(result)
  // A value JSON cannot express is returned as it is: destroying it to fit a
  // byte count would be worse than handing back something the caller already had.
  if (tree === null) return { value: result, truncated: null }
  const originalBytes = bytesOf(tree)
  if (originalBytes <= limit) return { value: result, truncated: null }

  const objectRoot = tree !== null && typeof tree === 'object' && !Array.isArray(tree)
  // One entry per slot, updated in place. Appending a fresh entry on every round
  // would make the note grow while it is being measured, which is a feedback loop
  // that never converges: it trimmed the same string sixty times and landed on the
  // last-resort envelope. A Map keyed by path is stable by construction.
  const dropped = new Map()
  const record = (slot, kept, had) => {
    const key = `${slot.kind}:${slot.path.join('.') || '(root)'}`
    const previous = dropped.get(key)
    dropped.set(key, {
      path: slot.path.join('.') || '(root)',
      kind: slot.kind,
      kept,
      // The first length seen is the one that arrived, not the one before this cut.
      had: previous ? previous.had : had,
    })
  }
  const note = () => ({
    limitBytes: limit,
    bytes: 0,
    originalBytes,
    // `total` is null on purpose: `had` is the page that arrived, and calling it
    // the server total would invent a number nobody asked GitHub for.
    total: null,
    dropped: [...dropped.values()],
  })
  // Measured with a placeholder that is *wider* than the real `bytes` value, so
  // the loop stops just short of the ceiling instead of a few digits past it.
  const measured = () => ({ ...note(), bytes: 999999999 })
  // A bare list cannot hold a key of its own, so the note wraps it.
  const envelopeOf = (body) => (objectRoot ? { ...body, truncated: measured() } : { value: body, truncated: measured() })

  let current = tree
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    if (bytesOf(envelopeOf(current)) <= limit) break
    // One cut per round, then re-sort: cutting the biggest slot can make another
    // slot the biggest, and a slot that cannot shrink any further must not block
    // the rest of the list.
    let progressed = false
    for (const slot of slotsOf(current)) {
      if (!cuttable(current, slot)) continue
      const had = readAt(current, slot.path).length
      const kept = bestKept(current, slot, limit, envelopeOf)
      if (kept >= had) continue
      current = projected(current, slot, kept)
      record(slot, kept, had)
      progressed = true
      break
    }
    if (!progressed) break
  }

  // The real note, with the real size: the loop measured a placeholder that was
  // deliberately wider, so this cannot come out over the ceiling.
  const bodyBytes = bytesOf(current)
  const truncated = { ...note(), bytes: bodyBytes }
  const value = objectRoot ? { ...current, truncated } : { value: current, truncated }
  const finalBytes = bytesOf(value)
  if (finalBytes > limit) {
    // Last resort: nothing about this value can be shown inside the ceiling. The
    // note is still the answer, so the caller learns the size instead of nothing.
    return { value: { truncated: { ...note(), bytes: 0 } }, truncated: { ...note(), bytes: 0 } }
  }
  return { value, truncated: { ...truncated, bytes: finalBytes } }
}

/** The answer to return: the shrunk value carrying its own note. */
export function withBudgetNote(result, limit = DEFAULT_BUDGET_BYTES) {
  return applyBudget(result, limit).value
}
