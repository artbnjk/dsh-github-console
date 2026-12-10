/**
 * The panel's local-changes read (F-09b): one directory's status, and one file's
 * two sides.
 *
 * Three modules already answer neighbouring questions and none of them may take
 * this one: lib/git-read.mjs is at 309/310 lines, lib/git-status.mjs answers "is
 * this dirty" and deliberately never reads file *content* (it hashes and stops),
 * and lib/git-diff.mjs is pure by design and may not touch the filesystem. So the
 * assembly lives here — it decides which of the three copies of a file is "old"
 * and which is "new", then hands two buffers to the diff.
 *
 *   group 'staged'     HEAD's blob   → the index's blob
 *   group 'changes'    the index's blob → the worktree file
 *   group 'untracked'  nothing       → the worktree file
 *
 * The three names are the panel's own and are not git's: `git status` calls the
 * middle one "not staged for commit" and the first "changes to be committed".
 * They are fixed here so the route and the UI cannot grow a fourth spelling.
 *
 * Nothing in this file decides whether a request is allowed: it reads local files
 * for whoever already passed the panel's bridge-token check, and it writes nothing.
 */
import fs from 'node:fs'
import path from 'node:path'

import { DIFF_LIMITS, diffSides } from './git-diff.mjs'
import { createReader } from './git-pack.mjs'
import { readHead, readIndex, readRefs, resolveGitDir, statFile } from './git-read.mjs'
import { dirtyReasons, gitRootOf, inspect } from './git-status.mjs'

/** The three groups, in the order the panel renders them. */
export const LOCAL_GROUPS = Object.freeze(['staged', 'changes', 'untracked'])

/**
 * Everything the local view shows above the file lists. `checked: false` carries
 * a `reason` (`no-root` | `no-git` | `bare`) and no groups, because "this
 * directory was never verified" and "verified, nothing to report" are different
 * promises and only one of them may look like the other.
 */
export function localStatus(ctx, explicit) {
  const root = gitRootOf(ctx, explicit)
  if (!root) return { present: false, checked: false, reason: 'no-root', root: '', limits: DIFF_LIMITS }
  const view = inspect(root) // throws WORKSPACE_UNREADABLE, never a partial answer
  if (!view.present) return { present: false, checked: false, reason: 'no-git', root, limits: DIFF_LIMITS }
  return {
    present: true,
    // A bare repository has no worktree, so `inspect()` refuses to claim a check;
    // the panel says the same words rather than showing an empty, clean-looking list.
    checked: view.checked,
    reason: view.checked ? '' : 'bare',
    root,
    bare: view.bare,
    head: view.head,
    ahead: view.ahead,
    behind: view.behind,
    upstream: view.upstream,
    operations: view.operations,
    lock: view.lock,
    stash: view.stash.length,
    // The same five numbers the dirty gate answers with, so the panel can say why
    // a bind would refuse instead of only that something is different.
    reasons: view.checked ? dirtyReasons(view) : [],
    groups: {
      staged: view.staged,
      changes: view.unstaged,
      untracked: view.untracked.map((file) => ({ path: file, status: 'untracked' })),
    },
    skipped: view.skipped,
    limits: DIFF_LIMITS,
  }
}

function emptySide(reader, sha, limit) {
  if (!sha) return { text: '', bytes: 0, present: false }
  const object = reader.readObject(sha)
  // The object is already inflated by now (a tree entry carries no size), so this
  // guard only stops the diff, not the read — stated rather than hidden.
  if (object.data.length > limit) return { text: '', bytes: object.data.length, present: true, tooLarge: true }
  return { text: object.data, bytes: object.data.length, present: true }
}

function worktreeSide(root, relative, limit) {
  const file = path.join(root, relative)
  const stat = statFile(file)
  if (!stat || !stat.isFile()) return { text: '', bytes: 0, present: false }
  if (stat.size > limit) return { text: '', bytes: stat.size, present: true, tooLarge: true }
  try {
    const bytes = fs.readFileSync(file)
    return { text: bytes, bytes: bytes.length, present: true }
  } catch {
    return { text: '', bytes: 0, present: false }
  }
}

/** `HEAD:<path>` → the blob sha, or '' when the path is not in that tree. */
function headBlob(reader, tree, target) {
  const parts = target.split('/')
  let at = tree
  for (const [index, part] of parts.entries()) {
    if (!at) return ''
    let entry = null
    try {
      entry = reader.readTree(at).find((item) => item.name === part) || null
    } catch {
      return ''
    }
    if (!entry) return ''
    if (index === parts.length - 1) return entry.mode === 0o40000 ? '' : entry.sha
    if (entry.mode !== 0o40000) return ''
    at = entry.sha
  }
  return ''
}

/**
 * One file's two sides plus the diff between them. A path that is not in the
 * group asked for answers `{ missing: true }` instead of guessing at another
 * group: the panel just re-read the status, so a mismatch is a race it must see.
 */
export function localDiff(root, relative, group = 'changes') {
  const wanted = LOCAL_GROUPS.includes(group) ? group : 'changes'
  const target = String(relative || '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!target || target.split('/').includes('..')) return { missing: true, reason: 'path', path: target, group: wanted }
  const found = resolveGitDir(root)
  if (!found) return { missing: true, reason: 'no-git', path: target, group: wanted }
  const limit = DIFF_LIMITS.maxBytes
  const index = readIndex(found.gitDir)
  const entry = index.entries.find((item) => item.path === target) || null
  const reader = createReader(found.commonDir)
  try {
    const head = readHead(found.gitDir)
    const refs = readRefs(found.commonDir)
    const commit = head.sha || (head.ref ? refs.get(head.ref) || '' : '')
    const tree = commit ? reader.readCommit(commit).tree : ''
    const fromHead = headBlob(reader, tree, target)
    const inIndex = entry && entry.mode !== 0o160000

    let left
    let right
    if (wanted === 'staged') {
      left = emptySide(reader, fromHead, limit)
      right = emptySide(reader, inIndex ? entry.sha : '', limit)
    } else if (wanted === 'changes') {
      left = emptySide(reader, inIndex ? entry.sha : '', limit)
      right = worktreeSide(root, target, limit)
    } else {
      left = { text: '', bytes: 0, present: false }
      right = worktreeSide(root, target, limit)
    }
    if (wanted === 'staged' && !fromHead && !right.present) return { missing: true, reason: 'path', path: target, group: wanted }
    // Group membership, not just "does the file exist": a tracked path asked for as
    // untracked would otherwise render as "every line added", and an unknown path
    // asked for as "changes" as "every line deleted". A stale click must look stale.
    if (wanted === 'untracked' && inIndex) return { missing: true, reason: 'path', path: target, group: wanted }
    if (wanted === 'changes' && !inIndex) return { missing: true, reason: 'path', path: target, group: wanted }
    // A side that is present but over the byte limit answers "too large" for the
    // whole file: comparing a truncated side would invent differences.
    const oversized = left.tooLarge ? left : right.tooLarge ? right : null
    const diff = oversized
      ? { binary: false, tooLarge: true, reason: 'bytes', limit, bytes: oversized.bytes }
      : diffSides(left.text, right.text, { maxBytes: limit })
    return {
      missing: false,
      path: target,
      group: wanted,
      limits: DIFF_LIMITS,
      sides: { left: left.present ? 'present' : 'absent', right: right.present ? 'present' : 'absent' },
      diff,
    }
  } finally {
    reader.close()
  }
}
