/**
 * Tool-surface snapshot (D-03 safety net).
 *
 * The module split is a pure move, so the one thing that must not drift is the
 * set of tools the bundle registers and the exact `name` / `description` /
 * `parameters` each one carries. This file captures that surface from the
 * *running* module (`apply()` against a stub host) instead of grepping the
 * source, so a tool that is moved, renamed, or whose schema is edited by
 * accident fails the check.
 *
 *   node scripts/tools-snapshot.mjs           # compare against the fixture
 *   node scripts/tools-snapshot.mjs --write   # refresh the fixture (say why)
 *
 * Key order is normalised (deep sort) so a cosmetic reordering of a schema is
 * not a diff; values are compared verbatim.
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
export const SNAPSHOT_PATH = path.join(root, 'test', 'fixtures', 'tools.snapshot.json')

/**
 * Stable JSON: object keys sorted at every level, arrays keep their order.
 *
 * `undefined` is treated exactly like an absent key, because that is what the
 * fixture round-trip does: `--write` serialises with `JSON.stringify`, which
 * drops keys whose value is `undefined`, so a captured tool carrying
 * `description: undefined` would be written without the key and then read back
 * without it. Mapping `undefined` to `null` instead (the previous behaviour)
 * made the live side carry `"description":null` while the fixture carried no
 * key at all — an unfixable DRIFT that `--write` could not repair.
 *
 * Inside an array `undefined` still becomes `null`, matching `JSON.stringify`.
 */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

/**
 * Register every tool the way `apply()` does, with a host that answers just
 * enough for the plugin to come up: no GitHub, no web server, no credentials on
 * disk. `waitForCredentials()` therefore returns at once instead of polling.
 */
export async function captureTools() {
  const mod = await import(pathToFileURL(path.join(root, 'index.js')).href)
  const definitions = []
  const credentials = {
    readRecord: async () => undefined,
    modifyRecord: async () => undefined,
    deleteRecord: async () => undefined,
  }
  const ctx = {
    get(name) {
      if (name === 'credentials') return credentials
      return null
    },
    effect: (fn) => fn(),
    on: () => () => {},
    tools: {
      register: (definition) => {
        definitions.push(definition)
      },
    },
  }
  mod.apply(ctx, {})
  return definitions.map((definition) => ({
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
  }))
}

/** Same value with object keys sorted, so `JSON.stringify` is deterministic. */
export function sortedDeep(value) {
  if (Array.isArray(value)) return value.map(sortedDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortedDeep(value[key])
    return out
  }
  return value
}

export function snapshotDocument(definitions) {
  const tools = definitions.slice().sort((left, right) => String(left.name).localeCompare(String(right.name)))
  return { count: tools.length, tools: tools.map(sortedDeep) }
}

/** Compare the live surface with the fixture. Returns `{ ok, problems, count }`. */
export async function checkSnapshot() {
  const definitions = await captureTools()
  const document = snapshotDocument(definitions)
  if (!fs.existsSync(SNAPSHOT_PATH)) {
    return { ok: false, count: document.count, problems: [`missing snapshot: ${path.relative(root, SNAPSHOT_PATH)}`] }
  }
  const raw = fs.readFileSync(SNAPSHOT_PATH, 'utf8').replace(/^\uFEFF/, '')
  let fixture
  try {
    fixture = JSON.parse(raw)
  } catch (error) {
    return { ok: false, count: document.count, problems: [`snapshot is not JSON: ${error.message}`] }
  }
  const problems = []
  if (fixture.count !== document.count) problems.push(`tool count ${fixture.count} in snapshot, ${document.count} registered`)
  const expected = Array.isArray(fixture.tools) ? fixture.tools.map(canonical) : []
  const live = document.tools.map(canonical)
  if (expected.length !== live.length) problems.push(`snapshot lists ${expected.length} tools, ${live.length} registered`)
  const length = Math.max(expected.length, live.length)
  for (let index = 0; index < length; index++) {
    if (expected[index] === live[index]) continue
    const name = document.tools[index] ? document.tools[index].name : `#${index}`
    problems.push(`tool definition changed: ${name}`)
    if (problems.length >= 8) {
      problems.push('… more differences suppressed')
      break
    }
  }
  return { ok: problems.length === 0, count: document.count, problems }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const write = process.argv.includes('--write')
  if (write) {
    const definitions = await captureTools()
    const document = snapshotDocument(definitions)
    fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true })
    // One tool per line: a diff names the tool that changed, not a byte offset.
    const lines = document.tools.map((entry) => `    ${JSON.stringify(entry)}`)
    const body = `{\n  "count": ${document.count},\n  "tools": [\n${lines.join(',\n')}\n  ]\n}\n`
    fs.writeFileSync(SNAPSHOT_PATH, body, 'utf8')
    console.log(`wrote ${path.relative(root, SNAPSHOT_PATH)}: ${document.count} tools`)
    // Read the file back and compare against the live surface. `JSON.stringify`
    // drops `undefined` keys and rejects `NaN`/`Infinity` to `null`, so a tool
    // definition can in principle be unrepresentable in the fixture; without
    // this the very next `checkSnapshot()` would report DRIFT that no amount of
    // re-running `--write` could ever clear.
    const written = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8').replace(/^\uFEFF/, ''))
    const expected = written.tools.map(canonical)
    const live = document.tools.map(canonical)
    const problems = []
    if (written.count !== document.count) problems.push(`fixture holds ${written.count} tools, ${document.count} were captured`)
    for (let index = 0; index < Math.max(expected.length, live.length); index++) {
      if (expected[index] === live[index]) continue
      const name = document.tools[index] ? document.tools[index].name : `#${index}`
      problems.push(`not round-trippable through JSON: ${name}`)
    }
    if (problems.length) {
      for (const problem of problems) console.error(`- ${problem}`)
      console.error('tools snapshot: WRITE DID NOT ROUND-TRIP (fixture left as written)')
      process.exit(1)
    }
    console.log('tools snapshot: fixture round-trips')
  } else {
    const result = await checkSnapshot()
    for (const problem of result.problems) console.error(`- ${problem}`)
    console.log(result.ok ? `tools snapshot: ${result.count}/${result.count} identical` : 'tools snapshot: DRIFT')
    if (!result.ok) process.exit(1)
  }
}
