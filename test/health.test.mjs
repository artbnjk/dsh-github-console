/**
 * V-01: the health strip's four items (lib/health.mjs).
 *
 * What this file guards, and why a gate could not:
 *
 * 1. `unknown` is not `ok`. "I did not ask" and "I asked and it is fine" are two
 *    different promises, and a strip that paints a failed /rate_limit read green
 *    is worse than no strip — the same rule lib/git-status.mjs states for
 *    `checked: false`, applied to four more numbers.
 * 2. The ranking is `bad > warn > unknown > ok`, so one exhausted quota is not
 *    averaged away by three healthy items.
 * 3. Every threshold is exercised from both sides. A boundary tested on one side
 *    is a threshold whose direction nobody has checked.
 * 4. `statusWithHealth()` really calls `gh.status()` once and really lets
 *    `workspace.read()` fail upward — it is the route's answer, not a parallel
 *    copy of it.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { AUDIT_ROTATE_BYTES } from '../lib/gh.mjs'
import {
  AUDIT_WARN_RATIO,
  QUOTA_WARN_RATIO,
  TOKEN_WARN_MS,
  auditBytes,
  healthOf,
  statusWithHealth,
  worstLevel,
} from '../lib/health.mjs'

const NOW = Date.parse('2026-12-10T12:00:00.000Z')

/** A status shape with everything healthy, so each test breaks one field. */
function healthyStatus(overrides = {}) {
  return {
    version: '0.11.0',
    limits: { core: { limit: 5000, remaining: 5000, resetAt: '2026-12-10T12:30:00.000Z' } },
    auth: { kind: 'app' },
    installationToken: { expiresAt: new Date(NOW + 60 * 60 * 1000).toISOString(), valid: true },
    connections: {},
    ...overrides,
  }
}

const HEALTHY_COMPAT = { version: '0.2.2-rc.5', supported: true, missing: [], degraded: [] }
const HEALTHY_BRIDGE = { webAttached: true, admission: 'connection' }
const HEALTHY_AUDIT = { current: 1024, rotated: 0, total: 1024 }

const itemOf = (report, key) => report.items.find((item) => item.key === key)

test('the strip always reports the four items, in one order', async () => {
  const report = await healthOf({ status: healthyStatus(), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: HEALTHY_AUDIT, now: NOW })
  assert.deepEqual(
    report.items.map((item) => item.key),
    ['quota', 'token', 'audit', 'host'],
  )
  assert.equal(report.level, 'ok')
})

test('an all-green status is the only way to reach level ok', async () => {
  assert.equal(worstLevel([]), 'ok')
  assert.equal(worstLevel([{ level: 'ok' }, { level: 'unknown' }]), 'unknown')
  assert.equal(worstLevel([{ level: 'unknown' }, { level: 'warn' }]), 'warn')
  assert.equal(worstLevel([{ level: 'warn' }, { level: 'bad' }, { level: 'ok' }]), 'bad')
  // A missing level is not silently healthy either.
  assert.equal(worstLevel([{}]), 'unknown')
})

test('quota: unread is unknown, a tenth is the warning line, zero is bad', async () => {
  const unknown = await healthOf({ status: healthyStatus({ limits: null }), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: HEALTHY_AUDIT, now: NOW })
  assert.equal(itemOf(unknown, 'quota').level, 'unknown')
  assert.equal(itemOf(unknown, 'quota').remaining, undefined)

  const warnAt = Math.floor(5000 * QUOTA_WARN_RATIO) - 1
  const warn = await healthOf({ status: healthyStatus({ limits: { core: { limit: 5000, remaining: warnAt, resetAt: null } } }), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: HEALTHY_AUDIT, now: NOW })
  assert.equal(itemOf(warn, 'quota').level, 'warn')

  // One unit either side of the line: the threshold has a direction.
  const atLine = Math.ceil(5000 * QUOTA_WARN_RATIO) + 1
  const fine = await healthOf({ status: healthyStatus({ limits: { core: { limit: 5000, remaining: atLine, resetAt: null } } }), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: HEALTHY_AUDIT, now: NOW })
  assert.equal(itemOf(fine, 'quota').level, 'ok')

  const spent = await healthOf({ status: healthyStatus({ limits: { core: { limit: 5000, remaining: 0, resetAt: null } } }), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: HEALTHY_AUDIT, now: NOW })
  assert.equal(itemOf(spent, 'quota').level, 'bad')
})

