/**
 * `gh_projects` — repository-level Projects v2 (docs/decisions/0002 §8.10).
 *
 * Six claims are pinned here, each one a place where the feature could silently
 * do the wrong thing:
 *
 *   1. **A board read is a read.** `list` goes through `call()` with
 *      `kind: 'query'`, so `readOnly: true` does not refuse it, it demands no
 *      capability and no audit row appears — the failure mode that made
 *      `POST /graphql` a write for a whole round (0002 §8.3).
 *   2. **`add` resolves the content id itself.** The caller names an issue or a
 *      pull request by number; a free `contentId` would be GraphQL's id space in
 *      the caller's hands (0006 §2.1).
 *   3. **`set-field` echoes the value it replaces, in the shape `value` takes**,
 *      read through the same `ProjectItems` document `list` answers with. That
 *      round trip is the only reason the action is reversible.
 *   4. **A value that cannot be read is not invented.** An empty field reports
 *      `previous: null` / `previousReadable: false` and the write proceeds; a
 *      field that *has* a value this tool cannot express is refused with zero
 *      writes, because `previous` would otherwise be a lie.
 *   5. **`remove` reads before it deletes** and returns the snapshot: the item's
 *      field values disappear with it, so the answer is the only record.
 *   6. **A GraphQL refusal is a failure.** HTTP 200 + `errors[]` throws and lands
 *      in the audit trail as `ok: false` (lib/gh.mjs:366-372), never as a
 *      successful write.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createGithub } from '../index.js'
import { readAudit } from '../lib/gh.mjs'
import { addProjectItem, listProjectItems, removeProjectItem, setProjectField } from '../lib/projects.mjs'
import { createTools } from '../lib/tools.mjs'
import { createWorkspace } from '../lib/workspace.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = { owner: 'me', name: 'plugin' }

function github(script, config = {}) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat', ...config }), fake)
  return { fake, gh }
}

// `times: 1` on purpose: every entry matches `/graphql`, so without a cap the first
// one would answer every call in the test and the read-then-write sequence would
// never be exercised (the fake picks the first *unused* match).
const graphql = (data, times = 1) => ({ method: 'POST', match: '/graphql', times, reply: { body: { data } } })
const graphqlError = (message) => ({
  method: 'POST',
  match: '/graphql',
  times: 1,
  reply: { body: { data: null, errors: [{ message }] } },
})

const statusValue = (optionId, name) => ({
  __typename: 'ProjectV2ItemFieldSingleSelectValue',
  field: { id: 'PVTSSF_status', name: 'Status' },
  optionId,
  name,
})
const noteValue = (text) => ({ __typename: 'ProjectV2ItemFieldTextValue', field: { id: 'PVTF_note', name: 'Note' }, text })

const boardItem = (id, number, values = []) => ({
  id,
  content: { __typename: 'Issue', number, title: `Issue ${number}`, url: `https://github.com/me/plugin/issues/${number}` },
  fieldValues: { totalCount: values.length, nodes: values },
})

/** `Repository.projectV2` as one page of items plus the field list a name resolves against. */
const board = (items) => ({
  repository: {
    projectV2: {
      id: 'PVT_board',
      number: 4,
      title: 'Roadmap',
      fields: { nodes: [{ id: 'PVTSSF_status', name: 'Status' }, { id: 'PVTF_note', name: 'Note' }] },
      items: { totalCount: items.length, pageInfo: { endCursor: 'CUR1', hasNextPage: false }, nodes: items },
    },
  },
})

const mutations = (fake) => fake.bodies('POST', '/graphql').filter((body) => /^mutation/m.test(body.query))

