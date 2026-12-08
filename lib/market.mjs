/**
 * The plugin market surface: the local package.json facts the index needs, the
 * readiness rules of the awesome-dsh-plugin catalog, reading a file through the
 * GitHub API, probing npm / the topic / the release / the indexes, and keeping the
 * local copy of the generated index in step with the committed one.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { errorMessage, httpGetJson } from './http.mjs'
import { exists, publishBranchOf } from './publish.mjs'

/** Preconditions the awesome-dsh-plugin list checks before a PR can merge. */
export async function marketReadiness(gh, cfg, { owner, repo, dir }) {
  const checks = []
  const add = (id, level, title, detail) => checks.push({ id, level, title, detail: detail || '' })
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  const meta = await gh.call(repoPath).catch(() => null)

  if (!meta) {
    add('repo', 'block', '读不到仓库信息', `${owner}/${repo}`)
    return { ready: false, checks }
  }
  const created = meta.created_at ? Date.parse(meta.created_at) : 0
  const ageHours = created ? (Date.now() - created) / 3600000 : 0
  add('repo-age', ageHours >= 24 ? 'pass' : 'block', '仓库年龄 ≥ 1 天', `${ageHours.toFixed(1)} 小时`)

  let pkg = null
  try {
    pkg = await readLocalPackage(dir)
  } catch (error) {
    add('package', 'block', '本地 package.json 读不到', errorMessage(error))
  }
  if (pkg) {
    const hasBundle = Boolean(pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch)
    add('dsh.bundle', hasBundle ? 'pass' : 'block', 'package.json 声明 dsh.bundle', hasBundle ? pkg.dsh.bundle.patch : '只声明 dsh.client 会在这条失败')
    const officialDeps = Object.keys(pkg.dependencies || {}).filter((name) => name.startsWith('@deepseek-ai/'))
    add(
      'peer-deps',
      officialDeps.length === 0 ? 'pass' : 'block',
      '@deepseek-ai/* 用 peerDependencies 而不是 dependencies',
      officialDeps.join(', '),
    )
  }

  // Direct pushes fail on a protected branch, so say it before the user tries.
  // An empty publishBranch resolves to the repository's default branch, which the
  // metadata call above already returned.
  const branch = publishBranchOf(cfg, meta)
  const protection = await gh
    .call(`${repoPath}/branches/${encodeURIComponent(branch)}/protection`)
    .then((body) => ({ protected: true, body }))
    .catch((error) => (error && error.status === 404 ? { protected: false } : { protected: null, error: errorMessage(error) }))
  if (protection.protected === true) {
    const reviews = protection.body && protection.body.required_pull_request_reviews
    add(
      'branch-protection',
      'warn',
      `${branch} 启用了分支保护`,
      `需要 PR 或评审${reviews ? '（至少 ' + (reviews.required_approving_review_count || 1) + ' 个批准）' : ''}；直接推送会被拒，请先放开或改用 PR 流程`,
    )
  } else if (protection.protected === false) {
    add('branch-protection', 'pass', `${branch} 未启用分支保护`, '可以直接推送')
  } else {
    add('branch-protection', 'info', '读不到分支保护状态', protection.error || '')
  }

  const iconCandidates = ['assets/icon-512.png', 'assets/icon-180.png', 'icon.png', 'assets/icon.png']
  let iconPath = ''
  for (const candidate of iconCandidates) {
    const file = await repoFile(gh, owner, repo, candidate, branch).catch(() => null)
    if (file) {
      iconPath = candidate
      break
    }
  }
  add('icon', iconPath ? 'pass' : 'block', '仓库里有 GitHub 托管的 PNG 图标', iconPath || '列表拒收 SVG 与第三方图床')

  const latest = await gh.call(`${repoPath}/releases/latest`).catch(() => null)
  const assets = latest && Array.isArray(latest.assets) ? latest.assets : []
  const versionFree = assets.find((asset) => /\.tgz$/i.test(asset.name) && !/\d+\.\d+\.\d+/.test(asset.name))
  add(
    'tarball',
    versionFree ? 'pass' : 'block',
    '最新 Release 有不带版本号的 .tgz',
    versionFree ? versionFree.name : 'releases/latest/download/<固定名>.tgz 才能在每次发版后继续可用',
  )

  let readme = ''
  try {
    readme = await fs.readFile(path.join(dir, 'README.md'), 'utf8')
  } catch {
    readme = ''
  }
  const bilingual = /[\u4e00-\u9fff]/.test(readme) && /[A-Za-z]{4,}/.test(readme)
  add('readme', bilingual ? 'pass' : 'warn', 'README 中英双语（列表条目也是双语）', bilingual ? '' : 'README 里至少要有中英两种文字')

  add('screenshots', 'info', '截图可选', '想控制展示顺序就在仓库放 screenshots.json（1-8 张，路径不能跳出插件目录）')
  add('category', 'info', '分类建议', 'Git & Code Review（条目里写 category: git）')

  const ready = !checks.some((check) => check.level === 'block')
  return {
    ready,
    checks,
    entry: {
      url: `https://github.com/${owner}/${repo}`,
      name: `${owner}/${repo}`,
      category: 'git',
      icon: iconPath ? `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${iconPath}` : '',
      tarball: versionFree ? `https://github.com/${owner}/${repo}/releases/latest/download/${versionFree.name}` : '',
    },
  }
}

