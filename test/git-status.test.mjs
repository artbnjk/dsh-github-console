/**
 * F-09a's view (docs/decisions/0007 §4.2). The gate that *uses* it lives in
 * test/workspace.test.mjs, next to the binding it guards.
 *
 * Every test builds its own `.git/` in a temp directory (test/support/git-fixture)
 * because the one thing that must not happen is a test that passes *because* the
 * checkout it ran in happened to be clean.
 *
 * The assertions are on `reasons`, not on `dirty`: §4.2 requires the answer to say
 * which of #1–#5 was hit, since "commit" and "stash" are different instructions
 * for the user, and "detached HEAD" is neither.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { inspect, assertClean, dirtyReasons, checkWorkspace, gitRootOf, WORKSPACE_DIRTY, WORKSPACE_UNREADABLE } from '../lib/git-status.mjs'
import { readIndex } from '../lib/git-read.mjs'
import { createRepo, writeLoose, buildIndex } from './support/git-fixture.mjs'

const ORIGIN = '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:owner/name.git\n'

/**
 * A committed repository with an origin whose remote-tracking ref matches, so the
 * baseline answer is "clean" and each test introduces exactly one criterion.
 */
function repoWithOrigin({ pushed = true } = {}) {
  const repo = createRepo({ config: ORIGIN })
  repo.commit({ 'README.md': 'hello\n', 'lib/a.js': 'export const a = 1\n' }, 'first')
  if (pushed) repo.ref('refs/remotes/origin/main', repo.tip())
  return repo
}

function reasonsOf(root) {
  const view = inspect(root)
  return view.present ? dirtyReasons(view) : ['no-git']
}

/* ---------------- the three answers ---------------- */

test('a directory with no .git is "not checked", and is not an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plain-'))
  try {
    assert.deepEqual(assertClean(dir), { dirty: false, checked: false, reason: 'no-git', reasons: [] })
    assert.equal(inspect(dir).present, false)
    // An empty root is the common case: `bind()` without a gitRoot must not walk
    // the current directory by accident.
    assert.equal(assertClean('').reason, 'no-git')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a committed, unmodified repository is the only thing that reads clean', () => {
  const repo = repoWithOrigin()
  try {
    assert.deepEqual(assertClean(repo.root), { dirty: false, checked: true, reasons: [] })
    const view = inspect(repo.root)
    assert.deepEqual(view.staged, [])
    assert.deepEqual(view.unstaged, [])
    assert.deepEqual(view.untracked, [])
    assert.equal(view.head.branch, 'main')
  } finally {
    repo.cleanup()
  }
})

test('a repository whose .git cannot be parsed is unreadable, never clean and never dirty', () => {
  const repo = repoWithOrigin()
  try {
    fs.writeFileSync(path.join(repo.gitDir, 'HEAD'), 'garbage that is neither a ref nor a sha\n')
    assert.throws(
      () => assertClean(repo.root),
      (error) => {
        assert.equal(error.code, WORKSPACE_UNREADABLE)
        assert.notEqual(error.code, WORKSPACE_DIRTY)
        // "I do not know" must not be reported as an empty reason list, which a
        // caller would read as clean.
        assert.equal(error.reasons, undefined)
        return true
      },
    )
  } finally {
    repo.cleanup()
  }
})

test('a broken index is unreadable too, not "no staged files"', () => {
  const repo = repoWithOrigin()
  try {
    fs.writeFileSync(path.join(repo.gitDir, 'index'), 'DIRC\u0002\u0000\u0000\u0001')
    assert.throws(() => assertClean(repo.root), (error) => error.code === WORKSPACE_UNREADABLE)
  } finally {
    repo.cleanup()
  }
})

/**
 * `core.bare = true` in a repository that *has* a `.git/` (a config flipped by
 * hand, or a bare repo moved under a dot-git layout) used to come back
 * `checked: true, dirty: false`: the two worktree walks were skipped because
 * there is no worktree to walk, and "skipped" then read as "verified clean".
 * `checked` exists to keep those apart, so bare is "not checked" with a reason.
 */
