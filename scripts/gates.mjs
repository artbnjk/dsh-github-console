/**
 * Invariant gate for this bundle (kept next to the other check scripts).
 *
 * `scripts/check.mjs` owns the structural rules that live in the code (line
 * ceilings, tool snapshot, import direction). This file owns the *review*
 * invariants — the ones a human or an agent must not break while changing the
 * plugin, and which a plain unit test cannot see: the single write gate, the
 * audit trail, the client's defensive apply, the version being copied in step.
 *
 * It reads only; nothing here calls GitHub, writes files or starts a browser.
 *
 *   node scripts/gates.mjs
 */
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const results = []

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail || '' })
}

function read(rel) {
  try {
    return fs.readFileSync(path.join(root, rel), 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return ''
  }
}

function walk(dir, acc = []) {
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, acc)
    else if (/\.(js|mjs)$/.test(entry.name)) acc.push(full)
  }
  return acc
}

const sources = walk(root).map((full) => ({
  rel: path.relative(root, full).split(path.sep).join('/'),
  text: read(path.relative(root, full)),
}))
const allText = sources.map((source) => source.text).join('\n')
const runtimeSources = sources.filter((source) => source.rel === 'index.js' || source.rel.startsWith('lib/'))
const clientText = read('client.js')
const pkg = JSON.parse(read('package.json') || '{}')

// 1. The single write gate and its audit trail must exist by name.
for (const marker of ['READ_ONLY', 'NO_CAPABILITY', 'appendAudit', 'isDeniedFile', 'isProtectedRemotePath']) {
  check(`marker ${marker}`, allText.includes(marker), '')
}

// 2. No new transport call site outside the gate and the transport module.
// lib/oauth.mjs is a registered exception: the OAuth cluster talks to
// github.com/login/oauth/* and github.com/login/device/code directly, which are
// not GitHub API endpoints and therefore never went through gh.call() — the
// readOnly check, the capability matrix and the audit trail do not apply to
// them. This records where those four call sites live; it is not a way around
// the gate.
const transportHits = runtimeSources
  .filter((source) => source.text.includes('transport.request('))
  .map((source) => `${source.rel}:${(source.text.match(/transport\.request\(/g) || []).length}`)
const allowedFiles = new Set(['index.js', 'lib/gh.mjs', 'lib/http.mjs', 'lib/oauth.mjs'])
const offending = transportHits.filter((hit) => !allowedFiles.has(hit.split(':')[0]))
check('transport.request confined', offending.length === 0, offending.join(', ') || transportHits.join(', '))

// 3. The tool surface stays at the number the snapshot fixture records.
//
// Two things this check used to get wrong, both fixed here:
//
//   - **It scanned the whole tree.** The unanchored regex also matched the
//     `name: 'gh_…'` literals in docs/decisions/0003, scripts/acceptance.mjs and
//     test/approval.test.mjs, so the count was "names mentioned anywhere", not
//     "tools registered". A test that names a tool the runtime no longer
//     registers therefore turned this gate red for a reason that has nothing to
//     do with the runtime. What the gate means to protect is the *registered*
//     surface, so it now reads `runtimeSources` (index.js plus lib/*.mjs) —
//     which is exactly where a registration can live, and still catches a tool
//     added to or removed from lib/.
//   - **The expected number was a literal.** `=== 41` and the `/41` denominator
//     in scripts/acceptance.mjs had already drifted apart once. Both now read
//     `count` from test/fixtures/tools.snapshot.json, so the next change of the
//     tool surface is one `--write` away and nothing else has to move.
const fixtureCount = (() => {
  try {
    return Number(JSON.parse(read('test/fixtures/tools.snapshot.json')).count)
  } catch {
    return -1
  }
})()
const tools = new Set()
for (const source of runtimeSources) {
  for (const match of source.text.matchAll(/name: '((?:gh|plugin)_[a-z_]+)'/g)) tools.add(match[1])
}
check(`tool count ${fixtureCount}`, fixtureCount > 0 && tools.size === fixtureCount, `found ${tools.size}`)

// 4. The client half must stay defensive: a throwing apply hides the whole panel.
check('client applied marker', clientText.includes("console.info('[github-console] client applied')"), '')
check('client no useSyncExternalStore', !clientText.includes('useSyncExternalStore'), '')

// 5. One version string, copied everywhere (PLUGIN_VERSION lives in lib/http.mjs).
const pluginVersion = (runtimeSources.map((source) => source.text).join('\n').match(/PLUGIN_VERSION = '([^']+)'/) || [])[1] || ''
check('version consistent', pkg.version === pluginVersion, `pkg=${pkg.version} runtime=${pluginVersion || '(missing)'}`)

// 6. What the published package must contain.
const files = Array.isArray(pkg.files) ? pkg.files : []
for (const entry of ['index.js', 'client.js', 'lib', 'cordis.patch.yml', 'LICENSE']) {
  check(`files[] has ${entry}`, files.includes(entry), files.join(','))
}

// 7. The audit trail keeps its path and its rotation.
check('audit path', allText.includes("'storages', 'dsh-github-console'") || allText.includes('storages/dsh-github-console'), '')
check('audit rotation 2MB', allText.includes('AUDIT_ROTATE_BYTES'), '')

// 8. Protected remote paths and the Git Data retry rule.
check('protected workflows', allText.includes('.github/workflows'), '')
check('gitWrite retry 5xx', allText.includes('gitWrite') && allText.includes('>= 500'), '')

// 9. DSH 0.3 route auth: index.js selects anonymous only for PUBLIC_ROUTES and
// the old connection-fence branch is gone.
const panelSource = read('lib/panel.mjs')
const indexSource = read('index.js')
check(
  'route auth wired',
  panelSource.includes('export const PUBLIC_ROUTES') &&
    indexSource.includes('auth:') &&
    indexSource.includes('PUBLIC_ROUTES') &&
    // Spelled apart so the repo-wide grep for the retired identifier stays clean.
    !panelSource.includes(['request', 'Rejection'].join('')),
  '',
)
check('market index stays public', panelSource.includes('PUBLIC_ROUTES'), '')

// 10. Silent failures are what bit us: no bare swallow around a real side effect.
const bareCatch = sources
  .filter((source) => /persistLocalIndex\([^)]*\)\.catch\(\(\) => \{\}\)/.test(source.text))
  .map((source) => source.rel)
check('no swallowed persistLocalIndex', bareCatch.length === 0, bareCatch.join(', '))

let failed = 0
for (const result of results) {
  if (!result.ok) failed += 1
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.detail ? '  [' + result.detail + ']' : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} gates passed`)
process.exit(failed ? 1 : 0)
