/**
 * The sealed box, layer by layer, against libsodium's own vectors.
 *
 * A roundtrip proves the two halves agree; it cannot prove they agree with
 * anybody else. So the evidence here is external at every layer:
 *
 *   1. `secretbox`      — libsodium test/default/secretbox.c + secretbox.exp
 *   2. `box` (X25519 → HSalsa20 → secretbox) — libsodium test/default/box.c +
 *      box.exp, and the derived key is checked against the secretbox vector's
 *      key, which is what pins the HSalsa20 step rather than just the box
 *   3. `blake2b`        — RFC 7693 Appendix A at 64 bytes; the 24-byte digest the
 *      seal nonce uses has no published vector, so it is cross-checked against
 *      CPython's hashlib (see the fixture's `blake2b24.source`)
 *   4. `seal` / `open`  — no vector of its own; the construction is libsodium's
 *      `crypto_box_seal.c` (nonce = BLAKE2b-24(epk || pk), output = epk || box),
 *      and layers 1–3 above are what its bytes are made of.
 *
 * The fixture records where each byte came from. Nothing in it was produced by
 * the module under test.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync } from 'node:crypto'
import { blake2b, hsalsa20, open, rawPublicKey, salsa20, seal, secretbox, secretboxOpen } from '../lib/nacl-sealed.mjs'

const vectors = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'nacl-box-vectors.json'), 'utf8'))
const hex = (value) => Buffer.from(value, 'hex')

const SPKI = Buffer.from('302a300506032b656e032100', 'hex')
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex')
const privateFrom = (raw) => createPrivateKey({ key: Buffer.concat([PKCS8, raw]), format: 'der', type: 'pkcs8' })
const publicFrom = (raw) => createPublicKey({ key: Buffer.concat([SPKI, raw]), format: 'der', type: 'spki' })

test('secretbox matches libsodium: tag(16) || ciphertext for the 131-byte vector', () => {
  const { key, nonce, plaintext, expected } = vectors.secretbox
  assert.equal(hex(plaintext).length, 131)
  assert.equal(hex(expected).length, 147)
  const boxed = secretbox(hex(plaintext), hex(nonce), hex(key))
  assert.equal(boxed.toString('hex'), expected)
  // and the same bytes come back out
  assert.equal(secretboxOpen(boxed, hex(nonce), hex(key)).toString('hex'), plaintext)
})

test('the box vector pins X25519 + HSalsa20, not just secretbox', () => {
  const v = vectors.box
  const shared = diffieHellman({ privateKey: privateFrom(hex(v.recipientSecretKey)), publicKey: publicFrom(hex(v.recipientPublicKey)) })
  // crypto_box_beforenm(alicesk, bobpk) is HSalsa20(shared, zero), and libsodium's
  // own test data makes it equal to the secretbox key above — that equality is
  // the whole reason this vector can check the derivation.
  const derived = hsalsa20(shared, Buffer.alloc(16))
  assert.equal(derived.toString('hex'), v.derivedKey, 'HSalsa20(X25519(sk, pk), 0) is not the key libsodium derives')
  const boxed = secretbox(hex(v.plaintext), hex(v.nonce), derived)
  assert.equal(boxed.toString('hex'), v.expected, 'crypto_box output differs from libsodium')
})

test('BLAKE2b-512("abc") matches RFC 7693 Appendix A', () => {
  const v = vectors.blake2b
  assert.equal(blake2b(hex(v.input), v.length).toString('hex'), v.expected)
})

test('BLAKE2b at the 24-byte digest length a seal uses', () => {
  for (const { input, expected } of vectors.blake2b24.cases) {
    assert.equal(blake2b(hex(input), 24).toString('hex'), expected, `blake2b-24(${input || 'empty'}) differs`)
  }
  // The digest length is a parameter, not a truncation: 24 bytes of a 64-byte
  // digest is a different value (RFC 7693 §2.5, byte 0 of the parameter block).
  assert.notEqual(blake2b(Buffer.from('abc'), 24).toString('hex'), blake2b(Buffer.from('abc'), 64).subarray(0, 24).toString('hex'))
})

test('salsa20 reads an 8-byte nonce without over-reading its backing buffer', () => {
  const key = Buffer.alloc(32, 0x42)
  const backing = new ArrayBuffer(64)
  const nonceAtEnd = new Uint8Array(backing, 56, 8)
  for (let i = 0; i < 8; i++) nonceAtEnd[i] = i
  const expected = salsa20(key, Buffer.from(nonceAtEnd), 128).toString('hex')
  assert.equal(salsa20(key, nonceAtEnd, 128).toString('hex'), expected)
  assert.equal(salsa20(key, Buffer.from(backing, 56, 8), 128).toString('hex'), expected)
})

test('seal produces epk || box and open returns the plaintext', () => {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const plaintext = Buffer.from('NPM_TOKEN value that must stay secret', 'utf8')
  const sealed = seal(rawPublicKey(publicKey), plaintext)
  assert.equal(sealed.length, 32 + 16 + plaintext.length, 'a sealed box is 32 + 16 + the message')
  assert.notEqual(sealed.subarray(0, 32).toString('hex'), rawPublicKey(publicKey).toString('hex'), 'the ephemeral key is the recipient key')
  assert.equal(open(privateKey, sealed).toString('utf8'), plaintext.toString('utf8'))
  // a second seal of the same bytes is a different ciphertext (fresh ephemeral key)
  assert.notEqual(seal(rawPublicKey(publicKey), plaintext).toString('hex'), sealed.toString('hex'))
})

test('seal handles the empty message and a 1-byte message', () => {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  for (const size of [0, 1, 63, 64, 65, 1000]) {
    const plaintext = Buffer.alloc(size, 0x41)
    const sealed = seal(rawPublicKey(publicKey), plaintext)
    assert.equal(sealed.length, 48 + size)
    assert.equal(open(privateKey, sealed).toString('hex'), plaintext.toString('hex'), `roundtrip failed at ${size} bytes`)
  }
})

test('a tampered ciphertext, tag or ephemeral key is refused, not guessed at', () => {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const sealed = seal(rawPublicKey(publicKey), Buffer.from('value'))
  for (const at of [0, 32, 32 + 15, sealed.length - 1]) {
    const broken = Buffer.from(sealed)
    broken[at] ^= 0x01
    assert.equal(open(privateKey, broken), null, `flipping byte ${at} still opened`)
  }
  const other = generateKeyPairSync('x25519')
  assert.equal(open(other.privateKey, sealed), null, 'a different recipient opened the box')
})

test('a wrong key length is refused instead of padded or truncated', () => {
  const { privateKey } = generateKeyPairSync('x25519')
  assert.throws(() => seal(Buffer.alloc(31), Buffer.from('x')), /32 字节公钥/)
  assert.throws(() => secretbox(Buffer.from('x'), Buffer.alloc(24), Buffer.alloc(31)), /32 字节密钥/)
  assert.throws(() => secretbox(Buffer.from('x'), Buffer.alloc(23), Buffer.alloc(32)), /24 字节 nonce/)
  assert.throws(() => blake2b(Buffer.from('x'), 65), /1–64/)
  assert.ok(privateKey)
})
