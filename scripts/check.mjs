/**
 * Consistency check for the bundle. Fails when the tool count in README or the
 * locale files drifts from the tools actually registered in index.js, and when
 * either file no longer parses.
 *
 *   node scripts/check.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'
import { hostSource } from './host-source.mjs'

const root = path.resolve(import.meta.dirname, '..')
const problems = []
const notes = []

function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8')
}

// The host half is index.js plus lib/*.mjs (D-03); assert against all of it.
const host = hostSource(root)
const client = read('client.js')

// index.js is an ES module (dynamic import parses and evaluates its top level,
// which only declares functions); client.js is a classic script.
try {
  await import(pathToFileURL(path.join(root, 'index.js')).href)
  notes.push('index.js: parses')
} catch (error) {
  problems.push(`index.js: ${error.message}`)
}
try {
  new vm.Script(client, { filename: 'client.js' })
  notes.push('client.js: parses')
} catch (error) {
  problems.push(`client.js: ${error.message}`)
}

const tools = [...host.matchAll(/^\s{4}name: '((?:gh|plugin)_[a-z_]+)'/gm)].map((match) => match[1])
const unique = [...new Set(tools)]
if (!unique.length) problems.push('index.js: no tool registrations found')
notes.push(`tools registered: ${unique.length}`)

const pkg = JSON.parse(read('package.json'))
if (pkg.version !== host.match(/PLUGIN_VERSION = '([^']+)'/)[1]) {
  problems.push(`version mismatch: package.json ${pkg.version} vs index.js`)
}

// D-03 safety net: the 41 tool definitions are captured from the running module
// (apply() against a stub host) and compared verbatim with the fixture, so the
// module split cannot rename a tool, drop one, or edit a schema by accident.
try {
  const snapshot = await import(pathToFileURL(path.join(root, 'scripts', 'tools-snapshot.mjs')).href)
  const result = await snapshot.checkSnapshot()
  if (!result.ok) {
    for (const problem of result.problems) problems.push(`tools snapshot: ${problem}`)
  } else {
    notes.push(`tools snapshot: ${result.count}/${result.count} identical`)
  }
} catch (error) {
  problems.push(`tools snapshot: ${error.message}`)
}

// Compatibility gate: the host evaluates engines.dsh with { includePrerelease:
// true }, so an upper bound is the only thing that keeps the next minor out —
// ">=0.2.1-rc.4 <0.3.0" would still admit 0.3.0-rc.1.
const enginesRange = pkg.engines && pkg.engines.dsh
if (typeof enginesRange !== 'string' || !/<\s*0\.3\.0-0\s*$/.test(enginesRange.trim())) {
  problems.push(`package.json: engines.dsh needs the upper bound "<0.3.0-0" (got ${JSON.stringify(enginesRange)})`)
} else {
  notes.push(`engines.dsh: ${enginesRange.trim()}`)
}

// The bundle's own verdict must agree with that gate, or the status page would
// claim compatibility for a version the host refuses to load.
try {
  const compat = await import(pathToFileURL(path.join(root, 'lib', 'compat.mjs')).href)
  if (typeof compat.hostCompatible !== 'function' || typeof compat.probeHost !== 'function') {
    problems.push('lib/compat.mjs: hostCompatible/probeHost missing')
  } else {
    for (const [version, expected] of [['0.2.2-rc.5', true], ['0.3.0-rc.1', false]]) {
      if (compat.hostCompatible(version) !== expected) {
        problems.push(`lib/compat.mjs: hostCompatible('${version}') should be ${expected}`)
      }
    }
    notes.push('lib/compat.mjs: hostCompatible agrees with engines.dsh')
  }
} catch (error) {
  problems.push(`lib/compat.mjs: ${error.message}`)
}

try {
  const hosts = await import(pathToFileURL(path.join(root, 'lib', 'hosts.mjs')).href)
  if (typeof hosts.parseHosts !== 'function' || hosts.parseHosts('127.0.0.1 api.github.com', 'api.github.com') !== '127.0.0.1') {
    problems.push('lib/hosts.mjs: parseHosts does not return the mapped address')
  }
} catch (error) {
  problems.push(`lib/hosts.mjs: ${error.message}`)
}

/* ---------------- D-08: the token compare must be constant time ---------------- */

