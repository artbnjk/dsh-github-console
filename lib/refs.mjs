/**
 * Branches, tags and the two branch settings that decide where a write lands
 * (F-04), on top of the reads `gh_repos#branches` already had.
 *
 * Everything here reaches GitHub through `gh.call()` — the one exit that applies
 * the read-only gate, the capability matrix and the audit row. This module builds
 * paths and shapes answers; it holds no credential and no policy of its own.
 *
 * Two rules live here rather than in the approval gate, for the reason 0003 §1.2
 * gives for `BRANCH_PROTECTED`: the gate only sees `exec.arguments`, while these
 * conditions need a request.
 *
 *   - **The default branch cannot be deleted.** GitHub itself refuses it, but the
 *     refusal arrives as a 422 with no hint about which branch is the default, so
 *     the check happens here where the answer can name the branch.
 *   - **A protected branch cannot be deleted either.** Deleting it silently
 *     bypasses the rule the protection exists for; the caller has to remove the
 *     protection first, which is a separate, visible act.
 *
 * A branch delete is `C` in the judgement table, not `A`: the commits survive —
 * they are still reachable by sha, by another ref, or through the reflog — so
 * recreating the ref is the undo. A tag delete is the same. Neither is presented
 * as risk-free: both need `confirm: true`.
 */
import { GhError } from './http.mjs'
import { branchProtection as protectionOf } from './publish.mjs'

const enc = (value) => encodeURIComponent(String(value))

function repoPath(owner, name) {
  const o = String(owner || '').trim()
  const n = String(name || '').trim()
  if (!o || !n) throw new Error('需要 owner 和 name')
  return `/repos/${enc(o)}/${enc(n)}`
}

/** The repository record, which is where `default_branch` and `archived` live. */
export async function repoRecord(gh, owner, name) {
  const json = await gh.call(repoPath(owner, name))
  return {
    owner: json.owner ? json.owner.login : owner,
    name: json.name,
    fullName: json.full_name || `${owner}/${name}`,
    defaultBranch: json.default_branch || 'main',
    private: Boolean(json.private),
    visibility: json.visibility || (json.private ? 'private' : 'public'),
    archived: Boolean(json.archived),
    disabled: Boolean(json.disabled),
    htmlUrl: json.html_url || '',
  }
}

/** Tags, newest first, with the sha each one points at. */
export async function listTags(gh, owner, name, limit) {
  const cap = Math.min(100, Number(limit) > 0 ? Number(limit) : 50)
  const json = await gh.call(`${repoPath(owner, name)}/tags?per_page=${cap}`)
  const items = (Array.isArray(json) ? json : []).slice(0, cap).map((tag) => ({
    name: tag.name,
    sha: tag.commit ? tag.commit.sha : '',
  }))
  return { returned: items.length, items }
}

/**
 * What the protection rule actually requires, not just that one exists.
 *
 * `branchProtection()` answers `{ protected, body }` for the publish pipeline,
 * which only needs the boolean. A reader deciding whether it may push wants the
 * three checks; they are absent from the answer when the rule does not apply,
 * because reporting `false` for "no rule" and for "rule without this check" would
 * read the same.
 */
export async function readProtection(gh, owner, name, branch) {
  const target = String(branch || '').trim()
  if (!target) throw new Error('需要 branch')
  const found = await protectionOf(gh, owner, name, target)
  if (found.protected === false) return { owner, name, branch: target, protected: false }
  if (found.protected === null) return { owner, name, branch: target, protected: null, error: found.error || '' }
  const body = found.body || {}
  const reviews = body.required_pull_request_reviews || null
  const checks = body.required_status_checks || null
  return {
    owner,
    name,
    branch: target,
    protected: true,
    enforceAdmins: Boolean(body.enforce_admins && body.enforce_admins.enabled),
    requiredReviews: reviews ? Number(reviews.required_approving_review_count) || 0 : null,
    dismissStaleReviews: reviews ? Boolean(reviews.dismiss_stale_reviews) : null,
    requireCodeOwnerReviews: reviews ? Boolean(reviews.require_code_owner_reviews) : null,
    requiredChecks: checks ? (Array.isArray(checks.contexts) ? checks.contexts : []) : null,
    // Who may bypass the rule. GitHub answers this behind admin permission; a
    // connection without it simply has no such list, which is not an error here.
    allowedForcePushes: Boolean(body.allow_force_pushes && body.allow_force_pushes.enabled),
    allowDeletions: Boolean(body.allow_deletions && body.allow_deletions.enabled),
  }
}

