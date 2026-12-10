/**
 * F-09b · the panel's local-changes read: three groups, and one file as two sides.
 *
 * The fixtures are the same hand-built repositories lib/git-status.mjs is tested
 * with (test/support/git-fixture), because the question "which copy is old" is
 * answered from the same three places — HEAD's tree, the index, the worktree — and
 * a fixture that only exercised one of them could not tell a correct answer from a
 * lucky one.
 *
 * The assertions are on the pair each group actually compares:
 *   staged     HEAD → index
 *   changes    index → worktree
 *   untracked  nothing → worktree
 * A wrong pairing still produces a plausible diff, so every case asserts the
 * *content* on both sides, not just that a diff came back.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { localDiff, localStatus, LOCAL_GROUPS } from '../lib/git-local.mjs'
import { createRepo } from './support/git-fixture.mjs'

const ORIGIN = '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:owner/name.git\n'

function repoWithOrigin() {
  const repo = createRepo({ config: ORIGIN })
  // `stage()`/`commit()` write the loose blob as well as the index entry (git
  // does the same: staging *is* putting content in the store), so a diff can read
  // the three copies without the test pre-seeding objects by hand.
  repo.commit({ 'README.md': 'one\ntwo\nthree\n' }, 'first')
  repo.ref('refs/remotes/origin/main', repo.tip())
  return repo
}

const texts = (diff) => diff.rows.map((row) => [row.type, row.left ? row.left.text : null, row.right ? row.right.text : null])

test('the three groups are the three copies: staged, not staged, untracked', () => {
  const repo = repoWithOrigin()
  try {
    repo.write('README.md', 'one\nTWO\nthree\n') // worktree only
    repo.write('added.txt', 'fresh\n')
    repo.stage(['README.md', 'added.txt'])
    repo.write('added.txt', 'fresh\nand more\n') // staged content differs again
    repo.write('notes.txt', 'untracked\n')

    const view = localStatus({ get: () => null }, repo.root)
    assert.equal(view.present, true)
    assert.equal(view.checked, true)
    assert.equal(view.reason, '')
    assert.deepEqual(view.groups.staged.map((entry) => `${entry.status} ${entry.path}`).sort(), ['added added.txt', 'modified README.md'])
    assert.deepEqual(view.groups.changes, [{ path: 'added.txt', status: 'modified' }])
    assert.deepEqual(view.groups.untracked.map((entry) => `${entry.status} ${entry.path}`), ['untracked notes.txt'])
    // HEAD is on the pushed branch, so nothing is ahead or behind.
    assert.equal(view.ahead, 0)
    assert.equal(view.behind, 0)
    assert.deepEqual(view.reasons, [1])
    assert.deepEqual(LOCAL_GROUPS, ['staged', 'changes', 'untracked'])
  } finally {
    repo.cleanup()
  }
})

test('group semantics are pinned to the contract, not to git status\'s wording', () => {
  assert.deepEqual([...LOCAL_GROUPS], ['staged', 'changes', 'untracked'])
})

test('a directory with no .git answers no-git, and never reads as clean', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-plain-'))
  try {
    const view = localStatus({ get: () => null }, dir)
    assert.equal(view.present, false)
    assert.equal(view.checked, false)
    assert.equal(view.reason, 'no-git')
    assert.equal(view.groups, undefined)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('no root at all is no-root, and the host default is only used when nothing explicit came in', () => {
  const repo = repoWithOrigin()
  try {
    const none = localStatus({ get: () => null }, '')
    assert.equal(none.reason, 'no-root')
    // Priority 2, exactly as lib/git-status.mjs:gitRootOf() defines it.
    const host = localStatus({ get: (name) => (name === 'workingDirectory' ? { defaultDirectory: repo.root } : null) }, '')
    assert.equal(host.present, true)
    assert.equal(host.root, repo.root)
  } finally {
    repo.cleanup()
  }
})

test('a bare repository answers bare: there is no worktree, so there is no check', () => {
  const repo = createRepo({ config: '[core]\n\tbare = true\n' })
  try {
    repo.commit({ 'a.txt': 'a\n' }, 'first')
    const view = localStatus({ get: () => null }, repo.root)
    assert.equal(view.present, true)
    assert.equal(view.bare, true)
    assert.equal(view.checked, false)
    assert.equal(view.reason, 'bare')
  } finally {
    repo.cleanup()
  }
})

test('changes compares the index against the worktree, not HEAD against the worktree', () => {
  const repo = repoWithOrigin()
  try {
    repo.write('README.md', 'one\ntwo\nthree\n')
    repo.stage(['README.md'])
    repo.write('README.md', 'one\ntwo\nTHREE\n')
    const answer = localDiff(repo.root, 'README.md', 'changes')
    assert.equal(answer.missing, false)
    assert.deepEqual(answer.sides, { left: 'present', right: 'present' })
    // One line changed: the staged copy is the "before", so only the third line moves.
    assert.deepEqual(texts(answer.diff), [
      ['context', 'one', 'one'],
      ['context', 'two', 'two'],
      ['del', 'three', null],
      ['add', null, 'THREE'],
    ])
    assert.deepEqual(answer.diff.counts, { add: 1, del: 1, context: 2 })
  } finally {
    repo.cleanup()
  }
})

test('staged compares HEAD\'s blob against the index, so an unstaged edit stays invisible there', () => {
  const repo = repoWithOrigin()
  try {
    repo.write('README.md', 'one\nTWO\nthree\n')
    repo.stage(['README.md'])
    repo.write('README.md', 'one\nTWO\nthree\nand a fourth line\n')
    const stagedAnswer = localDiff(repo.root, 'README.md', 'staged')
    assert.deepEqual(texts(stagedAnswer.diff), [
      ['context', 'one', 'one'],
      ['del', 'two', null],
      ['add', null, 'TWO'],
      ['context', 'three', 'three'],
    ])
    // The same file, the other group: the worktree has a line the index does not.
    const changes = localDiff(repo.root, 'README.md', 'changes')
    assert.deepEqual(texts(changes.diff), [['context', 'one', 'one'], ['context', 'TWO', 'TWO'], ['context', 'three', 'three'], ['add', null, 'and a fourth line']])
  } finally {
    repo.cleanup()
  }
})

test('an untracked file is compared against nothing, so every line is an add', () => {
  const repo = repoWithOrigin()
  try {
    repo.write('notes.txt', 'alpha\nbeta\n')
    const answer = localDiff(repo.root, 'notes.txt', 'untracked')
    assert.equal(answer.missing, false)
    assert.deepEqual(answer.sides, { left: 'absent', right: 'present' })
    assert.deepEqual(answer.diff.counts, { add: 2, del: 0, context: 0 })
    assert.equal(answer.diff.identical, false)
  } finally {
    repo.cleanup()
  }
})

test('a staged addition has no HEAD side, and a worktree deletion has no right side', () => {
  const repo = repoWithOrigin()
  try {
    repo.write('new.txt', 'hello\n')
    // `stage()` rewrites the whole index from the paths it is given, so README has
    // to be listed again or it would leave the index and be no group's member.
    repo.stage(['README.md', 'new.txt'])
    const added = localDiff(repo.root, 'new.txt', 'staged')
    assert.deepEqual(added.sides, { left: 'absent', right: 'present' })
    assert.deepEqual(added.diff.counts, { add: 1, del: 0, context: 0 })

    repo.remove('README.md')
    const deleted = localDiff(repo.root, 'README.md', 'changes')
    assert.deepEqual(deleted.sides, { left: 'present', right: 'absent' })
    assert.deepEqual(deleted.diff.counts, { add: 0, del: 3, context: 0 })
  } finally {
    repo.cleanup()
  }
})

test('a binary file is binary: the answer never pretends to diff it', () => {
  const repo = repoWithOrigin()
  try {
    fs.writeFileSync(path.join(repo.root, 'blob.bin'), Buffer.from([0x61, 0x00, 0x62]))
    repo.stage(['blob.bin'])
    assert.deepEqual(localDiff(repo.root, 'blob.bin', 'changes').diff, { binary: true })
  } finally {
    repo.cleanup()
  }
})

test('a file past the byte limit answers too-large instead of comparing a truncated side', () => {
  const repo = repoWithOrigin()
  try {
    const big = 'x'.repeat(1024 * 1024 + 8)
    repo.write('big.txt', big)
    repo.stage(['big.txt'])
    const answer = localDiff(repo.root, 'big.txt', 'changes')
    assert.equal(answer.diff.tooLarge, true)
    assert.equal(answer.diff.reason, 'bytes')
    assert.equal(answer.diff.rows, undefined)
  } finally {
    repo.cleanup()
  }
})

test('a path outside the repository, or a path in the wrong group, is refused rather than guessed', () => {
  const repo = repoWithOrigin()
  try {
    assert.equal(localDiff(repo.root, '../etc/passwd', 'changes').missing, true)
    assert.equal(localDiff(repo.root, '', 'changes').missing, true)
    // A tracked file is not untracked; a file nobody staged is not "not staged".
    assert.equal(localDiff(repo.root, 'README.md', 'untracked').missing, true)
    repo.write('notes.txt', 'x\n')
    assert.equal(localDiff(repo.root, 'notes.txt', 'changes').missing, true)
    // An unknown group falls back to the safe one instead of inventing a fourth.
    const fallback = localDiff(repo.root, 'README.md', 'nonsense')
    assert.equal(fallback.group, 'changes')
    assert.equal(fallback.missing, false)
  } finally {
    repo.cleanup()
  }
})

test('CRLF in the worktree against an LF blob is not a whole-file rewrite', () => {
  const repo = repoWithOrigin()
  try {
    // What a git-for-windows checkout actually looks like: the blob is LF, the file
    // on disk is CRLF, and only one line was edited.
    repo.write('README.md', 'one\r\ntwo\r\nTHREE\r\n')
    const answer = localDiff(repo.root, 'README.md', 'changes')
    assert.deepEqual(answer.diff.counts, { add: 1, del: 1, context: 2 })
  } finally {
    repo.cleanup()
  }
})
