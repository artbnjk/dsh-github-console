/**
 * The local git view (docs/decisions/0007 §4.2–§4.4, F-09a + F-02b).
 *
 * lib/git-read.mjs answers "what is in `.git/`"; this file answers what a caller
 * asks: `inspect(root)` → staged / unstaged / untracked, ahead / behind, the
 * interrupted operation, stash; `checkWorkspace(ctx, explicit)` → §4.2's five
 * criteria behind §4.3's "which root" question, with four answers, never two:
 *
 *   { dirty: false, checked: false, reason: 'no-root' | 'no-git' | 'bare' }  nothing to check
 *   { dirty: false, checked: true }                             really clean
 *   throw WORKSPACE_DIRTY                                       commit or stash first
 *   throw WORKSPACE_UNREADABLE                                  the repo needs a look
 *
 * "I could not read it" must never collapse into "clean" — that is how a rebind
 * silently leaves uncommitted work where the tools will never look. `checked` is
 * what keeps the other collapse apart: "this switch was not verified" must not
 * read like "verified clean".
 */
import path from 'node:path'
import fs from 'node:fs'

import {
  resolveGitDir,
  readHead,
  readRefs,
  readConfig,
  readIndex,
  parseRemoteUrl,
  blobMatches,
  statFile,
  readStashLog,
  FILE_MODES,
} from './git-read.mjs'
import { createReader, fail } from './git-pack.mjs'
import { untrackedFiles, WALK_LIMIT } from './git-untracked.mjs'

export const WORKSPACE_DIRTY = 'WORKSPACE_DIRTY'
export const WORKSPACE_UNREADABLE = 'WORKSPACE_UNREADABLE'

/** The five criteria of §4.2, in its own order — `reasons` carries these numbers. */
export const CRITERIA = {
  1: '工作树有未提交改动',
  2: '有未推送的本地提交（保守近似：sha 不等即视为脏）',
  3: 'detached HEAD',
  4: '有进行中的 rebase / merge / cherry-pick / revert / bisect',
  5: '索引被锁（index.lock 存在）',
}

const OPERATIONS = [
  ['rebase', 'rebase-merge'],
  ['rebase', 'rebase-apply'],
  ['merge', 'MERGE_HEAD'],
  ['cherry-pick', 'CHERRY_PICK_HEAD'],
  // `REVERT_HEAD` is the sequencer's other half: `git revert` leaves the same
  // half-applied worktree behind that `git cherry-pick` does, and without this
  // marker an interrupted revert reads as a clean tree.
  ['revert', 'REVERT_HEAD'],
  ['bisect', 'BISECT_LOG'],
]

// `ahead` / `behind` read the commit graph, which a status check should not walk
// to the root of a large repository. Past this many commits each side the answer
// is `null` — "unknown" — and §4.2 #2 falls back to the sha comparison.
const GRAPH_LIMIT = 2000
// What the filesystem answers when it cannot make a symlink at all: Windows
// without developer mode (`core.symlinks=false`) and the odd network mount.
const NO_SYMLINK = new Set(['EINVAL', 'ENOTSUP', 'EPERM', 'UNKNOWN'])
// The v3 extended-flags word's bit 14: on disk `CE_SKIP_WORKTREE >> 16`. It is
// NOT `entry.flags & 0x4000` — that bit (CE_EXTENDED) only says "there is an
// extended word", and every intent-to-add entry sets it too.
const SKIP_WORKTREE = 0x4000

/* ---------------- the view ---------------- */

/**
 * Everything known about one directory. Throws `WORKSPACE_UNREADABLE` — never a
 * partial view — when `.git/` is there but cannot be parsed.
 */
export function inspect(root) {
  let found
  try {
    found = resolveGitDir(root)
    if (!found) return { present: false, checked: false, reason: 'no-git', root }
    return buildView(root, found)
  } catch (error) {
    throw unreadable(error)
  }
}

function unreadable(error) {
  const wrapped = new Error(`${WORKSPACE_UNREADABLE}：读不懂这个仓库（${error.message}）`)
  wrapped.code = WORKSPACE_UNREADABLE
  wrapped.cause = error
  return wrapped
}

