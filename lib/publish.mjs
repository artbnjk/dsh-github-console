/**
 * Publishing a plugin directory into a GitHub repository: the preflight report,
 * secret and local-path screening, the content-addressed Git Data push (blobs,
 * trees, commits, refs), the protected-branch pull request fallback, topics,
 * releases, and the release asset tarball.
 *
 * Rules that must not regress: denied file names are refused, anything dropped
 * must be visible in the report, the executable bit is preserved and read back,
 * and `.github/workflows/*` is never deleted by the sync.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { collectFiles } from './collect.mjs'
import { chunkFiles } from './chunk.mjs'
import { GhError, errorMessage, fmtBytes, httpGetJson, semverCore } from './http.mjs'
import { isDeniedFile, isProtectedRemotePath } from './pure.mjs'

// Only machine-local or VCS internals are skipped: a bundle's runtime entry can
// legitimately live in lib/ or dist/, so those must be published.
export const SECRET_PATTERNS = [
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9]{20,}\b/],
  ['npm token', /\bnpm_[A-Za-z0-9]{20,}\b/],
  ['AWS key', /\bAKIA[0-9A-Z]{16}\b/],
]

export async function exists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

export function findSecrets(files) {
  const hits = []
  for (const file of files) {
    if (!/\.(js|mjs|cjs|ts|tsx|jsx|json|ya?ml|md|txt|env|sh|ps1|ini|toml)$/i.test(file.path) && !file.path.includes('.env')) {
      continue
    }
    const text = file.content.toString('utf8')
    for (const [name, pattern] of SECRET_PATTERNS) {
      const match = pattern.exec(text)
      if (!match) continue
      const line = text.slice(0, match.index).split('\n').length
      hits.push({ file: file.path, line, kind: name })
    }
  }
  return hits
}

export async function preflight(dir, gh, cfg, transport) {
  const checks = []
  const add = (id, level, title, detail) => checks.push({ id, level, title, detail: detail || '' })
  const root = path.resolve(dir)
  const packagePath = path.join(root, 'package.json')

  if (!(await exists(root))) {
    add('dir', 'block', '插件目录不存在', root)
    return { dir: root, checks, ready: false }
  }
  if (!(await exists(packagePath))) {
    add('package.json', 'block', '根目录缺 package.json', '')
    return { dir: root, checks, ready: false }
  }

  let pkg = null
  try {
    // Strip a UTF-8 BOM: several Windows editors write one and JSON.parse rejects it.
    pkg = JSON.parse((await fs.readFile(packagePath, 'utf8')).replace(/^\uFEFF/, ''))
    add('package.json', 'pass', 'package.json 可解析', `${pkg.name || '未命名'}@${pkg.version || '?'}`)
  } catch (error) {
    add('package.json', 'block', 'package.json 不是合法 JSON', errorMessage(error))
    return { dir: root, checks, ready: false }
  }

  if (!pkg.name) add('name', 'block', '缺少 name 字段', '')
  else add('name', 'pass', '包名', String(pkg.name))
  if (!semverCore(pkg.version)) add('version', 'block', 'version 不是 semver', String(pkg.version || ''))
  else add('version', 'pass', '版本号', String(pkg.version))

  const patchPath = pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch ? pkg.dsh.bundle.patch : ''
  if (!patchPath) add('bundle.patch', 'block', '未声明 dsh.bundle.patch', '这不是一个 DSH bundle')
  else if (!(await exists(path.join(root, patchPath)))) add('bundle.patch', 'block', 'patch 文件不存在', patchPath)
  else add('bundle.patch', 'pass', 'bundle patch', patchPath)

  // Bundles may declare the Host entry through exports instead of main.
  const dotExport = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports['.'] : pkg.exports
  const mainEntry =
    typeof pkg.main === 'string' && pkg.main
      ? pkg.main
      : typeof dotExport === 'string'
        ? dotExport
        : dotExport && typeof dotExport === 'object' && typeof dotExport.default === 'string'
          ? dotExport.default
          : ''
  if (mainEntry) {
    if (await exists(path.join(root, mainEntry))) add('entry', 'pass', '入口文件存在', mainEntry)
    else add('entry', 'block', '入口文件不存在', mainEntry)
  } else {
    add('entry', 'warn', '未声明 main 或 exports["."] 入口', '发布前确认 exports 指向真实文件')
  }

  if (pkg.dsh && pkg.dsh.client) {
    const clientFile = typeof pkg.exports === 'object' && pkg.exports['./client'] ? pkg.exports['./client'] : './client.js'
    const resolved = typeof clientFile === 'string' ? clientFile : clientFile.default || ''
    if (resolved && (await exists(path.join(root, resolved)))) add('client', 'pass', '客户端入口存在', resolved)
    else add('client', 'block', 'dsh.client 声明的客户端入口不存在', resolved || '')
  }

  for (const [file, level, title] of [
    ['README.md', 'warn', '缺 README.md'],
    ['LICENSE', 'warn', '缺 LICENSE'],
    ['.gitignore', 'warn', '缺 .gitignore'],
  ]) {
    if (!(await exists(path.join(root, file)))) add(file, level, title, '')
  }

  // The publish path never bounds the file count or the byte total here: the push
  // is split into commits by lib/chunk.mjs, so a cap in the collector would be a
  // silent truncation dressed up as a green preflight (D-06). Only a caller that
  // passes a finite `budget` gets `droppedByBudget`, and that blocks below.
  // `maxRepoFileBytes` is what separates a repository file from a Release asset,
  // and it is a size threshold only — see lib/collect.mjs.
  const collected = await collectFiles(root, Number.POSITIVE_INFINITY, {
    maxFiles: Number.POSITIVE_INFINITY,
    maxRepoFileBytes: cfg.maxRepoFileBytes,
  })
  const chunks = chunkFiles(collected.files, {
    maxFilesPerCommit: cfg.maxFilesPerCommit,
    maxBytesPerCommit: cfg.maxPushBytes,
  })
  const fileNames = (list, count = 6) =>
    list
      .slice(0, count)
      .map((item) => (typeof item === 'string' ? item : item.path))
      .join(', ')
  if (collected.denied.length) {
    add(
      'denied-files',
      'block',
      `发现 ${collected.denied.length} 个不应发布的敏感文件`,
      `${collected.denied.slice(0, 6).join(', ')}（按文件名拦截，不依赖内容格式）`,
    )
  } else {
    add('denied-files', 'pass', '没有 .env / .npmrc / 私钥类文件', '')
  }
  if (collected.droppedByBudget.length) {
    // Losing a file is allowed; losing one quietly is not. This used to be an
    // invisible `skipped` counter and preflight still said "ready".
    add(
      'budget',
      'block',
      `按字节预算丢弃了 ${collected.droppedByBudget.length} 个文件`,
      `${fileNames(collected.droppedByBudget)}（提高 maxPushBytes 或分批发布；丢弃原因必须由调用方决定）`,
    )
  }
  if (collected.assets.length) {
    add(
      'assets',
      'info',
      `${collected.assets.length} 个大文件将作为 Release 资产上传`,
      `${fileNames(collected.assets)} · ${fmtBytes(collected.totals.assetBytes)}（单文件阈值 ${fmtBytes(
        cfg.maxRepoFileBytes || 20 * 1024 * 1024,
      )}，只按体积判定，不看扩展名）`,
    )
  }
  if (collected.truncated) {
    // Only a caller that asked for a file cap can see this; the publish path
    // passes Infinity, so `truncated` is always false for a release.
    add('files-cap', 'block', `文件数超过单批上限 ${collected.totals.entries} 项，已中止`, '面板预览路径请改用分批调用方')
  }
  const secrets = findSecrets(collected.files)
  if (secrets.length) {
    add(
      'secrets',
      'block',
      `检出 ${secrets.length} 处疑似密钥`,
      secrets.slice(0, 5).map((hit) => `${hit.file}:${hit.line} ${hit.kind}`).join('; '),
    )
  } else {
    add('secrets', 'pass', '未检出疑似密钥', `扫描 ${collected.files.length} 个文件（Release 资产不参与文本扫描）`)
  }

  const hardPaths = []
  for (const file of collected.files) {
    if (!/\.(js|mjs|ts|json|md)$/.test(file.path)) continue
    const text = file.content.toString('utf8')
    const match = /[A-Za-z]:\\\\Users\\\\|[A-Za-z]:\\Users\\|\/Users\/[A-Za-z0-9._-]+\//.exec(text)
    if (match) hardPaths.push(file.path)
  }
  if (hardPaths.length) add('local-paths', 'warn', '代码里出现本机绝对路径', hardPaths.slice(0, 5).join(', '))

  add(
    'files',
    collected.truncated ? 'block' : 'info',
    `待推送 ${collected.files.length} 个文件`,
    fmtBytes(collected.totals.bytes) +
      `，分 ${chunks.length} 批提交（每批 ≤ ${cfg.maxFilesPerCommit || 250} 个文件 / ≤ ${fmtBytes(cfg.maxPushBytes || 6 * 1024 * 1024)}）` +
      (collected.assets.length ? `，另有 ${collected.assets.length} 个资产走 Release` : '') +
      (collected.truncated ? '（已达到调用方的文件上限）' : ''),
  )

  if (gh) {
    try {
      const probe = await httpGetJson(transport, `https://registry.npmjs.org/${encodeURIComponent(pkg.name)}`)
      if (probe.status === 200) {
        const data = JSON.parse(probe.text || '{}')
        const latest = data['dist-tags'] ? data['dist-tags'].latest : ''
        if (latest === pkg.version) {
          add('npm', 'block', 'npm 上已存在同名同版本', `${pkg.name}@${latest}`)
        } else {
          add('npm', 'info', 'npm 上已存在该包', `latest ${latest}`)
        }
      } else if (probe.status === 404) {
        add('npm', 'pass', 'npm 上没有同名包', pkg.name)
      } else {
        add('npm', 'info', 'npm 查询未确认', `HTTP ${probe.status}`)
      }
    } catch (error) {
      add('npm', 'info', 'npm 查询失败', errorMessage(error))
    }
  }

  const ready = !checks.some((check) => check.level === 'block')
  return {
    dir: root,
    package: { name: pkg.name, version: pkg.version },
    files: collected.files.length,
    assets: collected.assets.length,
    batches: chunks.length,
    complete: collected.complete,
    checks,
    ready,
  }
}

export async function ensureRepo(gh, owner, name) {
  try {
    const repo = await gh.call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`)
    return repo
  } catch (error) {
    if (error.status === 404) {
      throw new GhError(
        404,
        'REPO_MISSING',
        `仓库 ${owner}/${name} 不存在或未授权给当前安装：先到 GitHub 建仓并把该仓库加入 App 的授权范围（https://github.com/new?name=${encodeURIComponent(name)}）`,
      )
    }
    throw error
  }
}

/**
 * Retry a Git Data write on 5xx only. Blobs, trees and commits are
 * content-addressed, so re-sending one is harmless — unlike an issue or a
 * comment, which is why gh.call() itself does not retry writes.
 */
