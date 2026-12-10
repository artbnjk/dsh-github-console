/**
 * B 方案 · 凭据槽分离的迁移验收（docs/decisions/0005 §2）。
 *
 * 0.10.2 及以前，设备码与 OAuth 回调共用 `github-console/oauth`，只靠记录里的
 * `via: 'device'` 区分。现在是两个槽，迁移是**惰性**的：第一次读任一槽时才跑，
 * 只做凭据读写，不调 GitHub，不删老键，也不让失败冒到 `apply()`。
 *
 * 五条硬性验收各有一个用例（M-1…M-5），外加两条本轮同样容易回归的性质：
 * `oauth-clear` 只清 callback 槽，以及 `oauthStale` 不跨 `createGithub()` 实例。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createGithub } from '../index.js'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const LEGACY = 'github-console/oauth'
const DEVICE = 'github-console/oauth-device'
const CALLBACK = 'github-console/oauth-callback'
const ACTIVE = 'github-console/active'

const HOUR = 60 * 60 * 1000

function legacyDeviceRecord(overrides = {}) {
  return {
    accessToken: 'gho_legacy_device',
    refreshToken: 'ghr_legacy_device',
    expiresAt: Date.now() + HOUR,
    refreshExpiresAt: Date.now() + 30 * 24 * HOUR,
    scope: 'repo,read:user',
    via: 'device',
    addedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  }
}

function legacyCallbackRecord(overrides = {}) {
  return {
    accessToken: 'gho_legacy_callback',
    refreshToken: 'ghr_legacy_callback',
    expiresAt: Date.now() + HOUR,
    refreshExpiresAt: Date.now() + 30 * 24 * HOUR,
    scope: 'repo,read:user',
    addedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  }
}

/** A credentials service whose writes (or one key's read) fail on purpose. */
function hostileCtx(base, { writeFails = false, readFailsFor = '' } = {}) {
  const inner = base.ctx.get('credentials')
  const service = {
    readRecord: async (key) => {
      if (readFailsFor && key === readFailsFor) throw new Error('credentials read refused')
      return inner.readRecord(key)
    },
    modifyRecord: async (key, mutation) => {
      if (writeFails) throw new Error('credentials write refused')
      return inner.modifyRecord(key, mutation)
    },
    deleteRecord: (key) => inner.deleteRecord(key),
  }
  return {
    get: (name) => (name === 'credentials' ? service : base.ctx.get(name)),
    effect: (fn) => fn(),
  }
}

test('M-1: a legacy via:device record is migrated into the device slot', async () => {
  const base = fakeCtx({ credentials: { [LEGACY]: legacyDeviceRecord() } })
  const transport = fakeTransport([])
  const gh = createGithub(base.ctx, testConfig({ authMode: 'device' }), transport)

  const auth = await gh.resolveAuth()
  assert.equal(auth.kind, 'device')
  assert.equal(auth.token, 'gho_legacy_device')

  // Copied exactly once, into the device slot, without the deprecated `via`.
  assert.equal(base.writeCount(DEVICE), 1)
  assert.equal(base.payload(DEVICE).accessToken, 'gho_legacy_device')
  assert.equal(base.payload(DEVICE).refreshToken, 'ghr_legacy_device')
  assert.equal(base.payload(DEVICE).via, undefined)
  assert.equal(base.writeCount(CALLBACK), 0)

  // The legacy record stays exactly as it was: nothing deletes it, so a rollback
  // is still possible and a later callback read still sees the truth.
  assert.equal(base.payload(LEGACY).via, 'device')
  assert.equal(base.payload(LEGACY).accessToken, 'gho_legacy_device')
  assert.deepEqual(base.deletes, [])

  // A migration is two credential operations — never a GitHub call.
  assert.deepEqual(transport.calls, [])
})

test('M-2: a legacy record without via is migrated into the callback slot', async () => {
  const base = fakeCtx({ credentials: { [LEGACY]: legacyCallbackRecord() } })
  const transport = fakeTransport([])
  const gh = createGithub(base.ctx, testConfig({ authMode: 'oauth-callback' }), transport)

  const auth = await gh.resolveAuth()
  assert.equal(auth.kind, 'oauth-callback')
  assert.equal(auth.token, 'gho_legacy_callback')

  assert.equal(base.writeCount(CALLBACK), 1)
  assert.equal(base.payload(CALLBACK).accessToken, 'gho_legacy_callback')
  assert.equal(base.writeCount(DEVICE), 0)
  assert.equal(base.payload(LEGACY).accessToken, 'gho_legacy_callback')
  assert.deepEqual(base.deletes, [])
  assert.deepEqual(transport.calls, [])
})

test('M-3: a callback read never answers from a via:device record, and moves nothing', async () => {
  // One seed object, compared against itself: rebuilding it would compare two
  // different `Date.now()` values and fail whenever the millisecond moved.
  const seed = legacyDeviceRecord()
  const base = fakeCtx({ credentials: { [LEGACY]: seed } })
  const transport = fakeTransport([])
  const gh = createGithub(base.ctx, testConfig({ authMode: 'auto' }), transport)

  const callback = await gh.oauthStatus('callback')
  assert.equal(callback.slot, 'callback')
  assert.equal(callback.configured, false)
  assert.equal(callback.expiresAt, null)

  // No slot was written, nothing was deleted, the legacy record is untouched.
  assert.equal(base.writeCount(CALLBACK), 0)
  assert.equal(base.writeCount(DEVICE), 0)
  assert.deepEqual(base.deletes, [])
  assert.deepEqual(base.payload(LEGACY), seed)

  // …and the device slot still reads its own record.
  const device = await gh.oauthStatus('device')
  assert.equal(device.configured, true)
  assert.equal(base.payload(DEVICE).accessToken, 'gho_legacy_device')
  assert.deepEqual(transport.calls, [])
})