function buildView(root, { gitDir, commonDir }) {
  const head = readHead(gitDir)
  const refs = readRefs(commonDir)
  const config = readConfig(commonDir)
  const index = readIndex(gitDir)
  const branch = head.ref && head.ref.startsWith('refs/heads/') ? head.ref.slice('refs/heads/'.length) : ''
  const sha = head.sha || (head.ref ? refs.get(head.ref) || '' : '')
  const remote = parseRemoteUrl(config.originUrl)
  const reader = createReader(commonDir)

  try {
    const tree = sha ? reader.readCommit(sha).tree : ''
    const headFiles = flattenTree(reader, tree)
    const staged = stageDiff(index.entries, headFiles)
    // A repository configured `core.bare` has no worktree to compare (git
    // refuses every worktree command there). Scanning the directory anyway would
    // call its own `objects/` and `refs/` untracked and report a false dirty.
    const { unstaged, skipped } = config.bare ? { unstaged: [], skipped: [] } : worktreeDiff(root, gitDir, config, index.entries)
    const untracked = config.bare ? [] : untrackedFiles(root, commonDir, index.entries, config)
    const tracking = branch ? refs.get(`refs/remotes/origin/${branch}`) || '' : ''
    const apartness = branch ? apart(reader, sha, tracking) : null
    return {
      present: true,
      // A bare repository has no worktree, so there is nothing to have compared;
      // `checked` must not claim otherwise (see assertClean).
      checked: !config.bare,
      root,
      gitDir,
      bare: config.bare,
      head: { sha, ref: head.ref, branch, detached: !head.ref },
      remote: { url: config.originUrl, origin: Boolean(config.originUrl), ...(remote || { owner: '', name: '' }) },
      staged,
      unstaged,
      untracked,
      skipped,
      upstream: tracking ? { ref: `refs/remotes/origin/${branch}`, sha: tracking } : null,
      ahead: apartness ? apartness.ahead : null,
      behind: apartness ? apartness.behind : null,
      operations: OPERATIONS.filter(([, probe]) => exists(path.join(gitDir, probe))).map(([name, probe]) => ({
        name,
        marker: probe,
      })),
      stash: readStashLog(commonDir),
      lock: exists(path.join(gitDir, 'index.lock')),
    }
  } finally {
    reader.close()
  }
}

function exists(file) {
  try {
    fs.statSync(file)
    return true
  } catch {
    return false
  }
}

/** HEAD's tree as `path → { mode, sha }`, following subtrees. */
function flattenTree(reader, sha, prefix = '', acc = new Map()) {
  if (!sha) return acc
  for (const item of reader.readTree(sha)) {
    const name = prefix ? `${prefix}/${item.name}` : item.name
    if (item.mode === 0o40000) flattenTree(reader, item.sha, name, acc)
    else acc.set(name, { mode: item.mode, sha: item.sha })
    if (acc.size > WALK_LIMIT) throw fail(`HEAD 的树超过 ${WALK_LIMIT} 个条目`)
  }
  return acc
}

/** index vs HEAD → what `git status` calls "changes to be committed". */
function stageDiff(entries, headFiles) {
  const staged = []
  const remaining = new Map(headFiles)
  for (const entry of entries) {
    const before = remaining.get(entry.path)
    if (!before) staged.push({ path: entry.path, status: 'added' })
    else {
      if (before.sha !== entry.sha) staged.push({ path: entry.path, status: 'modified' })
      remaining.delete(entry.path)
    }
  }
  for (const [name] of remaining) staged.push({ path: name, status: 'deleted' })
  return staged.sort(byPath)
}

const byPath = (left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)

/**
 * index vs worktree. The stat cache is trusted the way git trusts it — size and
 * mtime first, content only when they moved — because hashing every file on
 * every `bind()` would be the whole repository per keystroke. The racy window
 * (an entry whose mtime is not safely older than the index's) always hashes;
 * that is git's own rule and what keeps "edited in the same second" detectable.
 */
