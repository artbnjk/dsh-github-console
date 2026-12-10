/**
 * F-13: an audit row as a command you can re-run (lib/replay.mjs).
 *
 * The two promises this file exists to keep, because both are ways the feature
 * could become a liability instead of evidence:
 *
 * 1. **No credential in the text.** The command carries `$GITHUB_TOKEN` and never
 *    a value. A copied command must not be how a token ends up in a file, a chat
 *    log or a screenshot.
 * 2. **No invented body.** The trail deliberately never records a request body
 *    (secrets travel in them), so a write's command reads `@body.json` and
 *    `bodyRequired` says so. Pretending the printed line is complete would be the
 *    worse answer.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { curlFor, replayOf, withReplay } from '../lib/replay.mjs'

test('a read is complete as printed and carries no secret', () => {
  const { command, url, bodyRequired } = curlFor({ method: 'GET', pathname: '/repos/me/repo/issues' })
  assert.equal(url, 'https://api.github.com/repos/me/repo/issues')
  assert.equal(bodyRequired, false)
  assert.match(command, /^curl -X GET '/)
  assert.match(command, /Authorization: Bearer \$GITHUB_TOKEN/)
  assert.ok(!/Bearer [A-Za-z0-9_]{20,}/.test(command), 'a literal token shape leaked into the command')
  assert.ok(!command.includes('-d @body.json'))
})

test('a write says its body is missing instead of pretending', () => {
  const { command, bodyRequired } = curlFor({ method: 'POST', pathname: '/repos/me/repo/issues' })
  assert.equal(bodyRequired, true)
  assert.match(command, /-H 'Content-Type: application\/json'/)
  assert.match(command, /-d @body\.json/)
})

test('an absolute URL is not prefixed twice, and the base URL is honoured', () => {
  assert.equal(
    curlFor({ method: 'POST', pathname: 'https://uploads.github.com/repos/me/repo/releases/1/assets?name=a.tgz' }).url,
    'https://uploads.github.com/repos/me/repo/releases/1/assets?name=a.tgz',
  )
  assert.equal(curlFor({ method: 'GET', pathname: '/user', baseUrl: 'https://ghe.example.com/api/v3' }).url, 'https://ghe.example.com/api/v3/user')
})

test('replayOf splits the row action and carries the evidence fields', () => {
  const replay = replayOf({ action: 'POST /repos/me/repo/pulls/7/merge', requestId: 'ABC:1234', ms: 412 })
  assert.equal(replay.verb, 'POST')
  assert.equal(replay.url, 'https://api.github.com/repos/me/repo/pulls/7/merge')
  assert.equal(replay.requestId, 'ABC:1234')
  assert.equal(replay.ms, 412)
  assert.equal(replay.bodyRequired, true)
})

test('a row with no action, or a malformed one, is null rather than a wrong command', () => {
  assert.equal(replayOf(null), null)
  assert.equal(replayOf({}), null)
  assert.equal(replayOf({ action: 'not a request' }), null)
  // A row written before F-13 has no requestId/ms: the command still works, and
  // the absence is reported as absence, not as zero.
  const old = replayOf({ action: 'DELETE /repos/me/repo' })
  assert.equal(old.requestId, '')
  assert.equal(old.ms, null)
})

test('withReplay annotates every row and tolerates nothing at all', () => {
  const rows = withReplay([{ action: 'GET /user' }, { action: 'PATCH /repos/me/repo' }])
  assert.equal(rows.length, 2)
  assert.equal(rows[0].replay.verb, 'GET')
  assert.equal(rows[1].replay.bodyRequired, true)
  assert.deepEqual(withReplay(undefined), [])
  assert.deepEqual(withReplay(null), [])
})
