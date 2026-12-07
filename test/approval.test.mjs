/**
 * D-12 · destructive tools go through the host's approval seam.
 *
 * Two layers are tested here, and the boundary between them is stated on purpose:
 *
 *   - **What this bundle controls.** The `tools/pre-execute` decision (ask or
 *     allow), the degrade when the composition mounted no ApprovalService, and
 *     the `approval` field the write audit row carries. All of it is asserted
 *     against the shipped modules.
 *   - **What the host controls.** Turning `ask` into an approval card and mapping
 *     `rejected` / `cancelled` / `unavailable` to `APPROVAL_*` happens inside the
 *     installed `dsh-tools` pipeline (`pipeline.js:386-397`, `:618-639`). A plugin
 *     cannot import that pipeline (it needs a live Tools service and an agent), so
 *     `hostPrepare()` below is a faithful, explicitly labelled replica of that
 *     mapping. The real approval card is the manual step in docs/SELF-TEST.md.
 *
 * The point of the replica is the assertion the plan asks for: when the seam says
 * no, the tool body never runs, so `fakeTransport.calls` is empty — no GitHub
 * request is sent and no write audit row is written.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createGithub } from '../index.js'
import { createApprovalGate, usingApproval } from '../lib/approval.mjs'
import { readAudit } from '../lib/gh.mjs'
import { createTools } from '../lib/tools.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'
const SNAPSHOT = path.join(import.meta.dirname, 'fixtures', 'tools.snapshot.json')
const mergeArgs = (number = 7) => ({ owner: 'me', name: 'plugin', number, confirm: true, method: 'squash' })

/** The tool surface as the running module registers it (D-03 snapshot). */
function registeredTools() {
  return JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8').replace(/^\uFEFF/, '')).tools
}

function toolByName(name) {
  const found = registeredTools().find((tool) => tool.name === name)
  assert.ok(found, `${name} is not registered any more`)
  return found
}

/** A `gh` stub for the tool bodies: no sockets, no credentials. */
function stubGh(overrides = {}) {
  return {
    resolveAuth: async () => ({ kind: 'pat', token: 'test-token' }),
    capabilitiesOf: () => ({ repoWrite: true, issueWrite: true, pullWrite: true, workflowsWrite: true }),
    updateIssue: async () => ({ number: 1, state: 'open', title: 't', labels: [], assignees: [], htmlUrl: '' }),
    call: async () => {
      throw new Error('this stub never talks to GitHub')
    },
    ...overrides,
  }
}

function toolsFor(gh, approval) {
  return createTools({
    gh,
    cfg: testConfig(),
    jobs: {},
    compat: () => ({}),
    app: { ui: {} },
    resolveDir: (dir) => dir,
    discover: async () => ({}),
    transport: {},
    approval,
    bridgeStatus: () => ({}),
    webOrigin: () => '',
    attachIndexToMarket: async () => ({}),
  })
}

/** A real createGithub over the fake transport, wired to a PAT. */
function liveGithub(script, options = {}) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } }, ...options })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)
  return { fake, host, gh }
}

/**
 * A replica of the host's `prepare()` → `serviceAsk()` mapping
 * (dsh-tools/lib/pipeline.js:386-397, :618-639), reduced to what the plugin layer
 * can observe: only `allowed-once` lets the tool body run.
 */
async function hostPrepare({ decision, outcome, run }) {
  if (decision.kind !== 'ask') return run()
  if (outcome === 'allowed-once') return run()
  return { denied: `APPROVAL_${String(outcome).toUpperCase()}` }
}