function worktreeDiff(root, gitDir, config, entries) {
  const unstaged = []
  const skipped = []
  const indexStat = statFile(path.join(gitDir, 'index'))
  const indexMtime = indexStat ? Math.floor(indexStat.mtimeMs / 1000) : 0
  for (const entry of entries) {
    const type = entry.mode & FILE_MODES.TYPE_MASK
    if (type === FILE_MODES.GITLINK) {
      skipped.push({ path: entry.path, reason: 'submodule' })
      continue
    }
    // A sparse checkout keeps this entry out of the worktree on purpose and git
    // does not report it either; calling it "deleted" made the whole repository
    // permanently dirty, so a sparse clone could not be bound at all.
    if (entry.extendedFlags && entry.extendedFlags & SKIP_WORKTREE) {
      skipped.push({ path: entry.path, reason: 'skip-worktree' })
      continue
    }
    const file = path.join(root, entry.path)
    const stat = statFile(file)
    if (!stat) {
      unstaged.push({ path: entry.path, status: 'deleted' })
      continue
    }
    if (type === FILE_MODES.SYMLINK) {
      let target = null
      try {
        target = fs.readlinkSync(file)
      } catch (error) {
        // `core.symlinks=false` is git-for-windows' default: a symlink in the index
        // is a plain file on disk whose *content* is the target path, so readlink
        // fails with EINVAL/EPERM. Reading that failure as "modified" made every
        // repository with a symlink permanently dirty, and `bind()` refused it.
        // Falling through to the byte comparison is what git does there.
        if (!NO_SYMLINK.has(error.code)) {
          unstaged.push({ path: entry.path, status: 'modified' })
          continue
        }
      }
      if (target !== null) {
        if (!blobMatches(Buffer.from(target), entry.sha)) unstaged.push({ path: entry.path, status: 'modified' })
        continue
      }
    }
    if (stat.size !== entry.size) {
      // F3-3: CRLF in the worktree is a different byte length from the LF blob
      // in the index, so a size mismatch still has to reach blobMatches before
      // it is called modified (only line-ending equivalence is forgiven).
      let bytes
      try {
        bytes = fs.readFileSync(file)
      } catch {
        unstaged.push({ path: entry.path, status: 'modified' })
        continue
      }
      if (!blobMatches(bytes, entry.sha)) unstaged.push({ path: entry.path, status: 'modified' })
      continue
    }
    const statSeconds = Math.floor(stat.mtimeMs / 1000)
    const racy = entry.mtime[0] >= indexMtime - 1
    if (!racy && statSeconds === entry.mtime[0]) continue
    let bytes
    try {
      bytes = fs.readFileSync(file)
    } catch {
      unstaged.push({ path: entry.path, status: 'modified' })
      continue
    }
    if (!blobMatches(bytes, entry.sha)) unstaged.push({ path: entry.path, status: 'modified' })
  }
  return { unstaged: unstaged.sort(byPath), skipped }
}

/**
 * `ahead` / `behind` = the two ancestries, counted against each other.
 *
 * §4.2 #2's criterion is the *sha* comparison, not this: whether the local branch
 * is an ancestor of the remote-tracking one needs the commit graph, and the
 * answer has to degrade safely. So this returns `null` whenever it cannot walk
 * (shallow clone, missing object, more than `GRAPH_LIMIT` commits), and #2 then
 * treats "shas differ" as dirty — the conservative approximation §4.4 mandates.
 */
function ancestry(reader, from) {
  const seen = new Set()
  const queue = [from]
  while (queue.length) {
    const sha = queue.pop()
    if (!sha || seen.has(sha)) continue
    seen.add(sha)
    if (seen.size > GRAPH_LIMIT) return null
    for (const parent of reader.readCommit(sha).parents) queue.push(parent)
  }
  return seen
}

function apart(reader, local, tracking) {
  if (!local || !tracking) return null
  if (local === tracking) return { ahead: 0, behind: 0 }
  try {
    const here = ancestry(reader, local)
    const there = ancestry(reader, tracking)
    if (!here || !there) return null
    let ahead = 0
    for (const sha of here) if (!there.has(sha)) ahead += 1
    let behind = 0
    for (const sha of there) if (!here.has(sha)) behind += 1
    return { ahead, behind }
  } catch {
    return null
  }
}

/* ---------------- the five criteria ---------------- */

