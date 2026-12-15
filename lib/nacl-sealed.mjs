/**
 * A libsodium sealed box in plain JavaScript (`crypto_box_seal`).
 *
 * Why this exists: `PUT /repos/{o}/{n}/actions/secrets/{name}` accepts the value
 * only as `encrypted_value`, i.e. sealed with the repository's X25519 public key.
 * GitHub documents it as libsodium's `crypto_box_seal`, and this bundle ships no
 * runtime dependency, so the construction is written out here rather than
 * imported. Nothing below is a new design: every layer is libsodium's, and the
 * tests compare each one against libsodium's own published vectors
 * (test/fixtures/nacl-box-vectors.json, sources cited inside it).
 *
 * The four layers, in the order a seal runs them:
 *
 *   X25519            `node:crypto` (OpenSSL) — the one primitive not written here
 *   HSalsa20          shared secret + a zero nonce → the secretbox key
 *   XSalsa20-Poly1305 secretbox: HSalsa20 for the subkey, Salsa20 keystream, and
 *                     Poly1305 over the ciphertext with the first 32 stream bytes
 *   BLAKE2b-24        the nonce, `H(ephemeralPublicKey || recipientPublicKey)`
 *
 * A sealed box is `ephemeralPublicKey (32) || secretbox`. The nonce is *derived*
 * rather than transmitted, which is what makes a seal work with only a public
 * key: the recipient recomputes the same nonce from the same two public keys.
 *
 * It is pure in the sense `scripts/check.mjs` means: it imports `node:crypto`
 * and nothing else, so every layer is unit-testable with no host and no network.
 */
import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, timingSafeEqual } from 'node:crypto'

const MASK64 = 0xffffffffffffffffn
const SIGMA = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574] // "expa" "nd 3" "2-by" "te k"

const rotl32 = (value, bits) => ((value << bits) | (value >>> (32 - bits))) >>> 0
const rotr64 = (value, bits) => ((value >> bits) | (value << (64n - bits))) & MASK64

/** Little-endian 32-bit words at `start` (four by default), bounded by the view. */
function wordsOf(bytes, start, count = 4) {
  const needed = count * 4
  if (!bytes || bytes.length < start + needed) throw new Error(`Salsa20 输入至少需要 ${start + needed} 字节`)
  const view = Buffer.from(bytes.buffer, bytes.byteOffset + start, needed)
  const words = []
  for (let index = 0; index < count; index++) words.push(view.readUInt32LE(index * 4))
  return words
}

function keyOf(key) {
  if (key.length !== 32) throw new Error(`Salsa20 需要 32 字节密钥（收到 ${key.length}）`)
  const words = []
  for (let at = 0; at < 32; at += 4) words.push(Buffer.from(key).readUInt32LE(at))
  return words
}

/* ------------------------------------------------------------------ Salsa20 */

/** `y += rotl(x + y, bits)` — Salsa20's quarterround, in place. */
function quarterRound(x, a, b, c, d) {
  x[b] ^= rotl32((x[a] + x[d]) >>> 0, 7)
  x[c] ^= rotl32((x[b] + x[a]) >>> 0, 9)
  x[d] ^= rotl32((x[c] + x[b]) >>> 0, 13)
  x[a] ^= rotl32((x[d] + x[c]) >>> 0, 18)
}

/** Ten double rounds: four columns, then four rows. 20 rounds in total. */
function doubleRound(x) {
  quarterRound(x, 0, 4, 8, 12)
  quarterRound(x, 5, 9, 13, 1)
  quarterRound(x, 10, 14, 2, 6)
  quarterRound(x, 15, 3, 7, 11)
  quarterRound(x, 0, 1, 2, 3)
  quarterRound(x, 5, 6, 7, 4)
  quarterRound(x, 10, 11, 8, 9)
  quarterRound(x, 15, 12, 13, 14)
}

/** The Salsa20 state: constants at 0/5/10/15, key at the sides, input in the middle. */
function initialState(keyWords, inputWords) {
  return [
    SIGMA[0], keyWords[0], keyWords[1], keyWords[2], keyWords[3],
    SIGMA[1], inputWords[0], inputWords[1], inputWords[2], inputWords[3],
    SIGMA[2], keyWords[4], keyWords[5], keyWords[6], keyWords[7],
    SIGMA[3],
  ]
}

