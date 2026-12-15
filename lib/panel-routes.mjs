/**
 * The `/github-console/api/*` dispatch table: one exact-match arm per route, plus
 * the proposal route's regex arm and the 404 that closes the table.
 *
 * Why this is its own module: lib/panel.mjs had reached 950/950 lines because
 * five route batches (V-05, V-07, N-01, Z-04, G-06) all added arms to the one
 * table living next to the fence and the bridge token. Raising the ceiling only
 * postpones the same red one batch later, so the surface splits instead — and
 * this file is where F-group panel routes go (F-02b's dirty-check answer,
 * docs/decisions/0007 §4.3), which is why its ceiling keeps a margin.
 *
 * What deliberately stays in lib/panel.mjs, because it cannot be judged from
 * here: host route auth (WebServer), the `PUBLIC_ROUTES` selector source, the
 * bridge token transport, the `/api/*` credential check, the
 * `usingApproval('panel-nonce', …)` wrapper that surrounds the call into this
 * module, and `POST /api/ui` — the only arm that writes `app.ui`, which 0004
 * §6.3 pins to that file, so this table deliberately holds no `app`. This module
 * never decides whether a request is allowed to reach it.
 *
 * Every route reaches GitHub only through `gh` (the `call()` gate) and every
 * write route asks `requireWrite()` first, unchanged from when the table lived
 * in lib/panel.mjs. The factory takes what apply() used to close over as
 * parameters, so no module boundary holds a second, hidden owner for shared
 * state (D-03 S0).
 */
import { intentFor, previewForCall } from './destructive.mjs'
import { panelConfirmRejected } from './panel-confirm.mjs'
import { nonceRequiredFor } from './panel-nonce.mjs'
import { commandCatalog, invocationOf } from './commands.mjs'
import { collectFiles } from './collect.mjs'
import { PREFIX } from './context.mjs'
import {
  appendAudit,
  audited,
  auditPath,
  auditSummary,
  readAudit,
  requireWrite as requireWriteWith,
} from './gh.mjs'
import { requestOrigin, sendJson } from './http.mjs'
import { statusWithHealth } from './health.mjs'
import { replayOf, withReplay } from './replay.mjs'
import { runPublish } from './jobs.mjs'
import { localDiff, localStatus } from './git-local.mjs'
import { gitRootOf } from './git-status.mjs'
import { discussionDetail, listDiscussions } from './discussions.mjs'
import { marketReadiness, readLocalPackage } from './market.mjs'
import { dispatchWorkflow, ensurePublishWorkflow, npmPublishState, waitForWorkflowRun } from './npm.mjs'
import { attachReleaseAsset, buildTarball } from './assets.mjs'
import { marketIndex, marketProbe } from './panel-routes-publish.mjs'
import { preflight, resolvePublishBranch } from './publish.mjs'
import { createUserRepo, creationGap, deleteRepo, updateRepo } from './repo-admin.mjs'
import { createBranch, createTag, deleteBranch, deleteTag, listTags, readProtection, repoRecord, setDefaultBranch } from './refs.mjs'
import { SEARCH_SCOPES, search } from './search.mjs'