/** #1–#5 as an array of hit numbers, in §4.2's order. */
export function dirtyReasons(view) {
  const reasons = []
  if (view.staged.length || view.unstaged.length || view.untracked.length) reasons.push(1)
  // A missing origin is `NO_REMOTE`, not dirty (§4.2's exclusion table). With an
  // origin present, "no remote-tracking ref for this branch" means this branch was
  // never pushed, which is the same user action as "ahead".
  //
  // §4.4 mandates the conservative approximation "shas differ ⇒ dirty", because
  // deciding ancestry was called impossible without running git. It is not
  // impossible any more — lib/git-pack.mjs reads the commit graph out of the
  // packfiles — so the approximation is applied only where the walk actually
  // fails. That keeps both halves of §4.2: an unpushed commit is dirty, and a
  // branch that is merely *behind* is not (the exclusion table's last row).
  if (view.head.branch && view.head.sha && view.remote.origin) {
    const pushed = view.upstream && view.upstream.sha === view.head.sha
    if (!view.upstream) reasons.push(2)
    else if (!pushed && (view.ahead === null || view.ahead > 0)) reasons.push(2)
  }
  if (view.head.detached) reasons.push(3)
  if (view.operations.length) reasons.push(4)
  if (view.lock) reasons.push(5)
  return reasons
}

/**
 * Which directory the gate checks (0007 §4.3): what the caller passed, else the
 * host's default working directory, else nothing. Both host lookups sit inside
 * one `try` because `workingDirectory` is a *soft* surface (lib/compat.mjs:30)
 * and `ctx.get` may throw on a host that does not know it (lib/compat.mjs:36-38):
 * a missing service must never be the reason a bind fails.
 *
 * A blank `explicit` is "not given": `'   '` used to travel on as a root, and the
 * read then answered `no-git` — the right answer for a directory that does not
 * exist, not for one the caller never named.
 *
 * A **relative** `explicit` is resolved against the *process* cwd by the fs calls
 * downstream (`path.join`), not against the host's default directory, and the
 * `root` reported back is the relative string. Callers are expected to pass an
 * absolute path; a relative one is accepted rather than refused so no existing
 * caller breaks, and the host's `defaultDirectory` is taken verbatim (it is the
 * host's own answer, not a field a user typed into).
 */
export function gitRootOf(ctx, explicit) {
  const given = typeof explicit === 'string' ? explicit.trim() : ''
  if (given) return given
  try {
    const service = ctx && typeof ctx.get === 'function' ? ctx.get('workingDirectory') : null
    const fallback = service ? service.defaultDirectory : ''
    return typeof fallback === 'string' ? fallback : ''
  } catch {
    return ''
  }
}

/**
 * The gate `bind()` calls: `gitRootOf` first, then the four answers above. The
 * resolved `root` travels back so a caller can say *which* directory was read.
 */
export function checkWorkspace(ctx, explicit) {
  const root = gitRootOf(ctx, explicit)
  return root ? { ...assertClean(root), root } : { dirty: false, checked: false, reason: 'no-root', root }
}

/**
 * The five criteria, four answers: `no-git` | `bare` / clean / two throws. `inspect()`
 * distinguishes the throws — dirty is the user's to fix, unreadable is the repo's.
 */
export function assertClean(root) {
  const view = inspect(root)
  if (!view.present) return { dirty: false, checked: false, reason: 'no-git', reasons: [] }
  // `git init --bare` has no worktree: the criteria cannot be evaluated, and
  // saying "checked and clean" would be a claim about a tree that does not exist.
  if (view.bare) return { dirty: false, checked: false, reason: 'bare', reasons: [] }
  const reasons = dirtyReasons(view)
  if (!reasons.length) return { dirty: false, checked: true, reasons: [] }
  const named = reasons.map((number) => `#${number} ${CRITERIA[number]}`).join('；')
  // The message says what is true and what to do. "Switching would lose your
  // changes" was neither: this bundle has no checkout / reset / switch and no
  // `child_process` at all, and `bind()` writes one credential slot — nothing here
  // touches the worktree. What does change is where the tools point next, and the
  // changes are not saved anywhere for them.
  const error = new Error(
    `${WORKSPACE_DIRTY}：这个工作区有未提交改动（${named}）；绑定后插件的工具会作用于另一个仓库，这些改动不会自动保存。先提交（git commit）或暂存（git stash）再绑定。`,
  )
  error.code = WORKSPACE_DIRTY
  error.dirty = true
  error.reasons = reasons
  error.detail = {
    staged: view.staged.map((entry) => `${entry.status} ${entry.path}`),
    unstaged: view.unstaged.map((entry) => `${entry.status} ${entry.path}`),
    untracked: view.untracked,
    detached: view.head.detached,
    operations: view.operations.map((entry) => entry.name),
    lock: view.lock,
  }
  throw error
}
