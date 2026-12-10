/**
 * D-13 · idempotency keys and the write throttle.
 *
 * The ledger is exercised through the same front door the tools use
 * (`createWriteOnce(gh.call, ledger)`), over a fake transport, so a "deduped"
 * answer is proven by the absence of a request rather than by inspecting a
 * variable. The throttle is asserted twice: once on the bucket arithmetic with an
 * injected clock (no waiting), once end to end against the fake transport's `at`
 * stamps (the plan's "job 内两次写间隔 ≥ 1000ms" and "突发 5 次不等待" cases).
 *
 * GitHub has no server-side idempotency key. Everything here is client-side and
 * best effort; the ledger is the judge and the title search is only a hint, which
 * is why the search is scripted as "found nothing" and the second call still
 * dedupes from the ledger alone.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createGithub } from '../index.js'
import {
  GIT_WRITE_THROTTLE,
  MAX_WRITE_PER_SECOND,
  WRITE_METHODS,
  WRITE_THROTTLE,
  createLedger,
  createWriteOnce,
  createWriteThrottle,
  createWriteThrottles,
  dedupeKey,
  writeKind,
} from '../lib/idempotency.mjs'
import { hostSource } from '../scripts/host-source.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { THROTTLED_METHODS, fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'
const ISSUES = `${REPO}/issues`
const SNAPSHOT = path.join(import.meta.dirname, 'fixtures', 'tools.snapshot.json')

/** A ledger file nobody else touches, so one case cannot dedupe another. */
function ledgerFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dgc-idem-${name}-`))
  return path.join(dir, 'idempotency.ndjson')
}

/**
 * A deterministic clock for the throttle: `sleep` advances `t` instead of waiting,
 * so a test asserts *how many* waits happened and *how long* they add up to
 * without depending on how busy the machine is. A wall-clock upper bound
 * ("12 writes under 3 s") flakes the moment another process borrows the CPU,
 * which is exactly what happened on a shared machine.
 */
function fakeClock() {
  let t = 0
  const waits = []
  return {
    waits,
    now: () => t,
    sleep: async (ms) => {
      waits.push(ms)
      t += ms
    },
    at: () => t,
  }
}

function githubWith(script, options = {}) {
  const fake = fakeTransport(script, options)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  return { fake, gh: createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake) }
}

/** The two requests a keyed issue create makes: the title hint, then the write. */
function issueScript(onCreate) {
  return [
    { method: 'GET', match: '/search/issues', reply: { body: { total_count: 0, items: [] } } },
    {
      method: 'POST',
      match: ISSUES,
      reply: (calls) => ({ body: onCreate(calls.filter((call) => call.method === 'POST').length) }),
    },
  ]
}

const created = (index) => ({ number: index, title: 'Same title', html_url: `https://github.com/me/plugin/issues/${index}` })

test('the same key posts once; the second call answers deduped without a request', async () => {
  const { fake, gh } = githubWith(issueScript(created))
  const once = createWriteOnce(gh.call, createLedger({ path: ledgerFile('same') }))
  const args = { owner: 'me', name: 'plugin', title: 'Same title', idempotencyKey: 'key-1' }
  const create = () => gh.createIssue(args.owner, args.name, args.title, 'body')

  const first = await once('issue.create', args, create)
  const callsAfterFirst = fake.calls.length
  const second = await once('issue.create', args, create)

  assert.equal(fake.count('POST', ISSUES), 1, 'the same key posted twice')
  assert.equal(fake.calls.length, callsAfterFirst, 'the deduped call still sent a request')
  assert.equal(first.number, 1)
  assert.equal(second.deduped, true)
  assert.deepEqual(second.result, { number: 1, title: 'Same title', htmlUrl: 'https://github.com/me/plugin/issues/1' })
  // The hint ran once, before the write, and only because a key was given.
  assert.equal(fake.count('GET', '/search/issues'), 1)
  assert.deepEqual(fake.sequence(), ['GET /search/issues', `POST ${ISSUES}`])
})

test('two different keys post twice', async () => {
  const { fake, gh } = githubWith(issueScript(created))
  const once = createWriteOnce(gh.call, createLedger({ path: ledgerFile('different') }))
  const create = (title) => () => gh.createIssue('me', 'plugin', title, 'body')

  await once('issue.create', { owner: 'me', name: 'plugin', title: 'Same title', idempotencyKey: 'key-a' }, create('Same title'))
  await once('issue.create', { owner: 'me', name: 'plugin', title: 'Same title', idempotencyKey: 'key-b' }, create('Same title'))

  assert.equal(fake.count('POST', ISSUES), 2)
  assert.equal(fake.count('GET', '/search/issues'), 2)
})

