/**
 * F3-3 (0.14.0): boundary fixtures for the self-written git reader/status layer.
 *
 * Every fixture is written byte by byte with node: builtins (no git binary, no
 * child_process). The contract is docs/decisions/0007 §4.2–§4.4: four answers
 * ({dirty,checked} clean / WORKSPACE_DIRTY / WORKSPACE_UNREADABLE / unchecked
 * no-git/bare/no-root); an unreadable repository must never collapse into clean
 * or no-git, and a graph that cannot be walked falls back to the conservative
 * "shas differ" criterion (#2) instead of claiming clean.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { encodeDelta, writePack, writeLoose, buildIndex, objectId, createRepo } from './support/git-fixture.mjs'
import { createReader, parsePackIndex, GIT_UNREADABLE } from '../lib/git-pack.mjs'
import { resolveGitDir, readConfig } from '../lib/git-read.mjs'
import { inspect, dirtyReasons, assertClean, WORKSPACE_DIRTY, WORKSPACE_UNREADABLE } from '../lib/git-status.mjs'

const ORIGIN = '[remote "origin"]\n\turl = https://github.com/me/plugin.git\n'
const HEX40 = (char) => char.repeat(40)

function deleteLoose(gitDir, sha) {
  fs.rmSync(path.join(gitDir, 'objects', sha.slice(0, 2), sha.slice(2)), { force: true })
}

function stamps(stat) {
  return {
    mtime: [Math.floor(stat.mtimeMs / 1000), Math.round((stat.mtimeMs % 1000) * 1e6)],
    ctime: [Math.floor(stat.ctimeMs / 1000), Math.round((stat.ctimeMs % 1000) * 1e6)],
  }
}

function writeTree(gitDir, entries) {
  const sorted = entries.slice().sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  const parts = []
  for (const entry of sorted) {
    parts.push(Buffer.from(`${entry.mode.toString(8)} ${entry.name}\0`, 'utf8'), Buffer.from(entry.sha, 'hex'))
  }
  return writeLoose(gitDir, 'tree', Buffer.concat(parts))
}

function writeCommit(gitDir, tree, parents, message = 'commit') {
  const lines = [`tree ${tree}`, ...parents.map((parent) => `parent ${parent}`)]
  lines.push('author Test <test@example.com> 1700000000 +0000', 'committer Test <test@example.com> 1700000000 +0000', '', message)
  return writeLoose(gitDir, 'commit', `${lines.join('\n')}\n`)
}

/* ---------------- pack idx v1 / v2 + OFS/REF delta ---------------- */

test('pack idx v1 and v2 both resolve base + OFS_DELTA + REF_DELTA objects', async () => {
  for (const idxVersion of [1, 2]) {
    const repo = createRepo()
    try {
      const base = Buffer.from('hello world\n')
      const ofs = encodeDelta(base, [{ copy: [0, 6] }, { insert: 'dsh\n' }])
      const ref = encodeDelta(base, [{ insert: 'prefix:' }, { copy: [0, 5] }])
      const written = writePack(
        repo.gitDir,
        [
          { type: 'blob', body: base },
          { type: 'ofs-delta', base: 0, delta: ofs.delta, body: ofs.body },
          { type: 'ref-delta', base: 0, delta: ref.delta, body: ref.body },
        ],
        { idxVersion },
      )
      assert.equal(written.idxVersion, idxVersion)
      const idxFiles = fs.readdirSync(path.join(repo.gitDir, 'objects', 'pack')).filter((name) => name.endsWith('.idx'))
      const map = parsePackIndex(fs.readFileSync(path.join(repo.gitDir, 'objects', 'pack', idxFiles[0])))
      assert.equal(map.size, 3)
      const reader = createReader(repo.gitDir)
      try {
        assert.equal(reader.readObject(written.shas[0]).data.toString('utf8'), 'hello world\n')
        assert.equal(reader.readObject(written.shas[1]).data.toString('utf8'), ofs.body.toString())
        assert.equal(reader.readObject(written.shas[2]).data.toString('utf8'), ref.body.toString())
      } finally {
        reader.close()
      }
    } finally {
      repo.cleanup()
    }
  }
})

test('a truncated pack idx v1 is GIT_UNREADABLE, never an empty index', () => {
  assert.throws(
    () => parsePackIndex(Buffer.alloc(1024 + 4)),
    (error) => error instanceof Error && /索引太小/.test(error.message),
  )
  // A v1 file with a fanout claiming entries that are not present.
  const bad = Buffer.alloc(1024 + 24)
  bad.writeUInt32BE(2, 255 * 4)
  assert.throws(() => parsePackIndex(bad), /v1 索引项越界/)
  const repo = createRepo()
  try {
    fs.mkdirSync(path.join(repo.gitDir, 'objects', 'pack'), { recursive: true })
    fs.writeFileSync(path.join(repo.gitDir, 'objects', 'pack', 'pack-deadbeef.idx'), bad)
    assert.throws(() => createReader(repo.gitDir).readObject(HEX40('a')), (error) => error.code === GIT_UNREADABLE)
  } finally {
    repo.cleanup()
  }
})

