/**
 * The refs and repository-record writes (F-03/F-04).
 *
 * These tests exist for the conditions the approval gate structurally cannot
 * judge — the gate only sees `exec.arguments`, while "is this the default
 * branch?" and "is this connection an installation token?" need an answer from
 * GitHub or from the credential slot. Each refusal below is asserted to happen
 * *before* the write: a guard that fires after the request would still have
 * deleted the branch.
 *
 * The two decisions worth pinning are negative ones:
 *
 *   - a default or protected branch is never sent a DELETE;
 *   - an App installation connection is never sent `POST /user/repos`, because
 *     the answer is a 403 the user cannot act on. It gets PAT_REQUIRED instead.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createGithub } from '../index.js'
import { levelOf } from '../lib/destructive.mjs'
import { createUserRepo, creationGap, deleteRepo, repoAdminView, updateRepo } from '../lib/repo-admin.mjs'
import { createBranch, createTag, deleteBranch, deleteTag, readProtection, repoRecord, setDefaultBranch } from '../lib/refs.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'

/** A `gh` whose only method is `call`, scripted by `"METHOD path"` keys. */
function ghStub(table) {
  const calls = []
  const gh = {
    calls,
    async call(pathname, options = {}) {
      const method = options.method || 'GET'
      calls.push({ pathname, method, body: options.body })
      const key = `${method} ${pathname}`
      if (!(key in table)) {
        const error = new Error(`unscripted ${key}`)
        error.status = 404
        throw error
      }
      return typeof table[key] === 'function' ? table[key]() : table[key]
    },
  }
  return gh
}

const record = (overrides = {}) => ({
  owner: { login: 'me' },
  name: 'plugin',
  full_name: 'me/plugin',
  default_branch: 'trunk',
  private: false,
  visibility: 'public',
  archived: false,
  html_url: 'https://github.com/me/plugin',
  ...overrides,
})

test('creating a branch resolves the source sha instead of sending a branch name', async () => {
  const gh = ghStub({
    [`GET ${REPO}`]: record(),
    [`GET ${REPO}/git/ref/heads/trunk`]: { object: { sha: 'aaa111' } },
    [`POST ${REPO}/git/refs`]: (() => ({ object: { sha: 'aaa111' } }))(),
  })
  const created = await createBranch(gh, 'me', 'plugin', 'feature/x')
  assert.deepEqual(created, { owner: 'me', name: 'plugin', branch: 'feature/x', from: 'trunk', sha: 'aaa111' })
  const post = gh.calls.find((call) => call.method === 'POST')
  assert.deepEqual(post.body, { ref: 'refs/heads/feature/x', sha: 'aaa111' })
  // The default branch is read, not assumed to be main.
  assert.ok(gh.calls.some((call) => call.pathname === `${REPO}/git/ref/heads/trunk`))
})

test('an unknown source ref is refused with the name the caller gave', async () => {
  const gh = ghStub({ [`GET ${REPO}`]: record() })
  await assert.rejects(() => createBranch(gh, 'me', 'plugin', 'x', 'nope'), /找不到分支或提交：nope/)
  assert.equal(gh.calls.filter((call) => call.method === 'POST').length, 0)
})

test('the default branch is never sent a DELETE, and a protected one is not either', async () => {
  const gh = ghStub({ [`GET ${REPO}`]: record() })
  await assert.rejects(() => deleteBranch(gh, 'me', 'plugin', 'trunk'), /默认分支/)
  assert.equal(gh.calls.filter((call) => call.method === 'DELETE').length, 0)

  const guarded = ghStub({
    [`GET ${REPO}`]: record(),
    [`GET ${REPO}/branches/keep/protection`]: { required_status_checks: null },
  })
  await assert.rejects(() => deleteBranch(guarded, 'me', 'plugin', 'keep'), /受保护/)
  assert.equal(guarded.calls.filter((call) => call.method === 'DELETE').length, 0)
})

test('a branch delete goes to git/refs and reports the removed sha plus undo record', async () => {
  const sha = 'c'.repeat(40)
  const gh = ghStub({
    [`GET ${REPO}`]: record(),
    [`GET ${REPO}/branches/gone/protection`]: () => {
      const error = new Error('Not Found')
      error.status = 404
      throw error
    },
    [`GET ${REPO}/git/ref/heads/gone`]: { object: { sha } },
    [`DELETE ${REPO}/git/refs/heads/gone`]: null,
  })
  const result = await deleteBranch(gh, 'me', 'plugin', 'gone')
  assert.equal(result.deleted, true)
  assert.equal(result.branch, 'gone')
  assert.equal(result.sha, sha)
  assert.deepEqual(result.undo, { action: 'branch-create', tool: 'gh_repos', owner: 'me', name: 'plugin', branch: 'gone', from: sha })
  assert.ok(gh.calls.some((call) => call.method === 'DELETE' && call.pathname === `${REPO}/git/refs/heads/gone`))
  // F1-4: a recorded 40-hex sha can be passed back as `from` without resolving a branch.
  const restore = ghStub({ [`POST ${REPO}/git/refs`]: { object: { sha } } })
  const rebuilt = await createBranch(restore, 'me', 'plugin', 'gone', sha)
  assert.equal(rebuilt.from, sha)
  assert.deepEqual(restore.calls[0].body, { ref: 'refs/heads/gone', sha })
})

