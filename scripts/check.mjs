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

const root = path.resolve(import.meta.dirname, '..')
const problems = []
const notes = []

function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8')
}

const host = read('index.js')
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

console.log(notes.join('\n'))
if (problems.length) {
  console.error('\nPROBLEMS:')
  for (const problem of problems) console.error(`- ${problem}`)
  process.exit(1)
}
console.log('\ncheck passed')