test('the pre-execute gate asks the host for a destructive call and allows the rest', () => {
  const host = fakeCtx({ approval: 'allowed-once' })
  const gate = createApprovalGate(host.ctx)

  const merge = gate.decide({ name: 'gh_pull_merge', arguments: mergeArgs(7) })
  assert.equal(merge.kind, 'ask')
  // The reason is what the audit page and the approval card read.
  assert.match(merge.reason, /merge pull request me\/plugin#7/)
  assert.match(merge.displayReason, /合并 PR me\/plugin#7/)
  assert.equal(host.approvalRequests.length, 0, 'the plugin must not call approval.request() itself')

  // gh_batch: only a confirmed run is a real execution.
  assert.equal(gate.decide({ name: 'gh_batch', arguments: { op: 'close', targets: [{ owner: 'me', name: 'p' }], confirm: true } }).kind, 'ask')
  assert.equal(gate.decide({ name: 'gh_batch', arguments: { op: 'close', targets: [] } }).kind, 'allow')
  // gh_issue_update: closing asks, reopening does not.
  assert.equal(gate.decide({ name: 'gh_issue_update', arguments: { owner: 'me', name: 'plugin', number: 1, state: 'closed' } }).kind, 'ask')
  assert.equal(gate.decide({ name: 'gh_issue_update', arguments: { owner: 'me', name: 'plugin', number: 1, state: 'open' } }).kind, 'allow')
  assert.equal(gate.decide({ name: 'gh_issue_update', arguments: { owner: 'me', name: 'plugin', number: 1, labels: ['bug'] } }).kind, 'allow')
  // The plugin tools ask when they are confirmed.
  assert.equal(gate.decide({ name: 'plugin_publish', arguments: { dir: 'x', owner: 'me', repo: 'plugin', confirm: true } }).kind, 'ask')
  assert.equal(gate.decide({ name: 'plugin_release_asset', arguments: { dir: 'x', owner: 'me', repo: 'plugin' } }).kind, 'allow')
  // Everything else is not this gate's business: reads and one create.
  for (const name of ['gh_status', 'gh_issues', 'gh_issue_create', 'gh_file_write', 'plugin_preflight']) {
    assert.equal(gate.decide({ name, arguments: { owner: 'me', name: 'plugin', confirm: true } }).kind, 'allow')
  }
  // A waterfall listener that does not own the decision returns next().
  let nexted = 0
  gate.handler({ name: 'gh_issues', arguments: {} }, () => {
    nexted += 1
    return { kind: 'allow' }
  })
  assert.equal(nexted, 1)

  // The model has to be told what a refusal looks like: the three host codes are
  // in every destructive tool's description.
  for (const name of ['gh_pull_merge', 'gh_actions_rerun', 'gh_batch', 'gh_workflow_dispatch', 'gh_issue_update', 'plugin_publish', 'plugin_npm_publish', 'plugin_release_asset']) {
    const description = toolByName(name).description
    assert.match(description, /APPROVAL_REJECTED/, `${name} does not mention APPROVAL_REJECTED`)
    assert.match(description, /APPROVAL_UNAVAILABLE/, `${name} does not mention APPROVAL_UNAVAILABLE`)
  }
})

test('without an approval service the gate degrades, the tool still needs confirm, and the audit says unavailable', async () => {
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } }, approvalAvailable: false })
  const gate = createApprovalGate(host.ctx)
  // Degraded, not locked: `ask` here would be denied fail-closed by the host.
  assert.equal(gate.available(), false)
  assert.equal(gate.decide({ name: 'gh_pull_merge', arguments: mergeArgs(3) }).kind, 'allow')
  assert.equal(gate.markerFor('gh_pull_merge', mergeArgs(3)), 'unavailable')
  assert.equal(gate.status().degraded, true)
  assert.match(gate.status().reason, /confirm: true/)

  // The tool bodies still refuse without confirm: that is the fallback the plan
  // asks for. Confirmed tools carry it in `required`, gh_issue_update only when
  // it closes (reopening is not destructive).
  for (const name of ['gh_pull_merge', 'gh_actions_rerun', 'gh_batch', 'gh_workflow_dispatch', 'plugin_publish', 'plugin_npm_publish', 'plugin_release_asset']) {
    assert.ok(toolByName(name).parameters.required.includes('confirm'), `${name} lost its confirm requirement`)
  }
  const issueUpdate = toolByName('gh_issue_update')
  assert.ok(!issueUpdate.parameters.required.includes('confirm'), 'gh_issue_update must not require confirm for a label edit')
  assert.ok(issueUpdate.parameters.properties.confirm, 'gh_issue_update lost its confirm parameter')

  // The marker reaches the audit row through the one write exit.
  const fake = fakeTransport([{ method: 'PUT', match: `${REPO}/pulls/3/merge`, reply: { body: { merged: true, sha: 'abc' } } }])
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)
  await usingApproval(gate.markerFor('gh_pull_merge', mergeArgs(3)), () => gh.mergePull('me', 'plugin', 3, 'squash'))
  const rows = await readAudit({ limit: 200, action: 'pulls/3/merge' })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, true)
  assert.equal(rows[0].approval, 'unavailable')

  // And the closing path refuses without confirm before it reaches the network.
  const tools = toolsFor(stubGh(), gate)
  const update = tools.find((tool) => tool.name === 'gh_issue_update')
  await assert.rejects(() => update.execute({ owner: 'me', name: 'plugin', number: 1, state: 'closed' }), /confirm: true/)
  // Reopening needs no confirm, and the write path is reached.
  const reopened = await update.execute({ owner: 'me', name: 'plugin', number: 1, state: 'open' })
  assert.equal(reopened.state, 'open')
})

test('a rejected approval never reaches the tool, so nothing is sent', async () => {
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } }, approval: 'rejected' })
  const gate = createApprovalGate(host.ctx)
  const fake = fakeTransport([{ method: 'PUT', match: `${REPO}/pulls/9/merge`, reply: { body: { merged: true } } }])
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)

  const decision = gate.decide({ name: 'gh_pull_merge', arguments: mergeArgs(9) })
  assert.equal(decision.kind, 'ask')
  // The seam answers 'rejected' → the host denies before execute runs.
  const result = await hostPrepare({
    decision,
    outcome: 'rejected',
    run: () => gate.run('gh_pull_merge', mergeArgs(9), () => gh.mergePull('me', 'plugin', 9, 'squash')),
  })
  assert.deepEqual(result, { denied: 'APPROVAL_REJECTED' })
  assert.equal(fake.calls.length, 0, 'a denied merge sent a request')
  assert.deepEqual(fake.unscripted, [], 'a denied merge reached an unscripted request')
  assert.deepEqual(await readAudit({ limit: 200, action: 'pulls/9/merge' }), [])
})

test('allowed-once runs the merge exactly once and records the channel', async () => {
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } }, approval: 'allowed-once' })
  const gate = createApprovalGate(host.ctx)
  const fake = fakeTransport([{ method: 'PUT', match: `${REPO}/pulls/7/merge`, reply: { body: { merged: true, sha: 'abc123' } } }])
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat' }), fake)

  const decision = gate.decide({ name: 'gh_pull_merge', arguments: mergeArgs(7) })
  const merged = await hostPrepare({
    decision,
    outcome: 'allowed-once',
    run: () => gate.run('gh_pull_merge', mergeArgs(7), () => gh.mergePull('me', 'plugin', 7, 'squash')),
  })
  assert.equal(merged.merged, true)
  // Exactly one merge request, and it is the endpoint GitHub documents.
  assert.equal(fake.count('PUT', `${REPO}/pulls/7/merge`), 1)
  const rows = await readAudit({ limit: 200, action: 'pulls/7/merge' })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].approval, 'allowed-once')
  assert.equal(rows[0].ok, true)
})