/* ---------------- linked worktree ---------------- */

test('linked worktree: gitdir + commondir resolve to common objects, clean and dirty are told apart', () => {
  const main = createRepo({ config: ORIGIN })
  const worktreeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wt-'))
  try {
    const base = main.commit({ 'README.md': 'hello\n', 'lib/a.js': 'export const a = 1\n' }, 'base')
    main.ref('refs/heads/wt', base.sha)
    main.ref('refs/remotes/origin/wt', base.sha)
    const wtGitDir = path.join(main.gitDir, 'worktrees', 'wt')
    fs.mkdirSync(wtGitDir, { recursive: true })
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/wt\n')
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n')
    // Separate worktree files (cache them in the index with real stat data).
    for (const [relative, text] of [['README.md', 'hello\n'], ['lib/a.js', 'export const a = 1\n']]) {
      const file = path.join(worktreeRoot, relative)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text)
    }
    const entries = main.tracked.map((relative) => {
      const file = path.join(worktreeRoot, relative)
      const stat = fs.statSync(file)
      const sha = objectId('blob', fs.readFileSync(file))
      return { path: relative, sha, size: stat.size, mode: 0o100644, ...stamps(stat) }
    })
    fs.writeFileSync(path.join(wtGitDir, 'index'), buildIndex(entries))
    fs.writeFileSync(path.join(worktreeRoot, '.git'), `gitdir: ${wtGitDir}\n`)

    const found = resolveGitDir(worktreeRoot)
    assert.equal(found.commonDir, main.gitDir)
    const clean = inspect(worktreeRoot)
    assert.equal(clean.checked, true)
    assert.deepEqual(clean.staged, [])
    assert.deepEqual(clean.unstaged, [])
    assert.deepEqual(dirtyReasons(clean), [])

    fs.writeFileSync(path.join(worktreeRoot, 'lib/a.js'), 'export const a = 2\n')
    const dirty = inspect(worktreeRoot)
    assert.deepEqual(dirty.unstaged, [{ path: 'lib/a.js', status: 'modified' }])
    assert.deepEqual(dirtyReasons(dirty), [1])
    assert.throws(() => assertClean(worktreeRoot), (error) => error.code === WORKSPACE_DIRTY)
  } finally {
    main.cleanup()
    fs.rmSync(worktreeRoot, { recursive: true, force: true })
  }
})

/* ---------------- submodule / gitlink ---------------- */