test('M-4: a failing migration write keeps answering from the legacy key and throws nothing', async () => {
  const base = fakeCtx({ credentials: { [LEGACY]: legacyDeviceRecord() } })
  const transport = fakeTransport([])
  const gh = createGithub(hostileCtx(base, { writeFails: true }), testConfig({ authMode: 'device' }), transport)

  const status = await gh.oauthStatus('device')
  assert.equal(status.configured, true)
  assert.equal(status.refreshable, true)

  const auth = await gh.resolveAuth()
  assert.equal(auth.kind, 'device')
  assert.equal(auth.token, 'gho_legacy_device')

  // Nothing was written, nothing was deleted, and the read path stayed usable.
  assert.equal(base.writeCount(DEVICE), 0)
  assert.equal(base.writeCount(CALLBACK), 0)
  assert.deepEqual(base.deletes, [])
  assert.equal(base.payload(LEGACY).accessToken, 'gho_legacy_device')
  assert.deepEqual(transport.calls, [])
})

test('M-5: a remembered kind of oauth lands on the slot the legacy record belongs to', async () => {
  // via: 'device' → device
  const deviceProfile = fakeCtx({
    credentials: { [LEGACY]: legacyDeviceRecord(), [ACTIVE]: { kind: 'oauth' } },
  })
  const deviceGh = createGithub(deviceProfile.ctx, testConfig({ authMode: 'auto' }), fakeTransport([]))
  await deviceGh.oauthStatus('device')
  assert.equal(deviceProfile.payload(ACTIVE).kind, 'device')

  // no via → oauth-callback
  const callbackProfile = fakeCtx({
    credentials: { [LEGACY]: legacyCallbackRecord(), [ACTIVE]: { kind: 'oauth' } },
  })
  const callbackGh = createGithub(callbackProfile.ctx, testConfig({ authMode: 'auto' }), fakeTransport([]))
  await callbackGh.oauthStatus('callback')
  assert.equal(callbackProfile.payload(ACTIVE).kind, 'oauth-callback')

  // no legacy record at all → app, the same fallback clearOAuth() used to apply
  const emptyProfile = fakeCtx({ credentials: { [ACTIVE]: { kind: 'oauth' } } })
  const emptyGh = createGithub(emptyProfile.ctx, testConfig({ authMode: 'auto' }), fakeTransport([]))
  await emptyGh.oauthStatus('callback')
  assert.equal(emptyProfile.payload(ACTIVE).kind, 'app')

  // a read that throws → left alone, still `oauth`
  const brokenProfile = fakeCtx({
    credentials: { [LEGACY]: legacyDeviceRecord(), [ACTIVE]: { kind: 'oauth' } },
  })
  const brokenGh = createGithub(
    hostileCtx(brokenProfile, { readFailsFor: LEGACY }),
    testConfig({ authMode: 'auto' }),
    fakeTransport([]),
  )
  await brokenGh.oauthStatus('device')
  assert.equal(brokenProfile.payload(ACTIVE).kind, 'oauth')
  assert.equal(brokenProfile.writeCount(ACTIVE), 0)
})

test('oauth-clear removes the callback slot only and reports that the device one is kept', async () => {
  const base = fakeCtx({
    credentials: {
      [CALLBACK]: legacyCallbackRecord({ accessToken: 'gho_callback' }),
      [DEVICE]: legacyDeviceRecord({ accessToken: 'gho_device' }),
      [ACTIVE]: { kind: 'oauth-callback' },
    },
  })
  const transport = fakeTransport([])
  const gh = createGithub(base.ctx, testConfig({ authMode: 'auto' }), transport)

  const result = await gh.clearOAuth()
  assert.equal(result.ok, true)
  assert.equal(result.slot, 'callback')
  assert.equal(result.removed, true)
  assert.equal(result.deviceKept, true)

  assert.equal(base.payload(CALLBACK), undefined)
  assert.equal(base.payload(DEVICE).accessToken, 'gho_device')
  // The remembered kind falls back to app only because it *was* the callback one.
  assert.equal(base.payload(ACTIVE).kind, 'app')
  assert.deepEqual(transport.calls, [])
})

test('the stale marker of one slot never leaks into another createGithub() instance', async () => {
  // Instance A: an expired device token whose refresh is refused → stale marker.
  const profileA = fakeCtx({
    credentials: {
      [DEVICE]: { accessToken: 'gho_expired', refreshToken: 'ghr_expired', expiresAt: Date.now() - 1000 },
    },
  })
  const transportA = fakeTransport([
    { method: 'POST', match: '/login/oauth/access_token', reply: { body: { error: 'bad_refresh_token' } } },
  ])
  const ghA = createGithub(profileA.ctx, testConfig({ authMode: 'device' }), transportA)
  const authA = await ghA.resolveAuth()
  assert.equal(authA.kind, 'none')
  const statusA = await ghA.oauthStatus('device')
  assert.equal(statusA.expired, true)
  assert.equal(statusA.reason, 'refresh-failed')

  // Instance B is a different profile: its own slots, its own markers.
  const profileB = fakeCtx({
    credentials: { [DEVICE]: { accessToken: 'gho_live', expiresAt: Date.now() + HOUR } },
  })
  const ghB = createGithub(profileB.ctx, testConfig({ authMode: 'device' }), fakeTransport([]))
  const statusB = await ghB.oauthStatus('device')
  assert.equal(statusB.configured, true)
  assert.equal(statusB.reason, '')
  // A's callback slot was never touched by A's device failure.
  assert.equal(await ghA.oauthStatus('callback').then((status) => status.configured), false)
})