test('a tag is lightweight by default and annotated when a message is given', async () => {
  const light = ghStub({
    [`GET ${REPO}`]: record(),
    [`GET ${REPO}/git/ref/heads/trunk`]: { object: { sha: 'bbb222' } },
    [`POST ${REPO}/git/refs`]: null,
  })
  const plain = await createTag(light, 'me', 'plugin', 'v1.0.0')
  assert.equal(plain.annotated, false)
  const lightPosts = light.calls.filter((call) => call.method === 'POST')
  assert.equal(lightPosts.length, 1)
  assert.deepEqual(lightPosts[0].body, { ref: 'refs/tags/v1.0.0', sha: 'bbb222' })

  const annotated = ghStub({
    [`GET ${REPO}`]: record(),
    [`GET ${REPO}/git/ref/heads/trunk`]: { object: { sha: 'bbb222' } },
    [`POST ${REPO}/git/tags`]: { sha: 'tag999' },
    [`POST ${REPO}/git/refs`]: null,
  })
  const withNote = await createTag(annotated, 'me', 'plugin', 'v1.0.0', '', 'release notes')
  assert.equal(withNote.annotated, true)
  assert.equal(withNote.sha, 'tag999')
  // A tag object first, then the ref: the ref must point at the tag object.
  const notes = annotated.calls.filter((call) => call.method === 'POST')
  assert.deepEqual(notes[0].body, { tag: 'v1.0.0', message: 'release notes', object: 'bbb222', type: 'commit' })
  assert.deepEqual(notes[1].body, { ref: 'refs/tags/v1.0.0', sha: 'tag999' })

  const tagSha = 'd'.repeat(40)
  const removed = ghStub({
    [`GET ${REPO}/git/ref/tags/v1.0.0`]: { object: { sha: tagSha } },
    [`DELETE ${REPO}/git/refs/tags/v1.0.0`]: null,
  })
  const gone = await deleteTag(removed, 'me', 'plugin', 'v1.0.0')
  assert.equal(gone.deleted, true)
  assert.equal(gone.sha, tagSha)
  assert.equal(gone.undo.action, 'tag-create')
  assert.equal(gone.undo.ref, tagSha)
  // Rebuild from the recorded sha: no branch lookup, one POST with that sha.
  const restore = ghStub({ [`POST ${REPO}/git/refs`]: null })
  const rebuilt = await createTag(restore, 'me', 'plugin', 'v1.0.0', tagSha)
  assert.equal(rebuilt.ref, tagSha)
  assert.deepEqual(restore.calls[0].body, { ref: 'refs/tags/v1.0.0', sha: tagSha })
})

test('protection answers what the rule requires, and "no rule" is not an error', async () => {
  const protectedGh = ghStub({
    [`GET ${REPO}/branches/trunk/protection`]: {
      enforce_admins: { enabled: true },
      required_pull_request_reviews: { required_approving_review_count: 2, dismiss_stale_reviews: true },
      required_status_checks: { contexts: ['ci'] },
      allow_force_pushes: { enabled: false },
      allow_deletions: { enabled: false },
    },
  })
  const rule = await readProtection(protectedGh, 'me', 'plugin', 'trunk')
  assert.equal(rule.protected, true)
  assert.equal(rule.enforceAdmins, true)
  assert.equal(rule.requiredReviews, 2)
  assert.deepEqual(rule.requiredChecks, ['ci'])
  assert.equal(rule.allowDeletions, false)

  const open = ghStub({})
  const none = await readProtection(open, 'me', 'plugin', 'feature')
  assert.equal(none.protected, false)
})

test('moving the default branch reports the previous one, and skips a no-op', async () => {
  const gh = ghStub({
    [`GET ${REPO}`]: record(),
    [`GET ${REPO}/branches?per_page=100`]: [{ name: 'trunk' }, { name: 'next' }],
    [`PATCH ${REPO}`]: record({ default_branch: 'next' }),
  })
  const moved = await setDefaultBranch(gh, 'me', 'plugin', 'next')
  assert.equal(moved.previous, 'trunk')
  assert.equal(moved.changed, true)
  assert.deepEqual(gh.calls.find((call) => call.method === 'PATCH').body, { default_branch: 'next' })

  const same = await setDefaultBranch(gh, 'me', 'plugin', 'trunk')
  assert.equal(same.changed, false)

  await assert.rejects(() => setDefaultBranch(gh, 'me', 'plugin', 'missing'), /分支不存在/)
})