test('a board read is a read: read-only mode allows it, it demands no capability and writes no audit row', async () => {
  const { fake, gh } = github([graphql(board([boardItem('PVTI_1', 7, [statusValue('opt_todo', 'Todo')])]))], {
    readOnly: true,
  })
  // The call options are the contract here: `kind` is what makes the POST a read,
  // and a capability on a read would be a write permission demanded for nothing.
  const seen = []
  const original = gh.call
  gh.call = async (pathname, options) => {
    seen.push({ pathname, ...options })
    return original(pathname, options)
  }
  const page = await listProjectItems(gh, REPO.owner, REPO.name, 4, { limit: 5, cursor: 'CUR0' })
  assert.equal(page.project.number, 4)
  assert.equal(page.project.id, 'PVT_board')
  assert.equal(page.totalCount, 1)
  assert.equal(page.returned, 1)
  assert.equal(page.pageInfo.cursor, 'CUR1')
  assert.equal(page.pageInfo.hasNextPage, false)
  assert.equal(page.items[0].id, 'PVTI_1')
  assert.equal(page.items[0].contentType, 'issue')
  assert.equal(page.items[0].number, 7)
  assert.equal(page.items[0].fields[0].field, 'Status')
  assert.equal(page.items[0].fields[0].value, 'opt_todo')
  // One page only: the cursor that came in, the size that was asked for.
  const sent = fake.bodies('POST', '/graphql')[0]
  assert.equal(sent.variables.number, 4)
  assert.equal(sent.variables.first, 5)
  assert.equal(sent.variables.after, 'CUR0')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].kind, 'query')
  assert.equal('capability' in seen[0], false)
  assert.deepEqual(seen[0].scope, { owner: 'me', repo: 'plugin' })
  assert.deepEqual(await readAudit({ action: 'ProjectItems', limit: 10 }), [])
})

