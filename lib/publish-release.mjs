/**
 * Topics, publish-branch resolution and Release creation for lib/publish.mjs.
 * Moved verbatim in F3-1 (0.14.0); publish.mjs re-exports all six names.
 */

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
