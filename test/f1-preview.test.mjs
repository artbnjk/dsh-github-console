/**
 * F1 (0010): read-only preview, confirmName and panel preview/confirm gates.
 *
 * Asserts the promises that matter: preview sends zero GitHub requests, writes
 * no audit row and never opens an approval; a missing/mismatched confirmName is
 * rejected before any request or audit row; the table carries preview,
 * confirmPhrase and honest undo metadata for all 23 A rows; and the panel
 * preview route is read-only while panel destructive writes enforce confirmName.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createGithub } from '../index.js'
import { createApprovalGate } from '../lib/approval.mjs'
import { normalizeConfig } from '../lib/context.mjs'
import {
  JUDGEMENT_TABLE,
  asksForEntries,
  confirmNameFor,
  confirmRequirementFor,
  isPreviewCall,
  previewForCall,
} from '../lib/destructive.mjs'
import { readAudit } from '../lib/gh.mjs'
import { createJobStore } from '../lib/jobs.mjs'
import { createPanel } from '../lib/panel.mjs'
import { createTools } from '../lib/tools.mjs'
import { createWorkspace } from '../lib/workspace.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'

useTempAuditHome()

const BRIDGE_TOKEN = 'f'.repeat(64)

function toolsWith(gh, approval = { run: async (_name, _args, execute) => execute(), status: () => ({ asksFor: [] }) }) {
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
    proposalsOf: () => null,
    workspace: {
      read: async () => ({ owner: '', name: '', source: '', boundAt: '', gitRoot: '' }),
      resolve: async (args) => ({ args, owner: args.owner, name: args.name, source: 'args' }),
    },
    bridgeStatus: () => ({}),
    webOrigin: () => '',
    attachIndexToMarket: async () => ({}),
  })
}

function recorder() {
  const state = { status: 0, body: '' }
  return {
    state,
    writeHead(status) {
      state.status = status
      return this
    },
    end(chunk) {
      if (chunk !== undefined) state.body = String(chunk)
    },
  }
}

function panelWith(config, script = []) {
  const { ctx } = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const cfg = normalizeConfig({ ...testConfig({ authMode: 'pat' }), ...config })
  const transport = fakeTransport(script)
  const gh = createGithub(ctx, cfg, transport)
  const app = { ui: {}, bridge: { token: BRIDGE_TOKEN, tokenPromise: null, attached: false } }
  const workspace = createWorkspace({ ctx, cfg })
  const panel = createPanel({ ctx, cfg, gh, compat: null, jobs: createJobStore(), app, resolveDir: () => '', discover: () => [], transport, workspace })
  return { panel, transport }
}

async function post(panel, pathname, body) {
  const { Readable } = await import('node:stream')
  const response = recorder()
  const request = Object.assign(Readable.from([JSON.stringify(body)]), {
    method: 'POST',
    url: pathname,
    headers: { authorization: `Bearer ${BRIDGE_TOKEN}` },
  })
  await panel.handleHttp(request, response, new URL(`http://127.0.0.1${pathname}`))
  return { status: response.state.status, json: JSON.parse(response.state.body || '{}') }
}

test('every A row carries preview, confirmPhrase, undo capability and hint; asksFor stays 23', () => {
  const rows = JUDGEMENT_TABLE.filter((row) => row.level === 'A')
  assert.equal(rows.length, 23)
  for (const row of rows) {
    assert.ok(row.preview && row.preview.trim(), `${row.id} has no preview`)
    assert.ok(row.confirmPhrase && row.confirmPhrase.trim(), `${row.id} has no confirmPhrase`)
    assert.ok(['full', 'partial', 'manual', 'none'].includes(row.undo), `${row.id} has an unknown undo capability`)
    assert.ok(row.undoHint && row.undoHint.trim(), `${row.id} has no undoHint`)
  }
  // Representative phrases: repository actions use owner/name, gists the gist id,
  // batch the unique target repositories (falling back to owner/name).
  assert.equal(confirmNameFor('gh_pulls', { action: 'merge', owner: 'me', name: 'plugin', confirm: true }), 'me/plugin')
  assert.equal(confirmNameFor('gh_gists', { action: 'delete', gistId: 'abc123', confirm: true }), 'abc123')
  assert.equal(confirmNameFor('gh_batch', { op: 'close', targets: [{ owner: 'me', name: 'p' }, { owner: 'me', name: 'q' }], confirm: true }), 'me/p, me/q')
  assert.equal(confirmRequirementFor('gh_projects', { action: 'remove', owner: 'me', name: 'plugin', project: 4, itemId: 'PVTI_x' }).level, 'A')
  // The same 23 asksFor entries as before F1 (measured against the registered surface).
  const registry = JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'tools.snapshot.json'), 'utf8').replace(/^\uFEFF/, ''),
  ).tools
  assert.equal(asksForEntries(registry).length, 23)
  // Examples of honest irreversibility.
  assert.equal(JUDGEMENT_TABLE.find((row) => row.id === 'gh_repos#delete').undo, 'none')
  assert.equal(JUDGEMENT_TABLE.find((row) => row.id === 'gh_pulls#merge').undo, 'none')
  assert.equal(JUDGEMENT_TABLE.find((row) => row.id === 'gh_batch:op=close').undo, 'full')
})

test('preview is read-only: no GitHub request, no approval, no audit row', async () => {
  const calls = []
  const gh = {
    call: async (...args) => {
      calls.push(args)
      throw new Error('preview must not call gh.call')
    },
    mergePull: async () => {
      calls.push('mergePull')
      return { merged: true }
    },
  }
  let approvalRuns = 0
  const tools = toolsWith(gh, {
    run: async (_name, _args, execute) => {
      approvalRuns += 1
      return execute()
    },
    status: () => ({ asksFor: [] }),
  })
  const before = (await readAudit({ limit: 500 })).length
  const repos = tools.find((tool) => tool.name === 'gh_repos')
  const preview = await repos.execute({ action: 'delete', owner: 'me', name: 'plugin', preview: true })
  assert.equal(preview.dryRun, true)
  assert.equal(preview.preview, true)
  assert.equal(preview.destructive, true)
  assert.equal(preview.level, 'A')
  assert.equal(preview.target, 'me/plugin')
  assert.equal(preview.confirm.confirmName, 'me/plugin')
  assert.equal(preview.confirm.nameRequired, true)
  assert.equal(preview.undo.capability, 'none')
  assert.match(preview.undo.hint, /备份/)
  assert.equal(preview.wouldSend, false)
  assert.equal(preview.audited, false)
  assert.equal(preview.approvalAsked, false)
  assert.equal(calls.length, 0)
  assert.equal(approvalRuns, 0)
  assert.equal((await readAudit({ limit: 500 })).length, before)

  // `dryRun` is an alias on other tools, but never on plugin_release#npm_publish,
  // whose `dryRun` means the workflow's own --dry-run input.
  const pulls = tools.find((tool) => tool.name === 'gh_pulls')
  const alias = await pulls.execute({ action: 'merge', owner: 'me', name: 'plugin', number: 7, dryRun: true })
  assert.equal(alias.dryRun, true)
  assert.equal(alias.confirm.confirmName, 'me/plugin')
  assert.equal(calls.length, 0)
  assert.equal(approvalRuns, 0)
  assert.equal(isPreviewCall('plugin_release', { action: 'npm_publish', dryRun: true }), false)
  assert.equal(isPreviewCall('plugin_release', { action: 'npm_publish', preview: true }), true)
  // A read/non-table call is still a read-only preview.
  const readPreview = previewForCall('gh_status', {})
  assert.equal(readPreview.destructive, false)
  assert.equal(readPreview.wouldSend, false)
})

test('confirmName is required and exact before any request; a matching name executes once', async () => {
  let merges = 0
  const gh = {
    call: async () => {
      throw new Error('no network expected')
    },
    mergePull: async () => {
      merges += 1
      return { merged: true, sha: 'abc' }
    },
  }
  const tools = toolsWith(gh)
  const pulls = tools.find((tool) => tool.name === 'gh_pulls')
  const base = { action: 'merge', owner: 'me', name: 'plugin', number: 7, method: 'squash', confirm: true }
  const before = (await readAudit({ limit: 500 })).length
  await assert.rejects(() => pulls.execute(base), (error) => error.code === 'CONFIRM_NAME_REQUIRED')
  await assert.rejects(() => pulls.execute({ ...base, confirmName: 'wrong/repo' }), (error) => error.code === 'CONFIRM_NAME_MISMATCH')
  assert.equal(merges, 0)
  assert.equal((await readAudit({ limit: 500 })).length, before)
  const ok = await pulls.execute({ ...base, confirmName: 'me/plugin' })
  assert.equal(ok.merged, true)
  assert.equal(merges, 1)
})

test('the approval gate waits for confirmName and shows the confirmation object', () => {
  const host = fakeCtx({ approval: 'allowed-once' })
  const gate = createApprovalGate(host.ctx)
  const args = { action: 'merge', owner: 'me', name: 'plugin', number: 7, confirm: true, method: 'squash' }
  assert.equal(gate.decide({ name: 'gh_pulls', arguments: args }).kind, 'allow')
  assert.equal(gate.decide({ name: 'gh_pulls', arguments: { ...args, confirmName: 'me/plugin' } }).kind, 'ask')
  assert.match(gate.decide({ name: 'gh_pulls', arguments: { ...args, confirmName: 'me/plugin' } }).displayReason, /确认名：me\/plugin/)
  assert.equal(gate.decide({ name: 'gh_pulls', arguments: { ...args, confirmName: 'me/plugin', preview: true } }).kind, 'allow')
})

async function issueNonce(panel, route, body) {
  const result = await post(panel, '/github-console/api/write-nonce', { route: `/github-console/api/${route}`, body })
  assert.equal(result.status, 200, JSON.stringify(result.json))
  return result.json.nonce
}

test('panel preview is read-only and panel destructive writes enforce confirmName', async () => {
  const { panel, transport } = panelWith({ readOnly: false }, [
    { method: 'DELETE', match: '/repos/o/n', reply: { status: 204, body: null } },
  ])
  const before = (await readAudit({ limit: 500 })).length
  const preview = await post(panel, '/github-console/api/preview', {
    tool: 'gh_repos',
    action: 'delete',
    args: { owner: 'o', name: 'n' },
  })
  assert.equal(preview.status, 200)
  assert.equal(preview.json.dryRun, true)
  assert.equal(preview.json.confirm.confirmName, 'o/n')
  assert.equal(preview.json.undo.capability, 'none')
  assert.equal(transport.calls.length, 0)
  assert.equal((await readAudit({ limit: 500 })).length, before)

  // F2 signed a nonce for each final payload; the confirmName check still runs
  // after the nonce and rejects before any GitHub request.
  const missingBody = { owner: 'o', name: 'n', confirm: true }
  const missing = await post(panel, '/github-console/api/repo/delete', { ...missingBody, nonce: await issueNonce(panel, 'repo/delete', missingBody) })
  assert.equal(missing.status, 400)
  assert.equal(missing.json.code, 'CONFIRM_NAME_REQUIRED')
  const wrongBody = { owner: 'o', name: 'n', confirm: true, confirmName: 'o/x' }
  const wrong = await post(panel, '/github-console/api/repo/delete', { ...wrongBody, nonce: await issueNonce(panel, 'repo/delete', wrongBody) })
  assert.equal(wrong.status, 400)
  assert.equal(wrong.json.code, 'CONFIRM_NAME_MISMATCH')
  assert.equal(transport.calls.length, 0)

  const okBody = { owner: 'o', name: 'n', confirm: true, confirmName: 'o/n' }
  const ok = await post(panel, '/github-console/api/repo/delete', { ...okBody, nonce: await issueNonce(panel, 'repo/delete', okBody) })
  assert.equal(ok.status, 200, JSON.stringify(ok.json))
  assert.equal(transport.count('DELETE', '/repos/o/n'), 1)
})