export async function gitWrite(gh, pathname, options = {}, attempts = 3) {
  let lastError = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
    try {
      return await gh.call(pathname, options)
    } catch (error) {
      const status = error && error.status
      if (typeof status === 'number' && status >= 500) {
        lastError = error
        continue
      }
      throw error
    }
  }
  throw lastError
}

/**
 * GitHub's own guidance for large write bursts is "at least one second between
 * consecutive requests". Only writes are affected, and only *between* batches:
 * a single-batch publish (the common case) does not wait at all.
 */
export const PUSH_BATCH_PAUSE_MS = 1000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** One commit message per batch; a lone batch keeps the caller's message. */
function batchMessage(message, index, total) {
  const base = message || 'chore: publish'
  // Numbering the batches is what makes "push 2/3" visible again in the history,
  // and it keeps every message a valid conventional commit.
  return total > 1 ? `${base} (${index + 1}/${total})` : base
}

/**
 * The git blob sha of a file's bytes. GitHub stores exactly this, so it is what
 * lets a resumed push recognise a batch that already landed without re-sending it.
 */
function blobSha(content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content)
  return crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${body.length}\0`, 'utf8'), body])).digest('hex')
}

/**
 * How many leading batches a resumed push may skip.
 *
 * A batch counts as done only when *every* file in it is already in the resumed
 * tree with the same blob sha and the same mode. Anything less is re-pushed: a
 * half-landed batch must never be mistaken for a finished one.
 */
async function resumedBatches(gh, repo, treeSha, chunks) {
  const remote = await gh.call(`${repo}/git/trees/${treeSha}?recursive=1`).catch(() => null)
  const entries = new Map()
  for (const item of remote && Array.isArray(remote.tree) ? remote.tree : []) {
    if (item.type === 'blob') entries.set(item.path, item)
  }
  let skip = 0
  for (const chunk of chunks) {
    const done = chunk.files.every((file) => {
      const entry = entries.get(file.path)
      return Boolean(entry) && entry.sha === blobSha(file.content) && (entry.mode || '100644') === (file.mode || '100644')
    })
    if (!done) break
    skip += 1
  }
  return skip
}

/**
 * The batch loop shared by a direct push and the pull-request path.
 *
 * Composition is the whole point. Batch *n* must build on batch *n−1*'s tree and
 * commit, and the **first** batch must build on whatever the remote branch
 * already holds: on a repository with content, a first batch without `base_tree`
 * replaces the whole tree with this push's files, so every file this push did not
 * mention is deleted — and the read-back check cannot notice, because it only
 * compares the paths the push meant to write. Only a repository whose branch has
 * no commit may omit it.
 *
 * A failed batch throws with `error.partial = { ok: false, completedCommits,
 * resumeFrom }`, so half the work is reported instead of disappearing:
 * pushFiles() turns that into its return value and the job shows it.
 *
 * @param {string} repo repository API path (`/repos/{owner}/{repo}`)
 * @param {string} branch branch the ref points at
 * @param {Array<{files: Array<object>, bytes: number}>} chunks from chunkFiles()
 * @param {{commitSha?: string, treeSha?: string, refExists?: boolean}} start
 * @param {{diffRemote?: (treeSha: string) => Promise<string[]>, batchPauseMs?: number, progress?: Function, skipBatches?: number}} options
 */
async function commitBatches(gh, repo, branch, chunks, message, start, options = {}) {
  const pauseMs = Number.isFinite(options.batchPauseMs) ? Math.max(0, options.batchPauseMs) : PUSH_BATCH_PAUSE_MS
  const progress = typeof options.progress === 'function' ? options.progress : null
  const total = chunks.length
  // A resumed push starts after the batches that already landed; the numbering,
  // the pause and the stale-file diff all follow the first batch it actually sends.
  const skip = Number.isInteger(options.skipBatches) && options.skipBatches > 0 ? Math.min(options.skipBatches, total) : 0
  let parent = start.commitSha || ''
  let baseTree = start.treeSha || ''
  let refExists = start.refExists === true
  const commits = []
  let deleted = 0
  let stage = 'read-base'
  let index = skip
  try {
    for (index = skip; index < total; index += 1) {
      // Between batches only, never before the first one.
      if (index > skip) await sleep(pauseMs)
      const chunk = chunks[index]
      if (progress) progress({ index: index + 1, total, files: chunk.files.length, resumeFrom: parent })
      stage = 'create-blobs'
      const blobs = []
      for (const file of chunk.files) {
        const blob = await gitWrite(gh, `${repo}/git/blobs`, {
          method: 'POST',
          body: { content: file.content.toString('base64'), encoding: 'base64' },
        })
        blobs.push(blob.sha)
      }
      stage = 'create-tree'
      const entries = chunk.files.map((file, at) => ({
        path: file.path,
        // Keep executable files executable; everything else stays 100644.
        mode: file.mode || '100644',
        type: 'blob',
        sha: blobs[at],
      }))
      // A tree with base_tree is a patch: without explicit `sha: null` entries,
      // files deleted locally stay in the repository forever. The diff belongs to
      // the first batch that is actually sent and is computed against the *whole*
      // local file list — one batch's paths would delete the files of every later
      // batch.
      if (index === skip && baseTree && typeof options.diffRemote === 'function') {
        const stale = (await options.diffRemote(baseTree)) || []
        for (const filePath of stale) entries.push({ path: filePath, mode: '100644', type: 'blob', sha: null })
        deleted = stale.length
      }
      const treeBody = { tree: entries }
      // First batch: the remote tree. Later batches: the tree the previous batch
      // produced, which already contains everything sent so far.
      if (baseTree) treeBody.base_tree = baseTree
      const tree = await gitWrite(gh, `${repo}/git/trees`, { method: 'POST', body: treeBody })
      stage = 'create-commit'
      const commitBody = { message: batchMessage(message, index, total), tree: tree.sha }
      if (parent) commitBody.parents = [parent]
      const commit = await gitWrite(gh, `${repo}/git/commits`, { method: 'POST', body: commitBody })
      stage = 'update-ref'
      // The ref moves after every batch: a commit no ref points at is
      // garbage-collectable, and a resumed push needs a real base to build on.
      if (refExists) {
        await gh.call(`${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
          method: 'PATCH',
          body: { sha: commit.sha, force: false },
        })
      } else {
        await gh.call(`${repo}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${branch}`, sha: commit.sha } })
        refExists = true
      }
      parent = commit.sha
      baseTree = tree.sha
      commits.push(commit.sha)
    }
    return { commits, commit: parent, tree: baseTree, deleted, batches: total, skipped: skip }
  } catch (error) {
    const partial = { ok: false, completedCommits: commits, resumeFrom: parent, batches: total, skipped: skip, stage }
    const where =
      total > 1
        ? // The resume point is spelled in full: it is meant to be pasted back.
          `第 ${Math.min(index + 1, total)}/${total} 批（已完成 ${skip + commits.length} 批，可从 ${
            parent || '远端当前 head'
          } 续传）`
        : `「${stage}」阶段`
    const wrapped = new Error(`推送在${where}失败：${errorMessage(error)}`)
    wrapped.partial = partial
    wrapped.cause = error
    throw wrapped
  }
}

