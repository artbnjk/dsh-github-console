/**
 * F-15: the 24 KB ceiling (lib/budget.mjs).
 *
 * The three claims worth testing, because each is a way the feature can be
 * silently useless rather than wrong:
 *
 *   1. A result that fits is returned **unchanged** (same reference). Truncation
 *      that rewrites every answer would make every tool's output look new.
 *   2. What was cut is **reported**: `kept` and `had` per slot, and `total: null`
 *      because the page length is not the server total.
 *   3. It **never throws** — a circular value, a 5 MB string, an empty object with
 *      a huge key: the call succeeds and the answer says what happened.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_BUDGET_BYTES, applyBudget, withBudgetNote } from '../lib/budget.mjs'

const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8')

test('the default ceiling is 24 KB', () => {
  assert.equal(DEFAULT_BUDGET_BYTES, 24 * 1024)
})

test('a result that fits comes back untouched, by reference', () => {
  const small = { issues: [{ number: 1 }, { number: 2 }], total: 2 }
  const { value, truncated } = applyBudget(small)
  assert.equal(value, small)
  assert.equal(truncated, null)
  assert.equal(withBudgetNote(small), small)
})

test('a long list loses its tail and says how much it kept', () => {
  const issues = Array.from({ length: 4000 }, (_, index) => ({
    number: index + 1,
    title: `issue ${index + 1}`,
    body: 'x'.repeat(60),
  }))
  const result = withBudgetNote({ owner: 'me', name: 'repo', issues })
  assert.ok(bytes(result) <= DEFAULT_BUDGET_BYTES, `still ${bytes(result)} bytes`)
  assert.ok(result.truncated, 'the note is missing')
  assert.equal(result.truncated.limitBytes, DEFAULT_BUDGET_BYTES)
  assert.equal(result.truncated.total, null, 'the page length must not be reported as a total')
  assert.equal(result.truncated.originalBytes > DEFAULT_BUDGET_BYTES, true)
  const slot = result.truncated.dropped.find((entry) => entry.path === 'issues')
  assert.ok(slot, 'the issues slot was not reported')
  assert.equal(slot.kind, 'array')
  assert.equal(slot.had, 4000)
  assert.ok(slot.kept < 4000 && slot.kept > 0, `kept ${slot.kept}`)
  // The promise the feature rests on: what survived is still readable.
  assert.equal(result.issues.length, slot.kept)
  assert.equal(result.issues[0].number, 1)
  assert.equal(result.owner, 'me')
  assert.equal(result.name, 'repo')
})

test('one huge string is cut before the small fields beside it', () => {
  const result = withBudgetNote({ runId: 7, log: 'line\n'.repeat(20000), tail: 'kept' })
  assert.ok(bytes(result) <= DEFAULT_BUDGET_BYTES)
  assert.equal(result.runId, 7)
  assert.equal(result.tail, 'kept')
  assert.equal(result.log.length < 20000 * 5, true)
  const slot = result.truncated.dropped.find((entry) => entry.path === 'log')
  assert.ok(slot, 'the log slot was not reported')
  assert.equal(slot.kind, 'string')
})

test('a bare array result is wrapped so the note has somewhere to live', () => {
  const list = Array.from({ length: 3000 }, (_, index) => ({ number: index, title: `t${index}`, body: 'y'.repeat(40) }))
  const result = withBudgetNote(list)
  assert.ok(Array.isArray(result.value), 'the list itself must survive as a value')
  assert.ok(result.truncated)
  assert.ok(bytes(result) <= DEFAULT_BUDGET_BYTES)
})

test('a value JSON cannot express is returned unchanged rather than thrown away', () => {
  const circular = { name: 'loop' }
  circular.self = circular
  const { value, truncated } = applyBudget(circular)
  assert.equal(value, circular)
  assert.equal(truncated, null)
  // Same answer for a BigInt, which JSON.stringify also refuses.
  const big = { n: 1n }
  assert.equal(applyBudget(big).value, big)
})

test('an impossible ceiling still answers, with a note', () => {
  const value = { path: 'a'.repeat(5000), entries: Array.from({ length: 50 }, (_, index) => `e${index}`.repeat(20)) }
  const { value: result, truncated } = applyBudget(value, 80)
  // 80 bytes cannot hold the note that explains 80 bytes. The promise is "answer
  // and say so", not "fit": silently returning the original would be the failure.
  assert.ok(truncated, 'a ceiling nothing can satisfy must still report')
  assert.equal(truncated.limitBytes, 80)
  assert.equal(truncated.originalBytes > 80, true)
  assert.deepEqual(Object.keys(result), ['truncated'])
})

test('cutting is deterministic: the same input twice gives the same bytes', () => {
  const make = () => ({ list: Array.from({ length: 900 }, (_, index) => ({ n: index, s: 'z'.repeat(50) })) })
  const first = withBudgetNote(make())
  const second = withBudgetNote(make())
  assert.deepEqual(first, second)
})