/**
 * HSalsa20(key, input16) → 32 bytes: the ten double rounds *without* the final
 * feed-forward, taking eight words out of the middle. This is `crypto_core_hsalsa20`
 * and it is how NaCl turns a Diffie-Hellman shared secret into a secretbox key.
 */
export function hsalsa20(key, input) {
  const state = initialState(keyOf(key), wordsOf(input, 0))
  for (let round = 0; round < 10; round++) doubleRound(state)
  const picked = [state[0], state[5], state[10], state[15], state[6], state[7], state[8], state[9]]
  const out = Buffer.alloc(32)
  picked.forEach((word, index) => out.writeUInt32LE(word >>> 0, index * 4))
  return out
}

/** `length` bytes of Salsa20/20 keystream: 8-byte nonce, 8-byte block counter from 0. */
export function salsa20(key, nonce, length) {
  if (nonce.length !== 8) throw new Error(`Salsa20 需要 8 字节 nonce（收到 ${nonce.length}）`)
  const keyWords = keyOf(key)
  const nonceWords = wordsOf(nonce, 0, 2)
  // Whole blocks only: the last one is sliced, because a caller asks for 32 + a
  // message length and a message is not a multiple of 64.
  const out = Buffer.alloc(Math.ceil(length / 64) * 64)
  for (let block = 0; block * 64 < out.length; block++) {
    const input = [nonceWords[0], nonceWords[1], block >>> 0, Math.floor(block / 2 ** 32)]
    const state = initialState(keyWords, input)
    const start = state.slice()
    for (let round = 0; round < 10; round++) doubleRound(state)
    for (let index = 0; index < 16; index++) out.writeUInt32LE((state[index] + start[index]) >>> 0, block * 64 + index * 4)
  }
  return out.subarray(0, length)
}

/* ---------------------------------------------------------------- Poly1305 */

const P1305 = (1n << 130n) - 5n
const MASK128 = (1n << 128n) - 1n

const toBigInt = (bytes) => {
  let value = 0n
  for (let index = bytes.length - 1; index >= 0; index--) value = (value << 8n) | BigInt(bytes[index])
  return value
}

const toBytes = (value, length) => {
  const out = Buffer.alloc(length)
  let rest = value
  for (let index = 0; index < length; index++) {
    out[index] = Number(rest & 0xffn)
    rest >>= 8n
  }
  return out
}

/**
 * Poly1305 over `message` with a 32-byte one-time key.
 *
 * The accumulator is 130 bits and one `r` multiplication would overflow a
 * double, so the arithmetic is `BigInt` throughout — integer, exact, no float
 * rounding anywhere. Each block is `block + 2^(8·len)`, which is the 0x01 bit the
 * standard appends (the full 16-byte block is 2^128).
 */
export function poly1305(message, key) {
  if (key.length !== 32) throw new Error(`Poly1305 需要 32 字节一次性密钥（收到 ${key.length}）`)
  const r = Buffer.from(key.subarray(0, 16))
  r[3] &= 15, r[7] &= 15, r[11] &= 15, r[15] &= 15
  r[4] &= 252, r[8] &= 252, r[12] &= 252
  const s = toBigInt(key.subarray(16, 32))
  const clamped = toBigInt(r)
  let acc = 0n
  for (let at = 0; at < message.length; at += 16) {
    const block = message.subarray(at, Math.min(at + 16, message.length))
    acc = ((acc + toBigInt(block) + (1n << BigInt(8 * block.length))) * clamped) % P1305
  }
  return toBytes((acc + s) & MASK128, 16)
}

/* ------------------------------------------------------- XSalsa20-Poly1305 */

function xsalsa20(key, nonce, length) {
  if (nonce.length !== 24) throw new Error(`XSalsa20 需要 24 字节 nonce（收到 ${nonce.length}）`)
  return salsa20(hsalsa20(key, nonce.subarray(0, 16)), nonce.subarray(16, 24), length)
}