/**
 * Push a directory's files into one branch, split into as many commits as
 * lib/chunk.mjs decides. Returns `{ ok: false, completedCommits, resumeFrom }`
 * instead of throwing, so a half-finished push is a result the job can report.
 *
 * `options.resumeFrom` is the commit a previous attempt stopped at (the
 * `resumeFrom` of its failed result). The base is then that commit instead of
 * the branch head, and every leading batch whose files are already in its tree
 * with the same blob sha and mode is skipped. The ref is never read in that
 * mode: resuming must continue the interrupted chain, not start a new one.
 */
export async function pushFiles(gh, owner, name, branch, files, message, options = {}) {
  const repo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const encodePath = (filePath) => String(filePath).split('/').map(encodeURIComponent).join('/')
  const chunks = chunkFiles(files, {
    maxFilesPerCommit: options.maxFilesPerCommit,
    maxBytesPerCommit: options.maxBytesPerCommit,
  })
  const local = new Set(files.map((file) => file.path))
  const resumeFrom = typeof options.resumeFrom === 'string' ? options.resumeFrom.trim() : ''
  let baseCommitSha = null
  let baseTreeSha = null
  let bootstrapped = false
  let refExists = false
  let skipBatches = 0
  let stage = 'read-ref'
  try {
    if (resumeFrom) {
      stage = 'read-resume-commit'
      const base = await gh.call(`${repo}/git/commits/${encodeURIComponent(resumeFrom)}`)
      baseCommitSha = resumeFrom
      baseTreeSha = base && base.tree ? base.tree.sha : null
      if (!baseTreeSha) throw new Error(`读不到 ${resumeFrom} 的 tree，无法续传`)
      refExists = true
      stage = 'match-resumed-batches'
      skipBatches = await resumedBatches(gh, repo, baseTreeSha, chunks)
    } else {
      stage = 'read-ref'
      let ref = null
      try {
      ref = await gh.call(`${repo}/git/ref/heads/${encodeURIComponent(branch)}`)
    } catch (error) {
      // A missing branch answers 404; a repository with no commit at all answers
      // 409 "Git Repository is empty.". Both mean "no base to build on".
      const empty = error.status === 409 || /repository is empty/i.test(String(error.message || ''))
      if (error.status !== 404 && !empty) throw error
      if (empty) bootstrapped = true
      ref = null
    }
    baseCommitSha = ref && ref.object ? ref.object.sha : null
    refExists = Boolean(baseCommitSha)

    // The Git Data API refuses to create blobs in a repository without commits,
    // so seed one file through the contents API first and then build on it.
    if (!baseCommitSha && bootstrapped) {
      stage = 'bootstrap-empty-repo'
      const seed =
        files.find((file) => /^readme\.md$/i.test(file.path)) ||
        files.find((file) => /^\.gitignore$/i.test(file.path)) ||
        files[0] || { path: '.gitkeep', content: Buffer.from('') }
      await gh.call(`${repo}/contents/${encodePath(seed.path)}`, {
        method: 'PUT',
        body: { message: message || 'chore: initial commit', content: seed.content.toString('base64') },
      })
      stage = 'resync-after-bootstrap'
      const meta = await gh.call(repo)
      const defaultBranch = meta.default_branch || branch
      const seedRef = await gh.call(`${repo}/git/ref/heads/${encodeURIComponent(defaultBranch)}`)
      const seedSha = seedRef.object ? seedRef.object.sha : null
      if (!seedSha) throw new Error(`初始化后仍读不到 ${defaultBranch} 分支`)
      if (defaultBranch !== branch) {
        await gh.call(`${repo}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${branch}`, sha: seedSha } })
      }
      baseCommitSha = seedSha
      refExists = true
      const seedCommit = await gh.call(`${repo}/git/commits/${seedSha}`)
      baseTreeSha = seedCommit.tree ? seedCommit.tree.sha : null
    }

    if (baseCommitSha && !baseTreeSha) {
      stage = 'read-base-commit'
      const base = await gh.call(`${repo}/git/commits/${baseCommitSha}`)
      baseTreeSha = base.tree ? base.tree.sha : null
    }
    }

    const diffRemote = async (remoteTreeSha) => {
      stage = 'diff-remote-tree'
      const remote = await gh.call(`${repo}/git/trees/${remoteTreeSha}?recursive=1`).catch(() => null)
      const remotePaths =
        remote && Array.isArray(remote.tree) ? remote.tree.filter((item) => item.type === 'blob').map((item) => item.path) : []
      return remotePaths.filter(
        (filePath) => !local.has(filePath) && !isDeniedFile(filePath) && !isProtectedRemotePath(filePath),
      )
    }

    const pushed = await commitBatches(
      gh,
      repo,
      branch,
      chunks,
      message,
      { commitSha: baseCommitSha, treeSha: baseTreeSha, refExists },
      { ...options, diffRemote, skipBatches },
    )

    // Read the committed tree back: GitHub is the source of truth for modes, and
    // this catches an executable file that silently landed as 100644.
    stage = 'verify-modes'
    let modeChecked = 0
    let modeMismatch = 0
    const executables = new Set(files.filter((file) => file.mode === '100755').map((file) => file.path))
    if (executables.size) {
      const committed = await gh.call(`${repo}/git/trees/${pushed.commit}?recursive=1`).catch(() => null)
      const remoteModes = new Map(
        committed && Array.isArray(committed.tree)
          ? committed.tree.filter((item) => item.type === 'blob').map((item) => [item.path, item.mode])
          : [],
      )
      for (const filePath of executables) {
        const mode = remoteModes.get(filePath)
        if (!mode) continue
        modeChecked += 1
        if (mode !== '100755') modeMismatch += 1
      }
    }
    return {
      ok: true,
      commit: pushed.commit,
      commits: pushed.commits,
      batches: pushed.batches,
      // How many leading batches a resumed push recognised as already landed.
      resumedBatches: pushed.skipped,
      batchSizes: chunks.map((chunk) => chunk.files.length),
      files: files.length,
      branch,
      firstCommit: bootstrapped,
      deleted: pushed.deleted,
      modeChecked,
      modeMismatch,
    }
  } catch (error) {
    // Naming the failed stage turns "Git Repository is empty." into something
    // actionable, and the partial result names what already landed.
    const partial = (error && error.partial) || { ok: false, completedCommits: [], resumeFrom: '', batches: chunks.length, stage }
    return {
      ...partial,
      ok: false,
      branch,
      files: files.length,
      batches: chunks.length,
      error:
        error && error.partial
          ? errorMessage(error)
          : `推送在「${stage}」阶段失败：${errorMessage(error)}`,
    }
  }
}

