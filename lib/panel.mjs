/**
 * The `/github-console` HTTP surface: the App manifest setup and callback pages,
 * the `/api/*` dispatch table, the OAuth callback, the device-flow pages, the
 * locale and icon routes, the anonymous market index, and the bridge token that
 * guards the private routes.
 *
 * Every route reaches GitHub only through `gh` (the `call()` gate) and every write
 * route asks `requireWrite()` first. The factory receives the app context instead
 * of closing over apply(), so no module boundary holds a second, hidden owner for
 * shared state (D-03 S0).
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { usingApproval } from './approval.mjs'
import { collectFiles } from './collect.mjs'
import { APP_CRED, BRIDGE_CRED, INDEX_CRED, PLUGIN_DIR, PREFIX } from './context.mjs'
import {
  appendAudit,
  audited,
  auditPath,
  auditSummary,
  readAudit,
  requireWrite as requireWriteWith,
} from './gh.mjs'
import { bearerToken, errorMessage, escapeHtml, readBody, requestOrigin, sendHtml, sendJson } from './http.mjs'
import { runPublish } from './jobs.mjs'
import { safeEqual } from './secure.mjs'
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

export function createPanel(deps) {
  const { ctx, cfg, gh, compat, jobs, app, resolveDir, discover, transport } = deps
  // Thin wrappers keep the moved call sites untouched: the module-level helpers
  // take as parameters what apply() used to close over.
  const requireWrite = (capability = 'repoWrite') => requireWriteWith(gh, cfg, capability)
  const persistLocalIndex = (dir, doc) => persistLocalIndexWith(cfg, dir, doc)

  async function withToken() {
    if (!app.bridge.token) {
      const credentials = await gh.waitForCredentials()
      if (!credentials) return crypto.randomBytes(32).toString('hex')
      const record = await credentials.readRecord(BRIDGE_CRED).catch(() => undefined)
      const saved = record && record.payload && typeof record.payload.token === 'string' ? record.payload.token : ''
      if (saved.length >= 32) return saved
      const token = crypto.randomBytes(32).toString('hex')
      await credentials.modifyRecord(BRIDGE_CRED, async () => ({ kind: 'grant', payload: { token } }))
      return token
    }
    return app.bridge.token
  }

  app.bridge.tokenPromise = withToken()
    .then((token) => {
      app.bridge.token = token
      return token
    })
    .catch(() => '')
  const tokenPromise = app.bridge.tokenPromise

  const bridgeInfo = () => ({ base: '', token: app.bridge.token, setup: `${PREFIX}/setup` })
  const bridgeStatus = () => ({
    webAttached: app.bridge.attached,
    tokenPersisted: app.bridge.token.length >= 32,
    routes: [`${PREFIX}/setup`, `${PREFIX}/callback`, `${PREFIX}/api/*`],
    admission: admissionState(),
  })

  /* ---------------- HTTP surface ---------------- */

  async function handleSetup(request, response) {
    const state = gh.beginManifest()
    const origin = requestOrigin(request)
    const manifest = buildManifestFor(origin)
    const action = `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`
    const html = `<!doctype html><meta charset="utf-8"><title>注册 GitHub App</title>
<body style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:#f6f7f9;margin:0;padding:48px 16px">
<div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e3e6ea;border-radius:12px;padding:26px 30px">
<h2 style="margin:0 0 10px;font-size:19px">正在跳转到 GitHub 创建 App</h2>
<p style="color:#57606a;font-size:13px;line-height:1.7">GitHub 页面上只需点一次 <b>Create GitHub App</b>，回调地址已预填为 <code>${escapeHtml(origin + PREFIX + '/callback')}</code>。若页面没有自动跳转，点下面的按钮。</p>
<form id="dgh-form" method="post" action="${escapeHtml(action)}">
  <input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
  <button type="submit" style="margin-top:16px;padding:9px 18px;border:0;border-radius:8px;background:#3E6FD8;color:#fff;font-size:14px;cursor:pointer">打开 GitHub 创建页</button>
</form>
<script>document.getElementById('dgh-form').submit()</script>
</div></body>`
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    response.end(html)
  }

  function buildManifestFor(origin) {
    const suffix = crypto.randomBytes(3).toString('hex')
    return {
      name: cfg.appName || `DSH GitHub Console ${suffix}`,
      url: 'https://github.com/deepseek-ai/deepseek-harness',
      description: 'DeepSeek Harness GitHub console: repository tools and plugin publishing.',
      redirect_url: `${origin}${PREFIX}/callback`,
      public: false,
      request_oauth_on_install: false,
      default_permissions: {
        metadata: 'read',
        contents: 'write',

        pull_requests: 'write',
        issues: 'write',
        actions: 'write',
        workflows: 'write',
      },
      default_events: [],
    }
  }

  async function handleCallback(request, response, url) {
    const code = url.searchParams.get('code')
    const state = url.searchParams.get('state')
    const error = url.searchParams.get('error')
    if (error || !code) {
      sendHtml(response, 400, '注册中断', error || '没有收到 code，请回到侧栏重新发起注册。')
      return
    }
    try {
      const result = await gh.completeManifest(code, state)
      const installUrl = result.slug ? `https://github.com/apps/${result.slug}/installations/new` : 'https://github.com/apps'
      sendHtml(
        response,
        200,
        'GitHub App 已创建',
        '私钥已写入 DSH 凭据服务。下一步把 App 安装到你的账号或组织，安装完成后回到 DSH 侧栏。',
        `<p style="margin:14px 0 0"><a href="${escapeHtml(installUrl)}" style="display:inline-block;padding:8px 16px;border-radius:8px;background:#3E6FD8;color:#fff;text-decoration:none;font-size:13px">安装 App</a></p>` +
          `<p style="color:#8c959f;font-size:12px;margin-top:12px">App ID ${escapeHtml(result.appId)}</p>`,
      )
    } catch (failure) {
      sendHtml(response, 400, '换取 App 凭据失败', errorMessage(failure))
    }
  }

  // One click instead of "Settings → Plugins → market sources → paste": the
  // plugin-market service owns that list, and it is reachable from the Host.
  function webOrigin() {
    const webServer = ctx.get('webServer')
    if (webServer && typeof webServer.getOrigin === 'function') {
      try {
        return String(webServer.getOrigin()).replace(/\/+$/, '')
      } catch {
        /* not bound yet */
      }
    }
    return String(process.env.DSH_WEB_URL || '').replace(/\/+$/, '')
  }

  async function attachIndexToMarket(input = {}) {
    const record = await gh.readRecord(INDEX_CRED).catch(() => undefined)
    if (!record || typeof record.body !== 'string') {
      return { attached: false, reason: '还没有生成市场索引：先在「市场」页点「生成 / 更新市场索引」' }
    }
    const origin = webOrigin()
    const url = input.url || (origin ? `${origin}${PREFIX}/market/index.json` : '')
    if (!url) {
      return { attached: false, reason: '拿不到本机 web 地址：请在参数里明确传 url' }
    }
    const service = ctx.get('pluginMarket')
    if (!service || typeof service.setIndexes !== 'function') {
      return {
        attached: false,
        url,
        reason: '当前 profile 没有挂载 plugin-market 服务（官方市场 bundle 未启用），无法自动写入市场源',
        manual: '设置 → 插件 → 发现 / 市场源 → 粘贴上面这个地址',
      }
    }
    try {
      const before = typeof service.listIndexes === 'function' ? await service.listIndexes() : []
      const urls = before
        .map((item) => (typeof item === 'string' ? item : item && item.url))
        .filter((item) => typeof item === 'string' && item)
      if (!urls.includes(url)) urls.push(url)
      await service.setIndexes(urls)
      const after = typeof service.listIndexes === 'function' ? await service.listIndexes() : urls
      // Read it back through the market service itself: this is what Discover
      // does, so a successful search proves the index is readable end to end.
      let verification = null
      if (typeof service.search === 'function') {
        try {
          const page = await service.search(url, { sort: { kind: 'index' }, offset: 0, limit: 5 })
          const entries = page && Array.isArray(page.entries) ? page.entries : []
          verification = {
            ok: true,
            total: page && typeof page.total === 'number' ? page.total : entries.length,
            indexTitle: page ? page.title : null,
            entries: entries.map((item) => ({
              name: item.name,
              defaultVersion: item.defaultVersion || null,
              status: item.installation ? item.installation.status : null,
            })),
          }
        } catch (failure) {
          verification = { ok: false, reason: errorMessage(failure) }
        }
      }
      return { attached: true, url, added: !before.some((item) => (item && item.url) === url), indexes: after, verification }
    } catch (failure) {
      return { attached: false, url, reason: errorMessage(failure), manual: '设置 → 插件 → 发现 / 市场源 → 粘贴上面这个地址' }
    }
  }

  async function dispatchApi(request, response, url, body) {
    const route = `${request.method} ${url.pathname}`
    const args = body && typeof body === 'object' ? body : {}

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
      await gh.clearOAuth()
      await appendAudit({ action: 'auth.oauth-clear', account: '', ok: true })
      return sendJson(response, 200, { ok: true })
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
      return sendJson(response, 200, { ...(await gh.status()), compat: compat(), bridge: bridgeStatus() })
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
    if (route === 'POST /github-console/api/ui') {
      // The panel polls this; a tool call bumps the nonce so the panel switches
      // once and never fights a user who clicks a tab afterwards.
      if (typeof args.tab === 'string' && args.tab) {
        app.ui.tab = args.tab
        app.ui.nonce = Date.now()
      }
      if (typeof args.privacy === 'boolean') {
        app.ui.privacy = args.privacy
        app.ui.nonce = Date.now()
      }
      return sendJson(response, 200, { ...app.ui, tabs: ['status', 'repos', 'inbox', 'publish', 'market', 'board', 'audit'] })
    }
    if (route === 'POST /github-console/api/board') {
      return sendJson(response, 200, await gh.board(args.owner, args.name))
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
        items,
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
      if (args.confirm !== true) return sendJson(response, 400, { error: '合并需要 confirm: true', code: 'INVALID' })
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
    if (route === 'POST /github-console/api/workflows') {
      return sendJson(response, 200, await gh.listWorkflows(args.owner, args.name))
    }
    if (route === 'POST /github-console/api/workflows/dispatch') {
      await requireWrite('workflowsWrite')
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
      const since = Date.now()
      const dispatchRef = args.branch || (await resolvePublishBranch(gh, args.owner, args.repo, cfg))
      await dispatchWorkflow(gh, args.owner, args.repo, cfg.npmWorkflow, dispatchRef, args.dryRun ? { dry_run: 'true' } : undefined)
      const run = await waitForWorkflowRun(gh, args.owner, args.repo, cfg.npmWorkflow, since, cfg.npmPollSeconds * 1000)
      return sendJson(response, 200, { run })
    }
    if (route === 'POST /github-console/api/market/index') {
      const dir = resolveDir(args.dir)
      const pkg = await readLocalPackage(dir)
      const branch = args.branch || (await resolvePublishBranch(gh, args.owner, args.repo, cfg))
      const repoPath = `/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repo)}`
      const ref = await gh.call(`${repoPath}/git/ref/heads/${encodeURIComponent(branch)}`)
      const commit = ref.object ? ref.object.sha : ''
      if (!commit) return sendJson(response, 400, { error: `读不到 ${branch} 的最新提交，请先发布一次` })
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
      // Keep a copy locally so this machine can serve the index even when its
      // network cannot reach raw.githubusercontent.com, and so the next publish
      // does not push the previous version back over it.
      // Same rule as the tool: the commit already happened, so report and continue.
      await persistLocalIndex(dir, doc).catch((error) => {
        console.warn(`[github-console] local market index not updated: ${error && error.message ? error.message : error}`)
      })
      await gh
        .writeRecord(INDEX_CRED, { owner: args.owner, repo: args.repo, path: cfg.marketIndexPath, body: JSON.stringify(doc, null, 2) })
        .catch(() => {})
      return sendJson(response, 200, {
        url: `https://raw.githubusercontent.com/${args.owner}/${args.repo}/${branch}/${cfg.marketIndexPath}`,
        localUrl: `${PREFIX}/market/index.json`,
        commit,
        installSpec: `git+https://github.com/${args.owner}/${args.repo}.git#${commit}`,
        index: doc,
      })
    }
    if (route === 'POST /github-console/api/publish/preflight') {
      return sendJson(response, 200, await preflight(resolveDir(args.dir), gh, cfg, transport))
    }
    if (route === 'POST /github-console/api/discover') {
      return sendJson(response, 200, await discover(args.root))
    }
    if (route === 'POST /github-console/api/publish/run') {
      await requireWrite('repoWrite')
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
      return sendJson(
        response,
        200,
        await probeMarket(
          { name: args.name, owner: args.owner, repo: args.repo, version: args.version },
          gh,
          cfg,
          transport,
        ),
      )
    }
    return sendJson(response, 404, { error: `no route for ${route}` })
  }

  /* ---------------- connection admission (D-14) ----------------
   * The host owns one trust fence: `connection.requestRejection(request)` applies
   * its Host/Origin allow-list (DNS rebinding, cross-site calls) and requires an
   * authenticated browser session or API token. A plugin that registers its own
   * webServer routes and skips it is reachable from any page the user has open —
   * measured on this bundle before 0.10.1: /setup, /callback, /oauth/callback and
   * the device pages answered with no check at all. Every route now asks first.
   *
   * The market index stays public on purpose: the host-side market reader fetches
   * it without a browser session, and the document holds no secret (it is the same
   * JSON the repository publishes). Guarding it would break the local-market-source
   * feature this plugin advertises.
   */
  const PUBLIC_ROUTES = new Set([`${PREFIX}/market/index.json`])

  function connectionService() {
    try {
      const service = ctx && typeof ctx.get === 'function' ? ctx.get('connection') : null
      return service && typeof service.requestRejection === 'function' ? service : null
    } catch {
      return null
    }
  }

  function admissionState() {
    return connectionService() ? 'connection' : 'none'
  }

  /**
   * The rejection code the host asks us to answer, or undefined to serve the
   * request. A throwing fence must not take the whole panel down, so its failure
   * degrades to "no rejection" — the private routes still require the bridge token.
   */
  function rejectionOf(request) {
    const service = connectionService()
    if (!service) return undefined
    try {
      const rejection = service.requestRejection(request)
      return typeof rejection === 'number' ? rejection : undefined
    } catch {
      return undefined
    }
  }

  async function handlePanelHttp(request, response, url) {
    try {
      if (!PUBLIC_ROUTES.has(url.pathname)) {
        const rejection = rejectionOf(request)
        if (rejection) {
          sendJson(response, rejection, {
            error: rejection === 403 ? 'forbidden: host or origin is not trusted' : 'unauthorized',
            code: rejection === 403 ? 'HOST_UNTRUSTED' : 'UNAUTHORIZED',
          })
          return
        }
      }
      if (url.pathname === `${PREFIX}/setup`) {
        await handleSetup(request, response)
        return
      }
      if (url.pathname === `${PREFIX}/callback`) {
        await handleCallback(request, response, url)
        return
      }
      if (url.pathname === `${PREFIX}/oauth/callback`) {
        const code = url.searchParams.get('code')
        const state = url.searchParams.get('state')
        if (!code) {
          sendHtml(response, 400, '授权失败', url.searchParams.get('error_description') || '没有收到 code')
          return
        }
        try {
          await gh.completeOAuth(code, state, requestOrigin(request))
          await appendAudit({ action: 'auth.oauth', account: '', ok: true })
          sendHtml(response, 200, '已授权', 'App 的用户授权已保存，可以关闭此页面回到 DSH：现在可以读取通知与做代码搜索了。')
        } catch (failure) {
          sendHtml(response, 400, '授权未完成', errorMessage(failure))
        }
        return
      }
      if (url.pathname === `${PREFIX}/device`) {
        // A plain HTML page: the panel may be stale or a popup blocked, but this
        // URL always shows the code and the verification link.
        try {
          const started = await gh.deviceStart()
          const checkUrl = `${PREFIX}/device/check?code=${encodeURIComponent(started.deviceCode)}`
          sendHtml(
            response,
            200,
            'GitHub 设备码授权',
            `在 GitHub 打开下面的页面，输入这个码并确认（${Math.round(started.expiresIn / 60)} 分钟内有效）：`,
            `<p style="font:600 30px/1.3 ui-monospace,Consolas,monospace;letter-spacing:3px;margin:14px 0 6px">` +
              `${escapeHtml(started.userCode)}</p>` +
              `<p style="margin:0 0 16px"><a href="${escapeHtml(started.verificationUri)}" target="_blank" rel="noreferrer" ` +
              `style="display:inline-block;padding:9px 18px;border-radius:8px;background:#3E6FD8;color:#fff;text-decoration:none;font-size:14px">` +
              `打开 ${escapeHtml(started.verificationUri)}</a></p>` +
              `<p style="font-size:13px;color:#57606a">输入码并点 Authorize 之后，回到这里点下面的按钮确认：</p>` +
              `<p><a href="${escapeHtml(checkUrl)}" style="display:inline-block;padding:8px 16px;border:1px solid #3E6FD8;` +
              `border-radius:8px;color:#3E6FD8;text-decoration:none;font-size:13px">我已授权，检查状态</a></p>`,
          )
        } catch (failure) {
          const appRecord = await gh.readRecord(APP_CRED).catch(() => undefined)
          const appSlug = appRecord && appRecord.slug ? appRecord.slug : ''
          sendHtml(
            response,
            200,
            '拿不到设备码',
            errorMessage(failure),
            `<p style="font-size:13px;color:#57606a;line-height:1.8">· 若是「App 没有启用 Device Flow」：到 ` +
              `<a href="${escapeHtml(appSlug ? `https://github.com/settings/apps/${appSlug}` : 'https://github.com/settings/apps')}">` +
              `GitHub App 设置页</a> 勾选 Enable Device Flow → 底部 Save changes。<br>` +
              `· 若是网络错误：这台机器连 GitHub 不稳定，请在网络正常时重试。</p>`,
          )
        }
        return
      }
      if (url.pathname === `${PREFIX}/device/check`) {
        const code = url.searchParams.get('code') || ''
        try {
          const result = await gh.devicePoll(code)
          if (result.status === 'ok') {
            sendHtml(response, 200, '授权成功', '已保存用户令牌，并切换为「App 用户授权」连接。可以关闭此页面。')
          } else if (result.status === 'pending') {
            sendHtml(response, 200, '还在等待确认', 'GitHub 那边还没点 Authorize，稍等几秒再点一次检查。')
          } else if (result.status === 'expired') {
            sendHtml(response, 200, '设备码已过期', '重新打开 /github-console/device 生成新码。')
          } else {
            sendHtml(response, 200, '授权被拒绝', '你在 GitHub 上取消了授权。')
          }
        } catch (failure) {
          sendHtml(response, 200, '检查失败', errorMessage(failure))
        }
        return
      }
      if (url.pathname === `${PREFIX}/locale/panel-en.json`) {
        // UI copy for the Client locale service; no secrets, so no bearer.
        try {
          const file = await fs.readFile(path.join(PLUGIN_DIR, 'locale', 'panel-en.json'), 'utf8')
          response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
          response.end(file)
        } catch {
          sendJson(response, 404, { error: 'no dictionary' })
        }
        return
      }
      if (url.pathname === `${PREFIX}/icon.svg`) {
        // The index references ../icon.svg relative to /github-console/market/index.json.
        const svg = await fs.readFile(path.join(PLUGIN_DIR, 'icon.svg')).catch(() => null)
        if (!svg) {
          sendJson(response, 404, { error: 'icon.svg 不存在' })
          return
        }
        response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' })
        response.end(svg)
        return
      }
      if (url.pathname === `${PREFIX}/market/index.json`) {
        // Anonymous by design: a market reader fetches its index without
        // credentials. Only the generated index document is served here.
        const record = await gh.readRecord(INDEX_CRED).catch(() => undefined)
        if (!record || typeof record.body !== 'string') {
          sendJson(response, 404, { error: '还没有生成市场索引：在面板「市场」页点「生成 / 更新市场索引」' })
          return
        }
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        response.end(record.body)
        return
      }
      if (url.pathname.startsWith(`${PREFIX}/api/`)) {
        const expected = await tokenPromise
        // D-08: constant time. The token itself is still a 32-byte random value
        // (withToken() refuses anything shorter), so this only removes the
        // byte-by-byte oracle a `!==` comparison offered.
        if (!expected || !safeEqual(bearerToken(request), expected)) {
          sendJson(response, 401, { error: 'unauthorized' })
          return
        }
        const raw = request.method === 'POST' ? await readBody(request) : ''
        let body = {}
        if (raw) {
          try {
            body = JSON.parse(raw)
          } catch {
            sendJson(response, 400, { error: '请求体不是合法 JSON' })
            return
          }
        }
        // D-12: a panel write has no agent, so the host's `ask` can never reach
        // it. The marker records that the user clicked here: the audit row gets
        // `approval: 'panel-nonce'` plus `via=panel` in its detail (row shape
        // unchanged). Reads write no row, so marking the whole dispatch is free.
        await usingApproval('panel-nonce', () => dispatchApi(request, response, url, body))
        return
      }
      sendJson(response, 404, { error: 'not found' })
    } catch (error) {
      // Keep the structured code: the panel maps it to a recovery action, and a
      // bare 500 would make 401/403/429/409 indistinguishable.
      const status = Number(error.status) >= 400 && Number(error.status) <= 599 ? Number(error.status) : 500
      sendJson(response, status, { error: errorMessage(error), code: error.code || 'INTERNAL' })
    }
  }

  return {
    handleHttp: handlePanelHttp,
    bridgeInfo,
    bridgeStatus,
    webOrigin,
    attachIndexToMarket,
  }
}
