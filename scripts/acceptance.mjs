/**
 * Acceptance runner: one line per check, machine readable.
 *
 *   node scripts/acceptance.mjs              # all checks
 *   node scripts/acceptance.mjs --only A01   # one check
 *   node scripts/acceptance.mjs --only D-01  # same check, review numbering
 *
 * PASS = the assertion held, FAIL = it did not (exit code 1), SKIP = the check
 * cannot be judged on this machine (today: no git, so no commit range) — a SKIP is
 * not a pass, and it does not fail the run either. Nothing here needs a GitHub
 * credential; anything that would is kept out of this file on purpose.
 *
 * The A01 engine check runs a real semver judge instead of grepping for "<":
 * the range string looked right in the previous draft and still let 0.4.0-rc.1
 * through without the "-0" upper bound under the host's { includePrerelease: true }
 * semantics.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { checkRelease } from './check-release.mjs'
import { hostSource } from './host-source.mjs'
import { checkSnapshot } from './tools-snapshot.mjs'

const root = path.resolve(import.meta.dirname, '..')
const EMPTY_DIR = path.join(root, 'test', 'no-such-plugin-dir')
const ENGINE_RANGE = '>=0.3.0-rc.1 <0.4.0-0'

function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8').replace(/^\uFEFF/, '')
}

const pass = (detail) => ({ state: 'PASS', detail })
const fail = (detail) => ({ state: 'FAIL', detail })
const skip = (detail) => ({ state: 'SKIP', detail })

/* ---------------- semver: dev dependency only ---------------- */

/**
 * `semver` is never a runtime dependency of this bundle. The runner uses the real
 * implementation when it can find one (an installed devDependency, or the copy
 * the DSH runtime ships inside pnpm) and otherwise falls back to the minimal
 * comparator set at the bottom of this file.
 */
async function loadSemver() {
  try {
    const mod = await import('semver')
    const satisfies = mod.satisfies || (mod.default && mod.default.satisfies)
    if (typeof satisfies === 'function') return { impl: 'semver', satisfies }
  } catch {
    /* not installed */
  }
  const candidates = [
    path.resolve(path.dirname(process.execPath), '..', '..', 'pnpm', 'dist', 'node_modules', 'semver', 'index.js'),
  ]
  for (const candidate of candidates) {
    try {
      const mod = await import(pathToFileURL(candidate).href)
      const satisfies = mod.satisfies || (mod.default && mod.default.satisfies)
      if (typeof satisfies === 'function') return { impl: 'semver@DSH-runtime', satisfies }
    } catch {
      /* try the next candidate */
    }
  }
  return { impl: 'builtin(minimal)', satisfies: minimalSatisfies }
}

/** [major, minor, patch] plus prerelease identifiers, or null. */
function parseVersion(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text || '').trim())
  if (!match) return null
  return { major: +match[1], minor: +match[2], patch: +match[3], pre: match[4] ? match[4].split('.') : [] }
}

function compareVersions(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (!a.pre.length && !b.pre.length) return 0
  // A release outranks any prerelease of the same version.
  if (!a.pre.length) return 1
  if (!b.pre.length) return -1
  const length = Math.max(a.pre.length, b.pre.length)
  for (let index = 0; index < length; index++) {
    const left = a.pre[index]
    const right = b.pre[index]
    if (left === undefined) return -1
    if (right === undefined) return 1
    const leftNumeric = /^\d+$/.test(left)
    const rightNumeric = /^\d+$/.test(right)
    if (leftNumeric && rightNumeric) {
      if (+left !== +right) return +left < +right ? -1 : 1
      continue
    }
    // Numeric identifiers always have lower precedence than alphanumeric ones.
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
    if (left !== right) return left < right ? -1 : 1
  }
  return 0
}

/** Just enough for ">=x <y" comparator sets; see loadSemver() above. */
export function minimalSatisfies(version, range) {
  const target = parseVersion(version)
  if (!target) return false
  const comparators = String(range || '').trim().split(/\s+/).filter(Boolean)
  if (!comparators.length) return false
  for (const comparator of comparators) {
    const match = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(comparator)
    if (!match) return false
    const operator = match[1] || '='
    const bound = parseVersion(match[2])
    if (!bound) return false
    const order = compareVersions(target, bound)
    const ok =
      operator === '>=' ? order >= 0 : operator === '<=' ? order <= 0 : operator === '>' ? order > 0 : operator === '<' ? order < 0 : order === 0
    if (!ok) return false
  }
  return true
}

/* ---------------- A01 · D-01 ---------------- */

function completeCtx() {
  const services = {
    credentials: { readRecord: async () => undefined, modifyRecord: async () => undefined },
    webServer: { register: () => () => {}, getOrigin: () => 'http://127.0.0.1:1' },
    workspaceRegistry: { list: () => [] },
    workingDirectory: { get: () => '.' },
    pluginMarket: { setIndexes: () => {}, listIndexes: () => [] },
  }
  return { get: (name) => services[name] || null }
}

