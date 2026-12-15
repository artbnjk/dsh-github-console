/**
 * A revert branch for one merged pull request (F-08), split out of lib/refs.mjs
 * when F1-4 grew refs.mjs past its 260-line ceiling. The move is verbatim and
 * lib/refs.mjs re-exports revertPull, so callers keep importing from refs.mjs.
 */
import { GhError } from './http.mjs'

const enc = (value) => encodeURIComponent(String(value))

function repoPath(owner, name) {
  const o = String(owner || '').trim()
  const n = String(name || '').trim()
  if (!o || !n) throw new Error('需要 owner 和 name')
  return `/repos/${enc(o)}/${enc(n)}`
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
