/**
 * F-09a: the reader half (docs/decisions/0007 §4.4).
 *
 * What this file has to prove, because nothing else will:
 *
 * 1. **The index parses past v2's padding.** Each entry is padded to eight bytes,
 *    so a reader that assumes a fixed stride silently reads garbage on the second
 *    entry. The fixture writes paths of lengths 1, 7, 8 and 9 for exactly that.
 * 2. **Packfiles with deltas decode.** A loose-only reader is a reader that works
 *    on a repository created a minute ago and on nothing else — this bundle's own
 *    audit copy has 115 delta objects, eight deep. Both `OBJ_OFS_DELTA` (base by
 *    distance) and `OBJ_REF_DELTA` (base by sha) are exercised below, and the
 *    expected bytes are known before the reader runs.
 * 3. **`HEAD` has two shapes and refs have two homes** (loose wins over packed).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import test from 'node:test'

import {
  resolveGitDir,
  readHead,
  readRefs,
  readConfig,
  readIndex,
  parseIndex,
  parseRemoteUrl,
  blobMatches,
  hashBlob,
  globToRegExp,
} from '../lib/git-read.mjs'
import { createReader, applyDelta, GIT_UNREADABLE } from '../lib/git-pack.mjs'
import { createRepo, encodeDelta, writePack, buildIndex, objectId, writeLoose } from './support/git-fixture.mjs'

function withRepo(options) {
  const repo = createRepo(options)
  return repo
}

test('the index keeps its paths across v2 padding, at every awkward length', () => {
  const repo = withRepo()
  try {
    // Names of 1–9 bytes plus a nested path: the stride rounds the entry up to a
    // multiple of eight with at least one NUL, so the amount of padding runs
    // 1..8 — a reader that adds a fixed four bytes only stays correct for some
    // residues, which is exactly the bug a single sample would hide.
    const names = ['a', 'dd', 'eee', 'four', 'fffff', 'sixsix', 'bbbbbbb', 'cccccccc', 'ddddddddd', 'lib/nested/file.js']
    const entries = names.map((name, index) => ({ path: name, sha: String(index).padStart(40, 'a'), size: 3, mtime: [1700000000, 0] }))
    fs.writeFileSync(path.join(repo.gitDir, 'index'), buildIndex(entries))
    const parsed = readIndex(repo.gitDir)
    assert.equal(parsed.version, 2)
    assert.deepEqual(parsed.entries.map((entry) => entry.path), names.slice().sort())
    assert.deepEqual(parsed.entries.map((entry) => entry.sha), entries.slice().sort((l, r) => (l.path < r.path ? -1 : 1)).map((entry) => entry.sha))
  } finally {
    repo.cleanup()
  }
})

test('an index version this reader does not know is unreadable, not empty', () => {
  const header = Buffer.alloc(32)
  header.write('DIRC', 0, 'latin1')
  header.writeUInt32BE(5, 4)
  header.writeUInt32BE(0, 8)
  assert.throws(() => parseIndex(header), (error) => error.code === GIT_UNREADABLE && /版本 5/.test(error.message))
})

test('a loose ref overrides the packed one, and a detached HEAD reads as a bare sha', () => {
  const repo = withRepo({ head: `${'a'.repeat(40)}\n` })
  try {
    repo.ref('refs/heads/main', 'b'.repeat(40))
    repo.packedRefs([
      ['c'.repeat(40), 'refs/heads/main'],
      ['d'.repeat(40), 'refs/remotes/origin/main'],
    ])
    const refs = readRefs(repo.gitDir)
    assert.equal(refs.get('refs/heads/main'), 'b'.repeat(40))
    assert.equal(refs.get('refs/remotes/origin/main'), 'd'.repeat(40))
    const head = readHead(repo.gitDir)
    assert.equal(head.ref, null)
    assert.equal(head.sha, 'a'.repeat(40))
  } finally {
    repo.cleanup()
  }
})

test('a `.git` file pointing elsewhere resolves, and a malformed one is unreadable', () => {
  const repo = withRepo()
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-git-wt-'))
  try {
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${repo.gitDir}\n`)
    const found = resolveGitDir(worktree)
    assert.equal(path.resolve(found.gitDir), path.resolve(repo.gitDir))

    fs.writeFileSync(path.join(worktree, '.git'), 'this is not a gitdir line\n')
    assert.throws(() => resolveGitDir(worktree), (error) => error.code === GIT_UNREADABLE)
    assert.equal(resolveGitDir(path.join(worktree, 'nope')), null)
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true })
    repo.cleanup()
  }
})

test('remote URLs in both spellings give the same owner/name', () => {
  assert.deepEqual(parseRemoteUrl('git@github.com:artbnjk/dsh-github-console.git'), { owner: 'artbnjk', name: 'dsh-github-console' })
  assert.deepEqual(parseRemoteUrl('https://github.com/artbnjk/dsh-github-console'), { owner: 'artbnjk', name: 'dsh-github-console' })
  assert.equal(parseRemoteUrl(''), null)
})

test('config reads remote.origin.url without a dependency', () => {
  const repo = withRepo({ config: '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:owner/name.git\n' })
  try {
    const config = readConfig(repo.gitDir)
    assert.equal(config.originUrl, 'git@github.com:owner/name.git')
    assert.equal(config.remotes, 1)
    assert.equal(config.bare, false)
  } finally {
    repo.cleanup()
  }
})

/* ---------------- packfiles ---------------- */

