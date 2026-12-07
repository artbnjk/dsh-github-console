/**
 * D-08 · the bridge token comparison.
 *
 * The panel route decides "is this request ours" with `safeEqual()`. The three
 * cases below are the contract the gate relies on: a real token matches, a
 * different length is refused without throwing (`crypto.timingSafeEqual` throws
 * on unequal buffer lengths, which is why the digests are the same size), and
 * nothing empty ever matches.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { safeEqual } from '../lib/secure.mjs'

const TOKEN = 'a'.repeat(64)

test('the same token compares equal', () => {
  assert.equal(safeEqual(TOKEN, TOKEN), true)
  // A 32-byte random hex token is the shape withToken() persists.
  const hex = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
  assert.equal(safeEqual(hex, hex), true)
})

test('a different length is false and never throws', () => {
  // shorthands of every kind: shorter, longer, one byte off, and non-strings.
  for (const candidate of [TOKEN.slice(0, 63), `${TOKEN}0`, 'a', 'a'.repeat(32)]) {
    assert.equal(safeEqual(candidate, TOKEN), false, `expected false for length ${candidate.length}`)
  }
  // A digest-first implementation must not rely on timingSafeEqual's own bounds
  // check, or a length mismatch becomes an exception instead of a refusal.
  assert.doesNotThrow(() => safeEqual('x', TOKEN))
  for (const candidate of [undefined, null, 0, {}, [], Buffer.from(TOKEN)]) {
    assert.equal(safeEqual(candidate, TOKEN), false)
  }
})

test('empty values are never equal, on either side', () => {
  assert.equal(safeEqual('', ''), false)
  assert.equal(safeEqual('', TOKEN), false)
  assert.equal(safeEqual(TOKEN, ''), false)
  // The gate checks `!expected` first, so an unset bridge token cannot be opened
  // up by an empty bearer even if that guard is ever reordered.
  assert.equal(safeEqual('', undefined), false)
})
