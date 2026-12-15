/**
 * The judgement table itself (docs/decisions/0003).
 *
 * Three things are asserted here, and each one is a bug that a list of tool
 * names could not have caught:
 *
 *   1. **The condition is part of the row.** `gh_batch` with `op=reopen` is the
 *      undo of `op=close`; asking there means asking "may I undo?".
 *   2. **`asksFor` never names a tool that is not registered.** It is generated
 *      from the table and filtered against the registry, so the 41→18 rename
 *      cannot leave a stale name behind for the agent to call.
 *   3. **The gate and the ledger read the same intent.** `intentFor()` is the one
 *      function both use, so an approval card and a queued proposal cannot
 *      describe the same action differently.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { ASKS_FOR_FORMAT, JUDGEMENT_TABLE, asksForEntries, intentFor, levelOf, rowFor } from '../lib/destructive.mjs'

/** Today's surface, taken from the fixture the D-03 snapshot check compares against. */
const REGISTRY = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'tools.snapshot.json'), 'utf8').replace(/^\uFEFF/, ''),
).tools

/**
 * The 41 names the surface had before docs/decisions/0002, as *definitions*: the
 * five names that were reused (`gh_issues`, `gh_pulls`, `gh_actions`,
 * `gh_releases`, `plugin_publish`) carry no `action` property, which is exactly
 * what tells `modernSpelling()` that a call to them is the old tool.
 */
const LEGACY = [
  'gh_status', 'gh_auth', 'gh_audit', 'gh_repos', 'gh_tree', 'gh_file_read', 'gh_file_write',
  'gh_issues', 'gh_issue_create', 'gh_issue_comment', 'gh_pulls', 'gh_pull_create', 'gh_pull_merge',
  'gh_actions', 'gh_actions_rerun', 'gh_pull_detail', 'gh_pull_comment', 'gh_pull_review', 'gh_issue_update',
  'gh_workflows', 'gh_workflow_dispatch', 'gh_actions_log', 'gh_notifications', 'gh_notifications_read',
  'gh_code_search', 'gh_releases', 'gh_commits', 'gh_compare', 'gh_board', 'gh_batch', 'gh_ui',
  'plugin_discover', 'plugin_preflight', 'plugin_publish', 'plugin_publish_status', 'plugin_release_asset',
  'plugin_npm_publish', 'plugin_market_index', 'plugin_market_attach', 'plugin_market_probe', 'plugin_market_readiness',
].map((name) => ({ name, parameters: { properties: {} } }))

/** The 18 names docs/decisions/0002 will register, with their `action` enums. */
const TARGET = [
  ['gh_status', null],
  ['gh_auth', ['start', 'installations', 'select', 'use', 'pat-set', 'pat-clear', 'oauth-start', 'oauth-clear', 'device-start', 'device-poll', 'capabilities']],
  ['gh_audit', ['list', 'export']],
  ['gh_repos', ['list', 'tree', 'compare', 'branches', 'tags', 'protection', 'branch-create', 'branch-delete', 'tag-create', 'tag-delete', 'default-branch', 'update', 'create', 'delete', 'secrets', 'secret-set', 'secret-delete', 'variables', 'variable-set', 'variable-delete']],
  ['gh_files', ['read', 'write']],
  ['gh_issues', ['list', 'board', 'create', 'comment', 'update', 'label-create', 'label-update', 'label-delete', 'milestones', 'milestone-create', 'milestone-update', 'milestone-delete']],
  ['gh_projects', ['list', 'add', 'set-field', 'remove']],
  ['gh_pulls', ['list', 'detail', 'create', 'comment', 'review', 'merge', 'gate', 'update-branch', 'draft', 'revert']],
  ['gh_actions', ['runs', 'workflows', 'log', 'rerun', 'dispatch']],
  ['gh_notifications', ['list', 'mark_read']],
  ['gh_code_search', null],
  ['gh_releases', ['list', 'create', 'asset']],
  ['gh_commits', ['list', 'diff']],
  ['gh_discussions', ['list', 'detail', 'comment', 'answer', 'close', 'create', 'delete']],
  ['gh_gists', ['list', 'detail', 'create', 'update', 'delete']],
  ['gh_batch', null],
  ['gh_ui', null],
  ['gh_approvals', ['list', 'approve', 'reject']],
  ['plugin_publish', ['discover', 'preflight', 'publish', 'status', 'resume']],
  ['plugin_release', ['asset', 'npm_status', 'npm_publish']],
  ['plugin_market', ['index', 'attach', 'probe', 'readiness']],
].map(([name, actions]) => ({
  name,
  parameters: { properties: actions ? { action: { type: 'string', enum: actions } } : {} },
}))