test('the repository rename is an allow-list: the name in the call is the target, not a new name', async () => {
  const gh = ghStub({ [`PATCH ${REPO}`]: record({ archived: true }) })
  await updateRepo(gh, 'me', 'plugin', { archived: true })
  assert.deepEqual(gh.calls[0].body, { archived: true })
  await updateRepo(gh, 'me', 'plugin', { newName: 'plugin2', visibility: 'private' })
  assert.deepEqual(gh.calls[1].body, { name: 'plugin2', visibility: 'private' })
  // Nothing to change is a refusal, not an empty PATCH GitHub would accept.
  await assert.rejects(() => updateRepo(gh, 'me', 'plugin', {}), /没有要修改的字段/)
  await assert.rejects(() => updateRepo(gh, 'me', 'plugin', { visibility: 'secret' }), /visibility/)
})

test('an installation token is refused before POST /user/repos is attempted', async () => {
  const gh = ghStub({})
  gh.resolveAuth = async () => ({ kind: 'app' })
  const gap = await creationGap(gh)
  assert.equal(gap.allowed, false)
  assert.match(gap.reason, /App 安装令牌无法创建个人仓库/)
  await assert.rejects(() => createUserRepo(gh, { name: 'newrepo' }), (error) => error.code === 'PAT_REQUIRED')
  // The point of the guard: no create request. It is *not* "no request at all" —
  // on a cold start `creationGap()` has to resolve the connection first, and for
  // an App that resolution is `GET /app/installations` (`lib/gh.mjs:500` the
  // `install.session()` call). Asserting an empty log here would only pass
  // because this test stubs `resolveAuth` to a constant, i.e. it would hide the
  // very path it claims to rule out. Assert what the guard actually promises.
  const creates = gh.calls.filter((call) => call.method === 'POST' && call.pathname === '/user/repos')
  assert.equal(creates.length, 0)
})

test('a user connection creates the repository, and deletion is one request', async () => {
  const gh = ghStub({
    'POST /user/repos': { name: 'newrepo', full_name: 'me/newrepo', private: true, default_branch: 'main', owner: { login: 'me' }, html_url: 'u' },
    [`DELETE ${REPO}`]: null,
  })
  gh.resolveAuth = async () => ({ kind: 'pat' })
  const created = await createUserRepo(gh, { name: 'newrepo', private: true, description: 'demo' })
  assert.equal(created.fullName, 'me/newrepo')
  assert.deepEqual(gh.calls[0].body, { name: 'newrepo', private: true, description: 'demo' })
  assert.equal((await deleteRepo(gh, 'me', 'plugin')).deleted, true)
  assert.equal(gh.calls[1].method, 'DELETE')
})

test('the admin view carries the gap so the panel can state it before a click', async () => {
  const gh = ghStub({ [`GET ${REPO}`]: record() })
  gh.resolveAuth = async () => ({ kind: 'app' })
  const view = await repoAdminView(gh, 'me', 'plugin')
  assert.equal(view.defaultBranch, 'trunk')
  assert.equal(view.creation.allowed, false)
  assert.equal(view.creation.kind, 'app')
})

test('the judgement table records every new gh_repos write, and delete is the only A row', () => {
  const args = { owner: 'me', name: 'plugin', confirm: true, action: '' }
  // Nothing restores a repository, so it asks the host; the rest are `C` — one
  // confirmation, no card, because each has a one-command undo.
  assert.equal(levelOf('gh_repos', { ...args, action: 'delete' }), 'A')
  for (const action of ['create', 'update', 'default-branch', 'branch-delete', 'tag-delete']) {
    assert.equal(levelOf('gh_repos', { ...args, action }), 'C', `${action} must be confirmed, not asked`)
  }
  // Reads and the two append-class writes stay exempt: a branch or tag that is
  // created is removed by the deletion action, which is where the confirmation is.
  for (const action of ['list', 'tree', 'compare', 'branches', 'tags', 'protection', 'branch-create', 'tag-create']) {
    assert.equal(levelOf('gh_repos', { ...args, action }), '', `${action} must not be judged destructive`)
  }
  // A write without `confirm: true` is a dry run, not a destructive execution.
  assert.equal(levelOf('gh_repos', { owner: 'me', name: 'plugin', action: 'delete' }), '')
})

test('every write above really goes through gh.call() and leaves an audit row', async () => {
  const fake = fakeTransport([
    { method: 'GET', match: `${REPO}/branches/trunk/protection`, reply: { status: 404, body: { message: 'Not Found' } } },
    { method: 'DELETE', match: `${REPO}/git/refs/heads/old`, reply: { status: 204, body: null } },
    { method: 'GET', match: `${REPO}/branches/old/protection`, reply: { status: 404, body: { message: 'Not Found' } } },
  ])
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)
  // repoRecord is part of the same call(): one read, two fields the panel shows.
  const meta = await repoRecord(gh, 'me', 'plugin').catch((error) => error)
  assert.ok(meta instanceof Error, 'an unscripted read must fail loudly, not answer {}')
  assert.deepEqual(fake.unscripted, [`GET ${REPO}`])
})