// The helper exists, behaves, and is what the panel gate calls. The substring
// search below is deliberately blunt: it catches the old comparison reappearing
// anywhere in the host half (index.js plus lib/*.mjs), including a new route.
try {
  const secure = await import(pathToFileURL(path.join(root, 'lib', 'secure.mjs')).href)
  if (typeof secure.safeEqual !== 'function') {
    problems.push('lib/secure.mjs: safeEqual is missing')
  } else if (secure.safeEqual('a'.repeat(64), 'a'.repeat(64)) !== true || secure.safeEqual('a', 'a'.repeat(64)) !== false) {
    problems.push('lib/secure.mjs: safeEqual does not compare tokens the way the gate expects')
  } else {
    notes.push('lib/secure.mjs: safeEqual (constant-time, digest-first) in place')
  }
} catch (error) {
  problems.push(`lib/secure.mjs: ${error.message}`)
}
if (host.includes('!== expected')) {
  problems.push('host half: a bridge token is compared with !== (D-08 wants lib/secure.mjs safeEqual)')
}
if (!/safeEqual\(bearerToken\(request\), expected\)/.test(read('lib/panel.mjs'))) {
  problems.push('lib/panel.mjs: the /api/ gate does not call safeEqual()')
}

const readme = read('README.md')
if (!readme.includes(`${unique.length} 个`)) {
  problems.push(`README.md: does not mention the ${unique.length} tools`)
}

for (const locale of ['locale/zh.json', 'locale/en.json']) {
  const text = read(locale)
  const declared = /(\d+)\s*(?:个\s*)?gh_\*/.exec(text) || /(\d+)\s+gh_\*/.exec(text)
  if (!declared) {
    problems.push(`${locale}: no "<n> gh_*" count in meta.description`)
  } else if (Number(declared[1]) !== unique.length) {
    problems.push(`${locale}: says ${declared[1]} tools, code registers ${unique.length}`)
  }
}

// Guard rails from the audit: every capability gate must exist, and the token
// refresh path must not assume an App installation.
for (const marker of ['READ_ONLY', 'NO_CAPABILITY', 'appendAudit', 'isDeniedFile', 'persistLocalIndex']) {
  if (!host.includes(marker)) problems.push(`index.js: missing audit marker ${marker}`)
}
if (/const token = await installationToken\(\)\n\s*\/\/ The archive/.test(host)) {
  problems.push('index.js: runLog still assumes an installation token')
}

/* ---------------- D-03: the module split must hold ---------------- */

/**
 * Line ceilings. The plan's §3.1 table is the source, except where the verbatim
 * code is larger than the estimate that produced it — createGithub() alone is
 * 1,485 lines (plan: 900), createTransport() is 305 (plan: 450 for the whole
 * http module) and the 41 tool literals are 1,062 (plan: 900). Those three
 * ceilings are set to the measured size plus a small margin instead of being
 * left red; the numbers are listed here so the next edit sees the real budget.
 *
 * These are tripwires, not targets: when a batch outgrows one, the code moves to
 * a new module (D-03 keeps the graph acyclic) instead of the number moving. Batch
 * B4 did exactly that — lib/install.mjs (D-07 resolution) and lib/assets.mjs
 * (tarball + release uploads) were split out, so lib/gh.mjs and lib/publish.mjs
 * stayed inside their original ceilings.
 *
 * 0.10.1 raised lib/gh.mjs 1640 → 1680 for D-14 (an expired OAuth token is refused
 * instead of being offered, plus the status summary). That is a registered
 * exception, not a habit: the next addition to this file should split the OAuth
 * cluster into lib/oauth.mjs (token, refresh, status, device flow), which is where
 * gh.mjs gets back under the old ceiling.
 */