test('a pack with OFS_DELTA and REF_DELTA decodes to the bytes the delta describes', () => {
  const repo = withRepo()
  try {
    const base = 'hello world\n'
    const { shas } = writePack(repo.gitDir, [
      { type: 'blob', body: base },
      // bases by distance: copy "hello", insert " there\n"
      { type: 'ofs-delta', base: 0, body: 'hello there\n', delta: encodeDelta(base, [{ copy: [0, 5] }, { insert: ' there\n' }]).delta },
      // bases by sha: pure insert
      { type: 'ref-delta', base: 0, body: 'alpha\n', delta: encodeDelta(base, [{ insert: 'alpha\n' }]).delta },
    ])
    const reader = createReader(repo.gitDir)
    try {
      assert.equal(reader.readObject(shas[0]).data.toString(), base)
      assert.equal(reader.readObject(shas[1]).type, 'blob')
      assert.equal(reader.readObject(shas[1]).data.toString(), 'hello there\n')
      assert.equal(reader.readObject(shas[2]).data.toString(), 'alpha\n')
    } finally {
      reader.close()
    }
  } finally {
    repo.cleanup()
  }
})

test('a delta chain resolves through two levels, and a tree keeps its type', () => {
  const repo = withRepo()
  try {
    const first = 'aaaa\nbbbb\n'
    const second = 'aaaa\nbbbb\ncccc\n'
    const treeBody = Buffer.concat([Buffer.from('100644 x.txt\0', 'latin1'), Buffer.from(objectId('blob', first), 'hex')])
    const { shas } = writePack(repo.gitDir, [
      { type: 'blob', body: first },
      { type: 'ofs-delta', base: 0, body: second, delta: encodeDelta(first, [{ copy: [0, 10] }, { insert: 'cccc\n' }]).delta },
      { type: 'ofs-delta', base: 1, body: `${second}dddd\n`, delta: encodeDelta(second, [{ copy: [0, 15] }, { insert: 'dddd\n' }]).delta },
      { type: 'tree', body: treeBody },
    ])
    const reader = createReader(repo.gitDir)
    try {
      assert.equal(reader.readObject(shas[2]).data.toString(), `${second}dddd\n`)
      const entries = reader.readTree(shas[3])
      assert.deepEqual(entries, [{ mode: 0o100644, name: 'x.txt', sha: objectId('blob', first) }])
    } finally {
      reader.close()
    }
  } finally {
    repo.cleanup()
  }
})

/**
 * The depth cap has to count the whole chain, not each pack entry from zero: a
 * REF_DELTA resolves its base through `readObject()`, and re-entering at depth 0
 * left `MAX_DELTA_DEPTH` applying to OFS chains only. The adversarial result was
 * a `RangeError: Maximum call stack size exceeded` in 29 ms — which no caller can
 * tell apart from a bug in the plugin — instead of `GIT_UNREADABLE`.
 */
test('a REF_DELTA that names itself as its base is unreadable, not a stack overflow', () => {
  const repo = withRepo()
  try {
    const body = 'cycle\n'
    const sha = objectId('blob', body)
    writePack(repo.gitDir, [
      { type: 'ref-delta', baseSha: sha, body, delta: encodeDelta(body, [{ copy: [0, 5] }]).delta },
    ])
    const reader = createReader(repo.gitDir)
    try {
      assert.throws(
        () => reader.readObject(sha),
        (error) => {
          assert.equal(error.code, GIT_UNREADABLE, `${error.name}: ${error.message}`)
          assert.match(error.message, /delta 链超过 128 层/)
          return true
        },
      )
    } finally {
      reader.close()
    }
  } finally {
    repo.cleanup()
  }
})