/**
 * Create a branch from `from` (default: the repository's default branch head).
 *
 * The sha is resolved first because `POST /git/refs` takes a sha, not a branch
 * name; passing the name through would create a ref pointing at a branch named
 * like a sha, which fails as a 422 the caller cannot interpret.
 */
export async function createBranch(gh, owner, name, branch, from) {
  const target = String(branch || '').trim()
  if (!target) throw new Error('需要 branch')
  const repo = repoPath(owner, name)
  const source = String(from || '').trim() || (await repoRecord(gh, owner, name)).defaultBranch
  const ref = await gh.call(`${repo}/git/ref/heads/${enc(source)}`).catch(async (error) => {
    // `git/ref/heads/…` answers 404 for an annotated ref path that does not
    // exist, and so does a typo; the caller gets the source name back.
    if (error && error.status === 404) throw new GhError(404, 'NOT_FOUND', `找不到分支或提交：${source}`)
    throw error
  })
  const sha = ref && ref.object ? ref.object.sha : ''
  if (!sha) throw new GhError(422, 'INVALID', `无法解析 ${source} 指向的提交`)
  const created = await gh.call(`${repo}/git/refs`, {
    method: 'POST',
    body: { ref: `refs/heads/${target}`, sha },
  })
  return { owner, name, branch: target, from: source, sha: created && created.object ? created.object.sha : sha }
}

/**
 * Delete a branch, refusing the ones whose loss is not a one-command undo.
 *
 * The default branch is refused because GitHub's own answer does not say why; a
 * protected branch is refused because deleting it is exactly what its rule
 * forbids, and the caller should have to remove the rule first (a visible act).
 */
export async function deleteBranch(gh, owner, name, branch) {
  const target = String(branch || '').trim()
  if (!target) throw new Error('需要 branch')
  const record = await repoRecord(gh, owner, name)
  if (target === record.defaultBranch) {
    throw new GhError(409, 'DEFAULT_BRANCH', `${target} 是默认分支，不能删除：先把默认分支切到别的分支`)
  }
  const protection = await protectionOf(gh, owner, name, target)
  if (protection.protected === true) {
    throw new GhError(409, 'BRANCH_PROTECTED', `分支 ${target} 受保护：删除会被保护规则挡住，先移除保护规则`)
  }
  await gh.call(`${repoPath(owner, name)}/git/refs/heads/${enc(target)}`, { method: 'DELETE' })
  return { owner, name, branch: target, deleted: true, sha: '' }
}

/**
 * Create a tag at `ref` (default: the default branch head).
 *
 * A lightweight tag is the default because it is one request and carries no
 * message; `message` makes it annotated, which needs the tag object first and is
 * therefore a second request.
 */
export async function createTag(gh, owner, name, tag, ref, message) {
  const target = String(tag || '').trim()
  if (!target) throw new Error('需要 tag')
  const repo = repoPath(owner, name)
  const source = String(ref || '').trim() || (await repoRecord(gh, owner, name)).defaultBranch
  const resolved = await gh.call(`${repo}/git/ref/heads/${enc(source)}`).catch(async (error) => {
    if (error && error.status === 404) throw new GhError(404, 'NOT_FOUND', `找不到分支或提交：${source}`)
    throw error
  })
  const sha = resolved && resolved.object ? resolved.object.sha : ''
  if (!sha) throw new GhError(422, 'INVALID', `无法解析 ${source} 指向的提交`)
  const note = String(message || '').trim()
  if (note) {
    const object = await gh.call(`${repo}/git/tags`, { method: 'POST', body: { tag: target, message: note, object: sha, type: 'commit' } })
    await gh.call(`${repo}/git/refs`, { method: 'POST', body: { ref: `refs/tags/${target}`, sha: object.sha } })
    return { owner, name, tag: target, ref: source, sha: object.sha, annotated: true }
  }
  await gh.call(`${repo}/git/refs`, { method: 'POST', body: { ref: `refs/tags/${target}`, sha } })
  return { owner, name, tag: target, ref: source, sha, annotated: false }
}

/**
 * Delete a tag. Unlike a branch there is no default-branch guard: a tag is never
 * the place a commit is expected to survive, and the sha it pointed at stays in
 * the object database.
 */