/**
 * `crypto_secretbox`: tag (16) || ciphertext, the shape `crypto_secretbox_easy`
 * returns and the one libsodium's vectors print.
 */
export function secretbox(plaintext, nonce, key) {
  const message = Buffer.from(plaintext)
  const stream = xsalsa20(key, nonce, 32 + message.length)
  const cipher = Buffer.alloc(message.length)
  for (let index = 0; index < message.length; index++) cipher[index] = message[index] ^ stream[32 + index]
  return Buffer.concat([poly1305(cipher, stream.subarray(0, 32)), cipher])
}

/** The inverse of `secretbox`; returns `null` when the tag does not match. */
export function secretboxOpen(boxed, nonce, key) {
  const sealed = Buffer.from(boxed)
  if (sealed.length < 16) return null
  const tag = sealed.subarray(0, 16)
  const cipher = sealed.subarray(16)
  const stream = xsalsa20(key, nonce, 32 + cipher.length)
  const expected = poly1305(cipher, stream.subarray(0, 32))
  if (!timingSafeEqual(tag, expected)) return null
  const plain = Buffer.alloc(cipher.length)
  for (let index = 0; index < cipher.length; index++) plain[index] = cipher[index] ^ stream[32 + index]
  return plain
}

/* ----------------------------------------------------------------- BLAKE2b */

const BLAKE_IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
]

const BLAKE_SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
]

function blakeG(v, a, b, c, d, x, y) {
  v[a] = (v[a] + v[b] + x) & MASK64
  v[d] = rotr64(v[d] ^ v[a], 32n)
  v[c] = (v[c] + v[d]) & MASK64
  v[b] = rotr64(v[b] ^ v[c], 24n)
  v[a] = (v[a] + v[b] + y) & MASK64
  v[d] = rotr64(v[d] ^ v[a], 16n)
  v[c] = (v[c] + v[d]) & MASK64
  v[b] = rotr64(v[b] ^ v[c], 63n)
}

/** One 128-byte block: `t` is the byte count so far, `last` sets the final flag. */
function blakeCompress(h, block, t, last) {
  const m = []
  for (let index = 0; index < 16; index++) m.push(block.readBigUInt64LE(index * 8))
  const v = [...h, ...BLAKE_IV]
  v[12] ^= t & MASK64
  v[13] ^= t >> 64n
  if (last) v[14] ^= MASK64
  for (let round = 0; round < 12; round++) {
    const s = BLAKE_SIGMA[round % 10]
    blakeG(v, 0, 4, 8, 12, m[s[0]], m[s[1]])
    blakeG(v, 1, 5, 9, 13, m[s[2]], m[s[3]])
    blakeG(v, 2, 6, 10, 14, m[s[4]], m[s[5]])
    blakeG(v, 3, 7, 11, 15, m[s[6]], m[s[7]])
    blakeG(v, 0, 5, 10, 15, m[s[8]], m[s[9]])
    blakeG(v, 1, 6, 11, 12, m[s[10]], m[s[11]])
    blakeG(v, 2, 7, 8, 13, m[s[12]], m[s[13]])
    blakeG(v, 3, 4, 9, 14, m[s[14]], m[s[15]])
  }
  for (let index = 0; index < 8; index++) h[index] = h[index] ^ v[index] ^ v[index + 8]
}

/**
 * Unkeyed BLAKE2b with a chosen digest length (1–64).
 *
 * The digest length is not a truncation: it is byte 0 of the parameter block
 * (RFC 7693 §2.5), which the IV is XORed with below, so `blake2b(x, 24)` is a
 * different hash from `blake2b(x, 64).slice(0, 24)` — that is exactly why this
 * has to be written rather than taken from `node:crypto`'s `blake2b512`.
 */