const MERGE = { owner: 'me', name: 'plugin', number: 7, confirm: true, method: 'squash' }

test('the table has the 23 A rows, one inherited row and the C rows that were taken off the ask list', () => {
  const levels = JUDGEMENT_TABLE.map((row) => row.level)
  // F-03 added the thirteenth A row (gh_repos#delete, nothing restores a
  // repository), five C rows (the reversible gh_repos writes) and F-05/F-06 three
  // more (file delete, multi-file commit, thread resolve — each with a documented
  // undo, which is what keeps them off the ask list). F-11/F-08 added four more A
  // rows (label delete, milestone delete, update-branch, revert — 0003 §1.10/§1.11)
  // and five C rows (the reversible taxonomy writes and the draft flip).
  // F-07 added one more A row (a secret's value can never be read back, so a
  // deleted secret cannot be restored) and two C rows (a variable's value is
  // readable before the write, so both variable writes have a tool-side undo).
  // F-07b adds one A row (the overwrite half of secret-set — the same
  // unreadable-value harm) and one C row (creating a name destroys nothing).
  // F-12 adds two A rows (a closed discussion leaves every open list and `reopen`
  // is not exposed; a deleted gist has no restore endpoint) and three C rows (the
  // answer flip, and the two gist writes whose old state is read back first).
  // The Projects v2 / discussion-delete batch adds two more A rows (a deleted
  // discussion takes every reply with it and GitHub has no restore endpoint; a
  // removed project item loses the field values nothing can list afterwards) and
  // two C rows (an appended item, and a field write that reads `previous` first).
  assert.equal(levels.filter((level) => level === 'A').length, 23)
  assert.equal(levels.filter((level) => level === 'inherit').length, 1)
  assert.equal(levels.filter((level) => level === 'C').length, 27)
  // Every A row the gate can judge is unconditional or has a single condition
  // value, because the asksFor spelling has to name exactly one value.
  for (const row of JUDGEMENT_TABLE.filter((entry) => entry.level === 'A' && entry.gate)) {
    assert.ok(!row.cond || row.cond.values.length === 1, `${row.id} has an ambiguous condition`)
  }
  // 0003 §1.2: the protected-branch half of a file write is not a gate row.
  assert.equal(rowFor('gh_files', { action: 'write', owner: 'me', name: 'p' }).level, 'C')
  assert.equal(rowFor('gh_files', { action: 'read', owner: 'me', name: 'p' }), null)
})