export async function deleteTag(gh, owner, name, tag) {
  const target = String(tag || '').trim()
  if (!target) throw new Error('需要 tag')
  await gh.call(`${repoPath(owner, name)}/git/refs/tags/${enc(target)}`, { method: 'DELETE' })
  return { owner, name, tag: target, deleted: true }
}

/**
 * Move the repository's default branch.
 *
 * GitHub refuses this when the branch does not exist, and the 422 it answers with
 * names nothing useful, so the branch is checked first. The old value is returned
 * with the answer because that is what the undo needs.
 */
export async function setDefaultBranch(gh, owner, name, branch) {
  const target = String(branch || '').trim()
  if (!target) throw new Error('需要 branch')
  const before = await repoRecord(gh, owner, name)
  if (before.defaultBranch === target) return { owner, name, branch: target, previous: target, changed: false }
  const branches = await gh.call(`${repoPath(owner, name)}/branches?per_page=100`)
  const exists = (Array.isArray(branches) ? branches : []).some((item) => item.name === target)
  if (!exists) throw new GhError(404, 'NOT_FOUND', `分支不存在：${target}`)
  await gh.call(repoPath(owner, name), { method: 'PATCH', body: { default_branch: target } })
  return { owner, name, branch: target, previous: before.defaultBranch, changed: true }
}

/**
 * A revert branch for one merged pull request (F-08).
 *
 * **Why this lives here, and why not `POST /merges`.** It is a Git Data write —
 * one commit object and one ref, the same two primitives `createTag()` above
 * already uses — so it belongs with the other git-object builders. `POST /merges`
 * merges one ref into another; it cannot produce the reverse patch of a merge
 * commit, and REST has no revert endpoint at all (the web UI's button is an
 * internal service).
 *
 * What *is* faithful is one Git Data commit: while the merge is still the tip of
 * base, the tree it replaced is `parents[0]`'s tree, and `git revert -m 1` on top
 * of the merge produces exactly that tree. So the revert commit is
 * `{tree: P1.tree, parent: merge}` — offered only while the merge is still the
 * tip, because anything merged afterwards must survive and a whole-tree restore
 * would silently drop it. That case is refused with `REF_CONFLICT` and a pointer
 * at the targeted path (`gh_commits#diff` + `gh_files#commit`).
 *
 * The branch is created, not landed: opening the pull request is the caller's next
 * step (`gh_pulls#create`), so a revert is never merged unseen.
 */
export async function revertPull(gh, owner, name, number, message) {
  const repo = repoPath(owner, name)
  const pull = await gh.call(`${repo}/pulls/${Number(number)}`)
  if (!pull || !pull.merged) throw new GhError(422, 'INVALID', `#${number} 还没有合并，没有可回退的提交`)
  const baseRef = pull.base ? pull.base.ref : ''
  const mergeSha = pull.merge_commit_sha || ''
  const tip = await gh.call(`${repo}/git/ref/heads/${enc(baseRef)}`)
  const tipSha = tip && tip.object ? tip.object.sha : ''
  if (!tipSha || tipSha !== mergeSha) {
    throw new GhError(
      409,
      'REF_CONFLICT',
      `${baseRef} 已经越过 ${mergeSha || '该合并'}（当前 ${tipSha || '未知'}）：整体还原会连带丢掉之后的提交，请用 gh_commits#diff + gh_files#commit 定向回退`,
    )
  }
  const merge = await gh.call(`${repo}/commits/${enc(mergeSha)}`)
  const parent = merge && Array.isArray(merge.parents) && merge.parents[0] ? merge.parents[0].sha : ''
  if (!parent) throw new GhError(422, 'INVALID', `${mergeSha} 不是合并提交，没有第一父提交可还原`)
  const restored = await gh.call(`${repo}/commits/${enc(parent)}`)
  const tree = restored && restored.commit && restored.commit.tree ? restored.commit.tree.sha : ''
  if (!tree) throw new GhError(422, 'INVALID', `取不到 ${parent} 的 tree`)
  const branch = `revert-${Number(number)}`
  const note = String(message || '').trim() || `Revert "#${Number(number)}"`
  const commit = await gh.call(`${repo}/git/commits`, { method: 'POST', body: { message: note, tree, parents: [mergeSha] } })
  await gh.call(`${repo}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${branch}`, sha: commit.sha } })
  return { number: Number(number), branch, sha: commit.sha, reverted: mergeSha, message: note, next: `gh_pulls action=create head=${branch}` }
}
