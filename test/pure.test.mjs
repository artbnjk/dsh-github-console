import assert from 'node:assert/strict'
import test from 'node:test'
import zlib from 'node:zlib'
import { capabilityFor, isDeniedFile, isProtectedRemotePath, marketIndexDocument, unzipEntries } from '../lib/pure.mjs'

test('isDeniedFile refuses credential-bearing names', () => {
  for (const name of ['.env', '.env.local', 'server/.env', '.npmrc', '.netrc', 'deploy.key', 'a.pem', 'credentials.json', 'id_rsa', 'secrets.yaml']) {
    assert.equal(isDeniedFile(name), true, `${name} should be denied`)
  }
  for (const name of ['index.js', 'README.md', 'package.json', 'assets/icon-512.png', 'env.sample']) {
    assert.equal(isDeniedFile(name), false, `${name} should be allowed`)
  }
})

test('isProtectedRemotePath keeps workflows out of the delete sync', () => {
  assert.equal(isProtectedRemotePath('.github/workflows/publish.yml'), true)
  assert.equal(isProtectedRemotePath('.github/workflows/ci.yml'), true)
  assert.equal(isProtectedRemotePath('.github/dependabot.yml'), true)
  assert.equal(isProtectedRemotePath('src/index.js'), false)
  assert.equal(isProtectedRemotePath('.github/ISSUE_TEMPLATE.md'), false)
})

test('capabilityFor maps writes to the narrowest permission', () => {
  assert.equal(capabilityFor('/repos/o/r/issues', 'POST'), 'issueWrite')
  assert.equal(capabilityFor('/repos/o/r/issues/3/comments', 'POST'), 'issueWrite')
  assert.equal(capabilityFor('/repos/o/r/pulls/3/reviews', 'POST'), 'pullWrite')
  assert.equal(capabilityFor('/repos/o/r/actions/workflows/publish.yml/dispatches', 'POST'), 'workflowsWrite')
  assert.equal(capabilityFor('/repos/o/r/actions/runs/1/rerun', 'POST'), 'workflowsWrite')
  assert.equal(capabilityFor('/repos/o/r/actions/runs/1/logs', 'GET'), '')
  assert.equal(capabilityFor('/repos/o/r/topics', 'PUT'), 'adminWrite')
  assert.equal(capabilityFor('/repos/o/r/contents/a.js', 'PUT'), 'repoWrite')
})

test('capabilityFor is a path × method matrix, not a guess at the method alone', () => {
  // Every write method must be gated; a read must never consume a capability,
  // or a read-only connection would be refused its own status page.
  const writes = ['POST', 'PUT', 'PATCH', 'DELETE']
  const matrix = [
    // [pathname, expected capability for a write]
    ['/repos/o/r/actions/workflows/publish.yml/dispatches', 'workflowsWrite'],
    ['/repos/o/r/actions/runs/9/rerun', 'workflowsWrite'],
    ['/repos/o/r/actions/runs/9/force-cancel', 'actionsWrite'],
    ['/repos/o/r/actions/secrets/NAME', 'actionsWrite'],
    ['/repos/o/r/issues', 'issueWrite'],
    ['/repos/o/r/issues/12', 'issueWrite'],
    ['/repos/o/r/issues/12/labels', 'issueWrite'],
    ['/repos/o/r/pulls', 'pullWrite'],
    ['/repos/o/r/pulls/12/merge', 'pullWrite'],
    ['/repos/o/r/pulls/12/reviews', 'pullWrite'],
    ['/repos/o/r/topics', 'adminWrite'],
    ['/git/refs/heads/main', 'repoWrite'],
    ['/repos/o/r/contents/a.js', 'repoWrite'],
    ['/repos/o/r/releases', 'repoWrite'],
    ['/repos/o/r/git/blobs', 'repoWrite'],
  ]
  for (const [pathname, expected] of matrix) {
    for (const method of writes) {
      assert.equal(capabilityFor(pathname, method), expected, `${method} ${pathname}`)
    }
    for (const method of ['GET', 'HEAD']) {
      assert.equal(capabilityFor(pathname, method), '', `${method} ${pathname} is a read`)
    }
  }
})