test('add resolves the content id first, then sends addProjectV2ItemById with the resolved ids', async () => {
  const { fake, gh } = github([
    graphql({ repository: { projectV2: { id: 'PVT_board' }, issue: { id: 'I_7' }, pullRequest: null } }),
    graphql({ addProjectV2ItemById: { item: { id: 'PVTI_9' } } }),
  ])
  const result = await addProjectItem(gh, REPO.owner, REPO.name, 4, { type: 'issue', number: 7 })
  assert.equal(result.itemId, 'PVTI_9')
  assert.equal(result.added, true)
  assert.equal(result.contentType, 'issue')
  assert.equal(result.number, 7)
  const bodies = fake.bodies('POST', '/graphql')
  assert.equal(bodies.length, 2)
  // The read names both candidates, so one request answers "is #7 an issue or a PR".
  assert.match(bodies[0].query, /issue\(number: \$content\)/)
  assert.match(bodies[0].query, /pullRequest\(number: \$content\)/)
  assert.deepEqual(bodies[0].variables, { owner: 'me', name: 'plugin', number: 4, content: 7 })
  assert.match(bodies[1].query, /addProjectV2ItemById/)
  assert.deepEqual(bodies[1].variables, { projectId: 'PVT_board', contentId: 'I_7' })
  const rows = await readAudit({ action: 'graphql addProjectV2ItemById', limit: 10 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, true)
  assert.equal(rows[0].action, 'POST graphql addProjectV2ItemById')
})

test('add takes a pull request too, and refuses a number that is not there', async () => {
  const { fake, gh } = github([
    graphql({ repository: { projectV2: { id: 'PVT_board' }, issue: null, pullRequest: { id: 'PR_8' } } }),
    graphql({ addProjectV2ItemById: { item: { id: 'PVTI_10' } } }),
  ])
  const ok = await addProjectItem(gh, REPO.owner, REPO.name, 4, { type: 'pull_request', number: 8 })
  assert.equal(ok.contentType, 'pull_request')
  assert.deepEqual(fake.bodies('POST', '/graphql')[1].variables, { projectId: 'PVT_board', contentId: 'PR_8' })

  const missing = github([graphql({ repository: { projectV2: { id: 'PVT_board' }, issue: null, pullRequest: null } })])
  await assert.rejects(
    () => addProjectItem(missing.gh, REPO.owner, REPO.name, 4, { type: 'issue', number: 99 }),
    (error) => error.code === 'NOT_FOUND' && /#99/.test(error.message),
  )
  assert.deepEqual(mutations(missing.fake), [])
})

test('set-field reads the old value through the same items query and returns it as a replayable previous', async () => {
  const { fake, gh } = github([
    graphql(board([boardItem('PVTI_1', 7, [statusValue('opt_todo', 'Todo'), noteValue('old note')])])),
    graphql({ updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1' } } }),
  ])
  const result = await setProjectField(gh, REPO.owner, REPO.name, 4, {
    itemId: 'PVTI_1',
    field: 'Status',
    value: { singleSelectOptionId: 'opt_done' },
  })
  assert.equal(result.fieldId, 'PVTSSF_status')
  assert.equal(result.field, 'Status')
  assert.equal(result.previousReadable, true)
  // `previous` is already in the shape `value` takes, so sending it back undoes it.
  assert.deepEqual(result.previous, { singleSelectOptionId: 'opt_todo' })
  const bodies = fake.bodies('POST', '/graphql')
  // The write-before read is the same document `list` uses, with a page big enough
  // to find the item (`ITEM_PAGE`), and it names no item id of its own.
  assert.match(bodies[0].query, /projectV2\(number: \$number\)/)
  assert.deepEqual(bodies[0].variables, { owner: 'me', name: 'plugin', number: 4, first: 100, after: null })
  assert.match(bodies[1].query, /updateProjectV2ItemFieldValue/)
  assert.deepEqual(bodies[1].variables, {
    projectId: 'PVT_board',
    itemId: 'PVTI_1',
    fieldId: 'PVTSSF_status',
    value: { singleSelectOptionId: 'opt_done' },
  })
  const rows = await readAudit({ action: 'graphql updateProjectV2ItemFieldValue', limit: 10 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, true)
})

test('set-field on an empty field writes and reports previousReadable: false instead of inventing a value', async () => {
  const { fake, gh } = github([
    graphql(board([boardItem('PVTI_1', 7)])),
    graphql({ updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1' } } }),
  ])
  const result = await setProjectField(gh, REPO.owner, REPO.name, 4, { itemId: 'PVTI_1', field: 'Note', value: 'first note' })
  assert.equal(result.previous, null)
  assert.equal(result.previousReadable, false)
  // A bare string is boxed as text; the mutation still went out.
  assert.deepEqual(fake.bodies('POST', '/graphql')[1].variables.value, { text: 'first note' })
  assert.equal(mutations(fake).length, 1)
})

test('set-field refuses an old value it cannot read, and sends no mutation', async () => {
  const unreadable = {
    __typename: 'ProjectV2ItemFieldLabelValue',
    field: { id: 'PVTSSF_status', name: 'Status' },
    labels: { nodes: [{ name: 'bug' }] },
  }
  const { fake, gh } = github([graphql(board([boardItem('PVTI_1', 7, [unreadable])]))])
  await assert.rejects(
    () => setProjectField(gh, REPO.owner, REPO.name, 4, { itemId: 'PVTI_1', field: 'Status', value: 'x' }),
    (error) => error.code === 'NOT_FOUND' && /读不出来/.test(error.message),
  )
  assert.deepEqual(mutations(fake), [])
})

test('set-field refuses when the item is not on the page it read, and when a value would be lost unseen', async () => {
  const absent = github([graphql(board([boardItem('PVTI_2', 8)]))])
  await assert.rejects(
    () => setProjectField(absent.gh, REPO.owner, REPO.name, 4, { itemId: 'PVTI_1', field: 'Status', value: 'x' }),
    (error) => error.code === 'NOT_FOUND' && /PVTI_1/.test(error.message),
  )
  assert.deepEqual(mutations(absent.fake), [])

  // `fieldValues(first: 20)` cannot see the 21st value, so "the field is unset"
  // is not provable and the write is refused rather than sent blind.
  const truncated = boardItem('PVTI_1', 7, [noteValue('a')])
  truncated.fieldValues.totalCount = 21
  const hidden = github([graphql(board([truncated]))])
  await assert.rejects(
    () => setProjectField(hidden.gh, REPO.owner, REPO.name, 4, { itemId: 'PVTI_1', field: 'Status', value: 'x' }),
    (error) => error.code === 'NOT_FOUND' && /1\/21/.test(error.message),
  )
  assert.deepEqual(mutations(hidden.fake), [])
})

test('a field name that matches two fields is refused, never first-one-wins', async () => {
  const twin = {
    repository: {
      projectV2: {
        id: 'PVT_board',
        number: 4,
        title: 'Roadmap',
        fields: { nodes: [{ id: 'PVTF_a', name: 'Note' }, { id: 'PVTF_b', name: 'Note' }] },
        items: { totalCount: 1, pageInfo: { endCursor: '', hasNextPage: false }, nodes: [boardItem('PVTI_1', 7)] },
      },
    },
  }
  const { fake, gh } = github([graphql(twin)])
  await assert.rejects(
    () => setProjectField(gh, REPO.owner, REPO.name, 4, { itemId: 'PVTI_1', field: 'Note', value: 'x' }),
    (error) => error.code === 'INVALID' && /命中 2 个字段/.test(error.message),
  )
  assert.deepEqual(mutations(fake), [])
})

test('remove reads the field values before it deletes and returns the snapshot', async () => {
  const { fake, gh } = github([
    graphql(board([boardItem('PVTI_1', 7, [statusValue('opt_todo', 'Todo'), noteValue('old note')])])),
    graphql({ deleteProjectV2Item: { deletedItemId: 'PVTI_1' } }),
  ])
  const result = await removeProjectItem(gh, REPO.owner, REPO.name, 4, 'PVTI_1')
  assert.equal(result.removed, true)
  assert.equal(result.itemId, 'PVTI_1')
  assert.equal(result.previousReadable, true)
  // The snapshot is the only record of the status / custom values that vanish with
  // the item; each entry carries the value in the shape set-field would take.
  assert.deepEqual(result.previous, [
    { fieldId: 'PVTSSF_status', field: 'Status', value: { singleSelectOptionId: 'opt_todo' } },
    { fieldId: 'PVTF_note', field: 'Note', value: { text: 'old note' } },
  ])
  assert.equal(result.lostFieldValues, result.previous)
  assert.deepEqual(fake.bodies('POST', '/graphql')[1].variables, { projectId: 'PVT_board', itemId: 'PVTI_1' })
  const rows = await readAudit({ action: 'graphql deleteProjectV2Item', limit: 10 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, true)
  assert.equal(rows[0].action, 'POST graphql deleteProjectV2Item')
})

test('remove does not delete an item it could not read', async () => {
  const { fake, gh } = github([graphql(board([boardItem('PVTI_2', 8)]))])
  await assert.rejects(
    () => removeProjectItem(gh, REPO.owner, REPO.name, 4, 'PVTI_1'),
    (error) => error.code === 'NOT_FOUND' && /PVTI_1/.test(error.message),
  )
  assert.deepEqual(mutations(fake), [])
})

test('the arguments are checked before anything is sent', async () => {
  const { fake, gh } = github([])
  // No project number: the doc's locator is the number the board URL shows, and a
  // PVT_… id or a guess is refused rather than tried.
  await assert.rejects(() => listProjectItems(gh, REPO.owner, REPO.name, undefined), /需要 project/)
  await assert.rejects(() => listProjectItems(gh, REPO.owner, REPO.name, 'PVT_board'), /需要 project/)
  await assert.rejects(
    () => setProjectField(gh, REPO.owner, REPO.name, 4, { field: 'Status', value: 'x' }),
    /需要 itemId/,
  )
  // Two value keys, an unknown key, an empty string and "no value at all" are all
  // refused before the write-before read — clearing a field is not this tool.
  for (const value of [{ text: 'a', number: 1 }, { nope: 'a' }, '   ', undefined]) {
    await assert.rejects(
      () => setProjectField(gh, REPO.owner, REPO.name, 4, { itemId: 'PVTI_1', field: 'Status', value }),
      /value/,
    )
  }
  await assert.rejects(
    () => addProjectItem(gh, REPO.owner, REPO.name, 4, { number: 0 }),
    /content/,
  )
  await assert.rejects(
    () => addProjectItem(gh, REPO.owner, REPO.name, 4, { type: 'gist', number: 1 }),
    /content.type 只能是/,
  )
  assert.deepEqual(fake.calls, [])
})

/* ---------------- the tool layer: the workspace default and confirm ---------------- */

function toolsFor(gh, workspace) {
  return createTools({
    gh,
    cfg: testConfig(),
    jobs: {},
    compat: () => ({}),
    app: { ui: {} },
    resolveDir: (dir) => dir,
    discover: async () => ({}),
    transport: {},
    approval: { run: (_name, _args, execute) => execute(), status: () => ({}) },
    proposalsOf: () => null,
    workspace,
    bridgeStatus: () => ({}),
    webOrigin: () => '',
    attachIndexToMarket: async () => ({}),
  })
}

test('owner and name may be omitted together and the bound workspace answers', async () => {
  const { fake, gh } = github([graphql(board([boardItem('PVTI_1', 7)]))])
  const { ctx } = fakeCtx()
  const workspace = createWorkspace({ ctx, cfg: {} })
  await workspace.bind('bound-owner', 'bound-name')
  const tool = toolsFor(gh, workspace).find((entry) => entry.name === 'gh_projects')
  assert.ok(tool, 'gh_projects is not registered')
  const page = await tool.execute({ action: 'list', project: 4 })
  assert.deepEqual(page.resolved, { owner: 'bound-owner', name: 'bound-name', source: 'workspace' })
  assert.equal(page.owner, 'bound-owner')
  const sent = fake.bodies('POST', '/graphql')[0]
  assert.equal(sent.variables.owner, 'bound-owner')
  assert.equal(sent.variables.name, 'bound-name')
})

test('an unbound workspace is refused, and half a pair is refused, before a request', async () => {
  const { fake, gh } = github([])
  const { ctx } = fakeCtx()
  const tool = toolsFor(gh, createWorkspace({ ctx, cfg: {} })).find((entry) => entry.name === 'gh_projects')
  await assert.rejects(() => tool.execute({ action: 'list', project: 4 }), /WORKSPACE_UNSET/)
  await assert.rejects(() => tool.execute({ action: 'list', project: 4, owner: 'me' }), /必须同时给出/)
  assert.deepEqual(fake.calls, [])
})

test('set-field and remove need confirm: true and refuse before the write-before read', async () => {
  const { fake, gh } = github([])
  const { ctx } = fakeCtx()
  const tool = toolsFor(gh, createWorkspace({ ctx, cfg: {} })).find((entry) => entry.name === 'gh_projects')
  for (const args of [
    { action: 'set-field', owner: REPO.owner, name: REPO.name, project: 4, itemId: 'PVTI_1', field: 'Status', value: 'x' },
    { action: 'remove', owner: REPO.owner, name: REPO.name, project: 4, itemId: 'PVTI_1' },
  ]) {
    await assert.rejects(() => tool.execute(args), /confirm: true/)
  }
  assert.deepEqual(fake.calls, [])
})

test('a GraphQL refusal is an error and the audit row says the write failed', async () => {
  const { fake, gh } = github([
    graphql(board([boardItem('PVTI_1', 7, [statusValue('opt_todo', 'Todo')])])),
    graphqlError('Resource not accessible by integration'),
  ])
  await assert.rejects(
    () => removeProjectItem(gh, REPO.owner, REPO.name, 4, 'PVTI_1'),
    (error) => error.code === 'INVALID' && /Resource not accessible/.test(error.message),
  )
  // The successful delete earlier in this file wrote its own row, so the assertion
  // is about the *failed* one: a GraphQL rejection must never read back as success.
  const failed = await readAudit({ action: 'graphql deleteProjectV2Item', ok: false, limit: 10 })
  assert.equal(failed.length, 1)
  assert.equal(failed[0].detail, 'graphql errors')
  assert.equal(fake.count('POST', '/graphql'), 2)
})
