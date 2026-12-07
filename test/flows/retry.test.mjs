/**
 * D-02 · the retry rule (hard constraint 2, 《整改执行约定》 §3).
 *
 * Two different rules are easy to confuse, and confusing them either duplicates
 * issues or fails publishes:
 *
 *   - `call()` never retries. A POST/PATCH/DELETE that answered 5xx may already
 *     have taken effect, so retrying it creates a second issue or comment.
 *     Only the transport retries, and only idempotent methods, and only for a
 *     failure that happened before a response arrived.
 *   - `gitWrite()` retries 5xx up to three times for `/git/blobs|trees|commits|refs`,
 *     because those writes are content-addressed: re-sending one is harmless.
 *     The publish that died on `create-blobs`' "Server Error" is why.
 *
 * `test/support/fake-transport.mjs` mirrors the transport retry table instead of
 * running the real one (the real `request()` opens sockets and reads the system
 * hosts file, so it cannot be driven hermetically — see the batch report). The
 * mirror is therefore checked against the production source in the last test: if
 * someone changes `request()`'s backoff, this file fails instead of silently
 * testing a policy the product no longer has.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { createGithub, gitWrite } from '../../index.js'
import { fakeCtx, testConfig, useTempAuditHome } from '../support/fake-ctx.mjs'
import { hostSource } from '../../scripts/host-source.mjs'
import { RETRY_POLICY, fakeTransport, networkError } from '../support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'

function handler(script, options) {
  const fake = fakeTransport(script, options)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)
  return { fake, host, gh }
}

test('a POST that answers 500 is sent exactly once', async () => {
  const { fake, gh } = handler([
    { method: 'POST', match: `${REPO}/issues`, reply: { status: 500, text: '' } },
  ])

  await assert.rejects(
    () => gh.call(`${REPO}/issues`, { method: 'POST', body: { title: 'twice would be a bug' } }),
    (error) => error.status === 500 && error.code === 'HTTP_500',
  )
  // One call. A retry here is a duplicate issue in the user's repository.
  assert.equal(fake.calls.length, 1)
  assert.deepEqual(fake.sequence(), [`POST ${REPO}/issues`])
})

test('a git data write is retried on 5xx, at most three times', async () => {
  const { fake, gh } = handler([
    { method: 'POST', match: `${REPO}/git/blobs`, reply: { status: 500, text: '' } },
  ])

  const started = Date.now()
  await assert.rejects(
    () => gitWrite(gh, `${REPO}/git/blobs`, { method: 'POST', body: { content: 'eA==', encoding: 'base64' } }),
    (error) => error.status === 500,
  )
  const elapsed = Date.now() - started

  assert.equal(fake.count('POST', `${REPO}/git/blobs`), 3)
  // 400ms then 800ms of backoff (gitWrite, index.js:2552-2553).
  assert.ok(elapsed >= 1150, `expected the 400+800ms backoff, took ${elapsed}ms`)
})

test('a git data write succeeds on the retry instead of failing the publish', async () => {
  const { fake, gh } = handler([
    { method: 'POST', match: `${REPO}/git/blobs`, times: 1, reply: { status: 503, text: '' } },
    { method: 'POST', match: `${REPO}/git/blobs`, times: 1, reply: { body: { sha: 'blob-ok' } } },
  ])

  const blob = await gitWrite(gh, `${REPO}/git/blobs`, { method: 'POST', body: { content: 'eA==', encoding: 'base64' } })
  assert.equal(blob.sha, 'blob-ok')
  assert.equal(fake.count('POST', `${REPO}/git/blobs`), 2)
})

test('an idempotent GET is tried three times with backoff when the line fails', async () => {
  const { fake, gh } = handler([{ method: 'GET', match: `${REPO}/git/ref/heads/main`, reply: networkError('ECONNREFUSED') }])

  const started = Date.now()
  await assert.rejects(
    () => gh.call(`${REPO}/git/ref/heads/main`),
    (error) => error.code === 'NETWORK',
  )
  const elapsed = Date.now() - started

  assert.equal(fake.calls.length, 3)
  // The production table is [0, 800, 2500]: two gaps, both waited out.
  const [first, second, third] = fake.calls
  assert.ok(second.at - first.at >= 700, `first backoff was ${second.at - first.at}ms`)
  assert.ok(third.at - second.at >= 2200, `second backoff was ${third.at - second.at}ms`)
  assert.ok(elapsed >= 3000, `expected ~3.3s of backoff, took ${elapsed}ms`)
  // The route state says the failure, so the status page can explain it.
  assert.match(fake.state.lastError || '', /ECONNREFUSED|fetch failed/)
  assert.equal(fake.state.preferred, '')
})

test('a non-idempotent request is not replayed after a transport failure', async () => {
  const { fake, gh } = handler([{ method: 'POST', match: `${REPO}/issues`, reply: networkError('ECONNRESET') }])

  await assert.rejects(
    () => gh.call(`${REPO}/issues`, { method: 'POST', body: { title: 'one chance only' } }),
    (error) => error.code === 'NETWORK',
  )
  // The POST may have been delivered before the reset: sending it again could
  // create a second issue, which is exactly what the rule forbids.
  assert.equal(fake.calls.length, 1)
})

test('the fake transport keeps the retry table the product actually uses', () => {
  // CRLF-normalised: the checkout on Windows uses CRLF, and a `.*\n` regex
  // would then silently fail to match instead of finding the table. The source is
  // the whole host half (index.js plus lib/*.mjs, D-03): `request()` moved to
  // lib/http.mjs, and the assertion — the fake must mirror the product — stays.
  const source = hostSource(path.join(import.meta.dirname, '..', '..')).replace(/\r\n/g, '\n')
  const methodLine = /const methodText = [^\n]*\n\s*const idempotent = ([^\n]+)/.exec(source)
  assert.ok(methodLine, 'request(): the idempotent method list moved; update the fake')
  const methods = [...methodLine[1].matchAll(/'([A-Z]+)'/g)].map((match) => match[1])
  const backoffLine = /const backoff = idempotent \? \[([^\]]+)\] : \[([^\]]+)\]/.exec(source)
  assert.ok(backoffLine, 'request(): the backoff table moved; update the fake')
  const numbers = (text) => text.split(',').map((item) => Number(item.trim()))
  assert.deepEqual(RETRY_POLICY.idempotentMethods, methods)
  assert.deepEqual(RETRY_POLICY.idempotent, numbers(backoffLine[1]))
  assert.deepEqual(RETRY_POLICY.write, numbers(backoffLine[2]))
})
