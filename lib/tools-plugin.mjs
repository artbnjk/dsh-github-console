/**
 * The publishing half of the tool surface (docs/decisions/0002): three tools that
 * take a local DSH plugin to GitHub, to a Release and to a market index.
 *
 * `plugin_publish#resume` is the one action here that needed new plumbing: it
 * hands `resumeFrom` to `pushFiles()`, which continues the interrupted batch
 * chain instead of starting again from the branch ref (lib/publish.mjs).
 */
import { attachReleaseAsset, buildTarball } from './assets.mjs'
import { collectFiles } from './collect.mjs'
import { textOf } from './http.mjs'
import { runPublish } from './jobs.mjs'
import {
  detectLocalIcon,
  marketReadiness,
  parseIndexFile,
  probeMarket,
  readLocalPackage,
  repoFile,
} from './market.mjs'
import { dispatchWorkflow, ensurePublishWorkflow, npmPublishState, waitForWorkflowRun } from './npm.mjs'
import { preflight, resolvePublishBranch } from './publish.mjs'
import { marketIndexDocument } from './pure.mjs'
import { DRY_RUN_ALIAS, PREVIEW_PARAMETERS } from './tool-kit.mjs'

const needConfirm = (what) => new Error(`${what}需要确认：传 confirm: true`)

const needArgs = (args, keys, action) => {
  const missing = keys.filter((key) => args[key] === undefined || args[key] === null || args[key] === '')
  if (missing.length) throw new Error(`action=${action} 需要 ${missing.join('、')}`)
}

