/**
 * Deterministic client source concatenation (docs/decisions/0012).
 *
 * The DSH 0.3 client module loader serves one entry bundle per package via
 * exports["./client"]; no third-party build chain or runtime loader is added
 * here. Source fragments live in client-src/ and are concatenated in filename
 * order into client.js, byte for byte. `--check` verifies without writing and is
 * what scripts/check.mjs runs so hand edits to client.js are rejected.
 *
 *   node scripts/build-client.mjs           # rebuild client.js
 *   node scripts/build-client.mjs --check   # fail if client.js drifted
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const root = path.resolve(import.meta.dirname, '..')
const srcDir = path.join(root, 'client-src')
const target = path.join(root, 'client.js')

export function sourceFiles() {
  if (!fs.existsSync(srcDir)) return []
  return fs
    .readdirSync(srcDir)
    .filter((name) => name.endsWith('.js'))
    .sort()
}

export function assembleClient() {
  const files = sourceFiles()
  if (!files.length) throw new Error('client-src/: no source fragments found')
  const parts = files.map((name) => fs.readFileSync(path.join(srcDir, name), 'utf8').replace(/^\uFEFF/, ''))
  return { files, text: parts.join('') }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)
if (isMain) {
  const { files, text } = assembleClient()
  const check = process.argv.includes('--check')
  const hash = crypto.createHash('sha256').update(text, 'utf8').digest('hex')
  const lines = text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length
  if (check) {
    const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '') : ''
    if (current !== text) {
      console.error(`client.js is out of date with client-src (${files.length} files): run node scripts/build-client.mjs`)
      process.exit(1)
    }
    console.log(`client concat: ${files.length} files, ${lines} lines, sha256=${hash.slice(0, 12)} (identical)`)
  } else {
    fs.writeFileSync(target, text, 'utf8')
    console.log(`built client.js from ${files.length} files: ${lines} lines, sha256=${hash.slice(0, 12)}`)
  }
}