async function checkA01() {
  const pkg = JSON.parse(read('package.json'))
  const range = pkg.engines && pkg.engines.dsh
  if (typeof range !== 'string' || !new RegExp(`^${ENGINE_RANGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(range.trim())) {
    return fail(`range shape: ${JSON.stringify(range)} (expected ${ENGINE_RANGE})`)
  }
  if (pkg.peerDependencies && Object.keys(pkg.peerDependencies).length) {
    // With engines.dsh present the host ignores peerDependencies entirely, so a
    // peer range would be decoration that only looks like a guarantee.
    return fail('package.json: peerDependencies must stay empty while engines.dsh exists')
  }
  const { impl, satisfies } = await loadSemver()
  for (const version of ['0.3.0-rc.1', '0.3.0']) {
    if (!satisfies(version, range, { includePrerelease: true })) return fail(`lower bound rejects ${version} (${impl})`)
  }
  for (const version of ['0.4.0-rc.1', '0.4.0', '0.2.2-rc.5']) {
    if (satisfies(version, range, { includePrerelease: true })) return fail(`range leaks ${version} (${impl})`)
  }

  const compat = await import(pathToFileURL(path.join(root, 'lib', 'compat.mjs')).href)
  for (const [version, expected] of [
    ['0.3.0-rc.1', true],
    ['0.3.0', true],
    ['0.3.1', true],
    ['0.3.0-alpha.1', false],
    ['0.2.2-rc.5', false],
    ['0.4.0', false],
  ]) {
    if (compat.hostCompatible(version) !== expected) {
      return fail(`compat.hostCompatible('${version}') should be ${expected}`)
    }
  }
  const probed = compat.probeHost(completeCtx())
  if (probed.missing.length || probed.degraded.length) {
    return fail(`probeHost reports ${JSON.stringify(probed.missing)} on a complete ctx`)
  }
  const hardSurfaces = compat.SURFACES.filter((surface) => !surface.soft).length
  const hostile = compat.probeHost({ get() { throw new Error('boom') } })
  if (hostile.missing.length !== hardSurfaces) {
    return fail(`probeHost does not survive a throwing ctx.get (${hostile.missing.length} of ${hardSurfaces} hard surfaces)`)
  }
  // D-03: the host half is index.js plus lib/*.mjs, so the markers are searched
  // across all of it instead of in one file.
  const host = hostSource(root)
  for (const marker of ['compat: compat()', 'probeHost', 'hostCompatible']) {
    if (!host.includes(marker)) return fail(`host half: ${marker} not wired`)
  }
  const client = read('client.js')
  if (!client.includes('宿主兼容')) return fail('client.js: no host-compatibility row on the status page')
  if (!client.includes("console.info('[github-console] client applied')")) return fail('client.js: missing the applied marker')

  return pass(`range=${range} lower=ok upper=blocked compat=ok probe=ok judge=${impl}`)
}

/* ---------------- A02 · D-02 ---------------- */

/** The four key paths that must have a test of their own (D-02). */
const FLOW_MARKERS = ['manifest', 'oauth', 'push', 'protected']
/** Regression floor from §4.2; deliberately not the exact count (see §6.2/§8.1). */
const MIN_TESTS = 45

/**
 * The file list lives in `package.json scripts.test` and nowhere else: the same
 * list runs in CI, on the command line and here, so a flow test cannot be
 * "renamed out of the suite" without this check going red.
 */
function listedTests() {
  const pkg = JSON.parse(read('package.json'))
  const script = pkg.scripts && typeof pkg.scripts.test === 'string' ? pkg.scripts.test : ''
  return script.split(/\s+/).filter((part) => part.endsWith('.test.mjs'))
}

function testsOnDisk() {
  const found = []
  const walk = (relative) => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const current = `${relative}/${entry.name}`
      if (entry.isDirectory()) walk(current)
      else if (entry.name.endsWith('.test.mjs')) found.push(current)
    }
  }
  walk('test')
  return found.sort()
}

/**
 * Run `node --test` with the TAP reporter pointed at a file. stdout is not
 * captured: a sandboxed host may refuse piped stdio, and the TAP file is the
 * evidence anyway.
 */
function runTests(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dgc-acceptance-'))
  const tapFile = path.join(dir, 'tests.tap')
  const home = path.join(dir, 'home')
  fs.mkdirSync(home, { recursive: true })
  const result = spawnSync(
    process.execPath,
    ['--test-reporter=tap', `--test-reporter-destination=${tapFile}`, '--test', '--experimental-test-isolation=none', ...files],
    // DSH_HOME points at a throw-away directory: appendAudit() writes under it,
    // and the acceptance run must not add lines to the user's audit trail.
    { cwd: root, stdio: 'ignore', timeout: 300000, env: { ...process.env, DSH_HOME: home } },
  )
  const text = fs.existsSync(tapFile) ? fs.readFileSync(tapFile, 'utf8') : ''
  return { status: result.status, error: result.error, text }
}

function parseTap(text) {
  const counts = { tests: 0, pass: 0, fail: 0, skipped: 0 }
  const names = []
  const failing = []
  for (const line of text.split(/\r?\n/)) {
    const subtest = /^#\s*Subtest:\s*(.+)$/.exec(line)
    if (subtest) names.push(subtest[1].trim())
    const result = /^(ok|not ok)\s+\d+\s+-\s+(.*)$/.exec(line)
    if (result) {
      counts.tests += 1
      if (result[1] === 'not ok') {
        counts.fail += 1
        failing.push(result[2].trim())
      } else if (/#\s*(SKIP|TODO)/i.test(result[2])) counts.skipped += 1
      else counts.pass += 1
    }
    // The reporter's own summary wins over the line scan when it is present.
    const summary = /^#\s*(tests|pass|fail|skipped)\s+(\d+)\s*$/.exec(line)
    if (summary) counts[summary[1]] = Number(summary[2])
  }
  return { counts, names, failing }
}

async function checkA02() {
  const listed = listedTests()
  if (!listed.length) return fail('package.json: scripts.test lists no test files')
  const missing = listed.filter((file) => !fs.existsSync(path.join(root, file)))
  if (missing.length) return fail(`scripts.test lists files that do not exist: ${missing.join(', ')}`)
  const unlisted = testsOnDisk().filter((file) => !listed.includes(file))
  if (unlisted.length) return fail(`test files never run (add them to scripts.test): ${unlisted.join(', ')}`)

  const { status, error, text } = runTests(listed)
  if (error) return fail(`could not run node --test: ${error.message}`)
  if (!text.trim()) return fail(`no TAP output (node exited ${status})`)

  const { counts, names, failing } = parseTap(text)
  if (counts.fail) return fail(`fail=${counts.fail}: ${failing.slice(0, 3).join(' | ')}`)
  if (status !== 0) return fail(`node --test exited ${status} without a TAP failure`)
  if (counts.tests < MIN_TESTS) return fail(`tests=${counts.tests} is below the floor ${MIN_TESTS}`)

  const lowered = names.map((name) => name.toLowerCase())
  const absent = FLOW_MARKERS.filter((marker) => !lowered.some((name) => name.includes(marker)))
  if (absent.length) return fail(`no test covers: ${absent.join(', ')}`)
  return pass(
    `tests=${counts.tests} fail=0 skipped=${counts.skipped} flows=${FLOW_MARKERS.length}/${FLOW_MARKERS.length} files=${listed.length}`,
  )
}

/* ---------------- A03 · D-03 ---------------- */

/**
 * The split is accepted when the tool surface is unchanged, index.js is assembly
 * only, the transport seam stayed in lib/http.mjs, no lib module imports the
 * entry back, and the host still finds apply/inject where it reads them.
 */
async function checkA03() {
  const snapshot = await checkSnapshot()
  if (!snapshot.ok) return fail(`tools snapshot: ${snapshot.problems.join('; ')}`)
  const index = read('index.js')
  const lines = index.split(/\r?\n/).length - (index.endsWith('\n') ? 1 : 0)
  if (lines > 300) return fail(`index.js is ${lines} lines (> 300): assembly only`)
  if (/transport\.request\(/.test(index)) return fail('index.js: transport.request( reappeared outside lib/http.mjs')
  const libDir = path.join(root, 'lib')
  const libs = fs.readdirSync(libDir).filter((name) => name.endsWith('.mjs')).sort()
  if (libs.length < 10) return fail(`lib/ holds only ${libs.length} modules`)
  for (const name of libs) {
    const text = read(`lib/${name}`)
    if (/from\s+'\.\.?\/(\.\.\/)*index\.js'/.test(text)) return fail(`lib/${name}: imports index.js (direction is index.js → lib/*)`)
  }
  for (const pattern of [/^export function apply\(/m, /^export const inject = /m]) {
    if (!pattern.test(index)) return fail(`index.js: the host entry (${pattern}) is missing`)
  }
  // The denominator is read from the fixture instead of being written down:
  // `scripts/gates.mjs` asserts against the same `count`, and a hard-coded `41`
  // here had already drifted from it once (docs/decisions/0002 §6.2).
  const fixtureCount = JSON.parse(read('test/fixtures/tools.snapshot.json')).count
  return pass(`tools=${snapshot.count}/${fixtureCount} index.js=${lines} lines lib=${libs.length} modules`)
}

/* ---------------- A04 · D-04 ---------------- */

function fakeGh({ login = 'someone', defaultBranch = 'trunk' } = {}) {
  return {
    async call(pathname) {
      if (/^\/repos\/[^/]+\/[^/]+$/.test(pathname)) return { default_branch: defaultBranch }
      throw new Error(`unscripted request ${pathname}`)
    },
    async readFile() {
      const error = new Error('Not Found')
      error.status = 404
      throw error
    },
    async viewerLogin() {
      return login
    },
  }
}

async function checkA04() {
  const yml = read('cordis.patch.yml')
  if (!/npmUser:\s*''/.test(yml)) return fail("cordis.patch.yml: npmUser is not empty")
  if (!/publishBranch:\s*''/.test(yml)) return fail("cordis.patch.yml: publishBranch is not empty")
  if (!/topic:\s*'dsh-plugin'/.test(yml)) return fail('cordis.patch.yml: the product topic default was changed')
  const { npmPublishState } = await import(pathToFileURL(path.join(root, 'index.js')).href)
  const cfg = { npmWorkflow: 'publish.yml', npmUser: '', publishBranch: '' }
  const state = await npmPublishState(fakeGh({ login: 'someone' }), cfg, { owner: 'me', repo: 'plugin', dir: EMPTY_DIR })
  if (state.urls.tokens !== 'https://www.npmjs.com/settings/someone/tokens') {
    return fail(`token url follows ${JSON.stringify(state.urls.tokens)} instead of the login`)
  }
  const anonymous = await npmPublishState(fakeGh({ login: '' }), cfg, { owner: 'me', repo: 'plugin', dir: EMPTY_DIR })
  if (anonymous.urls.tokens !== 'https://www.npmjs.com/settings/') {
    return fail(`without a login the token url is ${JSON.stringify(anonymous.urls.tokens)}`)
  }
  if (!/\/blob\/trunk\//.test(state.urls.workflow)) {
    return fail(`an empty publishBranch did not resolve to the default branch: ${state.urls.workflow}`)
  }
  const host = hostSource(root)
  if (!/cfg\.npmUser \|\| \(await gh\.viewerLogin\(\)/.test(host)) return fail('host half: npmPublishState ignores the signed-in login')
  return pass(`defaults=ok npmTokenUrl=${state.urls.tokens} branch=trunk`)
}

/* ---------------- A05 · D-05 ---------------- */

async function checkA05() {
  const yml = read('cordis.patch.yml')
  if (!/bypassHosts:\s*false/.test(yml)) return fail('cordis.patch.yml: bypassHosts is not false')
  const host = hostSource(root)
  if (!/bypassHosts:\s*config\.bypassHosts === true/.test(host)) return fail('host half: bypassHosts is not opt-in')
  const routes = host.slice(host.indexOf('function routesFor'), host.indexOf('function rawRequest'))
  const systemAt = routes.indexOf("id: 'direct:system-dns'")
  const publicAt = routes.indexOf("id: 'direct:public-dns'")
  if (systemAt < 0) return fail('routesFor: direct:system-dns is gone')
  if (publicAt >= 0 && systemAt > publicAt) return fail('routesFor: direct:public-dns is listed before direct:system-dns')
  // A detected proxy must stay ahead of the direct routes: behind a proxy-only
  // network the first request of every cold start would otherwise burn the full
  // timeout before falling back.
  const proxyAt = routes.indexOf('id: `proxy:${proxy}`')
  if (proxyAt < 0) return fail('routesFor: the proxy route is gone')
  if (proxyAt > systemAt) return fail('routesFor: a detected proxy is listed after the direct routes')
  // Replaying a non-idempotent request is only allowed for failures that provably
  // happen before the request is sent.
  const gateMatch = /const PRE_SEND_FAILURES =\s*\n?\s*\/([^/\n]+)\//.exec(host)
  if (!gateMatch) return fail('request(): the pre-send replay gate is missing')
  for (const code of ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ECONNREFUSED']) {
    if (!gateMatch[1].includes(code)) return fail(`replay gate lost ${code}`)
  }
  for (const code of ['ECONNRESET', 'EPIPE']) {
    if (gateMatch[1].includes(code)) return fail(`replay gate must not replay ${code}`)
  }
  // The replay gate now lives in `bypassDecision()` (0002 §8.9) instead of an
  // inline if-chain, so the method kind is asserted over the whole module body:
  // `idempotent` must still be an input, and the pre-send pattern must still be
  // what a non-idempotent request is measured against.
  if (!/if \(!idempotent && !PRE_SEND_FAILURES\.test\(codes\)\) return ''/.test(host)) {
    return fail('request(): the replay gate ignores the method kind')
  }
  if (!/bypassDecision\(\{ hostsHit, errorCodes, idempotent/.test(host)) return fail('request(): the bypass decision is not the shared one')
  if (!/network\.bypassReason/.test(host)) return fail('gh_status: network.bypassReason missing')
  if (!/state\.bypassReason = reason/.test(host)) return fail('transport: a proven hijack does not record a reason')

  const { shouldBypass } = await import(pathToFileURL(path.join(root, 'lib', 'pure.mjs')).href)
  const cases = [
    ['hijack + untrusted cert', { hostsHit: '127.0.0.1', errorCodes: ['UNABLE_TO_VERIFY_LEAF_SIGNATURE'] }, true],
    ['hijack + ECONNREFUSED', { hostsHit: '::1', errorCodes: ['ECONNREFUSED'] }, true],
    ['hijack + ECONNRESET', { hostsHit: '0.0.0.0', errorCodes: ['ECONNRESET'] }, true],
    ['no hijack + cert error', { hostsHit: '', errorCodes: ['SELF_SIGNED_CERT_IN_CHAIN'] }, false],
    ['no hijack + ECONNREFUSED', { hostsHit: '', errorCodes: ['ECONNREFUSED'] }, false],
    ['hijack + unrelated error', { hostsHit: '127.0.0.1', errorCodes: ['ETIMEDOUT'] }, false],
    ['hijack + no error', { hostsHit: '127.0.0.1', errorCodes: [] }, false],
  ]
  const wrong = cases.filter(([, input, expected]) => shouldBypass(input) !== expected).map(([name]) => name)
  if (wrong.length) return fail(`shouldBypass wrong for: ${wrong.join(', ')}`)
  const { parseHosts } = await import(pathToFileURL(path.join(root, 'lib', 'hosts.mjs')).href)
  if (parseHosts('127.0.0.1 api.github.com # x', 'api.github.com') !== '127.0.0.1') return fail('parseHosts does not read a mapped host')
  return pass(`bypassDefault=false route=direct:system-dns cases=${cases.length - wrong.length}/${cases.length}`)
}

/* ---------------- A09 · D-09 ---------------- */

async function checkA09() {
  const result = checkRelease()
  if (!result.ok) return fail(result.problems.join('; '))
  for (const file of ['.changeset/config.json', 'CHANGELOG.md']) {
    if (!fs.existsSync(path.join(root, file))) return fail(`${file} is missing`)
  }
  const changelog = read('CHANGELOG.md')
  // Two legitimate shapes: work still in progress (`## Unreleased`) and the
  // heading of the release being cut (`## 0.10.0`). Demanding `Unreleased` would
  // make this check fail on every released tree, which is not a version-discipline
  // defect — the comparison that matters is checkRelease() above, which reads the
  // first *released* heading and compares it with package.json.
  if (!/^##\s+(?:Unreleased|v?\d+\.\d+\.\d+)\s*$/m.test(changelog)) {
    return fail('CHANGELOG.md: neither an "## Unreleased" nor a "## <version>" heading')
  }
  for (let index = 1; index <= 13; index += 1) {
    const id = `D-${String(index).padStart(2, '0')}`
    if (!changelog.includes(id)) return fail(`CHANGELOG.md: ${id} is not listed`)
  }
  return pass(`versions consistent: ${result.version} (package/index/changelog/market)`)
}

/* ---------------- A06 · D-06 ---------------- */

/**
 * Names of the subtests that passed (a skipped one does not count). The TAP
 * reporter lists them flat, one `ok N - <name>` line each, so this is the same
 * evidence a reviewer reads in the raw output.
 */
function passingNames(text) {
  const names = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^ok\s+\d+\s+-\s+(.+)$/.exec(line)
    if (!match) continue
    if (/#\s*(SKIP|TODO)/i.test(match[1])) continue
    names.push(match[1].trim().toLowerCase())
  }
  return names
}

/**
 * D-06 cannot be proven by one file, so it is proven by two halves:
 *
 *   - the partition is a pure function, so 1,200 files are chunked right here and
 *     the batch count plus the "every file exactly once" property are asserted;
 *   - the push chain only exists behind a fake transport, so the TAP output of
 *     test/flows/push.test.mjs is read and the specific cases that assert the
 *     base_tree/parents chain, the executable-bit read-back and the 420-file /
 *     12 MB fixture are required to be present *and passing*.
 *
 * There is no real publish in this runner (no credential, no repository), so
 * `treeMatch` means "the multi-batch case proved the tree chain", exactly as
 * §8.1 allows.
 */
async function checkA06() {
  const files = ['test/chunk.test.mjs', 'test/collect.test.mjs', 'test/flows/push.test.mjs']
  const { status, error, text } = runTests(files)
  if (error) return fail(`could not run node --test: ${error.message}`)
  if (!text.trim()) return fail(`no TAP output (node exited ${status})`)
  const { counts, failing } = parseTap(text)
  if (counts.fail) return fail(`fail=${counts.fail}: ${failing.slice(0, 3).join(' | ')}`)
  if (status !== 0) return fail(`node --test exited ${status} without a TAP failure`)

  const { chunkFiles } = await import(pathToFileURL(path.join(root, 'lib', 'chunk.mjs')).href)
  const many = Array.from({ length: 1200 }, (_, index) => ({
    path: `src/d${String(index % 12).padStart(2, '0')}/f${index}.js`,
    content: Buffer.alloc(64, 'x'),
    mode: '100644',
  }))
  const chunks = chunkFiles(many)
  const paths = chunks.flatMap((chunk) => chunk.files.map((file) => file.path))
  if (chunks.length < 2) return fail(`chunks=${chunks.length} for 1200 files`)
  if (paths.length !== 1200 || new Set(paths).size !== 1200) {
    return fail(`batch conservation broken: ${paths.length} paths, ${new Set(paths).size} unique`)
  }

  const passed = passingNames(text)
  const has = (needle) => passed.some((name) => name.includes(needle))
  const complete = has('collected complete') // the 420-file / 12 MB fixture case
  const treeMatch = has('chains base_tree') // base_tree + parents + one ref update per batch
  const execBit = has('deletes stale files') // 100755 in the tree, verified by read-back
  if (!complete) return fail('the 420-file fixture case did not pass')
  if (!treeMatch) return fail('the multi-batch base_tree/parents case did not pass')
  if (!execBit) return fail('the executable-bit read-back case did not pass')

  const { collectFiles } = await import(pathToFileURL(path.join(root, 'lib', 'collect.mjs')).href)
  const sample = await collectFiles(path.join(root, 'lib'), Number.POSITIVE_INFINITY, {
    maxFiles: Number.POSITIVE_INFINITY,
  })
  if (sample.truncated) return fail('collectFiles truncated the publish path (maxFiles must be Infinity)')
  if (!sample.complete) return fail('collectFiles reported an incomplete collection without a budget')
  if (typeof sample.droppedByBudget === 'undefined' || typeof sample.assets === 'undefined') {
    return fail('collectFiles does not report assets/droppedByBudget')
  }
  // Asset classification must be size-based only: an extension rule silently
  // removed this repository's own icon and screenshots from the tree.
  const whole = await collectFiles(root, Number.POSITIVE_INFINITY, { maxFiles: Number.POSITIVE_INFINITY })
  const repoPaths = new Set(whole.files.map((file) => file.path))
  for (const required of ['assets/icon-512.png', 'assets/screenshots/01-status.png', 'icon.svg']) {
    if (!repoPaths.has(required)) return fail(`${required} is not a repository file any more (assets must be size-based)`)
  }
  if (whole.assets.length) return fail(`this repository suddenly has ${whole.assets.length} release assets: ${whole.assets.map((file) => file.path).join(', ')}`)

  // §4.6.4: the two limits are per batch, and an old profile value still works.
  const yml = read('cordis.patch.yml')
  if (!/maxFilesPerCommit:\s*250/.test(yml)) return fail('cordis.patch.yml: maxFilesPerCommit is not 250')
  if (!/maxPushBytes:\s*6291456/.test(yml)) return fail('cordis.patch.yml: maxPushBytes is not the 6 MiB per-batch default')
  const { normalizeConfig } = await import(pathToFileURL(path.join(root, 'lib', 'context.mjs')).href)
  const defaults = normalizeConfig({})
  if (defaults.maxFilesPerCommit !== 250) return fail(`maxFilesPerCommit default is ${defaults.maxFilesPerCommit}`)
  if (defaults.maxPushBytes !== 6 * 1024 * 1024) return fail(`maxPushBytes default is ${defaults.maxPushBytes}`)
  for (const [value, expected] of [[0, 250], [-5, 250], ['x', 250], [null, 250], [3.7, 3], [20000, 10000]]) {
    const got = normalizeConfig({ maxFilesPerCommit: value }).maxFilesPerCommit
    if (got !== expected) return fail(`maxFilesPerCommit=${JSON.stringify(value)} became ${got}, expected ${expected}`)
  }
  // Backwards compatibility: the old 8 MiB value is still honoured, just read as
  // the per-batch budget it now is.
  if (normalizeConfig({ maxPushBytes: 8388608 }).maxPushBytes !== 8388608) {
    return fail('an old maxPushBytes value is no longer honoured')
  }

  return pass(
    `chunks=${chunks.length}(>=2) complete=${complete} treeMatch=${treeMatch} execBit=${execBit} tests=${counts.tests} fail=0`,
  )
}

/* ---------------- A07 · D-07 ---------------- */

/**
 * The four resolution branches are covered by test/installation.test.mjs; the
 * static assertions make sure the shipped code still contains the branch that
 * answers, the credential shape that survives an upgrade, and the per-id token
 * cache (a single slot is the defect this batch removes).
 */
async function checkA07() {
  const files = ['test/installation.test.mjs']
  const { status, error, text } = runTests(files)
  if (error) return fail(`could not run node --test: ${error.message}`)
  if (!text.trim()) return fail(`no TAP output (node exited ${status})`)
  const { counts, failing } = parseTap(text)
  if (counts.fail) return fail(`fail=${counts.fail}: ${failing.slice(0, 3).join(' | ')}`)
  if (status !== 0) return fail(`node --test exited ${status} without a TAP failure`)

  const passed = passingNames(text)
  const has = (needle) => passed.some((name) => name.includes(needle))
  const branches = [
    ['repository lookup', 'repository-scoped lookup'],
    ['account match', 'account.login'],
    ['hard pin', 'hard pin'],
    ['candidate list', 'candidate'],
    ['token cache', 'cached per installation id'],
  ]
  const missing = branches.filter(([, needle]) => !has(needle)).map(([label]) => label)
  if (missing.length) return fail(`no passing case for: ${missing.join(', ')}`)

  // The resolution rules live in lib/install-resolve.mjs (they sat in
  // lib/install.mjs until the cache/resolve split); lib/install.mjs keeps the
  // per-id token cache, and lib/gh.mjs only wires the factory to the write gate.
  const resolveSource = read('lib/install-resolve.mjs')
  const installSource = read('lib/install.mjs')
  for (const marker of ['AUTH_INSTALLATION_UNMATCHED', '/installation`', 'byOwner', 'pinned']) {
    if (!resolveSource.includes(marker)) return fail(`lib/install-resolve.mjs: ${marker} is missing`)
  }
  if (!/const installationTokens = new Map\(\)/.test(installSource)) {
    return fail('lib/install.mjs: the token cache is not per installation id')
  }
  // Both lookups have to be signed with the App JWT; an installation token is
  // refused there, which is why this is asserted rather than assumed.
  for (const pattern of [/\/app\/installations\?per_page=100', \{ auth: 'app' \}/, /\/installation`, \{\s*auth: 'app'/]) {
    if (!pattern.test(resolveSource)) return fail(`lib/install-resolve.mjs: an App-JWT lookup lost its auth: 'app' (${pattern})`)
  }
  if (!/createInstallations\(\{ call, readRecord, writeRecord \}\)/.test(read('lib/gh.mjs'))) {
    return fail('lib/gh.mjs: createInstallations is not wired to call()/readRecord()/writeRecord()')
  }
  if (!/createGithub/.test(read('index.js'))) {
    return fail('index.js: createGithub is no longer re-exported for the tests')
  }

  const cases = passed.length
  if (cases < 4) return fail(`cases=${cases}, expected at least 4`)
  return pass(
    `cases=${cases}/${branches.length + 1} branches=${branches.length}/${branches.length} cache=map resolvedFor=yes\n` +
      'A07 manual: 双账号真实切换（个人 + 组织各装一次，不改任何设置看 resolvedFor）仍待人工执行；步骤由 B6 写入 docs/SELF-TEST.md 第 6 步',
  )
}

/* ---------------- A08 · D-08 ---------------- */

/**
 * The panel gate, driven for real: a fake request/response pair through the
 * shipped `createPanel().handleHttp()`, with a credential store that already
 * holds a bridge token. No HTTP server, no GitHub, no credential of the user's.
 */
async function panelGate() {
  const { createPanel } = await import(pathToFileURL(path.join(root, 'lib', 'panel.mjs')).href)
  const { normalizeConfig } = await import(pathToFileURL(path.join(root, 'lib', 'context.mjs')).href)
  const token = 'b'.repeat(64)
  const credentials = {
    readRecord: async () => ({ kind: 'grant', payload: { token } }),
    modifyRecord: async (_key, mutation) => mutation({ kind: 'grant', payload: { token } }),
    deleteRecord: async () => {},
  }
  const ctx = { get: (name) => (name === 'credentials' ? credentials : null), effect: (fn) => fn(), on: () => () => {} }
  const app = { ui: { tab: '', privacy: null, nonce: 0 }, bridge: { token: '', attached: false, tokenPromise: null } }
  const gh = { waitForCredentials: async () => credentials, status: async () => ({ ok: true }), readRecord: async () => undefined }
  // `/api/status` also reports the current binding (0007 / F-09b), which index.js
  // always supplies as a real createWorkspace(); this double was written before
  // that field existed and answered only the credential slot.
  const workspace = { read: async () => ({ owner: '', name: '', source: '', boundAt: '', gitRoot: '' }) }
  const panel = createPanel({
    ctx,
    cfg: normalizeConfig({}),
    gh,
    compat: () => ({}),
    jobs: { create() {}, get() {}, list: () => [] },
    app,
    resolveDir: (dir) => dir,
    discover: async () => ({}),
    transport: {},
    workspace,
  })
  await app.bridge.tokenPromise
  return { panel, token }
}

async function panelCall(panel, pathname, token) {
  const { Readable } = await import('node:stream')
  const captured = { status: 0, body: '' }
  const request = Object.assign(Readable.from(['{}']), {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })
  const response = {
    writeHead: (status) => {
      captured.status = status
    },
    end: (text) => {
      captured.body = text || ''
    },
  }
  await panel.handleHttp(request, response, new URL(pathname, 'http://127.0.0.1'))
  return captured
}

/**
 * D-08 is judged on three things that cannot be faked by a comment: the helper
 * compares constant-time, the host half no longer contains the old comparison,
 * and the real route answers 401 to a wrong bearer and 200 to the stored one.
 */
async function checkA08() {
  const secure = await import(pathToFileURL(path.join(root, 'lib', 'secure.mjs')).href)
  if (typeof secure.safeEqual !== 'function') return fail('lib/secure.mjs: safeEqual is missing')
  const cases = [
    ['same', 'a'.repeat(64), 'a'.repeat(64), true],
    ['shorter', 'a'.repeat(32), 'a'.repeat(64), false],
    ['longer', 'a'.repeat(65), 'a'.repeat(64), false],
    ['empty', '', '', false],
  ]
  for (const [label, left, right, expected] of cases) {
    let got
    try {
      got = secure.safeEqual(left, right)
    } catch (error) {
      return fail(`safeEqual threw for ${label}: ${error.message}`)
    }
    if (got !== expected) return fail(`safeEqual(${label}) is ${String(got)}, expected ${String(expected)}`)
  }
  if (!/timingSafeEqual/.test(read('lib/secure.mjs'))) return fail('lib/secure.mjs does not use crypto.timingSafeEqual')
  if (!/createHash\('sha256'\)/.test(read('lib/secure.mjs'))) return fail('lib/secure.mjs does not digest first (lengths would leak)')

  const host = hostSource(root)
  if (host.includes('!== expected')) return fail('a bridge token is still compared with !== (expected safeEqual)')
  if (!/safeEqual\(bearerToken\(request\), expected\)/.test(read('lib/panel.mjs'))) {
    return fail('lib/panel.mjs: the /api/ gate does not call safeEqual()')
  }

  const { panel, token } = await panelGate()
  const api = '/github-console/api/status'
  const wrong = await panelCall(panel, api, 'f'.repeat(64))
  if (wrong.status !== 401) return fail(`a wrong bridge token answered ${wrong.status}, expected 401`)
  const anonymous = await panelCall(panel, api, '')
  if (anonymous.status !== 401) return fail(`a request without a bearer answered ${anonymous.status}, expected 401`)
  const allowed = await panelCall(panel, api, token)
  if (allowed.status !== 200) return fail(`the stored bridge token answered ${allowed.status}: ${allowed.body.slice(0, 120)}`)
  return pass('timingSafeEqual=used panelToken401=yes')
}

/* ---------------- A12 · D-12 ---------------- */

/**
 * Scope, stated instead of implied: this bundle decides *whether to ask* and
 * records *what decided*; turning that `ask` into an approval card and mapping
 * the answer to `APPROVAL_*` happens inside the installed `dsh-tools` pipeline,
 * which a plugin cannot import (it needs a live Tools service and an agent). The
 * plugin-layer evidence is therefore the decision function, the audit field and
 * the zero-request assertion in test/approval.test.mjs — hence `scope=decision`.
 */
async function checkA12() {
  const { status, error, text } = runTests(['test/approval.test.mjs'])
  if (error) return fail(`could not run node --test: ${error.message}`)
  if (!text.trim()) return fail(`no TAP output (node exited ${status})`)
  const { counts, failing } = parseTap(text)
  if (counts.fail) return fail(`fail=${counts.fail}: ${failing.slice(0, 3).join(' | ')}`)
  if (status !== 0) return fail(`node --test exited ${status} without a TAP failure`)

  const passed = passingNames(text)
  const has = (needle) => passed.some((name) => name.includes(needle))
  const cases = [
    ['ask for the destructive set', 'asks the host for a destructive call'],
    ['degraded composition', 'degrades, the tool still needs confirm'],
    ['rejected sends nothing', 'rejected approval never reaches the tool'],
    ['allowed-once merges once', 'allowed-once runs the merge exactly once'],
  ]
  const missing = cases.filter(([, needle]) => !has(needle)).map(([label]) => label)
  if (missing.length) return fail(`no passing case for: ${missing.join(', ')}`)

  const { createApprovalGate } = await import(pathToFileURL(path.join(root, 'lib', 'approval.mjs')).href)
  const seam = createApprovalGate({ get: (name) => (name === 'approval' ? { request: async () => 'allowed-once' } : null) })
  const mergeArgs = { owner: 'me', name: 'plugin', number: 4, confirm: true, confirmName: 'me/plugin' }
  // 0002: the surface is registered under the target spelling, so the live
  // assertions use `tool` + `action`. The legacy names are still judged by the
  // table (test/destructive.test.mjs proves both spellings reach the same row),
  // but nothing ships under them any more.
  if (seam.decide({ name: 'gh_pulls', arguments: { ...mergeArgs, action: 'merge' } }).kind !== 'ask') {
    return fail('gh_pulls#merge was not sent to the approval seam')
  }
  // Reopening is not destructive: asking there would train the user to click yes.
  if (seam.decide({ name: 'gh_issues', arguments: { action: 'update', owner: 'me', name: 'plugin', number: 4, state: 'open' } }).kind !== 'allow') {
    return fail('gh_issues#update asks on a reopen (only state: closed is destructive)')
  }
  const degraded = createApprovalGate({ get: () => null })
  if (degraded.decide({ name: 'gh_pulls', arguments: { ...mergeArgs, action: 'merge' } }).kind !== 'allow') {
    return fail('the gate answers ask without an approval service (the host would deny fail-closed and lock it off)')
  }
  if (degraded.markerFor('gh_pulls', { ...mergeArgs, action: 'merge' }) !== 'unavailable') {
    return fail('the degraded audit marker is not "unavailable"')
  }

  // The judgement table (docs/decisions/0003 §3.4): `asksFor` is generated from
  // it, and every entry must name a tool the bundle really registers. This is the
  // assertion whose absence produced the original bug — a list of names the agent
  // could not call.
  const registry = JSON.parse(read('test/fixtures/tools.snapshot.json')).tools
  const registered = new Set(registry.map((tool) => tool.name))
  const asks = seam.status(registry)
  if (asks.asksForFormat !== '<tool>[#<action>][:<key>=<value>]') {
    return fail(`asksForFormat is ${JSON.stringify(asks.asksForFormat)}, expected the documented grammar`)
  }
  const ghosts = asks.asksFor.filter((entry) => !registered.has(entry.split(/[#:]/)[0]))
  if (ghosts.length) return fail(`asksFor names tools that are not registered: ${ghosts.join(', ')}`)
  if (!asks.asksFor.length) return fail('asksFor is empty: the judgement table produced no entry for the registered surface')
  if (asks.asksFor.includes('gh_batch')) return fail('asksFor still reports a whole tool instead of tool x action x condition')
  // 0003 §3.2: the list is exactly these eighteen entries, in this order. The
  // table is unchanged by the rename; only the spelling it resolves to is. F-11 and
  // F-08 added four rows (label delete, milestone delete, update-branch, revert) —
  // each one a write whose undo is incomplete or absent (§1.10/§1.11). F-07 adds
  // secret-delete (§1.12): GitHub never returns a secret's value, so the delete
  // cannot be undone from inside the tool, and it stays that way once secret-set
  // exists — writing needs no old value, restoring does.
  const expected = [
    'gh_actions#dispatch',
    'gh_actions#rerun',
    'gh_batch:op=close',
    'gh_batch:op=rerun',
    // F-12: closing a discussion takes it off every open list and `reopen` is not
    // exposed; deleting a gist has no restore endpoint at all (0003 §1.13).
    'gh_discussions#close',
    // This batch adds the discussion delete (0003 §1.14): every reply goes with it
    // and GitHub has no restore endpoint.
    'gh_discussions#delete',
    'gh_gists#delete',
    'gh_issues#label-delete',
    'gh_issues#milestone-delete',
    'gh_issues#update:state=closed',
    // ...and the project item removal: the field values die with the item and no
    // endpoint lists them afterwards (0003 §1.14).
    'gh_projects#remove',
    'gh_pulls#merge',
    'gh_pulls#revert',
    'gh_pulls#update-branch',
    'gh_releases#asset',
    'gh_releases#create',
    'gh_repos#delete',
    'gh_repos#secret-delete',
    // F-07b: the overwrite half of secret-set. Creating a name destroys nothing
    // and stays off this list; replacing one destroys a value nobody can read, so
    // it asks — and only the caller's explicit `overwrite: true` brings it here.
    'gh_repos#secret-set:overwrite=true',
    'plugin_publish#publish',
    'plugin_publish#resume',
    'plugin_release#asset',
    'plugin_release#npm_publish',
  ]
  if (JSON.stringify(asks.asksFor) !== JSON.stringify(expected)) {
    return fail(`asksFor is ${JSON.stringify(asks.asksFor)}, expected ${JSON.stringify(expected)}`)
  }

  // A read that shares a name with a destructive row stays exempt, and op=reopen
  // is the undo of op=close.
  if (seam.decide({ name: 'gh_pulls', arguments: { ...mergeArgs, action: 'list' } }).kind !== 'allow') {
    return fail('a read under the same tool name is judged destructive')
  }
  if (seam.decide({ name: 'gh_batch', arguments: { op: 'reopen', targets: [{}], confirm: true } }).kind !== 'allow') {
    return fail('op=reopen is the undo of op=close and must not ask')
  }
  if (seam.decide({ name: 'gh_releases', arguments: { action: 'create', tag: 'v1', confirm: true } }).kind !== 'ask') {
    return fail('gh_releases#create is a net-new A row and must ask')
  }
  // F1: an A row without the confirmation name must not open a card; the tool
  // entry rejects it before any request, and preview never asks.
  if (seam.decide({ name: 'gh_pulls', arguments: { owner: 'me', name: 'plugin', number: 4, confirm: true, action: 'merge' } }).kind !== 'allow') {
    return fail('gh_pulls#merge asks without confirmName')
  }
  if (seam.decide({ name: 'gh_pulls', arguments: { owner: 'me', name: 'plugin', number: 4, confirm: true, confirmName: 'me/plugin', action: 'merge', preview: true } }).kind !== 'allow') {
    return fail('a preview reached the approval seam')
  }

  const index = read('index.js')
  if (!/ctx\.effect\(\(\) => ctx\.on\('tools\/pre-execute'/.test(index)) {
    return fail('index.js: the pre-execute listener is missing or not bound to an effect (a reload would keep it)')
  }
  if (!/approvalMarker\(\)/.test(read('lib/gh.mjs'))) return fail('lib/gh.mjs: the write audit row does not record the approval channel')
  // The three host codes must be named where the destructive descriptions now
  // live — the surface is five modules since gh_repos / gh_pulls moved out, so
  // one read is not enough.
  const surface = ['lib/tools.mjs', 'lib/tools-repo.mjs', 'lib/tools-pulls.mjs', 'lib/tools-git.mjs', 'lib/tools-plugin.mjs'].map((name) => read(name)).join('\n')
  for (const marker of ['APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE']) {
    if (!surface.includes(marker)) return fail(`the tool surface: ${marker} is not named in any tool description`)
  }

  return pass(
    `rejected=no-request allowed-once=1 request scope=decision tests=${counts.tests} audit=approval\n` +
      'A12 manual: 审批策略 ask 时真实触发一次 gh_pulls#merge，截图审批卡片（隐私模式），拒绝后确认工具返回宿主 APPROVAL_REJECTED 且 gh_audit 无写行；步骤由 B6 写入 docs/SELF-TEST.md',
  )
}

/* ---------------- A13 · D-13 ---------------- */

async function checkA13() {
  const { status, error, text } = runTests(['test/idempotency.test.mjs'])
  if (error) return fail(`could not run node --test: ${error.message}`)
  if (!text.trim()) return fail(`no TAP output (node exited ${status})`)
  const { counts, failing } = parseTap(text)
  if (counts.fail) return fail(`fail=${counts.fail}: ${failing.slice(0, 3).join(' | ')}`)
  if (status !== 0) return fail(`node --test exited ${status} without a TAP failure`)

  const passed = passingNames(text)
  const has = (needle) => passed.some((name) => name.includes(needle))
  const cases = [
    ['dedupe', 'same key posts once'],
    ['ttl', 'past its ttl'],
    ['slow bucket', 'slow bucket gives 12 issue writes'],
    ['fast bucket', 'fast bucket lets a 27-write publish batch'],
    ['bucket arithmetic', 'refills at its configured rate'],
    ['classification', 'write kind decides the bucket'],
    ['write-only + mixin', 'write-only, sits at the one exit'],
  ]
  const missing = cases.filter(([, needle]) => !has(needle)).map(([label]) => label)
  if (missing.length) return fail(`no passing case for: ${missing.join(', ')}`)

  // The same claim, asserted here on the shipped module: two calls with one key
  // perform one write, two keys perform two.
  const idempotency = await import(pathToFileURL(path.join(root, 'lib', 'idempotency.mjs')).href)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dgc-a13-'))
  const ledger = idempotency.createIdempotency({ path: path.join(dir, 'idempotency.ndjson') })
  let writes = 0
  const create = async () => ({ number: (writes += 1) })
  await ledger.once({ key: 'acceptance' }, create)
  const deduped = await ledger.once({ key: 'acceptance' }, create)
  if (writes !== 1) return fail(`two calls with one key performed ${writes} writes`)
  if (deduped.deduped !== true) return fail('the second call was not marked deduplicated')
  await ledger.once({ key: 'acceptance-other' }, create)
  if (writes !== 2) return fail('a different key did not perform its own write')

  // Two classes, two rates, one exit: a Git Data write goes to the fast bucket
  // (content-addressed, replayed safely by gitWrite) and every other write to the
  // duplicate-sensitive one.
  const kinds = [
    ['POST', '/repos/me/plugin/git/blobs', 'git'],
    ['POST', '/repos/me/plugin/git/trees', 'git'],
    ['POST', '/repos/me/plugin/git/commits', 'git'],
    ['PATCH', '/repos/me/plugin/git/ref/heads/main', 'git'],
    ['GET', '/repos/me/plugin/git/ref/heads/main', 'read'],
    ['PATCH', '/repos/me/plugin/issues/1', 'write'],
    ['PUT', '/repos/me/plugin/pulls/7/merge', 'write'],
    ['POST', '/repos/me/plugin/contents/a.txt', 'write'],
    ['POST', '/repos/me/plugin/actions/workflows/publish.yml/dispatches', 'write'],
  ]
  const wrong = kinds.filter(([method, pathname, expected]) => idempotency.writeKind(method, pathname) !== expected)
  if (wrong.length) return fail(`writeKind wrong for: ${wrong.map(([method, pathname]) => `${method} ${pathname}`).join(', ')}`)
  const throttles = idempotency.createWriteThrottles()
  if (throttles.writePerSecond !== 1) return fail(`the duplicate-sensitive rate is ${throttles.writePerSecond}/s, expected 1/s`)
  if (throttles.gitPerSecond !== 5) return fail(`the Git Data rate is ${throttles.gitPerSecond}/s, expected 5/s`)
  if (throttles.write.capacity !== 5 || throttles.git.capacity !== 20) {
    return fail(`bursts are ${throttles.write.capacity}/${throttles.git.capacity}, expected 5/20`)
  }
  // The two rates are configurable and clamped; a typo cannot remove the pacing.
  const clamped = idempotency.createWriteThrottles({ writePerSecond: 0, gitPerSecond: 500 })
  if (clamped.writePerSecond !== 1 || clamped.gitPerSecond !== idempotency.MAX_WRITE_PER_SECOND) {
    return fail(`config clamping is wrong: ${clamped.writePerSecond}/${clamped.gitPerSecond}`)
  }
  const { normalizeConfig } = await import(pathToFileURL(path.join(root, 'lib', 'context.mjs')).href)
  const defaults = normalizeConfig({})
  if (defaults.writeThrottlePerSecond !== 1 || defaults.gitWritePerSecond !== 5) {
    return fail(`normalizeConfig defaults are ${defaults.writeThrottlePerSecond}/${defaults.gitWritePerSecond}`)
  }
  for (const [value, expected] of [[0, 5], [-2, 5], ['x', 5], [null, 5], [3.7, 3], [999, 20]]) {
    const got = normalizeConfig({ gitWritePerSecond: value }).gitWritePerSecond
    if (got !== expected) return fail(`gitWritePerSecond=${JSON.stringify(value)} became ${got}, expected ${expected}`)
  }
  for (const [value, expected] of [[0, 1], [-1, 1], ['2', 1], [2.9, 2], [500, 20]]) {
    const got = normalizeConfig({ writeThrottlePerSecond: value }).writeThrottlePerSecond
    if (got !== expected) return fail(`writeThrottlePerSecond=${JSON.stringify(value)} became ${got}, expected ${expected}`)
  }
  const patch = read('cordis.patch.yml')
  if (!/writeThrottlePerSecond:\s*1/.test(patch) || !/gitWritePerSecond:\s*5/.test(patch)) {
    return fail('cordis.patch.yml: the two write rates are not spelled out')
  }

  // The bucket arithmetic: capacity 5 at 1/s is free, the sixth waits a refill.
  let clock = 0
  const slept = []
  const bucket = idempotency.createWriteThrottle({
    capacity: 5,
    perSecond: 1,
    now: () => clock,
    sleep: async (ms) => {
      slept.push(ms)
      clock += ms
    },
  })
  for (let index = 0; index < 5; index += 1) await bucket.take()
  if (slept.length) return fail(`the bucket waited inside its capacity: ${JSON.stringify(slept)}`)
  await bucket.take()
  if (slept.length !== 1 || slept[0] < 900) return fail(`the sixth write waited ${JSON.stringify(slept)}`)

  const http = read('lib/http.mjs')
  if (!/throttles\.take\(methodText, url\)/.test(http) || !/createWriteThrottles\(\{/.test(http)) {
    return fail('lib/http.mjs: the two buckets are not consulted in request()')
  }
  // The configured rates must reach the transport, not just the two modules.
  const { createTransport } = await import(pathToFileURL(path.join(root, 'lib', 'http.mjs')).href)
  const transport = createTransport(normalizeConfig({ writeThrottlePerSecond: 2, gitWritePerSecond: 8 }))
  if (transport.throttle.writePerSecond !== 2 || transport.throttle.gitPerSecond !== 8) {
    return fail(`the transport ignores the configured rates: ${transport.throttle.writePerSecond}/${transport.throttle.gitPerSecond}`)
  }
  // 0002: the five create-class writes are actions of three tools, so the check
  // is "this tool registers this action", read from the fixture the gate compares
  // against — a rename that reached the code but not the schema shows up here.
  const registry = JSON.parse(read('test/fixtures/tools.snapshot.json')).tools
  for (const [tool, action] of [
    ['gh_issues', 'create'],
    ['gh_issues', 'comment'],
    ['gh_pulls', 'create'],
    ['gh_pulls', 'comment'],
    ['gh_actions', 'dispatch'],
  ]) {
    const found = registry.find((item) => item.name === tool)
    if (!found) return fail(`${tool} disappeared`)
    if (!found.parameters.properties.action.enum.includes(action)) return fail(`${tool} lost action=${action}`)
    if (!found.parameters.properties.idempotencyKey) return fail(`${tool} lost its idempotencyKey parameter`)
  }
  return pass(`dedupe=1/2 throttle=git5/per1 tests=${counts.tests}`)
}

/* ---------------- A10 · D-10 ---------------- */

/**
 * Run a helper script with its output written to a file instead of a pipe, for the
 * same reason runTests() does: a sandboxed host may refuse piped stdio, and the
 * file is the evidence a reviewer reads anyway.
 */
function runScript(args, timeout = 120000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dgc-script-'))
  const outFile = path.join(dir, 'out.txt')
  const fd = fs.openSync(outFile, 'w')
  let result
  try {
    result = spawnSync(process.execPath, args, {
      cwd: root,
      stdio: ['ignore', fd, fd],
      timeout,
      // A throw-away DSH_HOME keeps a helper from writing into the user's trail.
      env: { ...process.env, DSH_HOME: path.join(dir, 'home') },
    })
  } finally {
    fs.closeSync(fd)
  }
  const text = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : ''
  return { status: result.status, error: result.error, text }
}

/**
 * D-10 is enforced by `scripts/commit-check.mjs`; this check runs it over the
 * same range CI does and reads the summary line. A machine without git (this one)
 * cannot check history at all: that is reported as SKIP, never as PASS — the real
 * gate is the `commitlint`/`commit-check` step in CI, where git always exists.
 */
async function checkA10() {
  const range = 'origin/main..HEAD'
  const { status, error, text } = runScript([path.join(root, 'scripts', 'commit-check.mjs'), '--range', range])
  if (error) return fail(`could not run scripts/commit-check.mjs: ${error.message}`)
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.some((line) => line.startsWith('SKIP(no-git)'))) return skip('no-git; CI is the real gate')
  let summary = null
  for (const line of lines) {
    const match = /^(\d+) violations in (\d+) commits/.exec(line)
    if (match) summary = { line, violations: Number(match[1]), commits: Number(match[2]) }
  }
  if (!summary) {
    const last = lines.length ? lines[lines.length - 1] : `no output (node exited ${status})`
    return fail(last)
  }
  if (summary.violations !== 0) return fail(summary.line)
  return pass(`${summary.violations} violations in ${summary.commits} commits (range ${range})`)
}

/* ---------------- A11 · D-11 ---------------- */

/** The files an outside user is pointed at; each one is a real artifact. */
const EVIDENCE_FILES = [
  '.github/ISSUE_TEMPLATE/bug.yml',
  '.github/ISSUE_TEMPLATE/feature.yml',
  '.github/ISSUE_TEMPLATE/config.yml',
  'SECURITY.md',
  'docs/SELF-TEST.md',
]

/** §4.11 asks for ten steps an outsider can follow; fewer than that is a stub. */
const MIN_SELF_TEST_STEPS = 10

/**
 * D-11 has one file-level half and one human half. This check owns the first one:
 * the evidence files exist and are not placeholders, and the self-test really has
 * enough numbered steps. The three external users of the plan stay a manual
 * milestone — a runner cannot stand in for them and should not pretend to.
 */
async function checkA11() {
  const missing = EVIDENCE_FILES.filter((file) => !fs.existsSync(path.join(root, file)))
  if (missing.length) return fail(`missing: ${missing.join(', ')}`)
  const empty = EVIDENCE_FILES.filter((file) => !read(file).trim())
  if (empty.length) return fail(`empty: ${empty.join(', ')}`)
  const steps = (read('docs/SELF-TEST.md').match(/^## \d+ /gm) || []).length
  if (steps < MIN_SELF_TEST_STEPS) {
    return fail(`docs/SELF-TEST.md has ${steps} numbered steps, expected >= ${MIN_SELF_TEST_STEPS}`)
  }
  return pass(`files=${EVIDENCE_FILES.length} steps=${steps}`)
}

/* ---------------- A14 · proposal ledger and panel nonce ---------------- */

/**
 * 0004 in one check: the queue only accepts A-level actions, the panel read
 * carries the plaintext nonce while the agent read never does, a wrong nonce is
 * a 401 that leaves the proposal pending, and an approved nonce is spent.
 */
async function checkA14() {
  const { status, error, text } = runTests(['test/proposals.test.mjs'])
  if (error) return fail(`could not run node --test: ${error.message}`)
  if (!text.trim()) return fail(`no TAP output (node exited ${status})`)
  const { counts, failing } = parseTap(text)
  if (counts.fail) return fail(`fail=${counts.fail}: ${failing.slice(0, 3).join(' | ')}`)

  const { createProposals } = await import(pathToFileURL(path.join(root, 'lib', 'proposals.mjs')).href)
  const { createPanel } = await import(pathToFileURL(path.join(root, 'lib', 'panel.mjs')).href)
  const { normalizeConfig } = await import(pathToFileURL(path.join(root, 'lib', 'context.mjs')).href)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dgc-a14-'))
  const token = 'c'.repeat(64)
  const credentials = {
    readRecord: async () => ({ kind: 'grant', payload: { token } }),
    modifyRecord: async (_key, mutation) => mutation({ kind: 'grant', payload: { token } }),
    deleteRecord: async () => {},
  }
  const ctx = { get: (name) => (name === 'credentials' ? credentials : null), effect: (fn) => fn(), on: () => () => {} }
  const app = { ui: { tab: '', privacy: null, nonce: 0 }, bridge: { token: '', attached: false, tokenPromise: null } }
  const gh = {
    waitForCredentials: async () => credentials,
    status: async () => ({ ok: true }),
    readRecord: async () => undefined,
    resolveAuth: async () => ({ kind: 'pat', fingerprint: '****oken' }),
  }
  const proposals = createProposals({
    path: path.join(dir, 'proposals.ndjson'),
    resolveConnection: async () => ({ kind: 'pat', fingerprint: '****oken', account: '' }),
  })
  const panel = createPanel({
    ctx,
    cfg: normalizeConfig({}),
    gh,
    compat: () => ({}),
    jobs: { create() {}, get() {}, list: () => [] },
    app,
    resolveDir: (value) => value,
    discover: async () => ({}),
    transport: {},
    // The panel asks per request now; this composition built its ledger up front.
    proposalsOf: () => proposals,
  })
  await app.bridge.tokenPromise

  const call = async (method, pathname, body) => {
    const { Readable } = await import('node:stream')
    const captured = { status: 0, body: '' }
    const request = Object.assign(Readable.from([JSON.stringify(body || {})]), {
      method,
      headers: { authorization: `Bearer ${token}` },
    })
    const response = { writeHead: (code) => (captured.status = code), end: (value) => (captured.body = value || '') }
    await panel.handleHttp(request, response, new URL(pathname, 'http://127.0.0.1'))
    return { status: captured.status, json: captured.body ? JSON.parse(captured.body) : {} }
  }

  // A read is not proposable: only the A rows of the judgement table are.
  const read = await call('POST', '/github-console/api/proposals', { tool: 'gh_pulls', action: 'list', args: {} })
  if (read.status !== 400 || read.json.code !== 'NOT_PROPOSABLE') return fail(`a read was queued (${read.status} ${read.json.code})`)

  const created = await call('POST', '/github-console/api/proposals', {
    tool: 'gh_pulls',
    action: 'merge',
    args: { owner: 'me', name: 'plugin', number: 7, confirm: true },
  })
  if (created.status !== 200 || !created.json.nonce) return fail(`the create route did not return a nonce (${created.status})`)
  const id = created.json.id

  // 0004 §6.3 step 3: the panel route hands the plaintext back while the proposal
  // is pending — without it a human could never approve what an agent queued.
  // The hash never leaves the ledger either way.
  const listed = await call('GET', '/github-console/api/proposals', {})
  if (listed.status !== 200) return fail(`the panel read answered ${listed.status}`)
  if (listed.json.items[0].nonce !== created.json.nonce) return fail('the panel read did not hand back the live nonce')
  if (listed.json.items[0].nonceHash !== undefined) return fail('the list leaked the nonce hash')
  // 0004 §3.1: the agent-side reader is a different function and must stay blind,
  // otherwise an agent could approve its own proposal.
  const agentSide = await proposals.list()
  if (JSON.stringify(agentSide).includes(created.json.nonce)) return fail('the agent-side list leaked the nonce')

  const wrong = await call('POST', `/github-console/api/proposals/${id}/approve`, { nonce: 'f'.repeat(32) })
  if (wrong.status !== 401 || wrong.json.code !== 'NONCE_MISMATCH') return fail(`a wrong nonce answered ${wrong.status} ${wrong.json.code}`)
  const stillPending = await call('GET', '/github-console/api/proposals', {})
  if (stillPending.json.items[0].state !== 'pending') return fail('a wrong nonce consumed or voided the proposal')

  const right = await call('POST', `/github-console/api/proposals/${id}/approve`, { nonce: created.json.nonce })
  if (right.status !== 200 || right.json.state !== 'approved') return fail(`the right nonce did not approve (${right.status})`)
  // Single use: the plaintext is dropped the moment the proposal leaves pending.
  const afterApprove = await call('GET', '/github-console/api/proposals', {})
  if (afterApprove.json.items[0].nonce !== '') return fail('the panel read still handed back a spent nonce')
  const replay = await call('POST', `/github-console/api/proposals/${id}/approve`, { nonce: created.json.nonce })
  if (replay.status !== 409 || replay.json.code !== 'PROPOSAL_TERMINAL') return fail(`a replayed nonce answered ${replay.status} ${replay.json.code}`)

  return pass(`nonce=panel-only agent=stripped mismatch=401 replay=409 tests=${counts.tests}`)
}

/* ---------------- A15 · G-06 ---------------- */

/**
 * The three assertions 0004 §7.8 asks for, all of them about drift rather than
 * behaviour: the undo table must stay a projection of the judgement table, a lost
 * `undone` line must never look retryable, and a proposal that cannot be undone
 * must say so instead of offering a button the panel would have to grey out.
 */
async function checkA15() {
  const proposals = await import(pathToFileURL(path.join(root, 'lib', 'proposals.mjs')).href)
  const destructive = await import(pathToFileURL(path.join(root, 'lib', 'destructive.mjs')).href)
  const createProposalsFor = (file, runUndo) => proposals.createProposals({ path: file, runUndo })
  if (!Array.isArray(proposals.UNDOABLE) || proposals.UNDOABLE.length !== 2) {
    return fail(`UNDOABLE should hold the two rows 0003 §2 leaves undoable, got ${proposals.UNDOABLE && proposals.UNDOABLE.length}`)
  }
  // §7.2: the projection must not drift. Only an A-level row ever becomes a
  // proposal, so a row here that is not A-level describes a proposal that cannot
  // exist — and a row that IS A-level but missing here silently loses its undo.
  for (const row of proposals.UNDOABLE) {
    const judged = destructive.JUDGEMENT_TABLE.find((entry) => entry.id === row.id)
    if (!judged) return fail(`UNDOABLE row ${row.id} is not in JUDGEMENT_TABLE`)
    if (judged.level !== 'A') return fail(`UNDOABLE row ${row.id} is level ${judged.level}, but only A-level rows become proposals`)
  }
  // F1 (0010 §1): every A row carries preview, confirmPhrase, undo and undoHint,
  // and the ask rows remain a subset of the confirm rows (all A rows need confirm).
  const aRows = destructive.JUDGEMENT_TABLE.filter((row) => row.level === 'A')
  for (const row of aRows) {
    if (!row.preview || !row.confirmPhrase || !row.undo || !row.undoHint) return fail(`A row ${row.id} is missing an F1 capability field`)
    if (!['full', 'partial', 'manual', 'none'].includes(row.undo)) return fail(`A row ${row.id} has unknown undo=${row.undo}`)
  }

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dgc-a15-')), 'proposals.ndjson')
  const spec = { tool: 'gh_issues', action: 'update', args: { owner: 'me', name: 'plugin', number: 7, state: 'closed' }, intent: { reason: '', displayReason: '' } }

  // §7.7: a proposal outside UNDOABLE must report undoable:false, so the panel
  // renders static text instead of a greyed-out button.
  const plain = createProposalsFor(file, async () => ({ merged: true }))
  const merged = await plain.create({ tool: 'gh_pulls', action: 'merge', args: { owner: 'me', name: 'plugin', number: 7 }, intent: { reason: '', displayReason: '' } })
  await plain.approve(merged.id, { nonce: merged.nonce, decidedBy: 'panel' })
  await plain.execute(merged.id, async () => ({ merged: true }))
  const notUndoable = (await plain.list()).items[0]
  if (notUndoable.undoable !== false) return fail('a gh_pulls#merge proposal claims to be undoable')
  if (notUndoable.undoBy !== null) return fail('a non-undoable proposal still reported an undo deadline')

  // §7.6: a torn `undone` line leaves the fold at `authorized` while the remote
  // undo already happened. Nothing may signal "retry me".
  const ledger = createProposalsFor(file, async () => ({ reopened: true }))
  const created = await ledger.create(spec)
  await ledger.approve(created.id, { nonce: created.nonce, decidedBy: 'panel' })
  await ledger.execute(created.id, async () => ({ state: 'closed' }))
  const authorized = await ledger.undo(created.id)
  await ledger.undo(created.id, { nonce: authorized.nonce })
  const kept = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line && !line.includes('"ev":"undone"'))
  fs.writeFileSync(file, `${kept.join('\n')}\n`, 'utf8')

  const reloaded = createProposalsFor(file, async () => ({ reopened: true }))
  const unknown = (await reloaded.list()).items.find((item) => item.id === created.id)
  if (!unknown || unknown.undo.state !== 'authorized' || unknown.undo.unknown !== true) {
    return fail('a lost undone line is not reported as unknown')
  }
  if (unknown.undo.nonceHash !== undefined || unknown.undo.nonce !== undefined) return fail('the unknown undo still exposes a nonce')
  const panel = await reloaded.listForPanel()
  const panelItem = panel.items.find((item) => item.id === created.id)
  if (panelItem.undo.nonce !== '') return fail('the panel was handed a nonce for an undo whose result is unknown')
  let retried = ''
  try {
    await reloaded.undo(created.id, { nonce: authorized.nonce })
  } catch (error) {
    retried = error.code || ''
  }
  if (retried !== 'UNDO_RESULT_UNKNOWN') return fail(`an unknown undo answered ${retried || 'success'} instead of refusing to re-send`)

  return pass(`undoable=${proposals.UNDOABLE.length}/2 A-level capability=${aRows.length}/${aRows.length} unknown=refused notUndoable=false`)
}

/* ---------------- registry ---------------- */

const CHECKS = [
  { id: 'A01', defect: 'D-01', title: 'compatibility gate and startup probe', run: checkA01 },
  { id: 'A02', defect: 'D-02', title: 'fake transport and key-path tests', run: checkA02 },
  { id: 'A03', defect: 'D-03', title: 'module split and tool snapshot', run: checkA03 },
  { id: 'A04', defect: 'D-04', title: 'defaults without the author\'s habits', run: checkA04 },
  { id: 'A05', defect: 'D-05', title: 'system DNS by default', run: checkA05 },
  { id: 'A06', defect: 'D-06', title: 'chunked push, visible drops', run: checkA06 },
  { id: 'A07', defect: 'D-07', title: 'per-repository installation', run: checkA07 },
  { id: 'A08', defect: 'D-08', title: 'constant-time token compare', run: checkA08 },
  { id: 'A09', defect: 'D-09', title: 'version discipline', run: checkA09 },
  { id: 'A10', defect: 'D-10', title: 'commit message rules', run: checkA10 },
  { id: 'A11', defect: 'D-11', title: 'external evidence files', run: checkA11 },
  { id: 'A12', defect: 'D-12', title: 'host approval for destructive tools', run: checkA12 },
  { id: 'A13', defect: 'D-13', title: 'idempotency and write throttle', run: checkA13 },
  { id: 'A14', defect: 'D-15', title: 'proposal ledger and panel nonce', run: checkA14 },
  { id: 'A15', defect: 'G-06', title: 'undo window and undo projection', run: checkA15 },
]

function selection(argv) {
  const at = argv.indexOf('--only')
  if (at < 0) return ''
  const value = String(argv[at + 1] || '').trim().toUpperCase()
  if (!value) return ''
  return value.startsWith('D-') ? `A${value.slice(2).padStart(2, '0')}` : value
}

async function main() {
  const only = selection(process.argv.slice(2))
  const selected = only ? CHECKS.filter((check) => check.id === only) : CHECKS
  if (!selected.length) {
    console.error(`unknown check: ${only} (expected A01..A14 or D-01..D-15)`)
    process.exit(2)
  }
  let failed = 0
  for (const check of selected) {
    let result
    try {
      result = await check.run()
    } catch (error) {
      result = fail(`threw: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (result.state === 'FAIL') failed += 1
    console.log(`${check.id} ${result.state} ${result.detail}`)
  }
  if (failed) {
    console.error(`\n${failed} check(s) failed`)
    process.exit(1)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main()