test('submodule gitlink entry is skipped with reason submodule, not deleted and not untracked', () => {
  const repo = createRepo()
  try {
    const readme = 'hello\n'
    const readmeSha = writeLoose(repo.gitDir, 'blob', readme)
    const subSha = writeLoose(repo.gitDir, 'blob', 'submodule commit body')
    const tree = writeTree(repo.gitDir, [
      { name: 'README.md', mode: 0o100644, sha: readmeSha },
      { name: 'sub', mode: 0o160000, sha: subSha },
    ])
    const commit = writeCommit(repo.gitDir, tree, [])
    repo.ref('refs/heads/main', commit)
    const file = path.join(repo.root, 'README.md')
    fs.writeFileSync(file, readme)
    fs.mkdirSync(path.join(repo.root, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(repo.root, 'sub', 'inner.txt'), 'inside submodule\n')
    const stat = fs.statSync(file)
    fs.writeFileSync(
      path.join(repo.gitDir, 'index'),
      buildIndex([
        { path: 'README.md', sha: readmeSha, size: stat.size, mode: 0o100644, ...stamps(stat) },
        { path: 'sub', sha: subSha, size: 0, mode: 0o160000, mtime: [1700000000, 0] },
      ]),
    )
    const view = inspect(repo.root)
    assert.deepEqual(view.staged, [])
    assert.deepEqual(view.unstaged, [])
    assert.deepEqual(view.skipped, [{ path: 'sub', reason: 'submodule' }])
    assert.deepEqual(view.untracked, [])
    assert.deepEqual(dirtyReasons(view), [])
  } finally {
    repo.cleanup()
  }
})

/* ---------------- symlink core.symlinks=false ---------------- */

test('core.symlinks=false: 120000 index entry is compared by plain-file content and catches a changed target', () => {
  const repo = createRepo({ config: '[core]\n\trepositoryformatversion = 0\n\tsymlinks = false\n' })
  try {
    const target = 'lib/a.js'
    repo.commit({ 'link.js': target, 'lib/a.js': 'x\n' }, 'link')
    // Mark symlink in the index and keep the worktree as a plain file (Windows default).
    const entries = repo.tracked.map((relative) => {
      const stat = fs.statSync(path.join(repo.root, relative))
      const sha = writeLoose(repo.gitDir, 'blob', fs.readFileSync(path.join(repo.root, relative)))
      return { path: relative, sha, size: stat.size, mode: relative === 'link.js' ? 0o120000 : 0o100644, ...stamps(stat) }
    })
    fs.writeFileSync(path.join(repo.gitDir, 'index'), buildIndex(entries))
    assert.match(fs.readFileSync(path.join(repo.gitDir, 'config'), 'utf8'), /symlinks\s*=\s*false/)
    assert.equal(readConfig(repo.gitDir).bare, false)
    assert.deepEqual(dirtyReasons(inspect(repo.root)), [])
    // Same-length different target is a real modification, not a blanket pass.
    fs.writeFileSync(path.join(repo.root, 'link.js'), 'lib/b.js')
    assert.deepEqual(inspect(repo.root).unstaged, [{ path: 'link.js', status: 'modified' }])
  } finally {
    repo.cleanup()
  }
})

/* ---------------- CRLF / newline-only ---------------- */

test('CRLF worktree vs LF blob is clean; a newline-only addition is a modification', () => {
  const repo = createRepo()
  try {
    repo.commit({ 'win.txt': 'a\nb\n' }, 'lf')
    assert.deepEqual(dirtyReasons(inspect(repo.root)), [])
    // Same text with CRLF in the worktree must hash to the same blob.
    fs.writeFileSync(path.join(repo.root, 'win.txt'), 'a\r\nb\r\n')
    assert.deepEqual(inspect(repo.root).unstaged, [])
    // Adding a newline changes content: not a line-ending equivalence.
    fs.writeFileSync(path.join(repo.root, 'win.txt'), 'a\r\nb\r\n\r\n')
    assert.deepEqual(inspect(repo.root).unstaged, [{ path: 'win.txt', status: 'modified' }])
  } finally {
    repo.cleanup()
  }
})

/* ---------------- shallow clone ---------------- */

test('shallow clone: unknown commit graph falls back to sha-difference dirty, never unreadable/no-git', () => {
  const repo = createRepo({ config: ORIGIN })
  try {
    const first = repo.commit({ 'README.md': 'one\n' }, 'one')
    const second = repo.commit({ 'README.md': 'two\n' }, 'two')
    repo.ref('refs/remotes/origin/main', first.sha)
    fs.writeFileSync(path.join(repo.gitDir, 'shallow'), `${second.sha}\n`)
    // A shallow clone lacks the parent commit object.
    deleteLoose(repo.gitDir, first.sha)
    const view = inspect(repo.root)
    assert.equal(view.present, true)
    assert.equal(view.ahead, null)
    assert.deepEqual(dirtyReasons(view), [2])
    assert.throws(() => assertClean(repo.root), (error) => error.code === WORKSPACE_DIRTY && error.reasons.includes(2))
    // Same tip on both sides: equal shas give an immediate clean answer without walking.
    repo.ref('refs/remotes/origin/main', second.sha)
    const clean = inspect(repo.root)
    assert.equal(clean.ahead, 0)
    assert.equal(clean.behind, 0)
    assert.deepEqual(dirtyReasons(clean), [])
  } finally {
    repo.cleanup()
  }
})

/* ---------------- missing objects ---------------- */

test('missing objects: unreadable repository stays WORKSPACE_UNREADABLE, never no-git or clean', () => {
  const repo = createRepo()
  try {
    const commit = repo.commit({ 'README.md': 'hello\n' }, 'only')
    deleteLoose(repo.gitDir, commit.sha)
    assert.equal(resolveGitDir(repo.root).gitDir, repo.gitDir)
    assert.throws(() => inspect(repo.root), (error) => error.code === WORKSPACE_UNREADABLE)
    assert.throws(() => assertClean(repo.root), (error) => error.code === WORKSPACE_UNREADABLE)
    // Deleting the tree object instead of the commit is also unreadable.
    const repo2 = createRepo()
    try {
      const made = repo2.commit({ 'README.md': 'hello\n' }, 'tree')
      deleteLoose(repo2.gitDir, made.tree)
      assert.throws(() => inspect(repo2.root), (error) => error.code === WORKSPACE_UNREADABLE)
    } finally {
      repo2.cleanup()
    }
  } finally {
    repo.cleanup()
  }
})

/* ---------------- >2000 commits on one side ---------------- */

test('a history with more than 2000 commits on one side reports ahead=null and falls back to dirty #2', () => {
  const repo = createRepo({ config: ORIGIN })
  try {
    const root = repo.commit({ 'README.md': 'root\n' }, 'root')
    repo.ref('refs/remotes/origin/main', root.sha)
    let parent = root.sha
    for (let i = 0; i < 2001; i += 1) {
      parent = writeCommit(repo.gitDir, root.tree, [parent], `c${i}`)
    }
    repo.ref('refs/heads/main', parent)
    const started = Date.now()
    const view = inspect(repo.root)
    assert.equal(view.ahead, null)
    assert.deepEqual(dirtyReasons(view), [2])
    assert.ok(Date.now() - started < 15000, 'large-history fallback took too long')
  } finally {
    repo.cleanup()
  }
})
