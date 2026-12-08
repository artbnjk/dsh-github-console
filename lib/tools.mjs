/**
 * The 41 agent tool definitions: pure data plus a thin `execute`. Every rule they
 * depend on lives in the module that implements it (lib/gh.mjs, lib/publish.mjs,
 * lib/npm.mjs, lib/market.mjs, lib/jobs.mjs), so a tool cannot hold a private copy.
 *
 * `createTools()` returns the definitions; index.js registers each one inside
 * ctx.effect(), which is what makes a reload drop them again.
 */
import { collectFiles } from './collect.mjs'
import { INDEX_CRED, PREFIX } from './context.mjs'
import { appendAudit, auditPath, auditSummary, audited, readAudit, requireWrite as requireWriteWith } from './gh.mjs'
import { textOf } from './http.mjs'
import { createLedger, createWriteOnce } from './idempotency.mjs'
import { runPublish } from './jobs.mjs'
import {
  detectLocalIcon,
  marketReadiness,
  parseIndexFile,
  persistLocalIndex as persistLocalIndexWith,
  probeMarket,
  readLocalPackage,
  repoFile,
} from './market.mjs'
import { dispatchWorkflow, ensurePublishWorkflow, npmPublishState, waitForWorkflowRun } from './npm.mjs'
import { attachReleaseAsset, buildTarball } from './assets.mjs'
import { preflight, resolvePublishBranch } from './publish.mjs'
import { marketIndexDocument } from './pure.mjs'