test('a destructive call is judged by tool x action x condition, in both spellings', () => {
  // The target surface: the action inside the tool decides.
  assert.equal(levelOf('gh_pulls', { ...MERGE, action: 'merge' }), 'A')
  assert.equal(levelOf('gh_pulls', { ...MERGE, action: 'list' }), '')
  assert.equal(levelOf('gh_issues', { action: 'update', state: 'closed', owner: 'me', name: 'p', number: 1 }), 'A')
  assert.equal(levelOf('gh_issues', { action: 'update', state: 'open', owner: 'me', name: 'p', number: 1 }), 'C')
  assert.equal(levelOf('gh_batch', { op: 'close', confirm: true, targets: [] }), 'A')
  assert.equal(levelOf('gh_batch', { op: 'rerun', confirm: true, targets: [] }), 'A')
  // 0003 §1.5: the three reversible ops come off the ask list.
  for (const op of ['label', 'comment', 'reopen']) {
    assert.equal(levelOf('gh_batch', { op, confirm: true, targets: [] }), 'C', `op=${op} must not ask`)
  }
  // 0003 §1.14: removing an item is A (its field values die with it and nothing
  // lists them afterwards), while the two reversible Projects writes are C. A dry
  // run reaches neither, and creating a discussion is a new entry: no row at all.
  const item = { owner: 'me', name: 'p', project: 4, itemId: 'PVTI_x' }
  assert.equal(levelOf('gh_projects', { action: 'remove', ...item, confirm: true }), 'A')
  assert.equal(levelOf('gh_projects', { action: 'remove', ...item }), '')
  assert.equal(levelOf('gh_projects', { action: 'add', owner: 'me', name: 'p', project: 4, content: { number: 1 } }), 'C')
  assert.equal(levelOf('gh_projects', { action: 'set-field', ...item, field: 'Status', value: { text: 'x' } }), 'C')
  assert.equal(levelOf('gh_projects', { action: 'list', owner: 'me', name: 'p', project: 4 }), '')
  assert.equal(levelOf('gh_discussions', { action: 'delete', owner: 'me', name: 'p', number: 9, confirm: true }), 'A')
  assert.equal(levelOf('gh_discussions', { action: 'delete', owner: 'me', name: 'p', number: 9 }), '')
  assert.equal(levelOf('gh_discussions', { action: 'create', owner: 'me', name: 'p', title: 't' }), '')
  // 0003 §1.6: approving a proposal never opens a second card.
  assert.equal(levelOf('gh_approvals', { action: 'approve', id: 'abc' }), 'inherit')
  assert.equal(intentFor('gh_approvals', { action: 'approve', id: 'abc' }), null)
  // 0003 §1.1: the whole auth cluster stays exempt.
  for (const action of ['start', 'oauth-start', 'device-poll', 'pat-clear']) {
    assert.equal(levelOf('gh_auth', { action }), '', `gh_auth#${action} must stay exempt`)
  }

  // Today's spelling reaches the same row through `legacy`.
  assert.equal(levelOf('gh_pull_merge', MERGE), 'A')
  assert.equal(levelOf('gh_issue_update', { owner: 'me', name: 'p', number: 1, state: 'closed' }), 'A')
  assert.equal(levelOf('gh_issue_update', { owner: 'me', name: 'p', number: 1, state: 'open' }), 'C')
  assert.equal(levelOf('gh_issue_update', { owner: 'me', name: 'p', number: 1, labels: ['bug'] }), 'C')
  assert.equal(levelOf('gh_batch', { op: 'close', targets: [] }), '', 'a dry run is not a destructive execution')

  // A read that shares a name with a destructive row stays exempt.
  assert.equal(levelOf('gh_issues', { owner: 'me', name: 'p' }), '')
  assert.equal(levelOf('gh_releases', { owner: 'me', name: 'p' }), '')
  assert.equal(levelOf('', {}), '')
  assert.equal(levelOf('gh_pull_merge', null), '')

  // `plugin_publish` is the same name in both eras, so the call decides: no
  // `action` is today's single-purpose tool, `action=resume` is the target one.
  assert.equal(levelOf('plugin_publish', { owner: 'me', repo: 'p', confirm: true }), 'A')
  assert.equal(levelOf('plugin_publish', { action: 'publish', owner: 'me', repo: 'p', confirm: true }), 'A')
  assert.equal(levelOf('plugin_publish', { action: 'resume', owner: 'me', repo: 'p', confirm: true }), 'A')
  assert.equal(levelOf('plugin_publish', { action: 'status', owner: 'me', repo: 'p' }), '')
})