export async function repoFile(gh, owner, repo, filePath, ref) {
  try {
    return await gh.readFile(owner, repo, filePath, ref)
  } catch (error) {
    if (error.status === 404) return null
    throw error
  }
}

export async function readLocalPackage(dir) {
  // Strip a UTF-8 BOM: several Windows editors write one and JSON.parse rejects it.
  const raw = (await fs.readFile(path.join(dir, 'package.json'), 'utf8')).replace(/^\uFEFF/, '')
  const pkg = JSON.parse(raw)
  if (!pkg.name || !pkg.version) throw new Error('package.json 缺少 name 或 version')
  return pkg
}

/** Prefer a raster icon when the repository ships one. */
export async function detectLocalIcon(dir) {
  for (const candidate of ['assets/icon-512.png', 'assets/icon-180.png', 'icon.png', 'assets/icon.png']) {
    if (await exists(path.join(dir, candidate))) return candidate
  }
  return ''
}

export function parseIndexFile(file) {
  if (!file || typeof file.text !== 'string' || !file.text) return null
  try {
    return JSON.parse(file.text)
  } catch {
    return null
  }
}

export async function probeMarket(input, gh, cfg, transport) {
  const checkedAt = new Date().toISOString()
  const results = []
  const push = (id, state, detail, extra = {}) => results.push({ id, state, detail, checkedAt, ...extra })

  // 1. npm package presence
  try {
    const response = await httpGetJson(transport, `https://registry.npmjs.org/${encodeURIComponent(input.name)}/latest`)
    if (response.status === 200) {
      const data = JSON.parse(response.text || '{}')
      push('npm', 'listed', `${input.name}@${data.version}`, { version: data.version })
    } else if (response.status === 404) {
      push('npm', 'absent', 'npm 上没有这个包名')
    } else {
      push('npm', 'unknown', `npm 返回 HTTP ${response.status}`)
    }
  } catch (error) {
    push('npm', 'unknown', `npm 探测失败：${errorMessage(error)}`)
  }

  // 2. GitHub side: release tag and the topic crawlers look for
  if (gh && input.owner && input.repo) {
    try {
      const repo = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`
      const meta = await gh.call(`${repo}`)
      const topics = Array.isArray(meta.topics) ? meta.topics : []
      push(
        'github-topic',
        topics.includes(cfg.topic) ? 'listed' : 'absent',
        topics.includes(cfg.topic) ? `已带 ${cfg.topic} topic` : `缺少 ${cfg.topic} topic`,
        { topics },
      )
    } catch (error) {
      push('github-topic', 'unknown', `仓库信息读取失败：${errorMessage(error)}`)
    }
    if (input.version) {
      try {
        const repo = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`
        const release = await gh.call(`${repo}/releases/tags/${encodeURIComponent(`v${input.version}`)}`)
        push('github-release', 'listed', `v${input.version}`, { htmlUrl: release.html_url })
      } catch (error) {
        push(
          'github-release',
          error.status === 404 ? 'absent' : 'unknown',
          error.status === 404 ? `没有 v${input.version} 的 Release` : errorMessage(error),
        )
      }
    } else {
      push('github-release', 'unknown', '未提供版本号，已跳过 Release 探测')
    }
  } else {
    push('github-topic', 'unknown', '未提供 owner/repo，已跳过 GitHub 侧探测')
    push('github-release', 'unknown', '未提供 owner/repo，已跳过 GitHub 侧探测')
  }

  // 3. Configured market indexes (format 1 JSON with an items/plugins array)
  for (const url of cfg.marketIndexUrls) {
    try {
      const response = await httpGetJson(transport, url)
      if (response.status < 200 || response.status >= 300) {
        push(`index:${url}`, 'unknown', `HTTP ${response.status}`)
        continue
      }
      const text = response.text
      const found = text.includes(`"${input.name}"`) || text.includes(`"${input.name}@`)
      push(`index:${url}`, found ? 'listed' : 'absent', found ? '索引里出现该包名' : '索引里没有该包名')
    } catch (error) {
      push(`index:${url}`, 'unknown', `索引探测失败：${errorMessage(error)}`)
    }
  }

  return {
    input,
    results,
    // A failed probe is never reported as "absent": crawlers lag 1-2 days.
    summary: results.some((item) => item.state === 'listed')
      ? 'listed'
      : results.some((item) => item.state === 'unknown')
        ? 'unknown'
        : 'absent',
  }
}

/**
 * Keep the local copy of the market index in step with the committed one: without
 * it the next publish collects the stale file from disk and overwrites the fresh
 * index, and a machine that cannot reach raw.githubusercontent.com can still
 * serve its own.
 *
 * This was a nested wrapper after the 0.10.0 split — an empty outer function
 * around an inner one that read `cfg` without receiving it — so every call threw
 * `cfg is not defined` and both call sites swallowed it with `.catch(() => {})`.
 * The symptom was quiet: the repository copy advanced, the local copy kept the
 * previous release's pin. One function, and the callers no longer hide failures.
 */
export async function persistLocalIndex(cfg, dir, doc) {
  const target = path.join(dir, cfg.marketIndexPath)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  return target
}