export function createTools(deps) {
  const { gh, cfg, jobs, compat, app, resolveDir, discover, transport, approval } = deps
  const { bridgeStatus, webOrigin, attachIndexToMarket } = deps
  const definitions = []
  // D-13: client-side dedupe for the create-class tools. GitHub has no server
  // idempotency key; the ledger is the judge and the title search is only a hint
  // (lib/idempotency.mjs says so at the top).
  const once = createWriteOnce(gh.call, createLedger())
  // The registrations below are the pre-split ones; what changed in D-12 is the
  // wrapper: `register` only collects, and index.js wires every definition to
  // ctx.effect(). Wrapping here means a destructive tool added later cannot
  // forget to record which approval channel allowed its writes (the marker is ''
  // for every other tool, so a read is unaffected).
  const register = (definition) => {
    const run = definition.execute
    definitions.push({ ...definition, execute: (args, exec) => approval.run(definition.name, args, () => run(args, exec)) })
  }
  const requireWrite = (capability = 'repoWrite') => requireWriteWith(gh, cfg, capability)
  const persistLocalIndex = (dir, doc) => persistLocalIndexWith(cfg, dir, doc)

  /* ---------------- tools ---------------- */

  register({
    name: 'gh_status',
    description:
      'Show GitHub console state: whether a GitHub App is registered, the selected installation, token expiry, repository count, and publish defaults. Read-only, never returns secrets.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute() {
      // compat is the same snapshot the panel route reports, so the agent and the
      // status page cannot disagree about which surfaces are missing.
      return { ...(await gh.status()), compat: compat(), bridge: bridgeStatus(), approval: approval.status() }
    },
  })

  register({
    name: 'gh_auth',
    description:
      'GitHub connection management. action=start registers a GitHub App; installations/select manage App installations; use switches the active connection (app | oauth | pat | env); pat-set stores a user access token in the credential service and makes it active; pat-clear removes it; device-start/device-poll run the GitHub App device flow (no callback URL, works with any local port) and oauth-start/oauth-clear manage the callback-based user authorization; capabilities reports what the active connection may do (code search needs a user token; notifications need a PAT or environment token, GitHub does not expose them to App tokens).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'installations', 'select', 'use', 'pat-set', 'pat-clear', 'oauth-start', 'oauth-clear', 'device-start', 'device-poll', 'capabilities'],
        },
        installationId: { type: 'string', description: 'Installation id, for action=select' },
        mode: { type: 'string', enum: ['app', 'oauth', 'pat', 'env'], description: 'Connection kind, for action=use' },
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
            : '侧栏「GitHub 控制台 → 状态 → 注册 GitHub App」是可靠入口（本进程没有 DSH_WEB_URL）',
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
        if (!origin) throw new Error('拿不到本机 web 地址：请在面板「状态 → 连接方式」里点授权')
        const result = await gh.beginOAuth(origin)
        return { ...result, next: '打开 url 授权；回调页会保存用户令牌，然后 action=use mode=oauth' }
      }
      if (args.action === 'oauth-clear') {
        await gh.clearOAuth()
        await appendAudit({ action: 'auth.oauth-clear', account: '', ok: true })
        return { ok: true }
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
      'Read the local audit trail of write actions this plugin performed: time, action, account, target and result. Newest last. Files stay on this machine.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'How many recent entries, default 50' },
        ok: { type: 'boolean', description: 'true for successful writes, false for refused or failed ones' },
        action: { type: 'string', description: 'Filter by action text, for example POST or a repository path' },
        since: { type: 'string', description: 'Only entries at or after this ISO timestamp' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      const items = await readAudit(args)
      return { path: auditPath(), summary: await auditSummary(), returned: items.length, items }
    },
  })

  register({
    name: 'gh_repos',
    description:
      'List repositories the GitHub App installation can access. Optional q filters by full name. Requires a registered App and a selected installation.',
    parameters: {
      type: 'object',
      properties: { q: { type: 'string', description: 'Case-insensitive substring filter on owner/name' } },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listRepositories(args.q)
    },
  })

  register({
    name: 'gh_tree',
    description: 'List the file tree of a repository branch (flat paths). Use owner/name from gh_repos.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        ref: { type: 'string', description: 'Branch or ref, default the repository default branch' },
      },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.readTree(args.owner, args.name, args.ref)
    },
  })

  register({
    name: 'gh_file_read',
    description: 'Read one text file from a repository. Returns the file sha, which a later write must carry.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        path: { type: 'string', description: 'Path inside the repository, for example src/index.js' },
        ref: { type: 'string' },
      },
      required: ['owner', 'name', 'path'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) => [
        {
          type: 'text',
          text: `${value.path} · sha ${value.sha} · ${value.size} B\n\n${String(value.text || '')}`,
        },
      ],
    },
    async execute(args) {
      return gh.readFile(args.owner, args.name, args.path, args.ref)
    },
  })

  register({
    name: 'gh_file_write',
    description:
      'Create or update one file in a repository through the contents API. Pass the sha from gh_file_read to update; a stale sha fails with REF_CONFLICT instead of overwriting.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        path: { type: 'string' },
        text: { type: 'string', description: 'Full new file content' },
        message: { type: 'string', description: 'Commit message' },
        sha: { type: 'string', description: 'Current blob sha for an update' },
        ref: { type: 'string', description: 'Branch, default the repository default branch' },
      },
      required: ['owner', 'name', 'path', 'text'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.writeFile(args.owner, args.name, args.path, args.text, args.message, args.sha, args.ref)
    },
  })

  register({
    name: 'gh_issues',
    description: 'List repository issues (pull requests are flagged, not filtered out).',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
      },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listIssues(args.owner, args.name, args.state)
    },
  })

  register({
    name: 'gh_issue_create',
    description:
      'Create an issue in a repository. Pass idempotencyKey to make a retry safe: the same key returns the first result with deduped: true instead of opening a second issue. GitHub has no server-side idempotency key, so this is best effort: the local ledger is the judge, a title search is only a hint, and dedupe across machines is not promised.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        idempotencyKey: { type: 'string', description: 'Optional caller-chosen key; a repeated call with the same key does not create a second issue' },
      },
      required: ['owner', 'name', 'title'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return once('issue.create', args, () => gh.createIssue(args.owner, args.name, args.title, args.body))
    },
  })

  register({
    name: 'gh_issue_comment',
    description:
      'Comment on an issue or pull request. Pass idempotencyKey to make a retry safe (the same key returns deduped: true instead of posting the comment twice); the ledger is local, so dedupe across machines is not promised.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1 },
        body: { type: 'string' },
        idempotencyKey: { type: 'string', description: 'Optional caller-chosen key; a repeated call with the same key does not post a second comment' },
      },
      required: ['owner', 'name', 'number', 'body'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return once('issue.comment', args, () => gh.commentIssue(args.owner, args.name, args.number, args.body))
    },
  })

  register({
    name: 'gh_pulls',
    description: 'List pull requests of a repository with head/base branches and mergeable state.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
      },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listPulls(args.owner, args.name, args.state)
    },
  })

  register({
    name: 'gh_pull_create',
    description:
      'Open a pull request from an existing head branch into a base branch. Pass idempotencyKey to make a retry safe: the same key returns the first result with deduped: true instead of opening a second pull request (the ledger is local, so dedupe across machines is not promised).',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        head: { type: 'string', description: 'Source branch, for example feature/x' },
        base: { type: 'string', description: 'Target branch, for example main' },
        title: { type: 'string' },
        body: { type: 'string' },
        idempotencyKey: { type: 'string', description: 'Optional caller-chosen key; a repeated call with the same key does not open a second pull request' },
      },
      required: ['owner', 'name', 'head', 'base', 'title'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return once('pull.create', args, () => gh.createPull(args.owner, args.name, args.head, args.base, args.title, args.body))
    },
  })

  register({
    name: 'gh_pull_merge',
    description:
      'Merge a pull request. Irreversible on the remote: the host asks the user for approval before it runs, and without an approval channel the call needs confirm: true instead. A refusal is the host\'s own error (APPROVAL_REJECTED when the user said no, APPROVAL_CANCELLED when approval was withdrawn, APPROVAL_UNAVAILABLE when there is no channel): treat it as a normal answer and send nothing again — nothing reached GitHub. Method defaults to squash.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1 },
        method: { type: 'string', enum: ['merge', 'squash', 'rebase'] },
        confirm: { type: 'boolean', description: 'Must be true to request the merge' },
      },
      required: ['owner', 'name', 'number', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.confirm !== true) throw new Error('合并 PR 必须显式确认：传 confirm: true')
      return gh.mergePull(args.owner, args.name, args.number, args.method)
    },
  })

  register({
    name: 'gh_actions',
    description: 'List recent GitHub Actions workflow runs of a repository.',
    parameters: {
      type: 'object',
      properties: { owner: { type: 'string' }, name: { type: 'string' } },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listRuns(args.owner, args.name)
    },
  })

  register({
    name: 'gh_actions_rerun',
    description:
      'Re-run a workflow run by id. The host asks the user for approval before it runs; without an approval channel the call needs confirm: true instead. A refusal arrives as the host\'s APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE and sends no request.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        runId: { type: 'integer', minimum: 1 },
        confirm: { type: 'boolean', description: 'Must be true to request the re-run' },
      },
      required: ['owner', 'name', 'runId', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.confirm !== true) throw new Error('重跑 CI 必须显式确认：传 confirm: true')
      return gh.rerunWorkflow(args.owner, args.name, args.runId)
    },
  })

  register({
    name: 'plugin_discover',
    description:
      'Find publishable DSH plugin directories on this machine without any GitHub sign-in: scans the session workspace and the current process directory for package.json files declaring dsh.bundle.patch or dsh.client. Returns each directory with name, version, and a suggested repository name. Use it before plugin_preflight or plugin_publish when the user has not named the directory.',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Optional extra absolute directory to scan first' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return discover(args.root)
    },
  })

  register({
    name: 'plugin_preflight',
    description:
      'Static checks on a local DSH plugin directory before publishing: manifest and bundle patch, entry files, README/LICENSE/.gitignore, hardcoded secrets, local absolute paths, and npm name collisions. Never executes package scripts.',
    parameters: {
      type: 'object',
      properties: { dir: { type: 'string', description: 'Plugin directory; relative paths resolve against the workspace' } },
      required: ['dir'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      return preflight(resolveDir(args.dir, exec), gh, cfg, transport)
    },
  })

  register({
    name: 'plugin_publish',
    description:
      'Publish a local DSH plugin to an existing GitHub repository: preflight, commit every bundled file through the Git Data API, merge the dsh-plugin topic, create the v<version> Release, then probe npm and market indexes. The repository must already exist and be authorized for the App. The host asks the user for approval before anything is written; without an approval channel the call needs confirm: true instead, and a refusal arrives as the host\'s APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE with nothing pushed. Returns a job id; poll with plugin_publish_status.',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Local plugin directory' },
        owner: { type: 'string', description: 'Repository owner (user or org)' },
        repo: { type: 'string', description: 'Repository name; create it on GitHub first if missing' },
        version: { type: 'string', description: 'Version for the tag; defaults to package.json version' },
        branch: { type: 'string', description: 'Target branch, default from plugin config (main)' },
        message: { type: 'string', description: 'Commit message' },
        notes: { type: 'string', description: 'Release notes body' },
        confirm: { type: 'boolean', description: 'Must be true to request the publish' },
      },
      required: ['dir', 'owner', 'repo', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      if (args.confirm !== true) throw new Error('发布插件需要确认：传 confirm: true')
      const dir = resolveDir(args.dir, exec)
      const job = jobs.create({ dir, owner: args.owner, repo: args.repo })
      await runPublish({
        job,
        gh,
        cfg,
        transport,
        dir,
        owner: args.owner,
        repo: args.repo,
        version: args.version,
        notes: args.notes,
        opts: args,
      })
      return {
        jobId: job.id,
        ok: job.ok,
        steps: job.steps.map((item) => ({ id: item.id, title: item.title, state: item.state, detail: item.detail })),
        releaseUrl: job.releaseUrl || null,
        market: job.market ? job.market.summary : null,
      }
    },
  })

  register({
    name: 'plugin_npm_publish',
    description:
      'Publish the plugin to npm through GitHub Actions. Writes (or updates) .github/workflows/publish.yml, dispatches it on the publish branch, and waits for the run to finish. The host asks the user for approval before anything is written (without an approval channel the call needs confirm: true instead), and a refusal arrives as the host\'s APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE with nothing dispatched. npm cannot attach a trusted publisher to a package that does not exist yet, so the very first version must be published once by hand (or with an NPM_TOKEN repository secret); every version after that runs tokenless over OIDC.',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Local plugin directory' },
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string', description: 'Branch that dispatches the workflow; default the publish branch' },
        dryRun: { type: 'boolean', description: 'Ask the workflow to run npm publish --dry-run' },
        confirm: { type: 'boolean', description: 'Must be true to dispatch the publish workflow' },
      },
      required: ['dir', 'owner', 'repo', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      if (args.confirm !== true) throw new Error('触发 npm 发布需要确认：传 confirm: true')
      const dir = resolveDir(args.dir, exec)
      const pkg = await readLocalPackage(dir)
      const branch = args.branch || (await resolvePublishBranch(gh, args.owner, args.repo, cfg))
      const prepared = await ensurePublishWorkflow(gh, args.owner, args.repo, branch, cfg.npmWorkflow)
      const since = Date.now()
      await dispatchWorkflow(
        gh,
        args.owner,
        args.repo,
        cfg.npmWorkflow,
        branch,
        args.dryRun ? { dry_run: 'true' } : undefined,
      )
      const run = await waitForWorkflowRun(gh, args.owner, args.repo, cfg.npmWorkflow, since, cfg.npmPollSeconds * 1000)
      const state = await npmPublishState(gh, cfg, { owner: args.owner, repo: args.repo, dir }, transport).catch(() => null)
      return {
        package: `${pkg.name}@${pkg.version}`,
        workflow: prepared.path,
        workflowChanged: prepared.changed,
        branch,
        dryRun: args.dryRun === true,
        run,
        npmState: state,
        next:
          args.dryRun === true
            ? run.conclusion === 'success'
              ? 'dry-run 通过：真实发布前仍需跨过「首次发布」这一步（面板里按 npmState.steps 做）。'
              : 'dry-run 未通过，看 run 日志。'
            : run.conclusion === 'success'
              ? 'npm 已发布，可到 npmjs.com 查看 provenance。'
              : run.status === 'timeout'
                ? `运行仍在进行，打开 run 页面查看：${run.url || ''}`
                : '运行失败时看 run 日志：首次发布需要先手动发一次该版本，或在仓库 Secrets 里加 NPM_TOKEN。',
      }
    },
  })

  register({
    name: 'plugin_market_index',
    description:
      'Generate or refresh a self-hosted format-1 plugin market index for this repository and commit it (default market/index.json). Returns the raw URL to add to DSH plugin market sources, plus the commit-pinned install spec. The index pins the current branch head commit, so publish first and then refresh the index.',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Local plugin directory' },
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string', description: 'Branch to pin; default the publish branch' },
        title: { type: 'string', description: 'Display title for the entry; defaults to the package name' },
        description: { type: 'string', description: 'Display description; defaults to package.json description' },
      },
      required: ['dir', 'owner', 'repo'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      const dir = resolveDir(args.dir, exec)
      const pkg = await readLocalPackage(dir)
      const branch = args.branch || (await resolvePublishBranch(gh, args.owner, args.repo, cfg))
      const repoPath = `/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}`
      const ref = await gh.call(`${repoPath}/git/ref/heads/${encodeURIComponent(branch)}`)
      const commit = ref.object ? ref.object.sha : ''
      if (!commit) throw new Error(`读不到 ${branch} 的最新提交：请先发布一次`)
      const existing = await repoFile(gh, args.owner, args.repo, cfg.marketIndexPath, branch)
      const doc = marketIndexDocument({
        pkg,
        owner: args.owner,
        repo: args.repo,
        commit,
        entryTitle: args.title,
        entryDescription: args.description,
        iconPath: await detectLocalIcon(dir),
        previous: parseIndexFile(existing),
        entries: args.entries,
      })
      await gh.writeFile(
        args.owner,
        args.repo,
        cfg.marketIndexPath,
        JSON.stringify(doc, null, 2) + '\n',
        `chore: update market index for v${pkg.version}`,
        existing ? existing.sha : undefined,
        branch,
      )
      // The index is already committed at this point, so a local write failure must
      // not fail the call — but it must be visible: swallowing it is how a broken
      // persistLocalIndex survived two releases.
      await persistLocalIndex(dir, doc).catch((error) => {
        console.warn(`[github-console] local market index not updated: ${error && error.message ? error.message : error}`)
      })
      await gh
        .writeRecord(INDEX_CRED, { owner: args.owner, repo: args.repo, path: cfg.marketIndexPath, body: JSON.stringify(doc, null, 2) })
        .catch(() => {})
      return {
        url: `https://raw.githubusercontent.com/${args.owner}/${args.repo}/${branch}/${cfg.marketIndexPath}`,
        localUrl: `${PREFIX}/market/index.json`,
        localUrlNote: '本机直接可读的地址（前面要加 DSH 的 web 地址）；适用于 raw.githubusercontent.com 或 CDN 在本机不可达的情况',
        path: cfg.marketIndexPath,
        commit,
        version: pkg.version,
        installSpec: `git+https://github.com/${args.owner}/${args.repo}.git#${commit}`,
        next: '把 url 加进 DSH 的插件市场源（设置 → 插件 → 发现/市场源），即可在 Discover 里看到它',
        index: doc,
      }
    },
  })

  register({
    name: 'plugin_market_attach',
    description:
      'Add this plugin\'s own market index to the DSH plugin market sources with one call, by writing the plugin-market index list. Falls back to instructions when the profile has no plugin-market service mounted. Generate the index first with plugin_market_index.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Index URL to attach; defaults to the local route of this DSH instance',
        },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return attachIndexToMarket({ url: args.url })
    },
  })

  register({
    name: 'plugin_release_asset',
    description:
      'Package the plugin directory into a .tgz and attach it to the GitHub Release for that version, so the plugin can be distributed without npm. The host asks the user for approval before the upload (without an approval channel the call needs confirm: true instead); a refusal arrives as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE and uploads nothing. Returns the download URL and the commit-pinned git install spec. Use this instead of npm when the user has no npm passkey or token.',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Local plugin directory' },
        owner: { type: 'string' },
        repo: { type: 'string' },
        version: { type: 'string', description: 'Release version to attach to; defaults to package.json version' },
        fileName: { type: 'string', description: 'Asset file name; defaults to <name>-<version>.tgz' },
        confirm: { type: 'boolean', description: 'Must be true to request the upload' },
      },
      required: ['dir', 'owner', 'repo', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      if (args.confirm !== true) throw new Error('上传 Release 资产需要确认：传 confirm: true')
      const dir = resolveDir(args.dir, exec)
      const pkg = await readLocalPackage(dir)
      // The tarball must hold every repository file, not the first MAX_FILES
      // (D-06); large/binary files are Release assets and not part of it.
      const collected = await collectFiles(dir, Number.POSITIVE_INFINITY, {
        maxFiles: Number.POSITIVE_INFINITY,
        maxRepoFileBytes: cfg.maxRepoFileBytes,
      })
      const version = args.version || pkg.version
      const fileName = args.fileName || `${pkg.name.replace(/^@[^/]+\//, '')}-${version}.tgz`
      // The tarball must hold every repository file, not the first MAX_FILES, and
      // it carries the oversized files too: they are Release assets here, but
      // inside a .tgz they are exactly what a downloader expects (D-06).
      const asset = await attachReleaseAsset(
        gh,
        args.owner,
        args.repo,
        version,
        fileName,
        buildTarball([...collected.files, ...collected.assets]),
      )
      let commit = ''
      try {
        const branch = await resolvePublishBranch(gh, args.owner, args.repo, cfg)
        const ref = await gh.call(
          `/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}/git/ref/heads/${encodeURIComponent(branch)}`,
        )
        commit = ref && ref.object ? ref.object.sha : ''
      } catch {
        commit = ''
      }
      return {
        package: `${pkg.name}@${version}`,
        files: collected.files.length,
        asset,
        gitInstall: commit ? `git+https://github.com/${args.owner}/${args.repo}.git#${commit}` : '',
        howToUse: [
          '下载 .tgz 解压后，用 Plugins → Add plugin 指向解压出来的目录；',
          '或直接把 gitInstall 那串交给 dsh plugin add；',
          '市场索引里已经用同一套 git 源，Discover 安装同样不需要 npm。',
        ],
      }
    },
  })

  register({
    name: 'plugin_market_readiness',
    description:
      'Check whether this plugin meets the awesome-dsh-plugin (dshmarket catalog) listing rules: repository older than one day, dsh.bundle declared, @deepseek-ai packages only in peerDependencies, a GitHub-hosted PNG icon, and a version-free .tgz on the latest release. Also returns a ready-to-paste entry (url/name/category/icon/tarball).',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Local plugin directory' },
        owner: { type: 'string' },
        repo: { type: 'string' },
      },
      required: ['dir', 'owner', 'repo'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      return marketReadiness(gh, cfg, { owner: args.owner, repo: args.repo, dir: resolveDir(args.dir, exec) })
    },
  })

  register({
    name: 'gh_ui',
    description:
      'Drive the open GitHub console panel: switch it to a tab (status, repos, inbox, publish, market, board, audit). Used for documentation screenshots and for pointing the user at the right place. Changes no GitHub data. The panel must already be open in the app.',
    parameters: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          enum: ['status', 'repos', 'inbox', 'publish', 'market', 'board', 'audit'],
        },
        privacy: {
          type: 'boolean',
          description: 'Mask local paths and local plugin names in the open panel, so a screenshot is safe to publish',
        },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (typeof args.tab === 'string' && args.tab) {
        app.ui.tab = args.tab
        app.ui.nonce = Date.now()
      }
      if (typeof args.privacy === 'boolean') {
        app.ui.privacy = args.privacy
        app.ui.nonce = Date.now()
      }
      return { ...app.ui, tabs: ['status', 'repos', 'inbox', 'publish', 'market', 'board', 'audit'] }
    },
  })

  register({
    name: 'gh_board',
    description:
      'Read-only board view of a repository: open issues, open pull requests, recently closed issues and merged pull requests, plus counts, how many open items have been idle for two weeks, and the most active authors.',
    parameters: {
      type: 'object',
      properties: { owner: { type: 'string' }, name: { type: 'string' } },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.board(args.owner, args.name)
    },
  })

  register({
    name: 'gh_batch',
    description:
      'Run one action over many issues, pull requests or workflow runs, sequentially with a short delay. Every item goes through the same read-only guard, capability check and audit trail; a failing item never aborts the rest. At most 50 targets per call. The host asks the user for approval before the batch runs (without an approval channel the call needs confirm: true instead); a refusal arrives as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE with no item attempted.',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['label', 'close', 'reopen', 'comment', 'rerun'] },
        targets: {
          type: 'array',
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              owner: { type: 'string' },
              name: { type: 'string' },
              number: { type: 'integer', description: 'Issue or pull request number' },
              runId: { type: 'integer', description: 'Workflow run id, for op=rerun' },
            },
            required: ['owner', 'name'],
          },
        },
        params: {
          type: 'object',
          properties: {
            labels: { type: 'array', items: { type: 'string' } },
            body: { type: 'string' },
          },
        },
        delayMs: { type: 'integer', minimum: 0, maximum: 2000, description: 'Pause between items, default 300' },
        confirm: { type: 'boolean', description: 'Must be true to run the batch' },
      },
      required: ['op', 'targets', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.confirm !== true) throw new Error('批量操作需要确认：传 confirm: true')
      return gh.runBatch(args)
    },
  })

  register({
    name: 'gh_pull_detail',
    description:
      'Read one pull request with its per-file diff patches, review state and mergeability. Use it before reviewing or merging; the patches are plain unified diff text.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1 },
      },
      required: ['owner', 'name', 'number'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.pullDetail(args.owner, args.name, args.number)
    },
  })

  register({
    name: 'gh_pull_comment',
    description:
      'Comment on a pull request. Pass path plus line for an inline review comment on the right side of the diff; omit them for a conversation comment. Pass idempotencyKey to make a retry safe (the same key returns deduped: true instead of posting twice).',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1 },
        body: { type: 'string' },
        path: { type: 'string', description: 'File path for an inline comment' },
        line: { type: 'integer', minimum: 1, description: 'Line number in the new file, for an inline comment' },
        idempotencyKey: { type: 'string', description: 'Optional caller-chosen key; a repeated call with the same key does not post a second comment' },
      },
      required: ['owner', 'name', 'number', 'body'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      await requireWrite('pullWrite')
      return once('pull.comment', args, () =>
        audited('pull.comment', `${args.owner}/${args.name}#${args.number}`, () =>
          gh.addPullComment(args.owner, args.name, args.number, args.body, args.path ? { path: args.path, number: args.line } : null),
        ),
      )
    },
  })

  register({
    name: 'gh_pull_review',
    description:
      'Submit a pull request review: APPROVE, REQUEST_CHANGES (needs a reason) or COMMENT. Confirm with the user before approving or requesting changes when it is not their own request.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1 },
        event: { type: 'string', enum: ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'] },
        body: { type: 'string' },
      },
      required: ['owner', 'name', 'number', 'event'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      await requireWrite('pullWrite')
      return audited('pull.review', `${args.owner}/${args.name}#${args.number} ${args.event}`, () =>
        gh.submitReview(args.owner, args.name, args.number, args.event, args.body),
      )
    },
  })

  register({
    name: 'gh_issue_update',
    description:
      'Update an issue or pull request: title, body, state (open/closed), labels, assignees, milestone. Only the fields you pass are changed. Closing (state: closed) is destructive, so the host asks the user for approval and the call needs confirm: true as well; reopening is not destructive and needs neither. A refusal is the host\'s APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE and changes nothing.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1 },
        title: { type: 'string' },
        body: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed'] },
        labels: { type: 'array', items: { type: 'string' } },
        assignees: { type: 'array', items: { type: 'string' } },
        milestone: { type: 'integer', description: 'Milestone number, or null to clear' },
        confirm: { type: 'boolean', description: 'Required when state is closed: closing is destructive' },
      },
      required: ['owner', 'name', 'number'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      // Reopening is not destructive (D-12 asks only for state: 'closed'), so the
      // confirm requirement follows the state instead of the tool.
      if (args.state === 'closed' && args.confirm !== true) {
        throw new Error('关闭 issue 需要确认：传 confirm: true（重开不需要）')
      }
      await requireWrite('issueWrite')
      const patch = { ...args }
      delete patch.owner
      delete patch.name
      delete patch.number
      delete patch.confirm
      return audited('issue.update', `${args.owner}/${args.name}#${args.number}`, () =>
        gh.updateIssue(args.owner, args.name, args.number, patch),
      )
    },
  })

  register({
    name: 'gh_workflows',
    description: 'List the repository workflows and their state, so a workflow can be dispatched by file name.',
    parameters: {
      type: 'object',
      properties: { owner: { type: 'string' }, name: { type: 'string' } },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listWorkflows(args.owner, args.name)
    },
  })

  register({
    name: 'gh_workflow_dispatch',
    description:
      'Manually trigger a workflow (workflow_dispatch) with optional inputs. Needs workflows: write and the workflow must declare workflow_dispatch. The host asks the user for approval before it dispatches (without an approval channel the call needs confirm: true instead), and a refusal arrives as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE with nothing dispatched. Pass idempotencyKey to make a retry safe: the same key does not dispatch twice.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        workflow: { type: 'string', description: 'Workflow file name (publish.yml) or id' },
        ref: { type: 'string', description: 'Branch or tag, default main' },
        inputs: { type: 'object', description: 'Inputs the workflow declares' },
        confirm: { type: 'boolean', description: 'Must be true to request the dispatch' },
        idempotencyKey: { type: 'string', description: 'Optional caller-chosen key; a repeated call with the same key does not dispatch again' },
      },
      required: ['owner', 'name', 'workflow', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.confirm !== true) throw new Error('触发 workflow 需要确认：传 confirm: true')
      await requireWrite('workflowsWrite')
      return once('workflow.dispatch', args, () =>
        audited('workflow.dispatch', `${args.owner}/${args.name}:${args.workflow}`, () =>
          gh.dispatchNamedWorkflow(args.owner, args.name, args.workflow, args.ref, args.inputs),
        ),
      )
    },
  })

  register({
    name: 'gh_actions_log',
    description:
      'Read the end of a workflow run log (the archive is unzipped and the step log tail is returned). Works with every connection kind, not only an App installation token. Useful to explain why a run failed.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        runId: { type: 'integer', minimum: 1 },
        tailLines: { type: 'integer', minimum: 10, maximum: 2000, description: 'How many trailing lines, default 120' },
      },
      required: ['owner', 'name', 'runId'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => [{ type: 'text', text: String(value.tail || value.name || '') }] },
    async execute(args) {
      return gh.runLog(args.owner, args.name, args.runId, args.tailLines || 120)
    },
  })

  register({
    name: 'gh_notifications',
    description:
      'List GitHub notifications (mentions, review requests, CI failures, assigned issues). Requires a user connection (App user authorization, PAT or environment token): an installation token cannot read notifications. Set all=true for read threads too.',
    parameters: {
      type: 'object',
      properties: {
        all: { type: 'boolean', description: 'Include already-read threads' },
        participating: { type: 'boolean', description: 'Only threads you participate in' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listNotifications(args)
    },
  })

  register({
    name: 'gh_notifications_read',
    description: 'Mark notifications read: pass ids for selected threads, or all=true to mark everything read. Writes are audited.',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Notification thread ids' },
        all: { type: 'boolean', description: 'Mark every thread read' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return audited('notifications.read', args.all ? 'all' : (args.ids || []).join(','), () => gh.markNotificationsRead(args))
    },
  })

  register({
    name: 'gh_code_search',
    description:
      'Search code across GitHub or inside one repository. Requires a user connection (an installation token cannot use the code search API). Rate limited to about 10 requests per minute.',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search terms, GitHub code search syntax' },
        owner: { type: 'string', description: 'Restrict to this owner' },
        name: { type: 'string', description: 'Restrict to this repository' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['q'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.searchCode(args.q, args)
    },
  })

  register({
    name: 'gh_releases',
    description: 'List repository releases with their assets and download URLs.',
    parameters: {
      type: 'object',
      properties: { owner: { type: 'string' }, name: { type: 'string' } },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listReleases(args.owner, args.name)
    },
  })

  register({
    name: 'gh_commits',
    description: 'List recent commits of a branch or ref with author, date and message subject.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        ref: { type: 'string', description: 'Branch, tag or sha; default the repository default branch' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['owner', 'name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.listCommits(args.owner, args.name, args)
    },
  })

  register({
    name: 'gh_compare',
    description: 'Compare two refs: ahead/behind counts, commits and changed files. Use it to review a branch before opening a pull request.',
    parameters: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        name: { type: 'string' },
        base: { type: 'string', description: 'Base ref, for example main' },
        head: { type: 'string', description: 'Head ref, for example feature/x' },
      },
      required: ['owner', 'name', 'base', 'head'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return gh.compareRefs(args.owner, args.name, args.base, args.head)
    },
  })

  register({
    name: 'plugin_publish_status',
    description: 'Read a publish job by id, including each step state and detail.',
    parameters: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      const job = jobs.get(args.jobId)
      if (!job) throw new Error(`没有任务 ${args.jobId}`)
      return job
    },
  })

  register({
    name: 'plugin_market_probe',
    description:
      'Check whether a plugin is published and indexed: npm package, the GitHub dsh-plugin topic, the release tag, and any configured market index URLs. A failed probe reports unknown, never absent.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'npm package name' },
        owner: { type: 'string' },
        repo: { type: 'string' },
        version: { type: 'string' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      return probeMarket(args, gh, cfg, transport)
    },
  })

  return definitions
}
