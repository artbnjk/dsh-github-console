/**
 * Verifies that every t('…') key in the client bundle exists in
 * locale/panel-en.json, and that no dictionary entry is unused.
 *
 *   node scripts/check-i18n.mjs
 */
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
const dictionaryPath = path.join(root, 'locale', 'panel-en.json')
const dictionary = JSON.parse(fs.readFileSync(dictionaryPath, 'utf8'))

/** Decode a JS single/double quoted literal's body without eval. */
function decode(body) {
  let out = ''
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = body[i + 1]
    i += 1
    if (next === 'n') out += '\n'
    else if (next === 't') out += '\t'
    else if (next === '\\') out += '\\'
    else if (next === "'") out += "'"
    else if (next === '"') out += '"'
    else out += next
  }
  return out
}

const used = new Set()
const re = /\bt\(\s*(['"])((?:[^\\]|\\.)*?)\1\s*\)/g
for (const match of client.matchAll(re)) used.add(decode(match[2]))

const missing = [...used].filter((key) => !(key in dictionary))
const unused = Object.keys(dictionary).filter((key) => !used.has(key))

console.log(`keys used in client.js: ${used.size}`)
console.log(`dictionary entries: ${Object.keys(dictionary).length}`)
if (missing.length) {
  console.error(`\nMISSING (${missing.length}):`)
  for (const key of missing) console.error(`  ${JSON.stringify(key)}`)
}
if (unused.length) {
  console.error(`\nUNUSED (${unused.length}):`)
  for (const key of unused) console.error(`  ${JSON.stringify(key)}`)
}
if (missing.length || unused.length) process.exit(1)
console.log('\ni18n coverage ok')