/** Whether direct pushes to this branch are refused by a protection rule. */
export async function branchProtection(gh, owner, repo, branch) {
  try {
    const body = await gh.call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${encodeURIComponent(branch)}/protection`)
    return { protected: true, body }
  } catch (error) {
    if (error && error.status === 404) return { protected: false }
    return { protected: null, error: errorMessage(error) }
  }
}

/**
 * 0003 §1.2: refuse a direct file write onto a protected branch.
 *
 * The condition deliberately lives here and not in the approval gate: the gate
 * only sees `exec.arguments`, and "is this branch protected?" needs a GitHub
 * request. It is therefore *not* an `asksFor` entry — but the behaviour is still
 * fail-closed, because a protected branch cannot be written through this tool at
 * all. An unknown answer (`protected: null`, e.g. no admin permission to read
 * the protection settings) lets the write proceed: the contents API itself still
 * refuses it, and blocking every write on an unreadable setting would break
 * ordinary branches for a connection that may not read protection.
 */
export async function assertBranchWritable(gh, owner, repo, branch) {
  const protection = await branchProtection(gh, owner, repo, branch)
  if (protection.protected !== true) return protection
  throw new GhError(
    409,
    'BRANCH_PROTECTED',
    `分支 ${branch} 受保护：不能直接写文件。请改走 PR（gh_pulls#create + gh_pulls#merge），或用 gh_approvals 提案后由人批准`,
  )
}

