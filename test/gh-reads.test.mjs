/**
 * The reads the 18-tool surface added (docs/decisions/0002 §5).
 *
 * Every one of them is a *new* capability, not a rename: before this batch
 * `gh_repos#branches` and `gh_commits#diff` had no implementation at all, and
 * the list endpoints answered with a hard-coded `per_page`. These tests pin the
 * two things a caller can silently lose here — the query string that actually
 * reaches GitHub, and what the answer says when a limit cut it.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createGithub } from '../index.js'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'

function handler(script) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)
  return { fake, gh }
}

/** The query string of the last call whose pathname matches. */
function queryOf(fake, pattern) {
  const call = [...fake.calls].reverse().find((item) => (pattern instanceof RegExp ? pattern.test(item.pathname) : item.pathname === pattern))
  assert.ok(call, `no call for ${pattern}`)
  return new URL(call.url).searchParams
}

test('the branch list reports the protection flag GitHub answers with', async () => {
  const { fake, gh } = handler([
    {
      method: 'GET',
      match: `${REPO}/branches`,
      reply: {
        body: [
          { name: 'main', protected: true, commit: { sha: 'aaa' } },
          { name: 'feature/x', protected: false, commit: { sha: 'bbb' } },
        ],
      },
    },
  ])
  const branches = await gh.listBranches('me', 'plugin')
  assert.deepEqual(branches.items, [
    { name: 'main', protected: true, sha: 'aaa' },
    { name: 'feature/x', protected: false, sha: 'bbb' },
  ])
  assert.equal(branches.returned, 2)
  assert.deepEqual(fake.unscripted, [])
})

test('a single commit diff carries the per-file patches', async () => {
  const { fake, gh } = handler([
    {
      method: 'GET',
      match: `${REPO}/commits/abc123`,
      reply: {
        body: {
          sha: 'abc1234',
          html_url: 'https://github.com/me/plugin/commit/abc1234',
          commit: { message: 'fix: x', author: { name: 'me', date: '2026-01-01T00:00:00Z' } },
          stats: { additions: 2, deletions: 1, total: 3 },
          files: [{ filename: 'a.txt', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }],
        },
      },
    },
  ])
  const diff = await gh.commitDiff('me', 'plugin', 'abc123')
  assert.equal(diff.short, 'abc1234')
  assert.equal(diff.message, 'fix: x')
  assert.deepEqual(diff.stats, { additions: 2, deletions: 1, total: 3 })
  assert.equal(diff.files.length, 1)
  assert.match(diff.files[0].patch, /\n\+b$/)
  // A sha is required: an empty one must not become a request for the whole history.
  await assert.rejects(() => gh.commitDiff('me', 'plugin', '  '), /sha/)
  assert.deepEqual(fake.unscripted, [])
})

test('the list reads send the limit, and the issue filters, as query parameters', async () => {
  const { fake, gh } = handler([
    { method: 'GET', match: `${REPO}/issues`, reply: { body: [] } },
    { method: 'GET', match: `${REPO}/pulls`, reply: { body: [] } },
    { method: 'GET', match: `${REPO}/actions/runs`, reply: { body: { workflow_runs: [] } } },
    { method: 'GET', match: `${REPO}/releases`, reply: { body: [] } },
    { method: 'GET', match: `${REPO}/commits`, reply: { body: [] } },
  ])

  await gh.listIssues('me', 'plugin', 'all', { limit: 80, assignee: 'octocat', labels: ['bug', 'p1'] })
  const issues = queryOf(fake, `${REPO}/issues`)
  assert.equal(issues.get('state'), 'all')
  assert.equal(issues.get('per_page'), '80')
  assert.equal(issues.get('assignee'), 'octocat')
  assert.equal(issues.get('labels'), 'bug,p1')

  await gh.listPulls('me', 'plugin', 'closed', { limit: 5 })
  assert.equal(queryOf(fake, `${REPO}/pulls`).get('per_page'), '5')

  await gh.listRuns('me', 'plugin', { limit: 42 })
  assert.equal(queryOf(fake, `${REPO}/actions/runs`).get('per_page'), '42')

  await gh.listReleases('me', 'plugin', { limit: 7 })
  assert.equal(queryOf(fake, `${REPO}/releases`).get('per_page'), '7')

  await gh.listCommits('me', 'plugin', { ref: 'main', path: 'src/index.js', limit: 3 })
  const commits = queryOf(fake, `${REPO}/commits`)
  assert.equal(commits.get('sha'), 'main')
  assert.equal(commits.get('path'), 'src/index.js')
  assert.equal(commits.get('per_page'), '3')

  // A limit above the endpoint ceiling is clamped here, not silently truncated
  // by GitHub into a smaller answer than the caller asked for.
  await gh.listIssues('me', 'plugin', 'open', { limit: 500 })
  assert.equal(queryOf(fake, `${REPO}/issues`).get('per_page'), '100')
})

test('a repository limit cuts the answer and says how much it hid', async () => {
  const { gh } = handler([
    {
      method: 'GET',
      match: '/installation/repositories',
      reply: {
        body: {
          total_count: 3,
          repositories: [
            { id: 1, full_name: 'me/a', owner: { login: 'me' }, name: 'a' },
            { id: 2, full_name: 'me/b', owner: { login: 'me' }, name: 'b' },
            { id: 3, full_name: 'other/c', owner: { login: 'other' }, name: 'c' },
          ],
        },
      },
    },
  ])
  const cut = await gh.listRepositories('me', 1)
  assert.equal(cut.matched, 2)
  assert.equal(cut.returned, 1)
  assert.equal(cut.items[0].fullName, 'me/a')
})

test('a tree limit never claims the tree was complete', async () => {
  const entries = Array.from({ length: 5 }, (_, index) => ({ path: `f${index}.txt`, type: 'blob', size: 1, sha: `s${index}` }))
  const { gh } = handler([
    { method: 'GET', match: REPO, reply: { body: { default_branch: 'main' } } },
    { method: 'GET', match: `${REPO}/git/trees/main`, reply: { body: { tree: entries, truncated: false } } },
  ])
  const cut = await gh.readTree('me', 'plugin', undefined, 2)
  assert.equal(cut.returned, 2)
  assert.equal(cut.truncated, true, 'a cut tree must report itself as truncated')

  const whole = await gh.readTree('me', 'plugin', undefined, 10)
  assert.equal(whole.returned, 5)
  assert.equal(whole.truncated, false, 'a tree that was not cut must not claim truncation')
})