test('token: an app token inside the last ten minutes is a warning, not a failure', async () => {
  const soon = await healthOf({
    status: healthyStatus({ installationToken: { expiresAt: new Date(NOW + TOKEN_WARN_MS - 1000).toISOString(), valid: true } }),
    compat: HEALTHY_COMPAT,
    bridge: HEALTHY_BRIDGE,
    audit: HEALTHY_AUDIT,
    now: NOW,
  })
  assert.equal(itemOf(soon, 'token').level, 'warn')

  const later = await healthOf({
    status: healthyStatus({ installationToken: { expiresAt: new Date(NOW + TOKEN_WARN_MS + 1000).toISOString(), valid: true } }),
    compat: HEALTHY_COMPAT,
    bridge: HEALTHY_BRIDGE,
    audit: HEALTHY_AUDIT,
    now: NOW,
  })
  assert.equal(itemOf(later, 'token').level, 'ok')

  const dead = await healthOf({
    status: healthyStatus({ installationToken: { expiresAt: new Date(NOW + 60000).toISOString(), valid: false } }),
    compat: HEALTHY_COMPAT,
    bridge: HEALTHY_BRIDGE,
    audit: HEALTHY_AUDIT,
    now: NOW,
  })
  assert.equal(itemOf(dead, 'token').level, 'bad')

  // No installation token yet is "not asked", not "broken": the first call
  // fetches one, and a red strip before any call would be a lie.
  const unasked = await healthOf({ status: healthyStatus({ installationToken: null }), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: HEALTHY_AUDIT, now: NOW })
  assert.equal(itemOf(unasked, 'token').level, 'unknown')
})

test('token: an expired OAuth slot is a warning while it can refresh, fatal otherwise', async () => {
  const oauth = (summary) =>
    healthyStatus({ auth: { kind: 'oauth' }, installationToken: null, connections: { 'oauth-device': { configured: true, ...summary } } })

  const refreshable = await healthOf({ status: oauth({ expired: true, refreshable: true, reason: 'expired' }), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: HEALTHY_AUDIT, now: NOW })
  const item = itemOf(refreshable, 'token')
  assert.equal(item.level, 'warn')
  // The slot name travels: "which authorization expired" is the question the
  // user has, and `auth.kind` alone cannot answer it (0005: two slots).
  assert.equal(item.slot, 'oauth-device')

  const stuck = await healthOf({ status: oauth({ expired: true, refreshable: false, reason: 'revoked' }), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: HEALTHY_AUDIT, now: NOW })
  assert.equal(itemOf(stuck, 'token').level, 'bad')

  const none = await healthOf({ status: healthyStatus({ auth: { kind: 'none' }, installationToken: null }), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: HEALTHY_AUDIT, now: NOW })
  assert.equal(itemOf(none, 'token').level, 'bad')
  assert.equal(itemOf(none, 'token').reason, 'no-connection')
})

test('audit: three quarters of the rotation size is the warning line', async () => {
  const below = Math.floor(AUDIT_ROTATE_BYTES * AUDIT_WARN_RATIO) - 1
  const above = Math.ceil(AUDIT_ROTATE_BYTES * AUDIT_WARN_RATIO) + 1

  const fine = await healthOf({ status: healthyStatus(), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: { current: below, rotated: 0, total: below }, now: NOW })
  assert.equal(itemOf(fine, 'audit').level, 'ok')

  const warn = await healthOf({ status: healthyStatus(), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: { current: above, rotated: 0, total: above }, now: NOW })
  assert.equal(itemOf(warn, 'audit').level, 'warn')
  assert.equal(itemOf(warn, 'audit').limit, AUDIT_ROTATE_BYTES)

  // Over the limit is still a warning: the next append rotates, and calling a
  // rotation mechanism a failure would send users looking for a broken install.
  const over = await healthOf({ status: healthyStatus(), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: { current: AUDIT_ROTATE_BYTES * 2, rotated: 0, total: AUDIT_ROTATE_BYTES * 2 }, now: NOW })
  assert.equal(itemOf(over, 'audit').level, 'warn')

  const unread = await healthOf({ status: healthyStatus(), compat: HEALTHY_COMPAT, bridge: HEALTHY_BRIDGE, audit: null, now: NOW })
  assert.equal(itemOf(unread, 'audit').level, 'unknown')
})