/**
 * Publishing onto a protected branch: commit to a topic branch, open a pull
 * request and squash-merge it. When the repository requires reviews the merge is
 * refused and the caller reports the PR instead of pretending it shipped.
 *
 * The commits reuse the same batch loop as a direct push (same chunking, same
 * per-batch `base_tree`/parent chain); only the ref they move is the topic branch.
 */
export async function pushViaPullRequest(gh, owner, repo, branch, files, message, options = {}) {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  const ref = await gh.call(`${base}/git/ref/heads/${encodeURIComponent(branch)}`)
  const baseCommit = ref && ref.object ? ref.object.sha : ''
  if (!baseCommit) throw new Error(`读不到 ${branch} 的最新提交`)
  const head = `dsh-publish/v${options.version || 'next'}-${Date.now().toString(36)}`

  // The first batch has to inherit the protected branch's current *tree*, exactly
  // like a direct push: without it the topic branch would hold only this publish's
  // files, and merging it would delete everything else in the repository.
  const baseTree = await gh
    .call(`${base}/git/commits/${baseCommit}`)
    .then((commit) => (commit && commit.tree ? commit.tree.sha : ''))
    .catch(() => '')
  const chunks = chunkFiles(files, {
    maxFilesPerCommit: options.maxFilesPerCommit,
    maxBytesPerCommit: options.maxBytesPerCommit,
  })
  const local = new Set(files.map((file) => file.path))
  const diffRemote = async (remoteTreeSha) => {
    const remote = await gh.call(`${base}/git/trees/${remoteTreeSha}?recursive=1`).catch(() => null)
    if (!remote || !Array.isArray(remote.tree)) return []
    return remote.tree
      .filter((item) => item.type === 'blob' && !local.has(item.path) && !isDeniedFile(item.path) && !isProtectedRemotePath(item.path))
      .map((item) => item.path)
  }
  // The topic branch does not exist yet, so the first batch creates the ref and
  // every later batch patches it — the same rule as a fresh branch on a direct push.
  const pushed = await commitBatches(
    gh,
    base,
    head,
    chunks,
    message,
    { commitSha: baseCommit, treeSha: baseTree, refExists: false },
    { ...options, diffRemote },
  )
  const commit = { sha: pushed.commit }

  const open = await gh
    .call(`${base}/pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}&per_page=1`)
    .catch(() => [])
  let pull = Array.isArray(open) && open.length ? open[0] : null
  if (!pull) {
    pull = await gh.call(`${base}/pulls`, {
      method: 'POST',
      body: {
        title: options.title || message,
        head,
        base: branch,
        body: `${options.notes ? `${options.notes}\n\n` : ''}由 DSH GitHub 控制台自动打开：\`${branch}\` 有分支保护，改为 PR 合并。`,
      },
    })
  }

  let merged = false
  let mergeNote = ''
  try {
    const result = await gh.call(`${base}/pulls/${pull.number}/merge`, {
      method: 'PUT',
      body: { merge_method: 'squash', commit_title: `${options.title || message} (#${pull.number})` },
    })
    merged = Boolean(result && result.merged)
    if (!merged) mergeNote = (result && result.message) || ''
  } catch (error) {
    mergeNote = errorMessage(error)
  }
  if (merged) {
    // The topic branch served its purpose; leaving one per release clutters it.
    await gh.call(`${base}/git/refs/heads/${encodeURIComponent(head)}`, { method: 'DELETE' }).catch(() => {})
    // Also drop topic branches from earlier runs whose pull request is merged.
    // A squash merge makes the branch's commit a non-ancestor of the base, so
    // `compare` reports "diverged"; the pull request is the reliable signal.
    const stale = await gh.call(`${base}/git/matching-refs/heads/dsh-publish/`).catch(() => [])
    for (const item of Array.isArray(stale) ? stale : []) {
      const name = String(item.ref || '').replace('refs/heads/', '')
      if (!name) continue
      const pulls = await gh
        .call(`${base}/pulls?state=all&per_page=1&head=${encodeURIComponent(`${owner}:${name}`)}`)
        .catch(() => [])
      const pull = Array.isArray(pulls) && pulls.length ? pulls[0] : null
      if (pull && pull.merged_at) {
        await gh.call(`${base}/git/refs/heads/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch(() => {})
      }
    }
  }
  return {
    head,
    prNumber: pull.number,
    prUrl: pull.html_url,
    merged,
    mergeNote,
    commit: merged && pull.merge_commit_sha ? pull.merge_commit_sha : commit.sha,
    commits: pushed.commits,
    batches: pushed.batches,
    files: files.length,
    deleted: pushed.deleted,
  }
}

export async function mergeTopics(gh, owner, name, topics) {
  const repo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const current = await gh.call(`${repo}/topics`, { headers: { Accept: 'application/vnd.github+json' } })
  const existing = Array.isArray(current.names) ? current.names : []
  const merged = Array.from(new Set([...existing, ...topics].map((item) => String(item).toLowerCase())))
  // The topics endpoint replaces the whole set, so always send the union.
  const updated = await gh.call(`${repo}/topics`, {
    method: 'PUT',
    headers: { Accept: 'application/vnd.github+json' },
    body: { names: merged },
  })
  return { before: existing, after: Array.isArray(updated.names) ? updated.names : merged }
}

/** Default branches per repository; refreshed per process, not per request. */
export const defaultBranchCache = new Map()

/**
 * The publish branch. An empty config value means "whatever the repository says
 * its default_branch is", so nothing here assumes 'main' any more: a repository
 * created with `master`, or renamed later, publishes where it actually lives.
 * `meta` is passed by callers that already fetched the repository metadata.
 */
export function publishBranchOf(cfg, meta) {
  const configured = cfg && typeof cfg.publishBranch === 'string' ? cfg.publishBranch.trim() : ''
  const fallback = meta && typeof meta.default_branch === 'string' ? meta.default_branch.trim() : ''
  return configured || fallback || 'main'
}

/** Reads GET /repos/{owner}/{repo} once per repository and remembers the answer. */
export async function repoDefaultBranch(gh, owner, repo) {
  const key = `${String(owner || '').toLowerCase()}/${String(repo || '').toLowerCase()}`
  const cached = defaultBranchCache.get(key)
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.branch
  const meta = await gh.call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`).catch(() => null)
  const branch = meta && typeof meta.default_branch === 'string' ? meta.default_branch.trim() : ''
  if (branch) defaultBranchCache.set(key, { branch, at: Date.now() })
  return branch
}

export async function resolvePublishBranch(gh, owner, repo, cfg, meta) {
  if (cfg && typeof cfg.publishBranch === 'string' && cfg.publishBranch.trim()) return cfg.publishBranch.trim()
  if (meta) return publishBranchOf(cfg, meta)
  const branch = owner && repo ? await repoDefaultBranch(gh, owner, repo) : ''
  return branch || 'main'
}

export async function createRelease(gh, owner, name, version, branch, notes) {
  const repo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const tag = `v${version}`
  try {
    const release = await gh.call(`${repo}/releases/tags/${encodeURIComponent(tag)}`)
    return { skipped: true, tag, htmlUrl: release.html_url, reason: '该 tag 的 Release 已存在' }
  } catch (error) {
    if (error.status !== 404) throw error
  }
  const release = await gh.call(`${repo}/releases`, {
    method: 'POST',
    body: {
      tag_name: tag,
      // An empty target_commitish makes GitHub use the default branch, which is
      // exactly what an empty publishBranch now means; omitting it says so.
      ...(branch ? { target_commitish: branch } : {}),
      name: tag,
      body: notes || `Release ${tag}`,
      draft: false,
      prerelease: false,
    },
  })
  return { skipped: false, tag, htmlUrl: release.html_url }
}

export const WORKFLOW_DIR = '.github/workflows'