test('a ledger entry past its TTL no longer dedupes', async () => {
  const file = ledgerFile('ttl')
  const eightDaysAgo = () => Date.now() - 8 * 24 * 60 * 60 * 1000
  const stale = createLedger({ path: file, now: eightDaysAgo })
  await stale.remember('old-key', { action: 'issue.create me/plugin', summary: 'Same title', result: { number: 1 } })

  const fresh = createLedger({ path: file })
  assert.equal(await fresh.lookup('old-key'), null, 'an 8-day-old entry was still a receipt')

  const { fake, gh } = githubWith(issueScript(created))
  const once = createWriteOnce(gh.call, fresh)
  const result = await once(
    'issue.create',
    { owner: 'me', name: 'plugin', title: 'Same title', idempotencyKey: 'old-key' },
    () => gh.createIssue('me', 'plugin', 'Same title', 'body'),
  )
  assert.equal(result.deduped, undefined, 'a stale key produced a deduped answer')
  assert.equal(fake.count('POST', ISSUES), 1, 'the write was not repeated after the TTL')

  // prune() drops the expired line; the key that was just re-sent is current
  // again (the re-send recorded it), so it stays.
  await stale.remember('also-old', { result: { number: 2 } })
  const removed = await createLedger({ path: file }).prune()
  assert.equal(removed, 1)
  const after = createLedger({ path: file })
  assert.equal(await after.lookup('also-old'), null, 'prune kept an expired entry')
  assert.ok(await after.lookup('old-key'), 'prune dropped the entry the re-send just refreshed')
})

test('the slow bucket gives 12 issue writes exactly 7 waits, one per second', async () => {
  // Capacity 5 at 1/s: five go out at once and seven wait 1,000 ms each. The
  // clock is fake, so the numbers are exact rather than "about a second".
  const clock = fakeClock()
  const throttles = createWriteThrottles({ now: clock.now, sleep: clock.sleep })
  const { fake, gh } = githubWith([{ method: 'POST', match: ISSUES, reply: { body: { number: 1 } } }], { throttles })

  for (let index = 0; index < 12; index += 1) await gh.call(ISSUES, { method: 'POST', body: { title: `t${index}` } })

  assert.equal(fake.count('POST', ISSUES), 12)
  assert.equal(clock.waits.length, 7, `waits were ${JSON.stringify(clock.waits)}`)
  assert.ok(clock.waits.every((ms) => ms === 1000), `uneven waits: ${JSON.stringify(clock.waits)}`)
  assert.equal(clock.at(), 7000)
  assert.equal(throttles.write.state.waits, 7)
  assert.equal(throttles.git.state.waits, 0, 'a plain write consumed the Git Data bucket')
})

test('the fast bucket lets a 27-write publish batch finish with 7 waits of 200 ms', async () => {
  // Capacity 20 at 5/s: 20 blob writes are free, the remaining 7 wait 200 ms
  // each — the same 27 writes would have been 22,000 ms at the old 1/s rate.
  const clock = fakeClock()
  const throttles = createWriteThrottles({ now: clock.now, sleep: clock.sleep })
  const { fake, gh } = githubWith([{ method: 'POST', match: `${REPO}/git/blobs`, reply: { body: { sha: 'x' } } }], { throttles })

  for (let index = 0; index < 27; index += 1) {
    await gh.call(`${REPO}/git/blobs`, { method: 'POST', body: { content: 'eA==', encoding: 'base64' } })
  }

  assert.equal(fake.count('POST', `${REPO}/git/blobs`), 27)
  assert.equal(clock.waits.length, 7, `waits were ${JSON.stringify(clock.waits)}`)
  assert.ok(clock.waits.every((ms) => ms === 200), `uneven waits: ${JSON.stringify(clock.waits)}`)
  assert.equal(clock.at(), 1400)
  assert.equal(throttles.git.state.waits, 7)
  assert.equal(throttles.write.state.waits, 0, 'a Git Data write consumed the duplicate-sensitive bucket')
})

test('the bucket refills at its configured rate and never exceeds its capacity', async () => {
  let clock = 0
  const slept = []
  const throttle = createWriteThrottle({
    capacity: 2,
    perSecond: 1,
    now: () => clock,
    sleep: async (ms) => {
      slept.push(ms)
      clock += ms
    },
  })
  await throttle.take()
  await throttle.take()
  assert.deepEqual(slept, [], 'a full bucket should not wait')
  await throttle.take()
  assert.deepEqual(slept, [1000], 'the third take on a 2-token bucket should wait one refill')

  // A long idle fills to the capacity and stops there.
  clock += 100000
  await throttle.take()
  assert.equal(throttle.state.tokens, 1, `capacity was exceeded: ${throttle.state.tokens} tokens after a take`)
})