export function blake2b(data, outLength = 64) {
  if (outLength < 1 || outLength > 64) throw new Error(`BLAKE2b 摘要长度必须在 1–64 之间（收到 ${outLength}）`)
  const h = BLAKE_IV.slice()
  h[0] ^= 0x01010000n ^ BigInt(outLength)
  const block = Buffer.alloc(128)
  let offset = 0
  let total = 0n
  while (offset < data.length) {
    const take = Math.min(128, data.length - offset)
    block.fill(0)
    data.copy(block, 0, offset, offset + take)
    offset += take
    total += BigInt(take)
    blakeCompress(h, block, total, offset >= data.length)
  }
  if (data.length === 0) blakeCompress(h, block, 0n, true)
  const digest = Buffer.alloc(64)
  h.forEach((word, index) => digest.writeBigUInt64LE(word, index * 8))
  return digest.subarray(0, outLength)
}

/* -------------------------------------------------------------- sealed box */

/* DER wrappers around a raw 32-byte X25519 key: SPKI for public, PKCS#8 for
 * private. `node:crypto` has no "raw" import format for X25519, and these two
 * prefixes are the whole of the encoding. */
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

const publicFromRaw = (raw) => createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(raw)]), format: 'der', type: 'spki' })

const privateFromRaw = (raw) => createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(raw)]), format: 'der', type: 'pkcs8' })

/** A key object's raw 32-byte public half, which is what GitHub hands out in base64. */
export function rawPublicKey(keyObject) {
  // `createPublicKey(privateKey)` derives the public half; handing it a public
  // key object is an error ("expected private"), so the type decides.
  const holder = keyObject.type === 'public' ? keyObject : createPublicKey(keyObject)
  const der = holder.export({ format: 'der', type: 'spki' })
  return Buffer.from(der.subarray(der.length - 32))
}

/** The 32-byte secret half, for `open()` in tests and for a caller that holds one. */
export function rawPrivateKey(keyObject) {
  const der = keyObject.export({ format: 'der', type: 'pkcs8' })
  return Buffer.from(der.subarray(der.length - 32))
}

/** The secretbox key a box uses: HSalsa20 over the shared secret, zero nonce. */
function boxKey(sharedSecret) {
  return hsalsa20(sharedSecret, Buffer.alloc(16))
}

/** The derived nonce: BLAKE2b-24 over `ephemeralPublicKey || recipientPublicKey`. */
const boxNonce = (ephemeralPublicKey, recipientPublicKey) =>
  blake2b(Buffer.concat([ephemeralPublicKey, recipientPublicKey]), 24)

/**
 * `crypto_box_seal(plaintext, recipientPublicKey)` → `ephemeralPublicKey || box`.
 *
 * A fresh ephemeral key pair per call: the recipient's key is used once, to
 * derive the shared secret, and never signs anything. The return value is
 * `32 + 16 + plaintext.length` bytes.
 */
export function seal(recipientPublicKey, plaintext) {
  const recipient = Buffer.from(recipientPublicKey)
  if (recipient.length !== 32) throw new Error(`封箱需要 32 字节公钥（收到 ${recipient.length}）`)
  const message = Buffer.from(plaintext)
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const ephemeral = rawPublicKey(publicKey)
  const key = boxKey(diffieHellman({ privateKey, publicKey: publicFromRaw(recipient) }))
  const box = secretbox(message, boxNonce(ephemeral, recipient), key)
  return Buffer.concat([ephemeral, box])
}

/**
 * `crypto_box_seal_open(sealed, recipientPrivateKey)` — the other direction.
 *
 * Only the tests call it (the plugin never opens a secret), and that is the
 * point: a seal that cannot be opened is a seal that was written wrong, so the
 * roundtrip is the cheapest complete proof the two halves agree.
 */
export function open(recipientPrivateKey, sealed) {
  const box = Buffer.from(sealed)
  if (box.length < 48) throw new Error(`封箱密文至少 48 字节（收到 ${box.length}）`)
  const privateKey = recipientPrivateKey.type === 'private' ? recipientPrivateKey : privateFromRaw(recipientPrivateKey)
  const recipient = rawPublicKey(privateKey)
  const ephemeral = box.subarray(0, 32)
  const key = boxKey(diffieHellman({ privateKey, publicKey: publicFromRaw(ephemeral) }))
  return secretboxOpen(box.subarray(32), boxNonce(ephemeral, recipient), key)
}
