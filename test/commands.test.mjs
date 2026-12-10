/**
 * The command registry (F-01) and the four search scopes.
 *
 * The point of these tests is the property the palette is specified on: **the
 * rows are generated from the registered tool surface, not listed by hand.** So
 * the fixture the D-03 snapshot check already pins — `tools.snapshot.json`, the
 * definitions captured from the running module — is fed to `commandCatalog()`
 * here, and the assertions are counted from it rather than written down. A tool
 * added to the surface makes these tests fail until the catalog covers it, which
 * is exactly what a hand-written list would have hidden.
 *
 * The search half asserts the two things a caller can silently lose: which
 * endpoint a scope reaches (that is the contract), and that the text is
 * URL-encoded on the way (a `#` or `&` in a query must not change the request).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { commandCatalog, filterCommands, invocationOf } from '../lib/commands.mjs'
import { SEARCH_SCOPES, search } from '../lib/search.mjs'
import { createGithub } from '../index.js'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const DEFINITIONS = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'tools.snapshot.json'), 'utf8').replace(/^\uFEFF/, ''),
).tools

/** Every `action` the fixture's definitions declare. */
function actionCount(definitions) {
  return definitions.reduce((total, definition) => {
    const properties = definition.parameters && definition.parameters.properties
    const action = properties && properties.action
    return total + (action && Array.isArray(action.enum) ? action.enum.length : 0)
  }, 0)
}

test('the catalog is generated from the registered surface, one entry per tool and per action', () => {
  const entries = commandCatalog(DEFINITIONS)
  const tools = entries.filter((entry) => entry.kind === 'tool')
  const actions = entries.filter((entry) => entry.kind === 'action')
  // Counted, not written down: the fixture is the same one gates.mjs uses.
  assert.equal(tools.length, DEFINITIONS.length)
  assert.equal(actions.length, actionCount(DEFINITIONS))
  assert.deepEqual(
    tools.map((entry) => entry.tool).sort(),
    DEFINITIONS.map((definition) => definition.name).sort(),
  )
  // Stable, unique ids: a `:` line addresses an entry, so two rows cannot share one.
  assert.equal(new Set(entries.map((entry) => entry.id)).size, entries.length)
  for (const entry of entries) {
    assert.ok(entry.summary.length > 0, `${entry.id} has no summary`)
    assert.ok(['console', 'repo', 'plugin'].includes(entry.group), `${entry.id} has no group`)
    assert.ok(['overview', 'repos', 'inbox', 'activity', 'settings'].includes(entry.view), `${entry.id} opens no panel page`)
  }
})

test('a definition the catalog has never seen still produces rows', () => {
  // The map in lib/commands.mjs is a navigation fallback, not a list of known
  // tools: an unknown tool must still appear (on the overview page) instead of
  // vanishing from the palette.
  const entries = commandCatalog([
    { name: 'gh_future', description: 'A tool this build does not know. Second sentence.', parameters: { properties: { action: { enum: ['one', 'two'] } }, required: ['action'] } },
  ])
  assert.deepEqual(entries.map((entry) => entry.id), ['gh_future', 'gh_future#one', 'gh_future#two'])
  assert.equal(entries[0].view, 'overview')
  assert.equal(entries[0].summary, 'A tool this build does not know.')
  assert.deepEqual(entries[0].args, [])
  assert.equal(invocationOf(entries[1]), 'gh_future action=one')
})

test('invocationOf names the tool, its action and the arguments it must carry', () => {
  const entries = commandCatalog(DEFINITIONS)
  const write = entries.find((entry) => entry.id === 'gh_files#write')
  assert.equal(write.tool, 'gh_files')
  assert.equal(write.action, 'write')
  // F-05: `path` stopped being schema-required the moment `gh_files` grew
  // `action=commit`, which names several paths and no single one — each action
  // now asks (`needArgs`) for what it uses. So the spelling carries no argument
  // for this definition, and that is the honest answer rather than a `<path>`
  // that a commit could not fill in correctly.
  assert.equal(invocationOf(write), 'gh_files action=write')
  assert.ok(!invocationOf(write).includes('action=<action>'))
  // A definition whose required list still names an argument keeps printing it.
  const read = commandCatalog([
    { name: 'gh_future', description: 'x', parameters: { properties: { action: { enum: ['go'] } }, required: ['action', 'path'] } },
  ]).find((entry) => entry.id === 'gh_future#go')
  assert.equal(invocationOf(read), 'gh_future action=go path=<path>')
})