test('intentFor keeps the reason and displayReason the approval card reads', () => {
  const merge = intentFor('gh_pull_merge', MERGE)
  assert.match(merge.reason, /merge pull request me\/plugin#7/)
  assert.match(merge.displayReason, /合并 PR me\/plugin#7/)
  // The same call under the target spelling describes itself identically, apart
  // from the tool name the publish reason carries.
  assert.equal(intentFor('gh_pulls', { ...MERGE, action: 'merge' }).reason, merge.reason)
  assert.equal(intentFor('gh_batch', { op: 'close', confirm: true, targets: [{}, {}] }).reason, 'batch close over 2 target(s)')
  assert.equal(intentFor('gh_issue_update', { owner: 'me', name: 'p', number: 3, state: 'closed' }).reason, 'close me/p#3')
  // 0003 §1.14's trap: a removed item is named by its `itemId` on the board, not by
  // the `owner/name#number` of the issue it points at — a card that names the wrong
  // object is worse than no card.
  const remove = intentFor('gh_projects', { action: 'remove', owner: 'me', name: 'p', project: 4, itemId: 'PVTI_x', confirm: true })
  assert.equal(remove.reason, 'remove item PVTI_x from project #4')
  assert.equal(remove.displayReason, '把条目 PVTI_x 从项目 #4 移除——条目上的字段值会一起消失（确认名：me/p）')
  assert.equal(remove.confirmName, 'me/p')
  const discard = intentFor('gh_discussions', { action: 'delete', owner: 'me', name: 'p', number: 9, confirm: true })
  assert.equal(discard.reason, 'delete discussion #9 in me/p')
  assert.match(discard.displayReason, /整条讨论与回复一起消失/)
  // A C row never claims an approval channel.
  assert.equal(intentFor('gh_pull_review', { event: 'APPROVE', number: 1 }), null)
})

test('asksFor is generated from the table and never names an unregistered tool', () => {
  assert.equal(ASKS_FOR_FORMAT, '<tool>[#<action>][:<key>=<value>]')

  // The pre-rename surface: the legacy spelling, no action segment, conditions kept.
  assert.deepEqual(asksForEntries(LEGACY), [
    'gh_actions_rerun',
    'gh_batch:op=close',
    'gh_batch:op=rerun',
    'gh_issue_update:state=closed',
    'gh_pull_merge',
    'gh_workflow_dispatch',
    'plugin_npm_publish',
    'plugin_publish',
    'plugin_release_asset',
  ])

  // The target surface: the same table, the 23 entries of 0003 §3.2, in order.
  assert.deepEqual(asksForEntries(TARGET), [
    'gh_actions#dispatch',
    'gh_actions#rerun',
    'gh_batch:op=close',
    'gh_batch:op=rerun',
    // F-12: a closed discussion leaves every open list (no `reopen` action), and a
    // deleted gist has no restore endpoint.
    'gh_discussions#close',
    // A deleted discussion takes every reply with it, and GitHub has no restore
    // endpoint (0003 §1.14).
    'gh_discussions#delete',
    'gh_gists#delete',
    'gh_issues#label-delete',
    'gh_issues#milestone-delete',
    'gh_issues#update:state=closed',
    // A removed project item loses the field values that nothing can list
    // afterwards; the issue itself stays (0003 §1.14).
    'gh_projects#remove',
    'gh_pulls#merge',
    'gh_pulls#revert',
    'gh_pulls#update-branch',
    'gh_releases#asset',
    'gh_releases#create',
    'gh_repos#delete',
    'gh_repos#secret-delete',
    // F-07b: the overwrite half of secret-set, the one that destroys a value.
    'gh_repos#secret-set:overwrite=true',
    'plugin_publish#publish',
    'plugin_publish#resume',
    'plugin_release#asset',
    'plugin_release#npm_publish',
  ])

  // And the surface this bundle really ships produces exactly those 13 — the
  // fixture is the registered surface, so this is the assertion that would catch
  // a rename that reached the code but not the table.
  assert.deepEqual(asksForEntries(REGISTRY), asksForEntries(TARGET))

  // An unknown registry reports nothing rather than guessing: a name the agent
  // cannot call is worse than an empty list.
  assert.deepEqual(asksForEntries([]), [])
  assert.deepEqual(asksForEntries(undefined), [])
  // A name-only registry cannot prove that `gh_issues` carries an `action`, so it
  // resolves to today's spelling instead of inventing `gh_issues#update`.
  assert.ok(asksForEntries(LEGACY.map((tool) => tool.name)).includes('gh_issue_update:state=closed'))
  // The protected-branch row and the inherited row are not in either list.
  for (const entry of [...asksForEntries(LEGACY), ...asksForEntries(TARGET)]) {
    assert.ok(!entry.startsWith('gh_files'), 'gh_files must never reach asksFor')
    assert.ok(!entry.startsWith('gh_approvals'), 'gh_approvals must never reach asksFor')
  }
})