test('the write kind decides the bucket, and Git Data is the fast one', () => {
  // The classification is the whole feature: one predicate, five paths.
  const kinds = [
    ['POST', '/repos/me/plugin/git/blobs', 'git'],
    ['POST', '/repos/me/plugin/git/trees', 'git'],
    ['POST', '/repos/me/plugin/git/commits', 'git'],
    ['PATCH', '/repos/me/plugin/git/ref/heads/main', 'git'],
    ['GET', '/repos/me/plugin/git/ref/heads/main', 'read'],
    ['PUT', '/repos/me/plugin/contents/a.txt', 'write'],
    ['PATCH', '/repos/me/plugin/pulls/7/merge', 'write'],
    ['POST', '/repos/me/plugin/issues', 'write'],
    ['POST', '/repos/me/plugin/actions/workflows/publish.yml/dispatches', 'write'],
    ['POST', 'https://uploads.github.com/repos/me/plugin/releases/1/assets', 'write'],
    ['POST', 'https://uploads.github.com/repos/me/plugin/git/blobs', 'git'],
  ]
  for (const [method, pathname, expected] of kinds) {
    assert.equal(writeKind(method, pathname), expected, `${method} ${pathname}`)
  }
  // The rates the two buckets are built with: 1/s for duplicates, 5/s for
  // content-addressed writes.
  assert.equal(WRITE_THROTTLE.capacity, 5)
  assert.equal(WRITE_THROTTLE.perSecond, 1)
  assert.equal(GIT_WRITE_THROTTLE.capacity, 20)
  assert.equal(GIT_WRITE_THROTTLE.perSecond, 5)
  // A configured rate is clamped, so a typo cannot turn the pacing off.
  assert.equal(createWriteThrottle({ perSecond: 0 }).perSecond, WRITE_THROTTLE.perSecond)
  assert.equal(createWriteThrottle({ perSecond: -3 }).perSecond, WRITE_THROTTLE.perSecond)
  assert.equal(createWriteThrottle({ perSecond: 500 }).perSecond, MAX_WRITE_PER_SECOND)
})

test('the throttle is write-only, sits at the one exit, and the fake mirrors it', () => {
  assert.deepEqual([...WRITE_METHODS], THROTTLED_METHODS)
  const http = hostSource(path.join(import.meta.dirname, '..')).replace(/\r\n/g, '\n')
  assert.ok(/await throttles\.take\(methodText, url\)/.test(http), 'request(): the buckets are no longer consulted')
  assert.ok(/createWriteThrottles\(\{/.test(http), 'request(): the two buckets are not built from the config')
  // GET must stay out of it: a throttled read makes the panel feel broken.
  assert.ok(!/throttles\.take\([^)]*\)[\s\S]{0,40}GET/.test(http))

  // The create-class actions expose the key as an optional parameter; the fixture
  // is captured from the running module, so this is the tool surface. After 0002
  // the action decides, so each row is a tool × action pair and the action must
  // really be in the enum the agent is shown.
  const tools = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8').replace(/^\uFEFF/, '')).tools
  for (const [name, action] of [
    ['gh_issues', 'create'],
    ['gh_issues', 'comment'],
    ['gh_pulls', 'create'],
    ['gh_pulls', 'comment'],
    ['gh_actions', 'dispatch'],
  ]) {
    const tool = tools.find((item) => item.name === name)
    assert.ok(tool, `${name} is not registered`)
    assert.ok(tool.parameters.properties.action.enum.includes(action), `${name} has no action=${action}`)
    assert.ok(tool.parameters.properties.idempotencyKey, `${name}#${action} has no idempotencyKey parameter`)
    assert.ok(!tool.parameters.required.includes('idempotencyKey'), `${name}#${action} made idempotencyKey mandatory`)
  }
  // The three tools that carry no create at all must not have grown the key.
  for (const name of ['gh_repos', 'gh_commits', 'gh_notifications']) {
    const tool = tools.find((item) => item.name === name)
    assert.ok(tool, `${name} is not registered`)
    assert.ok(!tool.parameters.properties.idempotencyKey, `${name} grew an idempotencyKey it never uses`)
  }
  // A stable key is what makes the ledger usable from another process.
  assert.equal(dedupeKey('issue.create', ['me/plugin', 'Same title']), dedupeKey('issue.create', ['me/plugin', 'Same title']))
  assert.notEqual(dedupeKey('issue.create', ['me/plugin', 'Same title']), dedupeKey('issue.create', ['me/plugin', 'Another title']))
})