export function createPanelRoutes(deps) {
  const {
    cfg,
    gh,
    compat,
    // F-09b: `ctx` is used by exactly one route pair (`/api/local`), to ask the
    // host for its default working directory when the binding has no root. It is
    // the same `gitRootOf()` the bind gate calls, so both answer with one root.
    ctx,
    jobs,
    resolveDir,
    discover,
    transport,
    // Per request, not once: a host can mount its panel after apply() (0004 §6.3).
    proposalsOf = () => null,
    workspace,
    bridgeStatus,
    attachIndexToMarket,
    nonces = null,
    // F-01: late-bound (`index.js` assembles the tool registry after the panel,
    // because the tools read the panel's bridge status). A getter keeps that
    // order without a second registry and without a mutable copy of the list.
    toolDefinitions = () => [],
  } = deps
  // Thin wrappers keep the moved call sites untouched: the module-level helpers
  // take as parameters what apply() used to close over.
  const requireWrite = (capability = 'repoWrite') => requireWriteWith(gh, cfg, capability)
  // F1-3: panelConfirmRejected moved to lib/panel-confirm.mjs in F2 (line budget).

  /**
   * The arms below are exact matches on `${method} ${pathname}`, so their order
   * carries no meaning except for the proposal regex, which must stay last: it
   * is the only arm that matches a pattern rather than a literal, and every
   * literal it could shadow is checked first.
   */
  async function dispatch(request, response, url, body) {
    const route = `${request.method} ${url.pathname}`
    const args = body && typeof body === 'object' ? body : {}

    // F2 (0011 §3): bridge-token auth already ran in lib/panel.mjs before this
    // dispatch; verify the one-shot nonce here, before any requireWrite/gh.call.
    if (nonceRequiredFor(request.method, url.pathname, args)) {
      if (!nonces) throw Object.assign(new Error('write nonce service unavailable'), { status: 503, code: 'PANEL_NONCE_UNAVAILABLE' })
      await nonces.consume({ method: request.method, route: url.pathname, body: args, nonce: args.nonce })
    }
    if (route === 'POST /github-console/api/write-nonce') {
      if (!nonces) throw Object.assign(new Error('write nonce service unavailable'), { status: 503, code: 'PANEL_NONCE_UNAVAILABLE' })
      return sendJson(response, 200, await nonces.issue({ method: 'POST', route: args.route, body: args.body }))
    }

    if (route === 'POST /github-console/api/auth/device/start') {
      return sendJson(response, 200, await gh.deviceStart())
    }
    if (route === 'POST /github-console/api/auth/device/poll') {
      return sendJson(response, 200, await gh.devicePoll(args.deviceCode))
    }
    if (route === 'POST /github-console/api/auth/oauth/start') {
      return sendJson(response, 200, await gh.beginOAuth(requestOrigin(request)))
    }
    if (route === 'POST /github-console/api/auth/oauth/clear') {
      // Callback slot only: the device-code authorization stays untouched.
      const result = await gh.clearOAuth()
      await appendAudit({ action: 'auth.oauth-clear', account: '', ok: true, detail: `slot=${result.slot}` })
      return sendJson(response, 200, result)
    }
    if (route === 'POST /github-console/api/auth/use') {
      const auth = await gh.useConnection(args.kind)
      await appendAudit({ action: 'auth.use', account: auth.account || auth.fingerprint || '', detail: args.kind })
      return sendJson(response, 200, { active: auth.kind, ok: true })
    }
    if (route === 'POST /github-console/api/auth/pat') {
      const result = await gh.setPat(args.token)
      await appendAudit({ action: 'auth.pat-set', account: result.login, detail: result.fingerprint })
      return sendJson(response, 200, { ok: true, login: result.login, fingerprint: result.fingerprint, scopes: result.scopes })
    }
    if (route === 'POST /github-console/api/auth/pat/clear') {
      await gh.clearPat()
      await appendAudit({ action: 'auth.pat-clear', account: '', detail: '' })
      return sendJson(response, 200, { ok: true })
    }
    if (route === 'POST /github-console/api/status') {
      // V-01: the answer is assembled by lib/health.mjs, not here. It carries the
      // same four fields as before (status, `workspace` for the panel's "current
      // repository" card — 0007 — `compat` and `bridge`) plus the `health` strip
      // derived from them. This table stays a table: an arm may call a builder,
      // it may not become one.
      return sendJson(response, 200, await statusWithHealth({ gh, workspace, compat, bridge: bridgeStatus }))
    }
    if (route === 'POST /github-console/api/readonly') {
      // V-07: the console's first principle is that a user can always stop, so
      // the gate is reachable from the top bar. It is a real switch because
      // `cfg` is the one object the single write gate (`gh.call()`), `requireWrite`
      // and `status()` all read — flipping it here changes what every later
      // write does, for panel routes and agent tools alike.
      //
      // It only ever narrows: a deployment that declared `readOnly: true` keeps
      // it, because letting a click undo a configured fence would be a weakening.
      if (typeof args.enabled !== 'boolean') {
        return sendJson(response, 400, { error: 'enabled 必须是布尔值', code: 'INVALID' })
      }
      // The guard short-circuits on the SOURCE, not on `enabled === false`: testing
      // the value alone let a no-op `{enabled: true}` rewrite 'config' → 'panel', and
      // the next `{enabled: false}` then passed. So a configured fence answers without
      // touching `readOnlySource` at all.
      if (cfg.readOnlySource === 'config') {
        if (args.enabled === false) return sendJson(response, 409, { error: '配置里把 readOnly 设成了 true，面板不能把它关掉', code: 'READ_ONLY_CONFIGURED' })
        return sendJson(response, 200, { readOnly: cfg.readOnly, source: cfg.readOnlySource })
      }
      cfg.readOnly = args.enabled
      cfg.readOnlySource = args.enabled ? 'panel' : ''
      await appendAudit({ action: 'readonly.toggle', account: '', ok: true, detail: `enabled=${args.enabled}` })
      return sendJson(response, 200, { readOnly: cfg.readOnly, source: cfg.readOnlySource })
    }
    if (route === 'POST /github-console/api/auth/register') {
      // Re-registering throws away the current App (and its private key) and
      // drops the chosen installation, so require an explicit reset flag. The
      // panel otherwise offers the install page instead of a second App.
      const existing = await gh.appConfigured()
      if (existing && args.reset !== true) {
        return sendJson(response, 409, {
          error: '已经注册过 GitHub App：要沿用就打开安装页，确实要重来请用状态页的「重新注册」',
          code: 'APP_EXISTS',
        })
      }
      const origin = requestOrigin(request)
      const state = gh.beginManifest()
      return sendJson(response, 200, {
        setupUrl: `${origin}${PREFIX}/setup`,
        state,
        note: '打开 setupUrl 完成 GitHub 侧注册；回调成功后回到这里刷新',
      })
    }
    if (route === 'POST /github-console/api/auth/reset') {
      return sendJson(response, 200, await gh.resetApp())
    }
    if (route === 'POST /github-console/api/installations') {
      return sendJson(response, 200, { items: await gh.installations() })
    }
    if (route === 'POST /github-console/api/installations/select') {
      return sendJson(response, 200, await gh.selectInstallation(args.id))
    }
    if (route === 'POST /github-console/api/repos') {
      return sendJson(response, 200, await gh.listRepositories(args.q))
    }
    if (route === 'POST /github-console/api/tree') {
      return sendJson(response, 200, await gh.readTree(args.owner, args.name, args.ref))
    }
    if (route === 'POST /github-console/api/file/read') {
      return sendJson(response, 200, await gh.readFile(args.owner, args.name, args.path, args.ref))
    }
    if (route === 'POST /github-console/api/file/write') {
      await requireWrite('repoWrite')
      return sendJson(
        response,
        200,
        await audited('file.write', `${args.owner}/${args.name}:${args.path}`, () =>
          gh.writeFile(args.owner, args.name, args.path, args.text, args.message, args.sha, args.ref),
        ),
      )
    }
    if (route === 'POST /github-console/api/board') {
      return sendJson(response, 200, await gh.board(args.owner, args.name))
    }
    if (route === 'POST /github-console/api/discussions') {
      // F-12: the panel's read of the repository forum. Read-only by construction,
      // so — like `/api/events` — it keeps answering while the read-only gate is on;
      // the writes stay in the tool surface, where the approval gate can see them.
      const answer =
        args.what === 'detail'
          ? await discussionDetail(gh, args.owner, args.name, args.number, { limit: args.limit })
          : await listDiscussions(gh, args.owner, args.name, { limit: args.limit, cursor: args.cursor, categoryId: args.categoryId, answered: args.answered })
      return sendJson(response, 200, answer)
    }
    if (route === 'POST /github-console/api/events') {
      // V-05: the activity view reads GitHub's repository event feed, not the
      // audit trail — the two answer different questions and must stay distinct.
      return sendJson(response, 200, await gh.listEvents(args.owner, args.name, { limit: args.limit }))
    }
    if (route === 'POST /github-console/api/workspace') {
      // 0007: the panel is the only place a repository is bound. It changes local
      // state only, so it writes an audit row but sends nothing to GitHub — which
      // is also why binding never checks that the repository is reachable.
      return sendJson(response, 200, await workspace.read())
    }
    if (route === 'POST /github-console/api/local') {
      // F-09b: one read bundle for the local-changes view (`what: 'status'`) and
      // one file's two sides (`what: 'diff'`). Deliberately **no requireWrite()**:
      // both only read this machine, write nothing and reach no network, which is
      // why they keep answering while the read-only gate is on. The root is the
      // binding's, else the host's default — the same priority the dirty gate
      // uses, so the panel cannot inspect a directory the gate would not.
      const bound = await workspace.read()
      const root = gitRootOf(ctx, args.gitRoot || bound.gitRoot)
      const answer = args.what === 'diff' ? localDiff(root, args.path, args.group) : localStatus(ctx, root)
      return sendJson(response, 200, answer)
    }
    if (route === 'POST /github-console/api/workspace/bind') {
      // `gitRoot` is optional: empty means "let lib/git-status.mjs pick the root"
      // (0007 §4.3's priority 2), and the answer says whether anything was read.
      const bound = await workspace.bind(args.owner, args.name, { source: 'explicit', gitRoot: args.gitRoot })
      await appendAudit({
        action: 'workspace.bind',
        account: '',
        ok: bound.persisted,
        detail: `${bound.owner}/${bound.name}${bound.checked ? '' : `（未校验：${bound.reason}）`}`,
      })
      return sendJson(response, 200, bound)
    }
    if (route === 'POST /github-console/api/workspace/clear') {
      const cleared = await workspace.clear()
      await appendAudit({ action: 'workspace.clear', account: '', ok: cleared.persisted })
      return sendJson(response, 200, cleared)
    }
    if (route === 'POST /github-console/api/batch') {
      return sendJson(response, 200, await gh.runBatch(args))
    }
    if (route === 'POST /github-console/api/audit') {
      const items = await readAudit(args)
      return sendJson(response, 200, {
        path: auditPath(),
        summary: await auditSummary(),
        returned: items.length,
        // F-13: the replayable form travels with the row, built here so the panel
        // and the agent read one shape instead of two regexes over `action`.
        items: withReplay(items, cfg.baseUrl),
      })
    }
    if (route === 'POST /github-console/api/notifications') {
      return sendJson(response, 200, await gh.listNotifications(args))
    }
    if (route === 'POST /github-console/api/notifications/read') {
      return sendJson(
        response,
        200,
        await audited('notifications.read', args.all ? 'all' : (args.ids || []).join(','), () => gh.markNotificationsRead(args)),
      )
    }
    if (route === 'POST /github-console/api/search/code') {
      return sendJson(response, 200, await gh.searchCode(args.q, args))
    }
    // F-01: the palette's two reads. `commands` serves the catalog generated from
    // the registered definitions, so the panel and the agent can never advertise
    // different tool surfaces; it is read fresh on every call because the
    // registry is assembled after the panel is (index.js hands it over late).
    if (route === 'POST /github-console/api/commands') {
      const commands = commandCatalog(toolDefinitions()).map((entry) => ({ ...entry, invocation: invocationOf(entry) }))
      return sendJson(response, 200, { commands, scopes: SEARCH_SCOPES, group: args.group || '' })
    }
    if (route === 'POST /github-console/api/search') {
      return sendJson(response, 200, await search(gh, args.scope, args.q, { limit: args.limit }))
    }
    if (route === 'POST /github-console/api/releases') {
      return sendJson(response, 200, await gh.listReleases(args.owner, args.name))
    }
    if (route === 'POST /github-console/api/commits') {
      return sendJson(response, 200, await gh.listCommits(args.owner, args.name, args))
    }
    if (route === 'POST /github-console/api/compare') {
      return sendJson(response, 200, await gh.compareRefs(args.owner, args.name, args.base, args.head))
    }
    if (route === 'POST /github-console/api/pull/detail') {
      return sendJson(response, 200, await gh.pullDetail(args.owner, args.name, args.number))
    }
    if (route === 'POST /github-console/api/pull/comment') {
      await requireWrite('pullWrite')
      return sendJson(
        response,
        200,
        await audited('pull.comment', `${args.owner}/${args.name}#${args.number}`, () =>
          gh.addPullComment(args.owner, args.name, args.number, args.body, args.path ? { path: args.path, number: args.line } : null),
        ),
      )
    }
    if (route === 'POST /github-console/api/pull/review') {
      await requireWrite('pullWrite')
      return sendJson(
        response,
        200,
        await audited('pull.review', `${args.owner}/${args.name}#${args.number} ${args.event}`, () =>
          gh.submitReview(args.owner, args.name, args.number, args.event, args.body),
        ),
      )
    }
    if (route === 'POST /github-console/api/pull/merge') {
      await requireWrite('pullWrite')
      if (panelConfirmRejected(response, 'gh_pulls', 'merge', args)) return
      return sendJson(
        response,
        200,
        await audited('pull.merge', `${args.owner}/${args.name}#${args.number} ${args.method || 'squash'}`, () =>
          gh.mergePull(args.owner, args.name, args.number, args.method),
        ),
      )
    }
    if (route === 'POST /github-console/api/issue/update') {
      await requireWrite('issueWrite')
      if (args.state === 'closed' && panelConfirmRejected(response, 'gh_issues', 'update', args)) return
      const patch = {}
      for (const key of ['title', 'body', 'state', 'labels', 'assignees', 'milestone']) {
        if (args[key] !== undefined) patch[key] = args[key]
      }
      return sendJson(
        response,
        200,
        await audited('issue.update', `${args.owner}/${args.name}#${args.number}`, () =>
          gh.updateIssue(args.owner, args.name, args.number, patch),
        ),
      )
    }
    if (route === 'POST /github-console/api/actions/log') {
      return sendJson(response, 200, await gh.runLog(args.owner, args.name, args.runId, args.tailLines || 120))
    }
    /* F-04 / F-03: the git page. One read bundle so the page opens complete, and
     * one arm per write — every write asks `requireWrite()` first, needs
     * `confirm: true` (the same control the tool body applies, so the panel and
     * the agent cannot differ), and is recorded by `gh.call()` inside `audited`.
     * `create` is the arm that cannot fail late: the PAT gap is reported as data
     * by the read bundle, and the write route refuses before the request. */
    if (route === 'POST /github-console/api/git') {
      const [record, branches, tags, creation] = await Promise.all([
        repoRecord(gh, args.owner, args.name),
        gh.listBranches(args.owner, args.name),
        listTags(gh, args.owner, args.name, args.limit),
        creationGap(gh),
      ])
      return sendJson(response, 200, { record, branches: branches.items, tags: tags.items, creation })
    }
    if (route === 'POST /github-console/api/git/protection') {
      return sendJson(response, 200, await readProtection(gh, args.owner, args.name, args.branch))
    }
    if (route === 'POST /github-console/api/git/branch/create') {
      await requireWrite()
      return sendJson(response, 200, await audited('branch.create', `${args.owner}/${args.name}:${args.branch}`, () =>
        createBranch(gh, args.owner, args.name, args.branch, args.from)))
    }
    if (route === 'POST /github-console/api/git/branch/delete') {
      await requireWrite()
      if (panelConfirmRejected(response, 'gh_repos', 'branch-delete', args)) return
      return sendJson(response, 200, await audited('branch.delete', `${args.owner}/${args.name}:${args.branch}`, () =>
        deleteBranch(gh, args.owner, args.name, args.branch)))
    }
    if (route === 'POST /github-console/api/git/tag/create') {
      await requireWrite()
      return sendJson(response, 200, await audited('tag.create', `${args.owner}/${args.name}:${args.tag}`, () =>
        createTag(gh, args.owner, args.name, args.tag, args.ref, args.message)))
    }
    if (route === 'POST /github-console/api/git/tag/delete') {
      await requireWrite()
      if (panelConfirmRejected(response, 'gh_repos', 'tag-delete', args)) return
      return sendJson(response, 200, await audited('tag.delete', `${args.owner}/${args.name}:${args.tag}`, () =>
        deleteTag(gh, args.owner, args.name, args.tag)))
    }
    if (route === 'POST /github-console/api/git/default-branch') {
      await requireWrite()
      if (panelConfirmRejected(response, 'gh_repos', 'default-branch', args)) return
      return sendJson(response, 200, await audited('repo.default_branch', `${args.owner}/${args.name}:${args.branch}`, () =>
        setDefaultBranch(gh, args.owner, args.name, args.branch)))
    }
    if (route === 'POST /github-console/api/repo/update') {
      await requireWrite()
      if (panelConfirmRejected(response, 'gh_repos', 'update', args)) return
      return sendJson(response, 200, await audited('repo.update', `${args.owner}/${args.name}`, () =>
        updateRepo(gh, args.owner, args.name, args)))
    }
    if (route === 'POST /github-console/api/repo/create') {
      await requireWrite()
      if (args.confirm !== true) return sendJson(response, 400, { error: '创建仓库需要 confirm: true', code: 'INVALID' })
      return sendJson(response, 200, await audited('repo.create', args.name, () =>
        createUserRepo(gh, { name: args.name, private: args.private, description: args.description })))
    }
    if (route === 'POST /github-console/api/repo/delete') {
      await requireWrite()
      if (panelConfirmRejected(response, 'gh_repos', 'delete', args)) return
      return sendJson(response, 200, await audited('repo.delete', `${args.owner}/${args.name}`, () =>
        deleteRepo(gh, args.owner, args.name)))
    }
    if (route === 'POST /github-console/api/workflows') {
      return sendJson(response, 200, await gh.listWorkflows(args.owner, args.name))
    }
    if (route === 'POST /github-console/api/workflows/dispatch') {
      await requireWrite('workflowsWrite')
      if (panelConfirmRejected(response, 'gh_actions', 'dispatch', args)) return
      return sendJson(
        response,
        200,
        await audited('workflow.dispatch', `${args.owner}/${args.name}:${args.workflow}`, () =>
          gh.dispatchNamedWorkflow(args.owner, args.name, args.workflow, args.ref, args.inputs),
        ),
      )
    }
    if (route === 'POST /github-console/api/issues') {
      return sendJson(response, 200, await gh.listIssues(args.owner, args.name, args.state))
    }
    if (route === 'POST /github-console/api/pulls') {
      return sendJson(response, 200, await gh.listPulls(args.owner, args.name, args.state))
    }
    if (route === 'POST /github-console/api/actions') {
      return sendJson(response, 200, await gh.listRuns(args.owner, args.name))
    }
    if (route === 'POST /github-console/api/release/asset') {
      await requireWrite('repoWrite')
      if (panelConfirmRejected(response, 'plugin_release', 'asset', args)) return
      const dir = resolveDir(args.dir)
      const pkg = await readLocalPackage(dir)
      // Every file, no batch cap: the tarball is the whole package (D-06).
      const collected = await collectFiles(dir, Number.POSITIVE_INFINITY, {
        maxFiles: Number.POSITIVE_INFINITY,
        maxRepoFileBytes: cfg.maxRepoFileBytes,
      })
      const fileName =
        args.fileName || `${pkg.name.replace(/^@[^/]+\//, '')}-${pkg.version}.tgz`
      const asset = await attachReleaseAsset(
        gh,
        args.owner,
        args.repo,
        args.version || pkg.version,
        fileName,
        buildTarball([...collected.files, ...collected.assets]),
      )
      const ref = await gh
        .call(
          `/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}/git/ref/heads/${encodeURIComponent(
            await resolvePublishBranch(gh, args.owner, args.repo, cfg),
          )}`,
        )
        .catch(() => null)
      return sendJson(response, 200, {
        package: `${pkg.name}@${pkg.version}`,
        files: collected.files.length,
        asset,
        gitInstall: ref && ref.object ? `git+https://github.com/${args.owner}/${args.repo}.git#${ref.object.sha}` : '',
      })
    }
    if (route === 'POST /github-console/api/npm/status') {
      return sendJson(
        response,
        200,
        await npmPublishState(gh, cfg, {
          owner: args.owner,
          repo: args.repo,
          dir: resolveDir(args.dir),
        }, transport),
      )
    }
    if (route === 'POST /github-console/api/market/readiness') {
      return sendJson(response, 200, await marketReadiness(gh, cfg, { owner: args.owner, repo: args.repo, dir: resolveDir(args.dir) }))
    }
    if (route === 'POST /github-console/api/market/attach') {
      return sendJson(
        response,
        200,
        await attachIndexToMarket({ url: args.url || `${requestOrigin(request)}${PREFIX}/market/index.json` }),
      )
    }
    if (route === 'POST /github-console/api/npm/prepare') {
      const pkg = await readLocalPackage(resolveDir(args.dir))
      const branch = args.branch || (await resolvePublishBranch(gh, args.owner, args.repo, cfg))
      const prepared = await ensurePublishWorkflow(gh, args.owner, args.repo, branch, cfg.npmWorkflow)
      return sendJson(response, 200, {
        ...prepared,
        branch,
        package: `${pkg.name}@${pkg.version}`,
        hint:
          '首次发布前：到 npmjs.com 手动发一次该版本（或给仓库加 NPM_TOKEN secret）；随后在包设置里把 Trusted Publisher 指向本仓库与本 workflow。',
      })
    }
    if (route === 'POST /github-console/api/npm/dispatch') {
      await requireWrite('workflowsWrite')
      if (panelConfirmRejected(response, 'plugin_release', 'npm_publish', args)) return
      const since = Date.now()
      const dispatchRef = args.branch || (await resolvePublishBranch(gh, args.owner, args.repo, cfg))
      await dispatchWorkflow(gh, args.owner, args.repo, cfg.npmWorkflow, dispatchRef, args.dryRun ? { dry_run: 'true' } : undefined)
      const run = await waitForWorkflowRun(gh, args.owner, args.repo, cfg.npmWorkflow, since, cfg.npmPollSeconds * 1000)
      return sendJson(response, 200, { run })
    }
    if (route === 'POST /github-console/api/market/index') {
      // The builder moved to lib/panel-routes-publish.mjs when this table reached
      // 635/640 and F-12 needed one more arm (0002 §8.6). It still writes through
      // `gh.writeFile`, so nothing about the gate or the audit row changed.
      return sendJson(response, 200, await marketIndex(args, { gh, cfg, resolveDir }))
    }
    if (route === 'POST /github-console/api/publish/preflight') {
      return sendJson(response, 200, await preflight(resolveDir(args.dir), gh, cfg, transport))
    }
    if (route === 'POST /github-console/api/discover') {
      return sendJson(response, 200, await discover(args.root))
    }
    if (route === 'POST /github-console/api/publish/run') {
      await requireWrite('repoWrite')
      if (panelConfirmRejected(response, 'plugin_publish', 'publish', args)) return
      const dir = resolveDir(args.dir)
      const job = jobs.create({ dir, owner: args.owner, repo: args.repo })
      await appendAudit({ action: 'publish.run', target: `${args.owner}/${args.repo}`, ok: true })
      void runPublish({ job, gh, cfg, transport, dir, owner: args.owner, repo: args.repo, version: args.version, notes: args.notes, opts: args })
      return sendJson(response, 200, { jobId: job.id })
    }
    if (route === 'POST /github-console/api/publish/job') {
      const job = jobs.get(args.jobId)
      if (!job) return sendJson(response, 404, { error: '没有这个任务' })
      return sendJson(response, 200, job)
    }
    if (route === 'POST /github-console/api/publish/jobs') {
      return sendJson(response, 200, { items: jobs.list() })
    }
    if (route === 'POST /github-console/api/market/probe') {
      return sendJson(response, 200, await marketProbe(args, { gh, cfg, transport }))
    }
    if (route === 'POST /github-console/api/preview') {
      // F1-3 (0010 §4): read-only preview after the bridge credential check;
      // never calls gh.call(), never writes audit; previewForCall itself is pure.
      const source = args.args && typeof args.args === 'object' ? args.args : args
      const call = { ...source }
      if (args.action !== undefined) call.action = args.action
      if (args.op !== undefined) call.op = args.op
      if (args.tool !== undefined) call.tool = args.tool
      return sendJson(response, 200, previewForCall(args.tool || source.tool, call))
    }
    /* ---------------- proposal queue (0004 §6) ----------------
     * The queue is only reachable from here, so a host with no panel and no way
     * to get one has no queue at all (index.js decides that on use, 0004 §6.3)
     * and the A-level actions fall back to the host approval card.
     * The plaintext nonce travels on the panel route in both directions
     * (`POST` returns it, `GET` hands it back while the proposal is pending) —
     * 0004 §6.3 step 3. The agent side reads a different function
     * (`proposals.list`), which strips it, so an agent cannot approve its own
     * proposal. Both routes sit behind the `/api/*` credential check — a bearer
     * header **or** the HttpOnly bridge cookie, both constant time, neither → 401;
     * the bearer stays for non-browser callers that already hold the token — and
     * host route auth (WebServer, `required`). Neither check lives in this module:
     * host route auth runs before the handler in lib/panel.mjs, the credential
     * check runs there before dispatching here, and the order between them is a
     * security property of that file.
     */
    if (route === `POST ${PREFIX}/api/proposals` || route === `GET ${PREFIX}/api/proposals`) {
      const proposals = proposalsOf()
      if (!proposals) return sendJson(response, 503, { error: 'panel unavailable', code: 'PANEL_UNAVAILABLE' })
      if (request.method === 'GET') return sendJson(response, 200, await proposals.listForPanel({ limit: args.limit }))
      const call = { ...(args.args && typeof args.args === 'object' ? args.args : {}), action: args.action, op: args.op }
      const intent = intentFor(args.tool, call)
      if (!intent) {
        return sendJson(response, 400, { error: '只有 A 级动作需要提案', code: 'NOT_PROPOSABLE' })
      }
      return sendJson(response, 200, await proposals.create({ tool: args.tool, action: args.action, op: args.op, args: call, intent }))
    }
    const proposalRoute = /^\/github-console\/api\/proposals\/([0-9a-f]+)\/(approve|reject|undo)$/.exec(url.pathname)
    if (request.method === 'POST' && proposalRoute) {
      const proposals = proposalsOf()
      if (!proposals) return sendJson(response, 503, { error: 'panel unavailable', code: 'PANEL_UNAVAILABLE' })
      const [, id, verb] = proposalRoute
      // A ProposalError carries its own status and code, so a nonce mismatch is a
      // 401 and a terminal proposal a 409 instead of an opaque 500.
      if (verb === 'approve') {
        return sendJson(response, 200, await proposals.approve(id, { nonce: args.nonce, reason: args.reason, decidedBy: 'panel' }))
      }
      // 0004 §7.1: undo is panel-only. gh_approvals' action enum is frozen at three
      // values and the snapshot locks that schema verbatim, so the agent has no
      // route to it at all.
      if (verb === 'undo') return sendJson(response, 200, await proposals.undo(id, { nonce: args.nonce }))
      return sendJson(response, 200, await proposals.reject(id, { reason: args.reason, decidedBy: 'panel' }))
    }
    return sendJson(response, 404, { error: `no route for ${route}` })
  }

  return { dispatch }
}