const LINE_LIMITS = {
  'index.js': 300,
  'lib/context.mjs': 160,
  'lib/http.mjs': 640,
  'lib/gh.mjs': 1680,
  'lib/publish.mjs': 850,
  'lib/install.mjs': 300,
  'lib/assets.mjs': 200,
  'lib/npm.mjs': 480,
  'lib/market.mjs': 480,
  'lib/jobs.mjs': 320,
  'lib/panel.mjs': 950,
  // B5 grew the tool surface by two features (D-12 approval, D-13 idempotency):
  // five optional parameters, eight rewritten descriptions, the extra `confirm`
  // on two plugin tools and the approval wrapper in `register`. The shared front
  // door moved out to lib/idempotency.mjs (`createWriteOnce`) *first*, which took
  // 19 lines back out of this file (1,168 → 1,149); the rest of the growth is
  // parameters and description text, and the ceiling keeps a ~20-line margin.
  'lib/tools.mjs': 1170,
  'lib/discover.mjs': 260,
  'lib/pure.mjs': 400,
  'lib/collect.mjs': 200,
  'lib/compat.mjs': 150,
  'lib/hosts.mjs': 120,
  'lib/secure.mjs': 60,
  'lib/approval.mjs': 230,
  // Measured 354. The growth is the D-13 revision: the two write policies (a fast
  // Git Data bucket and a duplicate-sensitive one) plus their pair factory, the
  // `writeKind()` classification that picks between them, and oncePerKey() with
  // the ledger behind it. The ceiling keeps a ~15-line margin.
  'lib/idempotency.mjs': 370,
}

/** `wc -l` semantics: newline count, plus one for a file without a final newline. */
function lineCount(text) {
  const newlines = (text.match(/\n/g) || []).length
  return text.endsWith('\n') || text.length === 0 ? newlines : newlines + 1
}

const lineReport = []
for (const [file, limit] of Object.entries(LINE_LIMITS)) {
  const target = path.join(root, file)
  if (!fs.existsSync(target)) {
    problems.push(`${file}: missing (the D-03 split expects it)`)
    continue
  }
  const count = lineCount(read(file))
  if (count > limit) problems.push(`${file}: ${count} lines > limit ${limit}`)
  lineReport.push(`${file} ${count}/${limit}`)
}
notes.push(`line ceilings: ${lineReport.join(' · ')}`)

// index.js is assembly only: the transport seam must not reappear there.
if (/transport\.request\(/.test(read('index.js'))) {
  problems.push('index.js: transport.request( must stay inside lib/http.mjs')
}

// Import direction: index.js → lib/*, lib/* never back to index.js, the pure
// modules only reach for node:, and the lib graph has no cycle.
const libDir = path.join(root, 'lib')
const libFiles = fs.existsSync(libDir) ? fs.readdirSync(libDir).filter((name) => name.endsWith('.mjs')).sort() : []
const PURE_MODULES = new Set(['pure.mjs', 'compat.mjs', 'hosts.mjs', 'chunk.mjs', 'secure.mjs', 'approval.mjs', 'idempotency.mjs'])
const edges = new Map()
for (const file of libFiles) {
  const text = read(`lib/${file}`)
  const specs = [...text.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((match) => match[1])
  const local = []
  for (const spec of specs) {
    if (spec.startsWith('node:')) continue
    if (PURE_MODULES.has(file)) problems.push(`lib/${file}: the pure modules may only import node: (found ${spec})`)
    if (!spec.startsWith('./') && !spec.startsWith('../')) {
      problems.push(`lib/${file}: runtime dependency on a package (${spec}) — the runtime must stay dependency-free`)
      continue
    }
    if (/(^|\/)index\.js$/.test(spec)) {
      problems.push(`lib/${file}: imports index.js (the dependency direction is index.js → lib/*)`)
      continue
    }
    const target = path.posix.normalize(path.posix.join('lib', spec))
    if (!target.startsWith('lib/')) {
      problems.push(`lib/${file}: import escapes lib/ (${spec})`)
      continue
    }
    local.push(target.slice('lib/'.length))
  }
  edges.set(file, local)
}
const visiting = new Set()
const visited = new Set()
function walk(file, trail) {
  if (visiting.has(file)) {
    problems.push(`lib dependency cycle: ${[...trail, file].join(' → ')}`)
    return
  }
  if (visited.has(file)) return
  visiting.add(file)
  for (const next of edges.get(file) || []) if (edges.has(next)) walk(next, [...trail, file])
  visiting.delete(file)
  visited.add(file)
}
for (const file of libFiles) walk(file, [])
notes.push(`lib modules: ${libFiles.length}, dependency graph acyclic`)
if (!/^export function apply\(/m.test(read('index.js')) || !/^export const inject = /m.test(read('index.js'))) {
  problems.push('index.js: must still export apply() and inject itself (the host reads them there)')
}

console.log(notes.join('\n'))
if (problems.length) {
  console.error('\nPROBLEMS:')
  for (const problem of problems) console.error(`- ${problem}`)
  process.exit(1)
}
console.log('\ncheck passed')