test('host: missing services warn, an unsupported version is bad, no probe is unknown', async () => {
  const missing = await healthOf({ status: healthyStatus(), compat: { ...HEALTHY_COMPAT, missing: [{ service: 'pluginMarket' }] }, bridge: HEALTHY_BRIDGE, audit: HEALTHY_AUDIT, now: NOW })
  assert.equal(itemOf(missing, 'host').level, 'warn')
  assert.equal(itemOf(missing, 'host').missing, 1)

  const unsupported = await healthOf({ status: healthyStatus(), compat: { ...HEALTHY_COMPAT, supported: false }, bridge: HEALTHY_BRIDGE, audit: HEALTHY_AUDIT, now: NOW })
  assert.equal(itemOf(unsupported, 'host').level, 'bad')

  // No panel mounted: the routes are the only way this console answers at all.
  const noPanel = await healthOf({ status: healthyStatus(), compat: HEALTHY_COMPAT, bridge: { webAttached: false, admission: 'none' }, audit: HEALTHY_AUDIT, now: NOW })
  assert.equal(itemOf(noPanel, 'host').level, 'warn')

  const unprobed = await healthOf({ status: healthyStatus(), compat: null, bridge: HEALTHY_BRIDGE, audit: HEALTHY_AUDIT, now: NOW })
  assert.equal(itemOf(unprobed, 'host').level, 'unknown')
})

test('auditBytes counts both files and reports zero rather than throwing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dgc-health-'))
  const target = path.join(dir, 'audit.ndjson')
  await fs.writeFile(target, 'x'.repeat(100), 'utf8')

  const first = await auditBytes(target)
  assert.deepEqual(first, { current: 100, rotated: 0, total: 100 })

  await fs.writeFile(`${target}.1`, 'y'.repeat(50), 'utf8')
  const rotated = await auditBytes(target)
  assert.deepEqual(rotated, { current: 100, rotated: 50, total: 150 })

  // A missing file is a number, not an exception: the strip must render on a
  // machine where nothing has ever been audited.
  const absent = await auditBytes(path.join(dir, 'nope.ndjson'))
  assert.deepEqual(absent, { current: 0, rotated: 0, total: 0 })
})

test('statusWithHealth asks gh.status once and keeps the four route fields', async () => {
  let calls = 0
  const health = await statusWithHealth({
    gh: {
      status: async () => {
        calls += 1
        return healthyStatus()
      },
    },
    workspace: { read: async () => ({ owner: 'me', name: 'repo', source: 'manual' }) },
    compat: () => HEALTHY_COMPAT,
    bridge: () => HEALTHY_BRIDGE,
  })
  assert.equal(calls, 1)
  assert.equal(health.workspace.name, 'repo')
  assert.equal(health.compat.supported, true)
  assert.equal(health.bridge.admission, 'connection')
  // The audit size is measured for real here (this machine's trail), so the
  // level is whatever it measures — what must hold is that it is a number and
  // never a quiet `ok` on a machine where the file could not be read.
  const audit = health.health.items.find((item) => item.key === 'audit')
  assert.equal(typeof audit.bytes, 'number')
  assert.equal(typeof health.health.level, 'string')
  assert.deepEqual(
    health.health.items.map((item) => item.key),
    ['quota', 'token', 'audit', 'host'],
  )
  // The status fields themselves are not rewritten on the way through.
  assert.equal(health.version, '0.11.0')
  assert.equal(health.limits.core.limit, 5000)
})

test('statusWithHealth lets an unreadable workspace fail upward', async () => {
  await assert.rejects(
    statusWithHealth({
      gh: { status: async () => healthyStatus() },
      workspace: {
        read: async () => {
          throw new Error('WORKSPACE_UNREADABLE')
        },
      },
      compat: () => HEALTHY_COMPAT,
      bridge: () => HEALTHY_BRIDGE,
    }),
    /WORKSPACE_UNREADABLE/,
  )
})
