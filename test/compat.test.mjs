/**
 * The compatibility gate has to agree with the host, and the probe has to
 * tolerate a host that answers partially. Both are cheap to test with a fake
 * ctx, which is the point of moving them out of index.js.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { hostCompatible, hostVersionCandidates, probeHost, readHostVersion, readHostVersionInfo, SURFACES } from '../lib/compat.mjs'

/** A ctx whose get() returns the listed services and may throw for a name. */
function fakeCtx(services, { throwing = [] } = {}) {
  return {
    get(name) {
      if (throwing.includes(name)) throw new Error(`service ${name} is unavailable`)
      return name in services ? services[name] : null
    },
  }
}

const credentials = { readRecord: async () => undefined, modifyRecord: async () => undefined }
const webServer = { register: () => () => {}, getOrigin: () => 'http://127.0.0.1:1' }
const workspaceRegistry = { list: () => [] }
const workingDirectory = { get: () => '/tmp' }
const pluginMarket = { setIndexes: () => {}, listIndexes: () => [] }

test('hostCompatible accepts 0.3.0-rc.1, the lower bound of engines.dsh', () => {
  assert.equal(hostCompatible('0.3.0-rc.1'), true)
})

test('hostCompatible accepts 0.3.x releases and prereleases above rc.1', () => {
  for (const version of ['0.3.0-rc.2', '0.3.0', '0.3.1', '0.3.1-alpha.1']) {
    assert.equal(hostCompatible(version), true, version)
  }
})

test('hostCompatible rejects 0.3.0 prereleases below rc.1', () => {
  assert.equal(hostCompatible('0.3.0-alpha.1'), false)
  assert.equal(hostCompatible('0.3.0-rc.0'), false)
})

test('hostCompatible rejects 0.2.x, which is no longer supported', () => {
  assert.equal(hostCompatible('0.2.2-rc.5'), false)
  assert.equal(hostCompatible('0.2.1'), false)
  assert.equal(hostCompatible('0.2.0'), false)
})

test('hostCompatible rejects 0.4.x, which the upper bound must exclude', () => {
  assert.equal(hostCompatible('0.4.0-rc.1'), false)
  assert.equal(hostCompatible('0.4.0'), false)
})

test('hostCompatible rejects an empty or unreadable version', () => {
  assert.equal(hostCompatible(''), false)
  assert.equal(hostCompatible(undefined), false)
  assert.equal(hostCompatible('not-a-version'), false)
  // readHostVersion() returns '' rather than throwing when there is no host dir.
  assert.equal(readHostVersion({}), '')
  assert.equal(readHostVersion({ DSH_INSTALL_DIR: 'Z:\\definitely-missing' }), '')
})

test('the Electron layout is a version candidate even without DSH_INSTALL_DIR', () => {
  // The Desktop main process carries no DSH_INSTALL_DIR (measured on 0.3.0-rc.1),
  // so reporting "unknown" there was a real bug: the packaged CLI lives at
  // <resources>/app.asar/dsh and must be tried before giving up.
  const candidates = hostVersionCandidates({}, path.join('R:', 'resources'))
  assert.ok(
    candidates.includes(path.join('R:', 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')),
  )
  assert.ok(candidates.includes(path.join('R:', 'resources', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')))
  assert.deepEqual(hostVersionCandidates({}, undefined), [])
  assert.deepEqual(readHostVersionInfo({ DSH_INSTALL_DIR: 'Z:\\missing' }, undefined), { version: '', source: '' })
})

test('probeHost reports a missing webServer without throwing, and keeps the rest', () => {
  const ctx = fakeCtx({ credentials, workspaceRegistry, workingDirectory, pluginMarket }, { throwing: ['webServer'] })
  const probed = probeHost(ctx)
  assert.deepEqual(probed.missing.map((item) => item.service), ['webServer'])
  assert.equal(probed.features.panelRoutes, false)
  assert.equal(probed.features.signIn, true)
  assert.equal(probed.features.agentTools, true)
  assert.ok(probed.degraded.includes('panelRoutes'))
  assert.deepEqual(probed.missing[0].methods, ['register', 'getOrigin'])
})

test('probeHost reports a missing pluginMarket and treats a soft surface as degraded, not missing', () => {
  // workingDirectory is absent too, but it is soft: the panel degrades instead of
  // the surface being counted as missing.
  const ctx = fakeCtx({ credentials, webServer, workspaceRegistry })
  const probed = probeHost(ctx)
  assert.deepEqual(probed.missing.map((item) => item.service), ['pluginMarket'])
  assert.equal(probed.features.marketAttach, false)
  assert.equal(probed.features.relativeDirs, true)
  assert.ok(probed.degraded.includes('marketAttach'))
  // tools is covered by inject = ['tools'] in index.js, so it is never probed.
  assert.deepEqual(
    SURFACES.map((surface) => surface.service),
    ['credentials', 'webServer', 'workspaceRegistry', 'workingDirectory', 'pluginMarket'],
  )
})
