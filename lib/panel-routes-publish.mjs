/**
 * The two market arm bodies (D2, docs/decisions/0002 §8.6): the probe and the
 * index write.
 *
 * They moved out of lib/panel-routes.mjs when that dispatch table reached
 * 635/640 and F-12 needed one more arm. The table is a list of routes, and a
 * 47-line builder folded into an arm stops it being a list — which is the same
 * argument that moved the table out of lib/panel.mjs in the first place.
 *
 * **What did not move is any decision.** Every request still leaves through
 * `gh.call()` (`probeMarket` reads, `gh.writeFile` writes), so the read-only
 * fence, the capability check and the audit row are unchanged; the arm still
 * answers with `sendJson`, and a refusal is a thrown `GhError` the panel maps to
 * its status the way it maps every other route.
 */
import { GhError } from './http.mjs'
import { INDEX_CRED, PREFIX } from './context.mjs'
import { detectLocalIcon, parseIndexFile, persistLocalIndex, probeMarket, readLocalPackage, repoFile } from './market.mjs'
import { marketIndexDocument } from './pure.mjs'
import { resolvePublishBranch } from './publish.mjs'

const enc = (value) => encodeURIComponent(String(value))

/** `POST /api/market/probe` — npm, the topic, the release tag and every configured index. */
export async function marketProbe(args, { gh, cfg, transport }) {
  return probeMarket({ name: args.name, owner: args.owner, repo: args.repo, version: args.version }, gh, cfg, transport)
}

/**
 * `POST /api/market/index` — build market/index.json, commit it, and pin the
 * branch head it was built at.
 *
 * The local copy and the credential record are kept for two reasons the tool
 * shares: this machine can serve the index when raw.githubusercontent.com is
 * unreachable, and the next publish must not push the previous version back over
 * it. The commit has already happened by then, so a failure there is reported and
 * the run continues instead of pretending the write did not land.
 */
export async function marketIndex(args, { gh, cfg, resolveDir }) {
  const dir = resolveDir(args.dir)
  const pkg = await readLocalPackage(dir)
  const branch = args.branch || (await resolvePublishBranch(gh, args.owner, args.repo, cfg))
  const ref = await gh.call(`/repos/${enc(args.owner)}/${enc(args.repo)}/git/ref/heads/${enc(branch)}`)
  const commit = ref.object ? ref.object.sha : ''
  if (!commit) throw new GhError(400, 'INVALID', `读不到 ${branch} 的最新提交，请先发布一次`)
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
  await persistLocalIndex(cfg, dir, doc).catch((error) => {
    console.warn(`[github-console] local market index not updated: ${error && error.message ? error.message : error}`)
  })
  await gh
    .writeRecord(INDEX_CRED, { owner: args.owner, repo: args.repo, path: cfg.marketIndexPath, body: JSON.stringify(doc, null, 2) })
    .catch(() => {})
  return {
    url: `https://raw.githubusercontent.com/${args.owner}/${args.repo}/${branch}/${cfg.marketIndexPath}`,
    localUrl: `${PREFIX}/market/index.json`,
    commit,
    installSpec: `git+https://github.com/${args.owner}/${args.repo}.git#${commit}`,
    index: doc,
  }
}
