/**
 * The publish job: a resumable state machine (preflight → repo → push → topics →
 * release → market) plus the bounded in-memory store the panel and the tools poll.
 */
import crypto from 'node:crypto'
import path from 'node:path'
import { uploadReleaseAssets } from './assets.mjs'
import { collectFiles } from './collect.mjs'
import { errorMessage, fmtBytes } from './http.mjs'
import { probeMarket } from './market.mjs'
import {
  branchProtection,
  createRelease,
  ensureRepo,
  mergeTopics,
  preflight,
  publishBranchOf,
  pushFiles,
  pushViaPullRequest,
} from './publish.mjs'

export function createJobStore() {
  const jobs = new Map()
  const order = []
  function create(meta) {
    const id = crypto.randomBytes(6).toString('hex')
    const job = {
      id,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      ok: null,
      target: meta,
      commit: null,
      releaseUrl: null,
      prUrl: null,
      market: null,
      steps: [
        { id: 'preflight', title: '体检', state: 'pending', detail: '' },
        { id: 'repo', title: '确认仓库', state: 'pending', detail: '' },
        { id: 'push', title: '推送文件', state: 'pending', detail: '' },
        { id: 'topics', title: '设置 topic', state: 'pending', detail: '' },
        { id: 'release', title: '创建 Release', state: 'pending', detail: '' },
        { id: 'market', title: '市场探测', state: 'pending', detail: '' },
      ],
    }
    jobs.set(id, job)
    order.push(id)
    while (order.length > 20) {
      const oldest = order.shift()
      if (oldest && jobs.get(oldest) && jobs.get(oldest).finishedAt) jobs.delete(oldest)
    }
    return job
  }
  return {
    create,
    get: (id) => jobs.get(id),
    list: () => order.filter((id) => jobs.has(id)).map((id) => jobs.get(id)),
  }
}

export function step(job, id) {
  return job.steps.find((item) => item.id === id)
}

