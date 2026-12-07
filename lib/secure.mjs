/**
 * Constant-time comparison for the panel bridge token (D-08).
 *
 * A plain `!==` comparison of the bearer token leaks, byte by byte, how much of a
 * guess matched: a string comparison returns at the first difference, so an
 * attacker with a few thousand requests can recover a token one character at a
 * time. Two properties fix that:
 *
 *   - both sides are hashed to a fixed 32-byte digest first, so the comparison
 *     `crypto.timingSafeEqual` performs always has the same length (it throws on
 *     differing lengths, which is why the digest is not optional);
 *   - the digest comparison itself is constant time.
 *
 * The length check stays in front of it. Lengths are not secret — a caller learns
 * the expected token's length from the fact that a too-short/long bearer was
 * refused — and returning early keeps a mismatch cheap.
 *
 * This module is pure (`node:` imports only), so `scripts/check.mjs` can treat it
 * as one of the leaf modules and `test/secure.test.mjs` needs no host at all.
 */
import crypto from 'node:crypto'

/** A fixed-length digest of any value, so the compare never sees the lengths. */
const digest = (value) => crypto.createHash('sha256').update(String(value), 'utf8').digest()

/**
 * Whether two secrets are equal, in time that does not depend on how much of the
 * guess matched.
 *
 * @param {unknown} a one candidate (typically the bearer token from the request)
 * @param {unknown} b the expected value (the persisted bridge token)
 * @returns {boolean} false for anything that is not a non-empty string pair
 */
export function safeEqual(a, b) {
  // A missing or empty candidate is refused instead of digested: `''` on both
  // sides would otherwise be "equal" and open the bridge to an empty bearer.
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (!a || !b) return false
  if (a.length !== b.length) return false
  const left = digest(a)
  const right = digest(b)
  return left.length === right.length && crypto.timingSafeEqual(left, right)
}