test('marketIndexDocument keeps one entry and honours entries[]', () => {
  const pkg = { name: 'x', version: '1.2.3', description: 'demo', keywords: ['a', 2, 'b'], engines: { dsh: '>=0.2.1' } }
  const single = marketIndexDocument({ pkg, owner: 'me', repo: 'r', commit: 'abc', iconPath: 'assets/icon-512.png', now: 1_700_000_000_000 })
  assert.equal(single.format, 1)
  assert.equal(single.plugins.length, 1)
  assert.equal(single.plugins[0].icon, '../assets/icon-512.png')
  assert.deepEqual(single.plugins[0].metadata.keywords, ['a', 'b'])
  assert.equal(single.plugins[0].versions[0].publishTimestamp, 1_700_000_000)
  assert.deepEqual(single.plugins[0].versions[0].engines, { dsh: '>=0.2.1' })

  const multi = marketIndexDocument({
    pkg,
    owner: 'me',
    repo: 'r',
    commit: 'abc',
    iconPath: '',
    entries: [{ name: 'y', title: 'Y', version: '0.1.0', path: 'plugins/y' }],
  })
  assert.equal(multi.plugins.length, 2)
  assert.equal(multi.plugins[1].name, 'y')
  assert.equal(multi.plugins[1].versions[0].source.path, 'plugins/y')
  assert.equal(multi.plugins[0].icon, '../icon.svg')
})

test('marketIndexDocument reuses the timestamp of an already indexed version', () => {
  const pkg = { name: 'x', version: '1.2.3' }
  const previous = { plugins: [{ name: 'x', versions: [{ version: '1.2.3', publishTimestamp: 1234 }] }] }
  const doc = marketIndexDocument({ pkg, owner: 'me', repo: 'r', commit: 'abc', previous, now: 1_700_000_000_000 })
  assert.equal(doc.plugins[0].versions[0].publishTimestamp, 1234)
})

/** Build a minimal ZIP: optional data descriptors (sizes 0 in the local header). */
function buildZip(entries, { dataDescriptor = false } = {}) {
  const chunks = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const raw = Buffer.from(entry.text, 'utf8')
    const method = entry.method === 0 ? 0 : 8
    const data = method === 0 ? raw : zlib.deflateRawSync(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(dataDescriptor ? 0x08 : 0, 6)
    local.writeUInt16LE(method, 8)
    // Sizes stay zero when a data descriptor follows, exactly like GitHub's logs.
    local.writeUInt32LE(dataDescriptor ? 0 : data.length, 18)
    local.writeUInt32LE(dataDescriptor ? 0 : raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    const parts = [local, name, data]
    if (dataDescriptor) {
      const descriptor = Buffer.alloc(16)
      descriptor.writeUInt32LE(0x08074b50, 0)
      descriptor.writeUInt32LE(data.length, 8)
      descriptor.writeUInt32LE(raw.length, 12)
      parts.push(descriptor)
    }
    const size = parts.reduce((sum, part) => sum + part.length, 0)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(dataDescriptor ? 0x08 : 0, 8)
    header.writeUInt16LE(method, 10)
    header.writeUInt32LE(data.length, 20)
    header.writeUInt32LE(raw.length, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([header, name]))
    chunks.push(...parts)
    offset += size
  }
  const centralBuffer = Buffer.concat(central)
  const body = Buffer.concat(chunks)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuffer.length, 12)
  eocd.writeUInt32LE(body.length, 16)
  return Buffer.concat([body, centralBuffer, eocd])
}

test('unzipEntries reads stored and deflated entries', () => {
  const zip = buildZip([
    { name: '0_publish.txt', text: 'hello log', method: 0 },
    { name: '1_test.txt', text: 'deflated body '.repeat(50), method: 8 },
  ])
  const entries = unzipEntries(zip)
  assert.equal(entries.length, 2)
  assert.equal(entries[0].text, 'hello log')
  assert.equal(entries[1].text, 'deflated body '.repeat(50))
})

test('unzipEntries survives data descriptors with zero lengths in the local header', () => {
  // Regression: GitHub's log archives do this, and reading sizes from the local
  // header returned empty text for every entry.
  const zip = buildZip([{ name: '0_publish.txt', text: 'npm error 409 conflict', method: 8 }], { dataDescriptor: true })
  const entries = unzipEntries(zip)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].text, 'npm error 409 conflict')
})