test('a loose object and a packed object are both readable by the same reader', () => {
  const repo = withRepo()
  try {
    const loose = writeLoose(repo.gitDir, 'blob', 'loose body\n')
    const { shas } = writePack(repo.gitDir, [{ type: 'blob', body: 'packed body\n' }])
    const reader = createReader(repo.gitDir)
    try {
      assert.equal(reader.readObject(loose).data.toString(), 'loose body\n')
      assert.equal(reader.readObject(shas[0]).data.toString(), 'packed body\n')
      assert.throws(() => reader.readObject('f'.repeat(40)), (error) => error.code === GIT_UNREADABLE)
    } finally {
      reader.close()
    }
  } finally {
    repo.cleanup()
  }
})

test('a delta that lies about its source size or overruns is refused', () => {
  const base = Buffer.from('12345')
  const lying = Buffer.from([6, 5, 5, 0x01, 0x02])
  assert.throws(() => applyDelta(base, lying), (error) => error.code === GIT_UNREADABLE && /源大小/.test(error.message))
  const overrun = Buffer.from([5, 9, 0x80 | 0x70, 0, 0, 0, 0, 9, 0, 0])
  assert.throws(() => applyDelta(base, overrun), (error) => error.code === GIT_UNREADABLE)
})

/**
 * The target size is a varint in the delta header, read before any instruction
 * runs, so it is a request for memory that a 40-byte entry can make. Declaring
 * 2 GiB used to be honoured: `Buffer.alloc(2 ** 31)` really allocated two
 * gigabytes. The cap is 256 MiB, and the boundary is tested on both sides of the
 * reported value (2 GiB, and the first size over the cap).
 */
test('a delta that declares a 2 GiB target is refused instead of allocated', () => {
  const base = Buffer.from('12345')
  const refused = (bytes) => assert.throws(() => applyDelta(base, Buffer.from(bytes)), (error) => error.code === GIT_UNREADABLE && /上限/.test(error.message))
  // source 5, target 2^31 (varint 0x80 0x80 0x80 0x80 0x08), then one insert.
  refused([5, 0x80, 0x80, 0x80, 0x80, 0x08, 1, 0x41])
  // source 5, target 256 MiB + 1 (0x81 0x80 0x80 0x80 0x01): the cap itself.
  refused([5, 0x81, 0x80, 0x80, 0x80, 0x01, 1, 0x41])
})

/* ---------------- worktree hashing ---------------- */

test('blob hashing accepts either line-ending form, and only that', () => {
  const lf = Buffer.from('one\ntwo\n')
  const sha = hashBlob(lf)
  assert.equal(blobMatches(lf, sha), true)
  // A Windows checkout keeps CRLF on disk where the blob stores LF.
  assert.equal(blobMatches(Buffer.from('one\r\ntwo\r\n'), sha), true)
  assert.equal(blobMatches(Buffer.from('one\ntwo\nthree\n'), sha), false)
  assert.equal(blobMatches(Buffer.from('ONE\ntwo\n'), sha), false)
})

test('the ignore matcher understands `**`, a bare name and a leading slash', () => {
  assert.equal(globToRegExp('*.log').test('a.log'), true)
  assert.equal(globToRegExp('*.log').test('deep/a.log'), false)
  assert.equal(globToRegExp('build/**').test('build/a/b.js'), true)
  assert.equal(globToRegExp('a?c').test('abc'), true)
  assert.equal(globToRegExp('a.b').test('axb'), false)
})

/**
 * `**` + `/` is "zero or more directories", not "any characters followed by
 * anything": the old compile dropped the separator (`.*`), so `**` + `/build`
 * matched `mybuild` and an untracked `mydist` was reported as ignored. The table
 * is the whole point — one spelling cannot tell the two readings apart.
 */
test('`**` + a slash means zero or more directories, and never spills into a name', () => {
  const table = [
    ['**/build', ['build', 'a/build', 'a/b/build'], ['mybuild', 'buildx']],
    ['**/dist', ['dist', 'x/dist', 'x/y/dist'], ['mydist', 'distx']],
    ['src/**/*.js', ['src/a.js', 'src/x/y.js'], ['src/a.ts', 'other/a.js']],
    ['a/**', ['a/b', 'a/b/c'], ['a', 'b/a']],
    ['*.log', ['a.log'], ['d/a.log', 'a.logx']],
    ['build/**', ['build/a.js'], ['mybuild/a.js', 'build']],
  ]
  for (const [pattern, hits, misses] of table) {
    const matcher = globToRegExp(pattern)
    for (const path of hits) assert.equal(matcher.test(path), true, `${pattern} 应匹配 ${path}（${matcher}）`)
    for (const path of misses) assert.equal(matcher.test(path), false, `${pattern} 不应匹配 ${path}（${matcher}）`)
  }
})
