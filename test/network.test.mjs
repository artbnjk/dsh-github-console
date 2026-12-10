/**
 * The bypass decision must cover both real failure modes of a GitHub accelerator
 * (a certificate the host does not trust, and a listener that is not running),
 * and must never fire on an ordinary network problem. parseHosts() is the other
 * half: proving the hijack means reading the hosts file, not guessing.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { bypassReason, codeFromMessage, shouldBypass } from '../lib/pure.mjs'
import { bypassDecision, describeFetchFailure } from '../lib/http.mjs'
import { hostsFilePath, parseHosts, readHostsFile } from '../lib/hosts.mjs'

test('hijack to 127.0.0.1 plus an untrusted certificate bypasses', () => {
  const reason = bypassReason({ hostsHit: '127.0.0.1', errorCodes: ['UNABLE_TO_VERIFY_LEAF_SIGNATURE'] })
  assert.equal(shouldBypass({ hostsHit: '127.0.0.1', errorCodes: ['UNABLE_TO_VERIFY_LEAF_SIGNATURE'] }), true)
  assert.match(reason, /证书不受信/)
})

test('hijack to ::1 plus ECONNREFUSED bypasses', () => {
  assert.equal(shouldBypass({ hostsHit: '::1', errorCodes: ['ECONNREFUSED'] }), true)
  assert.match(bypassReason({ hostsHit: '::1', errorCodes: ['ECONNREFUSED'] }), /本地连接被拒/)
})

test('hijack to the wildcard address plus ECONNRESET bypasses', () => {
  assert.equal(shouldBypass({ hostsHit: '0.0.0.0', errorCodes: ['ECONNRESET'] }), true)
})

test('a certificate failure without a hosts hijack does not bypass', () => {
  assert.equal(shouldBypass({ hostsHit: '', errorCodes: ['SELF_SIGNED_CERT_IN_CHAIN'] }), false)
  assert.equal(bypassReason({ hostsHit: '', errorCodes: ['SELF_SIGNED_CERT_IN_CHAIN'] }), '')
})

test('a refused connection without a hosts hijack does not bypass', () => {
  assert.equal(shouldBypass({ hostsHit: '', errorCodes: ['ECONNREFUSED'] }), false)
  // A hosts entry that points somewhere else is not the loopback: not a hijack.
  assert.equal(shouldBypass({ hostsHit: '203.0.113.7', errorCodes: ['ECONNREFUSED'] }), false)
})

test('a hijack with an unrelated failure does not bypass', () => {
  assert.equal(shouldBypass({ hostsHit: '127.0.0.1', errorCodes: ['ETIMEDOUT'] }), false)
  assert.equal(shouldBypass({ hostsHit: '127.0.0.1', errorCodes: ['ENOTFOUND'] }), false)
  assert.equal(shouldBypass({ hostsHit: '127.0.0.1', errorCodes: [] }), false)
})

test('shouldBypass survives a missing argument', () => {
  assert.equal(shouldBypass(), false)
  assert.equal(shouldBypass({}), false)
  assert.equal(shouldBypass({ hostsHit: '127.0.0.1' }), false)
})

test('the bypass decision is the replay gate, not just "was this a hijack"', () => {
  const hijack = { hostsHit: '127.0.0.1', errorCodes: ['UNABLE_TO_VERIFY_LEAF_SIGNATURE'] }
  // A GET/PUT may always be replayed; a POST only when the failure provably
  // happened before the request line was sent (a TLS rejection is such a case).
  assert.match(bypassDecision({ ...hijack, idempotent: true }), /证书不受信/)
  assert.match(bypassDecision({ ...hijack, idempotent: false }), /证书不受信/)
  // A timeout may strike after delivery, so a POST must not be replayed over it —
  // even though `shouldBypass()` still calls it a hijack.
  const timeout = { hostsHit: '127.0.0.1', errorCodes: ['ETIMEDOUT'] }
  assert.equal(bypassDecision({ ...timeout, idempotent: false }), '')
  assert.equal(bypassDecision({ ...timeout, idempotent: true }), '', 'a timeout is not proof of a hijack')
  // Settings and an already-active bypass both turn it off.
  assert.equal(bypassDecision({ ...hijack, idempotent: true, cfgBypass: true }), '')
  assert.equal(bypassDecision({ ...hijack, idempotent: true, bypassed: 'hosts→回环 + 证书不受信' }), '')
  // No hijack proof, no bypass.
  assert.equal(bypassDecision({ hostsHit: '', errorCodes: ['UNABLE_TO_VERIFY_LEAF_SIGNATURE'], idempotent: true }), '')
})

test('a certificate failure reported as text only is still recognised as one', () => {
  // The host's fetch says "unable to verify the first certificate" with no code,
  // while plain Node puts UNABLE_TO_VERIFY_LEAF_SIGNATURE on `cause.code`. Both
  // shapes must reach the same decision — the text-only shape is why the bypass
  // never fired on this machine while the accelerator was on (0002 §8.9).
  const text = 'unable to verify the first certificate; if the root CA is installed locally, try running Node.js with --use-system-ca'
  assert.equal(codeFromMessage(text), 'UNABLE_TO_VERIFY_LEAF_SIGNATURE')
  const described = describeFetchFailure(Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error(text), {}) }))
  assert.deepEqual(described.codes, ['UNABLE_TO_VERIFY_LEAF_SIGNATURE'])
  assert.match(bypassDecision({ hostsHit: '127.0.0.1', errorCodes: described.codes, idempotent: true }), /证书不受信/)
  // An unknown message keeps its text, so a later reader still sees the real error.
  assert.equal(codeFromMessage('socket hang up'), '')
})

test('parseHosts reads comments, several aliases, case and CRLF', () => {
  const text = [
    '# GitHub accelerator',
    '127.0.0.1\tlocalhost',
    '  127.0.0.1  API.GitHub.com  github.com   # trailing comment',
    '203.0.113.9 github.io',
    '',
  ].join('\r\n')
  assert.equal(parseHosts(text, 'api.github.com'), '127.0.0.1')
  assert.equal(parseHosts(text, 'github.com'), '127.0.0.1')
  assert.equal(parseHosts(text, 'github.io'), '203.0.113.9')
})

test('parseHosts handles IPv6, trailing dots and mapped IPv4', () => {
  const text = ['::1 api.github.com.', 'fe80::1%3 other.example', '::ffff:127.0.0.1 mapped.example', '0.0.0.0 wildcard.example'].join('\n')
  assert.equal(parseHosts(text, 'api.github.com'), '::1')
  assert.equal(parseHosts(text, 'mapped.example'), '127.0.0.1')
  assert.equal(parseHosts(text, 'wildcard.example'), '0.0.0.0')
})

test('parseHosts returns an empty string for an absent host and reads the real file safely', async () => {
  assert.equal(parseHosts('127.0.0.1 localhost', 'api.github.com'), '')
  assert.equal(parseHosts('', 'api.github.com'), '')
  assert.equal(parseHosts('127.0.0.1 localhost', ''), '')
  // A single address with no alias is not an entry for anything.
  assert.equal(parseHosts('127.0.0.1', 'api.github.com'), '')
  // The IO wrapper never throws: an unreadable file means "no hijack proof".
  assert.equal(typeof (await readHostsFile()), 'string')
  assert.equal(await readHostsFile({ WINDIR: 'Z:\\definitely-missing' }, 'win32'), '')
  assert.match(hostsFilePath({ WINDIR: 'C:\\Windows' }, 'win32'), /System32[\\/]drivers[\\/]etc[\\/]hosts$/)
  assert.equal(hostsFilePath({}, 'linux'), '/etc/hosts')
})
