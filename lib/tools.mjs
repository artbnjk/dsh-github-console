/**
 * The agent tool surface: 18 tools, each one a `register({...})` of pure data
 * plus a thin `execute` (docs/decisions/0002). Every rule they depend on lives in
 * the module that implements it (lib/gh.mjs, lib/publish.mjs, lib/npm.mjs,
 * lib/market.mjs, lib/jobs.mjs, lib/proposals.mjs), so a tool cannot hold a
 * private copy.
 *
 * `createTools()` returns the definitions; index.js registers each one inside
 * ctx.effect(), which is what makes a reload drop them again.
 *
 * The file is split in three because the surface outgrew one module's budget:
 * the console tools (status, auth, audit, ui, approvals) stay here, the
 * repository tools live in lib/tools-repo.mjs and the publishing tools in
 * lib/tools-plugin.mjs. All three register through the same `register`, so the
 * approval wrapper, the raw-execute map and the registration order cannot
 * differ between them.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { INDEX_CRED, PREFIX, UI_REPO_TABS, UI_SUBS, UI_VIEWS } from './context.mjs'
import { confirmNameFor } from './destructive.mjs'
import { appendAudit, auditPath, auditSummary, readAudit, requireWrite as requireWriteWith } from './gh.mjs'
import { textOf } from './http.mjs'
import { createLedger, createWriteOnce } from './idempotency.mjs'
import { persistLocalIndex as persistLocalIndexWith } from './market.mjs'
import { withReplay } from './replay.mjs'
import { createToolRegister } from './tools-register.mjs'
import { registerPluginTools } from './tools-plugin.mjs'
import { registerProjectTools } from './tools-projects.mjs'
import { registerRepoTools } from './tools-repo.mjs'
import { registerSocialTools } from './tools-social.mjs'

/** CSV cell: quoted when it holds a comma, a quote or a line break. */
function csvCell(value) {
  const text = value === undefined || value === null ? '' : String(value)
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function createTools(deps) {
  const { gh, cfg, jobs, compat, app, resolveDir, discover, transport, approval } = deps
  // Per use, never held: index.js owns when a ledger may exist (0004 §6.3) and a
  // host can mount its panel after apply(); the default suits a bare fixture.
  const { proposalsOf = () => null } = deps
  const { bridgeStatus, webOrigin, attachIndexToMarket, workspace } = deps
  // D-13: client-side dedupe for the create-class tools. GitHub has no server
  // idempotency key; the ledger is the judge and the title search is only a hint
  // (lib/idempotency.mjs says so at the top).
  const once = createWriteOnce(gh.call, createLedger())
  // The register seam moved to lib/tools-register.mjs when this file ran out of
  // lines for the *third* time: defaults, the approval channel and the F-15 budget
  // are rules for every tool, so they belong in one small file a reader can find.
  const { definitions, raw, register } = createToolRegister({ approval })
  const requireWrite = (capability = 'repoWrite') => requireWriteWith(gh, cfg, capability)
  const persistLocalIndex = (dir, doc) => persistLocalIndexWith(cfg, dir, doc)
  const shared = {
    gh,
    cfg,
    jobs,
    app,
    resolveDir,
    discover,
    transport,
    proposalsOf,
    workspace,
    once,
    raw,
    register,
    requireWrite,
    persistLocalIndex,
    webOrigin,
    attachIndexToMarket,
    appendAudit,
    INDEX_CRED,
    PREFIX,
  }

  /* ---------------- console ---------------- */

  register({
    name: 'gh_status',
    description:
      'The console overview in one call: whether a GitHub App is registered, the selected installation, token expiry, repository count, publish defaults, host compatibility, the proposal queue, and the repository bound as the current workspace (which the repository tools default to when owner and name are omitted). Read-only and never returns a secret. Start here when you do not know which connection is active.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute() {
      // compat is the same snapshot the panel route reports, so the agent and the
      // status page cannot disagree about which surfaces are missing. The
      // definitions are handed to approval.status() on purpose: `asksFor` is
      // generated from the judgement table and must be filtered against what is
      // really registered, or the agent gets a name it cannot call.
      const proposals = proposalsOf()
      const queue = proposals ? await proposals.list({ limit: 200 }).catch(() => null) : null
      return {
        ...(await gh.status()),
        compat: compat(),
        bridge: bridgeStatus(),
        // 0007 §4.3: the current repository is part of the overview, because a tool
        // call that omits owner/name silently depends on it.
        workspace: await workspace.read(),
        approval: approval.status(definitions),
        // 0002 §2: the overview counts what is waiting for a person. A queue that
        // cannot be read reports itself as unavailable instead of as empty.
        proposals: queue
          ? { available: true, path: queue.path, returned: queue.returned, pending: queue.items.filter((item) => item.state === 'pending').length }
          : { available: false, path: '', returned: 0, pending: 0 },
      }
    },
  })

  register({
    name: 'gh_auth',
    description:
      'GitHub connection management, one tool for all five ways in. action=start registers a GitHub App; installations and select manage App installations; use switches the active connection (auto | app | pat | env | oauth-callback | device); pat-set stores a user access token in the credential service and makes it active, pat-clear removes it; oauth-start and oauth-clear manage the callback-based user authorization (oauth-clear removes the callback slot only and never touches the device-code one); device-start and device-poll run the device flow, which needs no callback URL and works with any local port; capabilities reports what the active connection may do — code search needs a user token, notifications need a PAT or an environment token, GitHub does not expose them to App installation tokens. Every action here only changes local credentials and writes one audit row.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'installations', 'select', 'use', 'pat-set', 'pat-clear', 'oauth-start', 'oauth-clear', 'device-start', 'device-poll', 'capabilities'],
        },
        installationId: { type: 'string', description: 'Installation id, for action=select' },
        mode: { type: 'string', enum: ['auto', 'app', 'pat', 'env', 'oauth-callback', 'device'], description: 'Connection kind, for action=use' },
        token: { type: 'string', description: 'User access token (PAT), for action=pat-set. Stored in the credential service only.' },
        deviceCode: { type: 'string', description: 'device_code from action=device-start, for action=device-poll' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.action === 'start') {
        const base = String(process.env.DSH_WEB_URL || '').replace(/\/+$/, '')
        const state = gh.beginManifest()
        void state
        return {
          setupUrl: base ? `${base}${PREFIX}/setup` : `${PREFIX}/setup`,
          next: base
            ? '在浏览器打开 setupUrl，GitHub 页面点一次 Create GitHub App，再点 Install；完成后回到 gh_status'
            : '侧栏「GitHub 控制台 → 设置 → 连接方式」是可靠入口（本进程没有 DSH_WEB_URL）',
        }
      }
      if (args.action === 'installations') return { items: await gh.installations() }
      if (args.action === 'select') return gh.selectInstallation(args.installationId)
      if (args.action === 'use') {
        const auth = await gh.useConnection(args.mode)
        await appendAudit({ action: 'auth.use', account: auth.account || auth.fingerprint || '', detail: args.mode })
        return { active: auth.kind, capabilities: gh.capabilitiesOf(auth) }
      }
      if (args.action === 'pat-set') {
        if (!args.token) throw new Error('action=pat-set 需要 token')
        const result = await gh.setPat(args.token)
        await appendAudit({ action: 'auth.pat-set', account: result.login, detail: result.fingerprint })
        return { ...result, next: 'PAT 已保存并设为当前连接；不需要时用 action=pat-clear 删除' }
      }
      if (args.action === 'pat-clear') {
        await gh.clearPat()
        await appendAudit({ action: 'auth.pat-clear', account: '', detail: '' })
        return { ok: true }
      }
      if (args.action === 'oauth-start') {
        // Registers the App's OAuth callback, then returns the authorize URL.
        const origin = webOrigin()
        if (!origin) throw new Error('拿不到本机 web 地址：请在面板「设置 → 连接方式」里点授权')
        const result = await gh.beginOAuth(origin)
        return { ...result, next: '打开 url 授权；回调页会保存用户令牌，然后 action=use mode=oauth-callback' }
      }
      if (args.action === 'oauth-clear') {
        const result = await gh.clearOAuth()
        await appendAudit({ action: 'auth.oauth-clear', account: '', ok: true, detail: `slot=${result.slot}` })
        return { ok: true, slot: result.slot, removed: result.removed, deviceKept: result.deviceKept }
      }
      if (args.action === 'device-start') {
        const result = await gh.deviceStart()
        return {
          ...result,
          next: `在浏览器打开 ${result.verificationUri}，输入 ${result.userCode}；然后反复调用 action=device-poll（同一个 deviceCode），直到 status=ok`,
        }
      }
      if (args.action === 'device-poll') {
        if (!args.deviceCode) throw new Error('action=device-poll 需要 deviceCode')
        const result = await gh.devicePoll(args.deviceCode)
        if (result.status === 'ok') {
          await appendAudit({ action: 'auth.device', account: '', ok: true })
        }
        return result
      }
      if (args.action === 'capabilities') {
        const state = await gh.status()
        return { auth: state.auth, connections: state.connections, authMode: state.authMode }
      }
      throw new Error(`未知 action：${args.action}`)
    },
  })

  register({
    name: 'gh_audit',
    description:
      'The local audit trail of every write this plugin attempted: time, method and path, account, approval channel and result, refused attempts included. action=list reads it with optional filters; action=export writes the same rows as a CSV next to the log and returns its path. The files stay on this machine and are never uploaded. Filter by action text or, for a queued proposal, by its id.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'export'] },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'How many recent entries, default 50' },
        ok: { type: 'boolean', description: 'true for successful writes, false for refused or failed ones' },
        filter: { type: 'string', description: 'Substring match on the method and path, for example POST or a repository path' },
        since: { type: 'string', description: 'Only entries at or after this ISO timestamp' },
        proposal: { type: 'string', description: 'Only the rows of one proposal id' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      const items = await readAudit({ limit: args.limit, ok: args.ok, action: args.filter, since: args.since, proposal: args.proposal })
      if (args.action === 'list') {
        return { path: auditPath(), summary: await auditSummary(), returned: items.length, items: withReplay(items, cfg.baseUrl) }
      }
      if (args.action === 'export') {
        // Next to the log on purpose: the CSV is a local artefact of a local
        // file, and writing it anywhere else would put audit data in a path the
        // user did not choose.
        const target = path.join(path.dirname(auditPath()), 'audit.csv')
        const header = ['at', 'action', 'ok', 'account', 'approval', 'proposal', 'detail']
        const rows = items.map((entry) => header.map((key) => csvCell(entry[key])).join(','))
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, `${header.join(',')}\n${rows.join('\n')}${rows.length ? '\n' : ''}`, 'utf8')
        return { path: target, rows: items.length, columns: header }
      }
      throw new Error(`未知 action：${args.action}`)
    },
  })

  register({
    name: 'gh_ui',
    description:
      'Point the user at the open console panel: switch it to a view (overview, inbox, repos, activity, settings), to a sub-page under settings (conn, approve, publish, audit) and to a repository tab (files, git, board, discussions, local; tab implies view=repos). sub implies view=settings. Changes no GitHub data — it only moves the panel, which is how a screenshot is taken or how a user is sent to the right page. privacy=true masks local paths and local plugin names so a screenshot is safe to publish. The panel must already be open in the app.',
    parameters: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: [...UI_VIEWS], description: 'Console view to show' },
        sub: { type: 'string', enum: [...UI_SUBS], description: 'Settings sub-page; only meaningful with view=settings' },
        tab: { type: 'string', enum: [...UI_REPO_TABS], description: 'Repository sub-page to show; implies view=repos' },
        privacy: {
          type: 'boolean',
          description: 'Mask local paths and local plugin names in the open panel, so a screenshot is safe to publish',
        },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (typeof args.view === 'string' && args.view) {
        if (!UI_VIEWS.includes(args.view)) throw new Error(`未知 view：${args.view}（可选 ${UI_VIEWS.join(' / ')}）`)
        app.ui.view = args.view
        // A view without a sub-page must not leave the previous one on screen.
        app.ui.sub = ''
        app.ui.nonce = Date.now()
      }
      if (typeof args.sub === 'string' && args.sub) {
        if (!UI_SUBS.includes(args.sub)) throw new Error(`未知 sub：${args.sub}（可选 ${UI_SUBS.join(' / ')}）`)
        // sub only exists under settings, so asking for one selects that view.
        if (app.ui.view !== 'settings') app.ui.view = 'settings'
        app.ui.sub = args.sub
        app.ui.nonce = Date.now()
      }
      if (typeof args.tab === 'string' && args.tab) {
        if (!UI_REPO_TABS.includes(args.tab)) throw new Error(`未知 tab：${args.tab}（可选 ${UI_REPO_TABS.join(' / ')}）`)
        // A repository tab only exists under the repositories view, and it is what
        // makes a screenshot of one possible without a click on the host window.
        if (app.ui.view !== 'repos') app.ui.view = 'repos'
        app.ui.tab = args.tab
        app.ui.sub = ''
        app.ui.nonce = Date.now()
      }
      if (typeof args.privacy === 'boolean') {
        app.ui.privacy = args.privacy
        app.ui.nonce = Date.now()
      }
      return { ...app.ui, views: [...UI_VIEWS], subs: [...UI_SUBS] }
    },
  })

  register({
    name: 'gh_approvals',
    description:
      'The proposal queue: destructive actions wait here for a person instead of going to GitHub. action=list returns the queue with the exact request each proposal would send (never the nonce — an agent that holds it could approve itself); action=approve runs a proposal that a person has already approved and returns its result, and it refuses a pending one because an agent may not approve its own request; action=reject discards a pending proposal, which is always safe. Prefer this over re-issuing a destructive call when a proposal for the same action already exists.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'approve', 'reject'] },
        id: { type: 'string', description: 'Proposal id, for action=approve and action=reject' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many proposals, default 50' },
        reason: { type: 'string', description: 'Optional note stored with the decision' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      // Per call: a panel mounted after apply() must become usable here.
      const proposals = proposalsOf()
      if (!proposals) throw new Error('PANEL_UNAVAILABLE：这个宿主没有挂载 webServer，提案队列不可用')
      if (args.action === 'list') return proposals.list({ limit: args.limit })
      if (!args.id) throw new Error(`action=${args.action} 需要 id`)
      if (args.action === 'reject') return proposals.reject(args.id, { reason: args.reason, decidedBy: 'agent' })
      if (args.action === 'approve') {
        // The proposal carries the tool, the action and the frozen arguments, so
        // the call is rebuilt exactly as it was queued. The raw body is used on
        // purpose: the ledger already wraps it in `proposal:<id>`, and running
        // the approval-wrapped definition would ask a second time.
        return proposals.execute(args.id, (record) => {
          const body = raw.get(record.tool)
          if (!body) throw new Error(`提案指向的工具 ${record.tool} 已不存在`)
          const call = { ...(record.args || {}) }
          if (record.action) call.action = record.action
          if (record.op) call.op = record.op
          call.confirm = true
          // F1: the person who approved the proposal is the confirmation; the
          // replay fills the phrase the table expects so the central gate sees
          // the same contract as a direct call (0010 §3).
          const phrase = confirmNameFor(record.tool, call)
          if (phrase && !call.confirmName) call.confirmName = phrase
          return body(call, exec)
        })
      }
      throw new Error(`未知 action：${args.action}`)
    },
  })

  registerRepoTools(shared)
  // F-12: discussions and gists. Their own module because lib/tools-repo.mjs has
  // 69 lines left and these are two definitions with a paragraph each; the seam
  // (`register`, `once`, `requireWrite`, `workspace`) is the same one.
  registerSocialTools(shared)
  registerProjectTools(shared)
  registerPluginTools(shared)

  return definitions
}