test('a repository with core.bare = true is "not checked", not "clean"', () => {
  const repo = createRepo({ config: '[core]\n\trepositoryformatversion = 0\n\tbare = true\n' })
  try {
    repo.commit({ 'README.md': 'hello\n' }, 'first')
    const view = inspect(repo.root)
    assert.equal(view.bare, true)
    assert.equal(view.checked, false)
    assert.deepEqual(assertClean(repo.root), { dirty: false, checked: false, reason: 'bare', reasons: [] })
  } finally {
    repo.cleanup()
  }
})

test('a `git init --bare` layout has no .git at all, so it is "not checked" as no-git', () => {
  // The other bare shape — HEAD/config/objects at the top of the directory. There
  // is no `.git/` to parse, so it is refused earlier as `no-git`; what must not
  // happen either way is `checked: true`.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bare-'))
  try {
    fs.mkdirSync(path.join(dir, 'objects'))
    fs.mkdirSync(path.join(dir, 'refs'))
    fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n')
    fs.writeFileSync(path.join(dir, 'config'), '[core]\n\tbare = true\n')
    assert.deepEqual(assertClean(dir), { dirty: false, checked: false, reason: 'no-git', reasons: [] })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

/* ---------------- #1: the worktree ---------------- */

test('#1 an edit the stat cache cannot see (same size) is still found', () => {
  const repo = repoWithOrigin()
  try {
    repo.write('README.md', 'HELLO\n')
    const view = inspect(repo.root)
    assert.deepEqual(dirtyReasons(view), [1])
    assert.deepEqual(view.unstaged, [{ path: 'README.md', status: 'modified' }])
    assert.deepEqual(view.staged, [])
  } finally {
    repo.cleanup()
  }
})

test('#1 an edit that also restores the mtime is found, because a racy entry is hashed', () => {
  const repo = repoWithOrigin()
  try {
    const file = path.join(repo.root, 'lib/a.js')
    const before = fs.statSync(file)
    fs.writeFileSync(file, 'export const a = 2\n')
    fs.utimesSync(file, before.atime, before.mtime)
    assert.deepEqual(reasonsOf(repo.root), [1])
  } finally {
    repo.cleanup()
  }
})

test('#1 an untracked file counts, and its path is named', () => {
  const repo = repoWithOrigin()
  try {
    repo.write('notes.txt', 'scratch\n')
    repo.write('lib/extra/deep.js', 'x\n')
    const view = inspect(repo.root)
    assert.deepEqual(view.untracked, ['lib/extra/deep.js', 'notes.txt'])
    assert.deepEqual(dirtyReasons(view), [1])
  } finally {
    repo.cleanup()
  }
})

test('#1 a staged addition is reported as staged, not as untracked', () => {
  const repo = repoWithOrigin()
  try {
    repo.write('new.txt', 'staged\n')
    repo.stage(['README.md', 'lib/a.js', 'new.txt'])
    const view = inspect(repo.root)
    assert.deepEqual(view.staged, [{ path: 'new.txt', status: 'added' }])
    assert.deepEqual(view.untracked, [])
    assert.deepEqual(dirtyReasons(view), [1])
  } finally {
    repo.cleanup()
  }
})

test('#1 a file deleted from the worktree is a modification, not a clean tree', () => {
  const repo = repoWithOrigin()
  try {
    repo.remove('lib/a.js')
    const view = inspect(repo.root)
    assert.deepEqual(view.unstaged, [{ path: 'lib/a.js', status: 'deleted' }])
    assert.deepEqual(dirtyReasons(view), [1])
  } finally {
    repo.cleanup()
  }
})

test('#1 a staged deletion is staged, and the worktree is still behind it', () => {
  const repo = repoWithOrigin()
  try {
    repo.stage(['README.md'])
    const view = inspect(repo.root)
    assert.deepEqual(view.staged, [{ path: 'lib/a.js', status: 'deleted' }])
    assert.deepEqual(view.unstaged, [])
    assert.deepEqual(dirtyReasons(view), [1])
  } finally {
    repo.cleanup()
  }
})

test('an ignored file is not a change, even though it is untracked', () => {
  const repo = repoWithOrigin()
  try {
    repo.commit({ '.gitignore': '*.log\ndist/\nbuild\n' }, 'ignore', { parents: [repo.tip()] })
    repo.ref('refs/remotes/origin/main', repo.tip())
    repo.write('debug.log', 'noise\n')
    repo.write('dist/bundle.js', 'noise\n')
    repo.write('sub/build', 'noise\n')
    const view = inspect(repo.root)
    assert.deepEqual(view.untracked, [])
    assert.deepEqual(dirtyReasons(view), [])
  } finally {
    repo.cleanup()
  }
})

/**
 * The reported defect, end to end: `.gitignore` carrying the two most common
 * spellings (`**` + `/dist`, `**` + `/build`) made an untracked `mydist` /
 * `mybuild` read as ignored, so the view said `reasons: []` while `git status`
 * said `?? mybuild`. The unit table lives in test/git-read.test.mjs; this one
 * proves the walk feeds it the path the matcher is supposed to see.
 */
test('`**` + `/dist` in .gitignore does not swallow a sibling named `mydist`', () => {
  const repo = repoWithOrigin()
  try {
    repo.commit({ '.gitignore': '**/dist\n**/build\n' }, 'ignore', { parents: [repo.tip()] })
    repo.ref('refs/remotes/origin/main', repo.tip())
    repo.write('dist/bundle.js', 'noise\n')
    repo.write('sub/dist/bundle.js', 'noise\n')
    repo.write('sub/build/out', 'noise\n')
    repo.write('mydist/bundle.js', 'mine\n')
    repo.write('mybuild', 'mine\n')
    const view = inspect(repo.root)
    assert.deepEqual(view.untracked, ['mybuild', 'mydist/bundle.js'])
    assert.deepEqual(dirtyReasons(view), [1])
  } finally {
    repo.cleanup()
  }
})

/**
 * `core.symlinks=false` is git-for-windows' default and cannot be reproduced by
 * making a real symlink in CI, so the fixture writes what that checkout looks
 * like: mode 120000 in the index, and a plain file on disk whose bytes *are* the
 * target path. `git status` calls that clean. Reading a failed `readlink` as
 * "modified" called it dirty instead — which made every repository holding a
 * symlink impossible to bind, forever.
 */
test('#1 a symlink entry is compared by content when the disk has no symlinks', () => {
  const repo = repoWithOrigin()
  try {
    const target = 'lib/a.js'
    repo.commit({ 'link.js': target }, 'link', { parents: [repo.tip()] })
    repo.ref('refs/remotes/origin/main', repo.tip())
    const asSymlink = () => {
      const entries = readIndex(repo.gitDir).entries.map((entry) => (entry.path === 'link.js' ? { ...entry, mode: 0o120000 } : entry))
      fs.writeFileSync(path.join(repo.gitDir, 'index'), buildIndex(entries))
    }
    asSymlink()
    const clean = inspect(repo.root)
    assert.deepEqual(clean.unstaged, [])
    assert.deepEqual(dirtyReasons(clean), [])
    // …and the fallback is a comparison, not a blanket pass: a different target
    // of the same length is a modification.
    repo.write('link.js', 'lib/b.js')
    asSymlink()
    assert.deepEqual(inspect(repo.root).unstaged, [{ path: 'link.js', status: 'modified' }])
  } finally {
    repo.cleanup()
  }
})

/**
 * A sparse checkout leaves the file off disk on purpose and marks the entry
 * skip-worktree in the index's *extended* flags (v3). Reading a missing file as
 * "deleted" made such a repository permanently dirty, so `bind()` refused it.
 *
 * The bit is `extendedFlags & 0x4000`, not `flags & 0x4000`: on disk the latter
 * is CE_EXTENDED — "this entry has an extended word" — and git sets it for
 * intent-to-add entries too, so testing it would skip real changes. Verified
 * against git 2.x: a skip-worktree entry reads flags=0x4005 extended=0x4000, an
 * intent-to-add one flags=0x4005 extended=0x2000.
 */
test('#1 a skip-worktree entry is not a deletion, and an ordinary entry still is', () => {
  const repo = repoWithOrigin()
  try {
    const markSparse = (extendedFlags) => {
      const entries = readIndex(repo.gitDir).entries.map((entry) => (entry.path === 'lib/a.js' ? { ...entry, extendedFlags } : entry))
      fs.writeFileSync(path.join(repo.gitDir, 'index'), buildIndex(entries))
    }
    repo.remove('lib/a.js')
    markSparse(0x4000)
    const view = inspect(repo.root)
    assert.deepEqual(view.unstaged, [])
    assert.deepEqual(view.skipped, [{ path: 'lib/a.js', reason: 'skip-worktree' }])
    assert.deepEqual(dirtyReasons(view), [])
    // The same path without the flag is a deletion: the skip is the bit, not the name.
    markSparse(undefined)
    assert.deepEqual(inspect(repo.root).unstaged, [{ path: 'lib/a.js', status: 'deleted' }])
  } finally {
    repo.cleanup()
  }
})

test('#1 an intent-to-add entry is still compared: only skip-worktree is skipped', () => {
  // `git add -N` writes a null blob and extended=0x2000. It is not on disk yet as
  // a tracked blob, so calling it clean would hide the one thing the user just
  // asked git to remember — and it is the entry a `flags & 0x4000` test would
  // wrongly skip, since that bit only announces the extended word.
  const repo = repoWithOrigin()
  try {
    const entries = readIndex(repo.gitDir).entries.map((entry) =>
      entry.path === 'lib/a.js' ? { ...entry, sha: '0'.repeat(40), size: 0, extendedFlags: 0x2000 } : entry,
    )
    fs.writeFileSync(path.join(repo.gitDir, 'index'), buildIndex(entries))
    const view = inspect(repo.root)
    assert.deepEqual(view.skipped, [])
    assert.deepEqual(view.unstaged, [{ path: 'lib/a.js', status: 'modified' }])
  } finally {
    repo.cleanup()
  }
})

/**
 * The stat fast path had no coverage at all: every fixture here writes the file
 * and then the index, so every entry lands in the racy window and takes the
 * hashing branch. Making the fast path compare size only therefore stayed green
 * (`size` alone is what the fast path reads *before* it decides not to hash), so
 * this test forces an entry out of the window with `utimesSync` rather than a
 * three-second sleep, and asserts both halves of the rule.
 */
test('#1 the stat fast path is real: same size and mtime is clean, a new mtime is not', () => {
  const repo = repoWithOrigin()
  try {
    const file = path.join(repo.root, 'lib/a.js')
    // Older than the index by two minutes, so `entry.mtime[0] < indexMtime - 1`.
    const old = Math.floor(Date.now() / 1000) - 120
    fs.utimesSync(file, old, old)
    repo.stage(['README.md', 'lib/a.js'])
    // A: the same size, with the mtime restored — the cache answers clean without
    //    reading the file. This is git's own trade and not a missed change.
    fs.writeFileSync(file, 'export const a = 9\n')
    fs.utimesSync(file, old, old)
    assert.deepEqual(inspect(repo.root).unstaged, [])
    // B: the same size, with a fresh mtime — must be hashed and found.
    fs.writeFileSync(file, 'export const a = 7\n')
    assert.deepEqual(inspect(repo.root).unstaged, [{ path: 'lib/a.js', status: 'modified' }])
  } finally {
    repo.cleanup()
  }
})

/**
 * The refusal has to name an action the user can take. "Switching would lose your
 * changes" claimed something this bundle cannot do — there is no checkout, reset
 * or switch anywhere in it, and `bind()` writes one credential slot — so it now
 * says the true thing (the tools will point at another repository and these
 * changes are not saved) plus what to do (commit or stash).
 */
test('the dirty refusal does not claim a switch would lose work, and says what to do', () => {
  const repo = repoWithOrigin()
  try {
    repo.write('README.md', 'HELLO\n')
    assert.throws(
      () => assertClean(repo.root),
      (error) => {
        assert.doesNotMatch(error.message, /丢改动/)
        assert.match(error.message, /不会自动保存/)
        assert.match(error.message, /另一个仓库/)
        assert.match(error.message, /git commit|git stash/)
        assert.match(error.message, /#1/)
        return true
      },
    )
  } finally {
    repo.cleanup()
  }
})

test('a blank gitRoot is "not provided": no-root, not no-git', () => {
  // `'   '` is what an empty form field produces. Carrying it through turned the
  // answer into `no-git` — read as "this directory is not a repository", which is
  // a statement about a path the caller never named.
  const repo = repoWithOrigin()
  try {
    const ctx = { get: () => ({ defaultDirectory: '' }) }
    assert.equal(gitRootOf(ctx, '   '), '')
    assert.deepEqual(checkWorkspace(ctx, '   '), { dirty: false, checked: false, reason: 'no-root', root: '' })
    // A real path with padding around it is still the root, and is what comes back.
    assert.deepEqual(checkWorkspace(ctx, `  ${repo.root}  `), { dirty: false, checked: true, reasons: [], root: repo.root })
  } finally {
    repo.cleanup()
  }
})

/* ---------------- #2: the branch is ahead ---------------- */

test('#2 a commit that is not on the remote counts, and ahead says how many', () => {
  const repo = repoWithOrigin()
  try {
    const first = repo.tip()
    repo.ref('refs/remotes/origin/main', first)
    assert.deepEqual(reasonsOf(repo.root), [])
    repo.commit({ 'README.md': 'hello\n', 'lib/a.js': 'export const a = 1\n', 'b.txt': 'b\n' }, 'second')
    const view = inspect(repo.root)
    assert.equal(view.ahead, 1)
    assert.deepEqual(dirtyReasons(view), [2])
  } finally {
    repo.cleanup()
  }
})

test('#2 a branch that was never pushed counts even though no remote ref exists', () => {
  const repo = repoWithOrigin({ pushed: false })
  try {
    assert.equal(inspect(repo.root).upstream, null)
    assert.deepEqual(reasonsOf(repo.root), [2])
  } finally {
    repo.cleanup()
  }
})

test('#2 being behind only is not dirty: the exclusion table in §4.2 still holds', () => {
  const repo = createRepo({ config: ORIGIN })
  try {
    const first = repo.commit({ 'README.md': 'hello\n' }, 'first')
    // A commit the remote has and this branch does not: same tree, one parent.
    const remoteOnly = writeLoose(repo.gitDir, 'commit', `tree ${first.tree}\nparent ${first.sha}\ncommitter T <t@e> 1 +0000\n\nremote only\n`)
    repo.ref('refs/remotes/origin/main', remoteOnly)
    const view = inspect(repo.root)
    assert.equal(view.ahead, 0)
    assert.equal(view.behind, 1)
    assert.deepEqual(dirtyReasons(view), [])
  } finally {
    repo.cleanup()
  }
})

test('#2 when the commit graph cannot be walked the sha comparison decides, conservatively', () => {
  const repo = repoWithOrigin()
  try {
    // The upstream ref points at an object this repository does not have — a
    // shallow clone, or a ref that survived a gc. Unknown must read as dirty.
    repo.ref('refs/remotes/origin/main', 'f'.repeat(40))
    const view = inspect(repo.root)
    assert.equal(view.ahead, null)
    assert.deepEqual(dirtyReasons(view), [2])
  } finally {
    repo.cleanup()
  }
})

test('#2 without an origin remote there is nothing to be ahead of (NO_REMOTE, not DIRTY)', () => {
  const repo = createRepo()
  repo.commit({ 'README.md': 'hello\n' }, 'first')
  try {
    const view = inspect(repo.root)
    assert.equal(view.remote.origin, false)
    assert.deepEqual(dirtyReasons(view), [])
    assert.deepEqual(assertClean(repo.root), { dirty: false, checked: true, reasons: [] })
  } finally {
    repo.cleanup()
  }
})

/* ---------------- #3 / #4 / #5 ---------------- */

test('#3 a detached HEAD is dirty even with a clean worktree', () => {
  const repo = repoWithOrigin()
  try {
    fs.writeFileSync(path.join(repo.gitDir, 'HEAD'), `${repo.tip()}\n`)
    const view = inspect(repo.root)
    assert.equal(view.head.detached, true)
    assert.deepEqual(dirtyReasons(view), [3])
  } finally {
    repo.cleanup()
  }
})

test('#4 an interrupted merge, rebase or cherry-pick is named', () => {
  const repo = repoWithOrigin()
  try {
    repo.marker('MERGE_HEAD')
    repo.marker('rebase-merge/head-name')
    const view = inspect(repo.root)
    assert.deepEqual(view.operations.map((entry) => entry.marker), ['rebase-merge', 'MERGE_HEAD'])
    assert.deepEqual(dirtyReasons(view), [4])
  } finally {
    repo.cleanup()
  }
})

test('#4 an interrupted revert is an interrupted operation too, not a clean tree', () => {
  const repo = repoWithOrigin()
  try {
    // `git revert` and `git cherry-pick` share the sequencer: both leave
    // `REVERT_HEAD` / `CHERRY_PICK_HEAD` next to a half-applied worktree. Reading
    // only the cherry-pick marker would let a revert be switched away from.
    repo.marker('REVERT_HEAD')
    const view = inspect(repo.root)
    assert.deepEqual(view.operations.map((entry) => entry.name), ['revert'])
    assert.deepEqual(dirtyReasons(view), [4])
    assert.deepEqual(reasonsOf(repo.root), [4])
  } finally {
    repo.cleanup()
  }
})

test('#5 a held index lock is dirty, and the answer says so', () => {
  const repo = repoWithOrigin()
  try {
    repo.marker('index.lock')
    assert.deepEqual(reasonsOf(repo.root), [5])
  } finally {
    repo.cleanup()
  }
})

test('several criteria at once come back as numbers, in §4.2 order', () => {
  const repo = repoWithOrigin()
  try {
    fs.writeFileSync(path.join(repo.gitDir, 'HEAD'), `${repo.tip()}\n`)
    repo.marker('CHERRY_PICK_HEAD')
    repo.write('README.md', 'HELLO\n')
    assert.deepEqual(reasonsOf(repo.root), [1, 3, 4])
  } finally {
    repo.cleanup()
  }
})

test('a stash with nothing else going on is not dirty: §4.2 excludes it', () => {
  const repo = repoWithOrigin()
  try {
    fs.mkdirSync(path.join(repo.gitDir, 'logs', 'refs'), { recursive: true })
    fs.writeFileSync(
      path.join(repo.gitDir, 'logs', 'refs', 'stash'),
      `${'0'.repeat(40)} ${repo.tip()} A U Thor <a@b> 1700000000 +0000\tWIP on main: first\n`,
    )
    const view = inspect(repo.root)
    assert.equal(view.stash.length, 1)
    assert.match(view.stash[0].message, /WIP on main/)
    assert.deepEqual(dirtyReasons(view), [])
  } finally {
    repo.cleanup()
  }
})

test('assertClean refuses every dirty scenario, with the same reasons the view reports', () => {
  const scenarios = [
    ['#1 an edit', [1], (repo) => repo.write('README.md', 'HELLO\n')],
    ['#1 an untracked file', [1], (repo) => repo.write('notes.txt', 'x\n')],
    ['#2 an unpushed commit', [2], (repo) => repo.commit({ 'README.md': 'hello\n', 'b.txt': 'b\n' }, 'second')],
    ['#3 a detached HEAD', [3], (repo) => fs.writeFileSync(path.join(repo.gitDir, 'HEAD'), `${repo.tip()}\n`)],
    ['#4 an interrupted merge', [4], (repo) => repo.marker('MERGE_HEAD')],
    ['#4 an interrupted revert', [4], (repo) => repo.marker('REVERT_HEAD')],
    ['#5 a held index lock', [5], (repo) => repo.marker('index.lock')],
  ]
  for (const [name, reasons, mutate] of scenarios) {
    const repo = repoWithOrigin()
    try {
      mutate(repo)
      // The gate must throw, not return `{ dirty: true }`: a caller that forgot
      // to branch on the return value would switch anyway.
      assert.throws(
        () => assertClean(repo.root),
        (error) => {
          assert.equal(error.code, WORKSPACE_DIRTY, name)
          assert.deepEqual(error.reasons, reasons, name)
          return true
        },
        name,
      )
    } finally {
      repo.cleanup()
    }
  }
})
