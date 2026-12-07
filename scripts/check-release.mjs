/**
 * One version, several copies. Publishing drifted them apart three times in the
 * audit window, so this script is the machine check that they agree.
 *
 *   node scripts/check-release.mjs
 *
 * Checked:
 *   - package.json                 version
 *   - index.js + lib/*.mjs         PLUGIN_VERSION
 *   - CHANGELOG.md                 the first released heading (skipping Unreleased)
 *   - market/index.json            versions[0].version of this package, when present
 *
 * Deliberately NOT checked: locale/zh.json and locale/en.json. Both carry only
 * `meta.title` and `meta.description` — no version field exists there (verified by
 * reading them), and asserting a field that does not exist is not a check.
 *
 * The changelog lives at the top of the file, so "the first version heading" is
 * the most recent release; `## Unreleased` is skipped on purpose.
 *
 * A failure prints every mismatch and exits 1, so it can gate a release without
 * a human reading the log.
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { hostSource } from './host-source.mjs'

const CLOSINGS = new Set(['unreleased', '未发布'])

function read(root, relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8').replace(/^\uFEFF/, '')
}

/** First released version heading in a changelog: "## [1.2.3]" → "1.2.3". */
export function changelogVersion(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (!heading) continue
    const label = heading[1].replace(/^\[|\]$/g, '').trim()
    if (!label || CLOSINGS.has(label.toLowerCase())) continue
    return label.replace(/^v/i, '').trim()
  }
  return ''
}

export function checkRelease({ root = path.resolve(import.meta.dirname, '..') } = {}) {
  const problems = []
  const notes = []

  const pkg = JSON.parse(read(root, 'package.json'))
  const version = String(pkg.version || '').trim()
  if (!version) problems.push('package.json: missing version')

  // index.js or the lib module that now owns the constant (D-03): the check is
  // "the host half declares exactly one version", not "it lives in one file".
  const host = hostSource(root)
  const constant = (/PLUGIN_VERSION\s*=\s*'([^']+)'/.exec(host) || [])[1] || ''
  if (!constant) problems.push('host half: PLUGIN_VERSION not found')
  else if (constant !== version) problems.push(`host half: PLUGIN_VERSION ${constant} != package.json ${version}`)

  const changelog = changelogVersion(read(root, 'CHANGELOG.md'))
  if (!changelog) problems.push('CHANGELOG.md: no released version heading found')
  else if (changelog !== version) problems.push(`CHANGELOG.md: top release ${changelog} != package.json ${version}`)

  const marketPath = path.join(root, 'market', 'index.json')
  if (fs.existsSync(marketPath)) {
    let index = null
    try {
      index = JSON.parse(fs.readFileSync(marketPath, 'utf8').replace(/^\uFEFF/, ''))
    } catch (error) {
      problems.push(`market/index.json: ${error.message}`)
    }
    const plugins = index && Array.isArray(index.plugins) ? index.plugins : []
    const self = plugins.find((item) => item && item.name === pkg.name) || plugins[0]
    const published = self && Array.isArray(self.versions) && self.versions[0] ? self.versions[0].version : ''
    if (!published) notes.push('market/index.json: no versions[0].version recorded — skipped')
    else if (published !== version) problems.push(`market/index.json: ${published} != package.json ${version}`)
    else notes.push(`market/index.json: ${published}`)
  } else {
    notes.push('market/index.json: absent — skipped')
  }

  // Stated explicitly so a reader does not assume the locale files were checked.
  notes.push('locale/zh.json, locale/en.json: meta only (no version field) — not checked')

  return { ok: problems.length === 0, version, problems, notes }
}

function main() {
  const result = checkRelease()
  for (const note of result.notes) console.log(note)
  if (!result.ok) {
    console.error('\nPROBLEMS:')
    for (const problem of result.problems) console.error(`- ${problem}`)
    process.exit(1)
  }
  console.log(`\nversions consistent: ${result.version} (package/index/changelog/market)`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main()
