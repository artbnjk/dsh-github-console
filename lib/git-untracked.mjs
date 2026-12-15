/**
 * "What in this worktree is untracked?" (docs/decisions/0007 §4.2 #1) — the walk
 * and the `.gitignore` rules it obeys. Split out of lib/git-status.mjs, which had
 * five lines left and three defects to fix; the split is a move, not a decision:
 * what `untrackedFiles()` returns and what counts as ignored are unchanged.
 *
 * Boundaries, stated rather than assumed: a directory that has its own `.git` is
 * a separate repository and is not descended into; patterns support `*`, `?`,
 * `**`, `!` and a trailing `/`, but not character classes; a negation inside an
 * ignored directory does not re-include it (git prunes those too).
 */
import fs from 'node:fs'
import path from 'node:path'

import { globToRegExp } from './git-read.mjs'
import { fail } from './git-pack.mjs'

// A pathological worktree must fail loudly rather than report a bounded subset
// as "clean": the walk is capped, and hitting the cap is an error. Exported
// because lib/git-status.mjs caps its HEAD-tree walk at the same number.
export const WALK_LIMIT = 50000

/**
 * Files the index does not list, honouring `.gitignore` and `.git/info/exclude`.
 */
export function untrackedFiles(root, commonDir, entries, config) {
  const known = new Set(entries.map((entry) => key(entry.path, config.ignoreCase)))
  // F3-3: a gitlink (submodule) is its own repository in the worktree; files
  // inside it belong to the submodule, not to this superproject. Descending
  // into it reported every inner file as untracked (a permanent false dirty).
  const gitlinks = new Set(
    entries.filter((entry) => (entry.mode & 0o170000) === 0o160000).map((entry) => key(entry.path, config.ignoreCase)),
  )
  const found = []
  let visited = 0
  const rules = readIgnore(path.join(commonDir, 'info', 'exclude'), '', [])
  const walk = (dir, base, inherited) => {
    let listing = []
    try {
      listing = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const local = readIgnore(path.join(dir, '.gitignore'), base, inherited)
    for (const item of listing) {
      visited += 1
      if (visited > WALK_LIMIT) throw fail(`工作树超过 ${WALK_LIMIT} 个条目，无法证明没有未跟踪文件`)
      if (item.name === '.git') continue
      const rel = base ? `${base}/${item.name}` : item.name
      if (item.isDirectory()) {
        if (ignored(local, rel, true)) continue
        if (gitlinks.has(key(rel, config.ignoreCase))) continue
        if (hasGit(path.join(dir, item.name))) continue
        walk(path.join(dir, item.name), rel, local)
      } else if (item.isFile() || item.isSymbolicLink()) {
        if (known.has(key(rel, config.ignoreCase))) continue
        if (ignored(local, rel, false)) continue
        found.push(rel)
      }
    }
  }
  walk(root, '', rules)
  return found.sort()
}

function hasGit(dir) {
  try {
    fs.statSync(path.join(dir, '.git'))
    return true
  } catch {
    return false
  }
}

function key(relative, ignoreCase) {
  return ignoreCase ? relative.toLowerCase() : relative
}

function readIgnore(file, base, inherited) {
  let text = null
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return inherited
  }
  const rules = inherited.slice()
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (!line.trim() || line.startsWith('#')) continue
    const negate = line.startsWith('!')
    let pattern = negate ? line.slice(1) : line
    const dirOnly = pattern.endsWith('/')
    if (dirOnly) pattern = pattern.slice(0, -1)
    const anchored = pattern.startsWith('/')
    if (anchored) pattern = pattern.slice(1)
    rules.push({
      matcher: globToRegExp(pattern),
      negate,
      dirOnly,
      base,
      // git: a pattern with no slash matches at any depth, one with a slash is
      // anchored to the directory holding the .gitignore.
      deep: !anchored && !pattern.includes('/'),
    })
  }
  return rules
}

function ignored(rules, relative, isDir) {
  let verdict = false
  for (const rule of rules) {
    if (rule.base && !relative.startsWith(`${rule.base}/`)) continue
    if (rule.dirOnly && !isDir) continue
    const local = rule.base ? relative.slice(rule.base.length + 1) : relative
    const hit = rule.deep ? rule.matcher.test(local.slice(local.lastIndexOf('/') + 1)) : rule.matcher.test(local)
    if (hit) verdict = !rule.negate
  }
  return verdict
}