export async function runPublish({ job, gh, cfg, transport, dir, owner, repo, version, notes, opts = {} }) {
  const finish = (ok) => {
    job.ok = ok
    job.finishedAt = new Date().toISOString()
    return job
  }

  const report = await preflight(dir, gh, cfg, transport)
  step(job, 'preflight').state = report.ready ? 'done' : 'failed'
  step(job, 'preflight').detail = report.ready
    ? `${report.files} 个文件通过`
    : report.checks.filter((check) => check.level === 'block').map((check) => check.title).join('；')
  job.preflight = report
  if (!report.ready) return finish(false)

  const pkgName = report.package ? report.package.name : ''
  const semver = version || (report.package ? report.package.version : '')
  if (!owner || !repo) {
    step(job, 'repo').state = 'failed'
    step(job, 'repo').detail = '缺少 owner/repo'
    return finish(false)
  }

  // Declared outside the try: the branch resolution below needs the repository
  // metadata after the catch, and a `const` inside try is not in scope there
  // (that exact mistake made `plugin_publish` answer "meta is not defined").
  let meta = null
  try {
    meta = await ensureRepo(gh, owner, repo)
    step(job, 'repo').state = 'done'
    step(job, 'repo').detail = `${owner}/${repo}（默认分支 ${meta.default_branch || 'main'}）`
  } catch (error) {
    step(job, 'repo').state = 'failed'
    step(job, 'repo').detail = errorMessage(error)
    return finish(false)
  }

  const branch = opts.branch || publishBranchOf(cfg, meta)
  const mode = cfg.publishMode || 'auto'
  // A resume continues an interrupted chain from the commit it stopped at; it
  // only means anything on the direct-push path, so the pull-request fallback
  // below refuses it instead of quietly starting over on a topic branch.
  const resumeFrom = typeof opts.resumeFrom === 'string' ? opts.resumeFrom.trim() : ''
  // Per-batch limits (D-06): the collector no longer bounds the file count or the
  // byte total, lib/chunk.mjs turns the file list into commits of at most these
  // sizes, and the push pauses at least a second between batches.
  const batchOptions = { maxFilesPerCommit: cfg.maxFilesPerCommit, maxBytesPerCommit: cfg.maxPushBytes }
  let pushed = null
  let collected = { files: [], assets: [] }
  let pendingPull = null
  // "push 2/3" must be visible while it happens, not only in the final summary.
  const progress = ({ index, total, files: batchFiles }) => {
    step(job, 'push').state = 'running'
    step(job, 'push').detail = `push ${index}/${total}：本批 ${batchFiles} 个文件`
  }
  try {
    collected = await collectFiles(path.resolve(dir), Number.POSITIVE_INFINITY, {
      maxFiles: Number.POSITIVE_INFINITY,
      maxRepoFileBytes: cfg.maxRepoFileBytes,
    })
    let protectedBranch = mode === 'pr'
    if (mode === 'auto') {
      const protection = await branchProtection(gh, owner, repo, branch)
      protectedBranch = protection.protected === true
      if (protectedBranch) {
        step(job, 'push').detail = `${branch} 有分支保护，改走 PR 流程`
      }
    }
    if (protectedBranch) {
      if (resumeFrom) {
        step(job, 'push').state = 'failed'
        step(job, 'push').detail = `${branch} 有分支保护，续传只支持直接推送：改用普通分支，或重新发布一次`
        return finish(false)
      }
      const viaPr = await pushViaPullRequest(gh, owner, repo, branch, collected.files, opts.message || `chore(release): v${semver}`, {
        version: semver,
        notes,
        title: opts.title || `chore(release): v${semver}`,
        ...batchOptions,
        progress,
      })
      step(job, 'push').state = 'done'
      step(job, 'push').detail =
        `push ${viaPr.batches}/${viaPr.batches}：${viaPr.files} 个文件 → PR #${viaPr.prNumber}（${viaPr.merged ? '已自动合并' : '等待评审'}）` +
        (viaPr.deleted ? `，删除远端 ${viaPr.deleted} 个过期文件` : '')
      job.commit = viaPr.commit
      job.prUrl = viaPr.prUrl
      if (!viaPr.merged) pendingPull = viaPr
    } else {
      pushed = await pushFiles(gh, owner, repo, branch, collected.files, opts.message || `chore(release): v${semver}`, {
        ...batchOptions,
        progress,
        ...(resumeFrom ? { resumeFrom } : {}),
      })
      if (pushed.ok === false) {
        // Half a push is a result, not a silent success: name the batches that
        // landed and where the next attempt can continue.
        step(job, 'push').state = 'failed'
        step(job, 'push').detail =
          `${pushed.error}（已完成 ${(pushed.skipped || 0) + pushed.completedCommits.length}/${pushed.batches} 批` +
          (pushed.resumeFrom ? `，可从 ${String(pushed.resumeFrom).slice(0, 7)} 续传` : '') +
          '）'
        job.commit = pushed.resumeFrom || null
        return finish(false)
      }
      step(job, 'push').state = 'done'
      step(job, 'push').detail =
        `push ${pushed.batches}/${pushed.batches}：${pushed.files} 个文件（每批 ${pushed.batchSizes.join('/')}） → ${branch} @ ${String(pushed.commit).slice(0, 7)}` +
        (pushed.resumedBatches ? `（续传：跳过已完成的 ${pushed.resumedBatches} 批）` : '') +
        (pushed.deleted ? `，删除远端 ${pushed.deleted} 个过期文件` : '') +
        (pushed.modeChecked
          ? `，执行位已校验 ${pushed.modeChecked} 个${pushed.modeMismatch ? `（其中 ${pushed.modeMismatch} 个仍是 100644）` : ''}`
          : '') +
        (pushed.firstCommit ? '（仓库原本为空，这是首个提交）' : '')
      job.commit = pushed.commit
    }
  } catch (error) {
    step(job, 'push').state = 'failed'
    step(job, 'push').detail = errorMessage(error)
    return finish(false)
  }

  try {
    const topics = await mergeTopics(gh, owner, repo, [cfg.topic])
    step(job, 'topics').state = 'done'
    step(job, 'topics').detail = topics.after.join(', ')
  } catch (error) {
    // Topics need Administration: write, which the manifest deliberately does
    // not request — the release itself is already done at this point.
    step(job, 'topics').state = 'done'
    step(job, 'topics').detail = `已跳过（可选权限 Administration: write）：${errorMessage(error)}`
  }

  if (pendingPull) {
    // The commit only exists on the topic branch: a tag now would point at code
    // that is not on the publish branch yet, so the release waits for the merge.
    step(job, 'release').state = 'done'
    step(job, 'release').detail =
      `等 PR #${pendingPull.prNumber} 合并后再发 Release：${pendingPull.prUrl}` +
      (collected.assets.length ? `（${collected.assets.length} 个资产一起等）` : '')
    job.releaseUrl = null
    try {
      const probe = await probeMarket({ name: pkgName, owner, repo, version: semver }, gh, cfg, transport)
      step(job, 'market').state = 'done'
      step(job, 'market').detail = `（PR 未合并，暂不统计）${probe.results.map((item) => `${item.id}:${item.state}`).join(' · ')}`
      job.market = probe
    } catch (error) {
      step(job, 'market').state = 'failed'
      step(job, 'market').detail = errorMessage(error)
    }
    const failedPending = job.steps.some((item) => item.state === 'failed')
    return finish(!failedPending)
  }

  try {
    const release = await createRelease(gh, owner, repo, semver, branch, notes)
    step(job, 'release').state = 'done'
    let detail = release.skipped ? `${release.tag} 已存在，跳过` : `${release.tag} 已创建`
    if (collected.assets.length) {
      // D-06: the files the collector routed out of the repository are attached
      // here, and every one of them is named with its size in the step detail —
      // an asset that failed to upload must not look like a successful publish.
      const assets = await uploadReleaseAssets(gh, owner, repo, semver, collected.assets)
      job.assets = assets
      const failed = assets.filter((item) => !item.uploaded)
      detail +=
        `；资产 ${assets.length - failed.length}/${assets.length}：` +
        assets.map((item) => `${item.name} ${fmtBytes(item.size)}`).join('、') +
        (failed.length ? `（失败：${failed.map((item) => `${item.name} ${item.reason}`).join('；')}）` : '')
    }
    step(job, 'release').detail = detail
    job.releaseUrl = release.htmlUrl || null
  } catch (error) {
    step(job, 'release').state = 'failed'
    step(job, 'release').detail = errorMessage(error)
  }

  try {
    const probe = await probeMarket({ name: pkgName, owner, repo, version: semver }, gh, cfg, transport)
    step(job, 'market').state = 'done'
    step(job, 'market').detail = probe.results.map((item) => `${item.id}:${item.state}`).join(' · ')
    job.market = probe
  } catch (error) {
    step(job, 'market').state = 'failed'
    step(job, 'market').detail = errorMessage(error)
  }

  const failed = job.steps.some((item) => item.state === 'failed')
  return finish(!failed)
}