export function registerPluginTools(shared) {
  const { register, gh, cfg, jobs, resolveDir, discover, transport, persistLocalIndex, attachIndexToMarket, INDEX_CRED, PREFIX } = shared

  register({
    name: 'plugin_publish',
    description:
      'Publish a local DSH plugin to an existing GitHub repository, five actions in one tool. action=discover finds publishable plugin directories on this machine without any GitHub sign-in; action=preflight runs the static checks only and uploads nothing; action=publish runs the preflight, commits every bundled file through the Git Data API, merges the dsh-plugin topic, creates the v<version> Release and probes npm and the market indexes, returning a job id to poll with action=status; action=resume continues an interrupted push from the resumeFrom commit its failure reported, so the batches that already landed are not sent again. publish and resume write to the remote, so both need confirm: true and go through the host approval card — a refusal arrives as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE with nothing pushed. The repository must already exist and be authorized for the App, and nothing here runs package scripts or git.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['discover', 'preflight', 'publish', 'status', 'resume'] },
        root: { type: 'string', description: 'Extra absolute directory to scan first, for action=discover' },
        dir: { type: 'string', description: 'Local plugin directory; relative paths resolve against the workspace' },
        owner: { type: 'string', description: 'Repository owner (user or org)' },
        repo: { type: 'string', description: 'Repository name; create it on GitHub first if missing' },
        version: { type: 'string', description: 'Version for the tag; defaults to package.json version' },
        branch: { type: 'string', description: 'Target branch, default from plugin config' },
        message: { type: 'string', description: 'Commit message' },
        notes: { type: 'string', description: 'Release notes body' },
        jobId: { type: 'string', description: 'Job id returned by action=publish, for action=status' },
        resumeFrom: { type: 'string', description: 'The resumeFrom commit a failed publish reported, for action=resume' },
        confirm: { type: 'boolean', description: 'Must be true for action=publish and action=resume' },
        ...DRY_RUN_ALIAS,
        ...PREVIEW_PARAMETERS,
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      if (args.action === 'discover') return discover(args.root)
      if (args.action === 'preflight') {
        needArgs(args, ['dir'], 'preflight')
        return preflight(resolveDir(args.dir, exec), gh, cfg, transport)
      }
      if (args.action === 'status') {
        needArgs(args, ['jobId'], 'status')
        const job = jobs.get(args.jobId)
        if (!job) throw new Error(`没有任务 ${args.jobId}`)
        return job
      }
      if (args.action === 'publish' || args.action === 'resume') {
        needArgs(args, ['dir', 'owner', 'repo'], args.action)
        if (args.confirm !== true) throw needConfirm(args.action === 'resume' ? '续传发布' : '发布插件')
        if (args.action === 'resume') needArgs(args, ['resumeFrom'], 'resume')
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
          // `opts` is the whole call, so branch, message and resumeFrom reach
          // the push without a second parameter list to keep in step.
          opts: args,
        })
        return {
          jobId: job.id,
          ok: job.ok,
          steps: job.steps.map((item) => ({ id: item.id, title: item.title, state: item.state, detail: item.detail })),
          releaseUrl: job.releaseUrl || null,
          market: job.market ? job.market.summary : null,
        }
      }
      throw new Error(`未知 action：${args.action}`)
    },
  })

  register({
    name: 'plugin_release',
    description:
      'The release side of a plugin repository, three actions in one tool. action=asset packages the plugin directory into a .tgz and attaches it to the v<version> Release, so the plugin can be distributed without npm — it returns the download URL and the commit-pinned git install spec. action=npm_status reports which npm step you are on and what to fill in. action=npm_publish writes or updates .github/workflows/publish.yml, dispatches it on the publish branch and waits for the run. asset and npm_publish write, so both need confirm: true and go through the host approval card; a refusal arrives as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE and uploads or dispatches nothing. No npm call happens on this machine and no npm token is stored: npm cannot attach a trusted publisher to a package that does not exist yet, so the very first version must be published once by hand or with an NPM_TOKEN repository secret, and every version after that runs tokenless over OIDC.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['asset', 'npm_status', 'npm_publish'] },
        dir: { type: 'string', description: 'Local plugin directory' },
        owner: { type: 'string' },
        repo: { type: 'string' },
        version: { type: 'string', description: 'Release version to attach to, for action=asset; defaults to package.json version' },
        fileName: { type: 'string', description: 'Asset file name, for action=asset; defaults to <name>-<version>.tgz' },
        branch: { type: 'string', description: 'Branch that dispatches the workflow, for action=npm_publish; default the publish branch' },
        dryRun: { type: 'boolean', description: 'Ask the workflow to run npm publish --dry-run, for action=npm_publish; use preview: true for a local read-only preview' },
        confirm: { type: 'boolean', description: 'Must be true for action=asset and action=npm_publish' },
        ...PREVIEW_PARAMETERS,
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      if (args.action === 'asset') {
        needArgs(args, ['dir', 'owner', 'repo'], 'asset')
        if (args.confirm !== true) throw needConfirm('上传 Release 资产')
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
      }
      if (args.action === 'npm_status') {
        needArgs(args, ['dir', 'owner', 'repo'], 'npm_status')
        return npmPublishState(gh, cfg, { owner: args.owner, repo: args.repo, dir: resolveDir(args.dir, exec) }, transport)
      }
      if (args.action === 'npm_publish') {
        needArgs(args, ['dir', 'owner', 'repo'], 'npm_publish')
        if (args.confirm !== true) throw needConfirm('触发 npm 发布')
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
      }
      throw new Error(`未知 action：${args.action}`)
    },
  })

  register({
    name: 'plugin_market',
    description:
      'The self-hosted plugin market, four actions in one tool. action=index generates or refreshes the format-1 market/index.json in the repository and commits it, returning the raw URL to add to the DSH market sources plus the commit-pinned install spec — the index pins the current branch head, so publish first and refresh it afterwards. action=attach adds that URL to the market sources of this DSH instance and reads it back as proof. action=probe checks whether a plugin is published and indexed (npm, the dsh-plugin topic, the release tag and the configured indexes); a failed probe reports unknown, never absent. action=readiness runs the dshmarket listing rules and returns a ready-to-paste entry.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['index', 'attach', 'probe', 'readiness'] },
        dir: { type: 'string', description: 'Local plugin directory, for action=index and action=readiness' },
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string', description: 'Branch to pin, for action=index; default the publish branch' },
        title: { type: 'string', description: 'Display title for the entry, for action=index; defaults to the package name' },
        description: { type: 'string', description: 'Display description, for action=index; defaults to package.json description' },
        url: { type: 'string', description: 'Index URL to attach, for action=attach; defaults to the local route of this DSH instance' },
        name: { type: 'string', description: 'npm package name, for action=probe' },
        version: { type: 'string', description: 'Version to probe the release tag with, for action=probe' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      if (args.action === 'index') {
        needArgs(args, ['dir', 'owner', 'repo'], 'index')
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
      }
      if (args.action === 'attach') return attachIndexToMarket({ url: args.url })
      if (args.action === 'probe') {
        needArgs(args, ['name'], 'probe')
        return probeMarket(args, gh, cfg, transport)
      }
      if (args.action === 'readiness') {
        needArgs(args, ['dir', 'owner', 'repo'], 'readiness')
        return marketReadiness(gh, cfg, { owner: args.owner, repo: args.repo, dir: resolveDir(args.dir, exec) })
      }
      throw new Error(`未知 action：${args.action}`)
    },
  })
}