test('filterCommands needs every token to match, and an empty query keeps the order', () => {
  const entries = commandCatalog(DEFINITIONS)
  assert.deepEqual(filterCommands(entries, ''), entries.slice(0, 40))
  const repo = filterCommands(entries, 'repos branch')
  assert.ok(repo.length > 0)
  assert.ok(repo.every((entry) => `${entry.id} ${entry.title}`.toLowerCase().includes('branch')))
  assert.equal(filterCommands(entries, 'nosuchtoken').length, 0)
  // Two tokens from different fields must both match, not either.
  assert.equal(filterCommands(entries, 'gh_repos nosuchtoken').length, 0)
})

function github(script) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)
  return { fake, gh }
}

const reply = (body) => ({ body })

test('each scope reaches its own endpoint, and the query is encoded', async () => {
  const { fake, gh } = github([
    { method: 'GET', match: '/search/issues', reply: reply({ total_count: 1, items: [{ number: 4, title: 'bug', state: 'open', html_url: 'u', repository_url: 'https://api.github.com/repos/me/plugin' }] }) },
    { method: 'GET', match: '/search/repositories', reply: reply({ total_count: 1, items: [{ full_name: 'me/plugin', private: false, stargazers_count: 3, html_url: 'u' }] }) },
    { method: 'GET', match: '/search/commits', reply: reply({ total_count: 1, items: [{ sha: 'abcdef1234', html_url: 'u', commit: { message: 'fix: x\n\nbody', author: { name: 'me', date: '2026-01-01T00:00:00Z' } }, repository: { full_name: 'me/plugin' } }] }) },
    { method: 'GET', match: '/search/users', reply: reply({ total_count: 1, items: [{ login: 'me', type: 'User', html_url: 'u', score: 1 }] }) },
  ])

  const issues = await search(gh, 'issues', 'crash & burn', { limit: 5 })
  assert.equal(issues.scope, 'issues')
  assert.deepEqual(issues.items[0], { number: 4, title: 'bug', state: 'open', pull: false, repo: 'me/plugin', user: '', updatedAt: '', htmlUrl: 'u' })
  const users = await search(gh, 'users', 'me')
  assert.equal(users.items[0].login, 'me')
  const repositories = await search(gh, 'repositories', 'plugin')
  assert.equal(repositories.items[0].fullName, 'me/plugin')
  const commits = await search(gh, 'commits', 'fix')
  // A commit message is a subject on the list surface, not the whole body.
  assert.equal(commits.items[0].subject, 'fix: x')
  assert.equal(commits.items[0].short ?? commits.items[0].sha.slice(0, 7), 'abcdef1')

  const paths = fake.calls.map((call) => call.pathname)
  assert.deepEqual(paths, ['/search/issues', '/search/users', '/search/repositories', '/search/commits'])
  const url = new URL(fake.calls[0].url)
  assert.equal(url.searchParams.get('q'), 'crash & burn')
  assert.equal(url.searchParams.get('per_page'), '5')
  assert.deepEqual(fake.unscripted, [])
})

test('the scope set is closed, and an empty query never becomes a request', async () => {
  const { fake, gh } = github([])
  assert.deepEqual([...SEARCH_SCOPES], ['issues', 'repositories', 'commits', 'users'])
  await assert.rejects(() => search(gh, 'code', 'x'), /未知搜索范围/)
  await assert.rejects(() => search(gh, 'issues', '   '), /搜索词不能为空/)
  // The two refusals happen before the gate: no request may be attempted.
  assert.deepEqual(fake.calls, [])
})
