/**
 * Installation resolution (D-07): which of the App's installations serves a
 * repository, which token to mint for it, and what the status page may report.
 *
 * Split out of lib/gh.mjs when the resolution rules outgrew that module's line
 * budget. The factory receives the two seams it needs — `call` for the API and
 * the credential record for the hard pin plus the learned owner → id map — and
 * owns the three pieces of state that must not leak: the access-token cache per
 * installation id, the repository → installation cache, and the last resolution.
 *
 * `call` must be the one from `createGithub()`: the read-only gate, the capability
 * matrix and the audit trail live inside it. Both lookups below are signed with
 * the App JWT (`auth: 'app'`) because `/app/installations` and
 * `/repos/{owner}/{repo}/installation` refuse an installation token.
 */
import { INSTALL_CRED } from './context.mjs'
import { GhError } from './http.mjs'

export const INSTALL_TOKEN_MARGIN_MS = 5 * 60 * 1000

/**
 * How long a "which installation owns this repository" answer is reused (D-07).
 * `call()` needs the right installation token for every request, so a lookup per
 * request would double the API traffic; five minutes matches the token margin.
 */
export const RESOLUTION_TTL_MS = 5 * 60 * 1000

export function createInstallations({ call, readRecord, writeRecord }) {
  // One installation access token per installation id (D-07): a session that
  // touches a personal repository and an organisation repository needs both, and
  // a single slot threw the first one away on every switch.
  const installationTokens = new Map() // String(id) -> { token, expiresAt }
  // Repository → installation answers are cached for a few minutes, because
  // `call()` needs the right installation token for every request and a lookup
  // per request would double the API traffic.
  const resolutions = new Map() // "owner/repo" -> { installation, at }
  // The last resolution, so the status page can say where the connection came
  // from (`auto(repo)` / `pinned(manual)` / `single`) and an owner-less call can
  // reuse it.
  let lastResolution = null // { owner, repo, id, account, source, at }

  async function installations() {
    // Both this call and GET /repos/{owner}/{repo}/installation must be signed
    // with the App JWT: an installation token is refused on both.
    const list = await call('/app/installations?per_page=100', { auth: 'app' })
    const resolvedFor = lastResolution ? `${lastResolution.owner}/${lastResolution.repo}`.replace(/^\/|\/$/g, '') : ''
    return (Array.isArray(list) ? list : []).map((item) => ({
      id: item.id,
      account: item.account ? item.account.login : '',
      accountType: item.account ? item.account.type : '',
      avatarUrl: item.account ? item.account.avatar_url : '',
      target: item.target_type || '',
      permissions: item.permissions || {},
      repositorySelection: item.repository_selection || '',
      // Which repository this installation was last resolved for (D-07); '' when
      // the match was made through the installation list instead.
      resolvedFor: resolvedFor && lastResolution && String(lastResolution.id) === String(item.id) ? resolvedFor : '',
    }))
  }

  /**
   * The saved installation record, normalised for backward compatibility (D-07).
   *
   * Old records were `{ id, account, … }` and meant "use exactly this one", so an
   * `id` without an explicit `pinned` flag is read as a hard pin. New records add
   * `pinned` and `byOwner` (owner → installation id) and keep every other field.
   */
  async function readInstallRecord() {
    const saved = await readRecord(INSTALL_CRED)
    if (!saved || typeof saved !== 'object') return null
    const byOwner = saved.byOwner && typeof saved.byOwner === 'object' && !Array.isArray(saved.byOwner) ? saved.byOwner : {}
    const id = Number(saved.id) > 0 ? Number(saved.id) : 0
    return { ...saved, id, byOwner, pinned: saved.pinned === undefined ? Boolean(id) : saved.pinned === true }
  }

  /** Persist `owner → installation id` without ever creating a hard pin. */
  async function rememberOwner(owner, installation) {
    const key = String(owner || '').trim().toLowerCase()
    if (!key || !installation || !installation.id) return
    const record = (await readInstallRecord()) || { byOwner: {}, pinned: false }
    await writeRecord(INSTALL_CRED, {
      ...record,
      // `pinned` stays exactly as it was: writing an `id` without saying
      // `pinned: false` would make the next read turn this auto match into a pin,
      // and every other owner's repository would then reuse this installation.
      pinned: record.pinned === true,
      id: record.id || Number(installation.id),
      account: record.account || installation.account || '',
      byOwner: { ...record.byOwner, [key]: Number(installation.id) },
    }).catch(() => {})
  }

  /**
   * Which installation a repository belongs to (D-07).
   *
   * 1. `GET /repos/{owner}/{repo}/installation` (App JWT) — GitHub's recommended
   *    lookup. A 200 is the answer, and the owner → id mapping is remembered.
   * 2. 404/403 — this App cannot see that repository, so match `account.login`
   *    against the owner in the installation list, ignoring case.
   * 3. still nothing — a saved hard pin (`pinned: true`) wins: the user chose it.
   * 4. nothing at all — `AUTH_INSTALLATION_UNMATCHED`, with every candidate listed
   *    so the answer says which installations exist instead of a bare AUTH_MISSING.
   */
  async function resolveInstallation(owner, repo) {
    const wanted = String(owner || '').trim()
    const repoName = String(repo || '').trim()
    const cacheKey = wanted && repoName ? `${wanted.toLowerCase()}/${repoName.toLowerCase()}` : ''
    const remember = (installation, source) => {
      lastResolution = {
        owner: wanted,
        repo: repoName,
        id: Number(installation.id),
        account: installation.account || '',
        source,
        at: Date.now(),
      }
      if (cacheKey) resolutions.set(cacheKey, { installation, source, at: Date.now() })
      return { ...installation, source }
    }
    const cached = cacheKey ? resolutions.get(cacheKey) : null
    if (cached && Date.now() - cached.at < RESOLUTION_TTL_MS) {
      lastResolution = { owner: wanted, repo: repoName, id: Number(cached.installation.id), account: cached.installation.account || '', source: cached.source, at: cached.at }
      return { ...cached.installation, source: cached.source }
    }
    if (wanted && repoName) {
      try {
        const found = await call(`/repos/${encodeURIComponent(wanted)}/${encodeURIComponent(repoName)}/installation`, {
          auth: 'app',
        })
        if (found && found.id) {
          const installation = {
            id: Number(found.id),
            account: found.account ? found.account.login : '',
            accountType: found.account ? found.account.type : '',
            permissions: found.permissions || {},
            repositorySelection: found.repository_selection || '',
          }
          await rememberOwner(wanted, installation)
          return remember(installation, 'auto')
        }
      } catch (error) {
        // 404: not installed on this repository. 401/403: the App JWT cannot
        // answer for it. Both mean "ask the installation list instead".
        if (![401, 403, 404].includes(error && error.status)) throw error
      }
    }
    const list = await installations()
    const match = wanted ? list.find((item) => String(item.account || '').toLowerCase() === wanted.toLowerCase()) : null
    if (match) {
      await rememberOwner(wanted, match)
      return remember(match, 'auto')
    }
    const record = await readInstallRecord()
    if (record && record.pinned && record.id) {
      const pinned =
        list.find((item) => String(item.id) === String(record.id)) || { id: record.id, account: record.account || '' }
      return remember(pinned, 'pinned')
    }
    if (!wanted && lastResolution) {
      // An owner-less call (`/installation/repositories`, `/rate_limit`, an asset
      // upload) reuses what was resolved last, so a multi-install session works.
      const reused = list.find((item) => String(item.id) === String(lastResolution.id))
      if (reused) return remember(reused, lastResolution.source)
    }
    // One installation and nothing else: it is the only answer the App has.
    if (list.length === 1) return remember(list[0], 'single')
    if (!list.length) {
      throw new GhError(
        401,
        'AUTH_MISSING',
        'GitHub App 还没有安装到任何账号：在 App 设置页点 Install，或在侧栏里选择 installation',
      )
    }
    const candidates = list.map((item) => ({
      id: item.id,
      account: item.account,
      accountType: item.accountType,
      repositorySelection: item.repositorySelection,
    }))
    throw new GhError(
      400,
      'AUTH_INSTALLATION_UNMATCHED',
      `没有 installation 能匹配${wanted ? `仓库所有者 ${wanted}` : '当前调用'}：候选 ${candidates
        .map((item) => `${item.id}(${item.account || '?'})`)
        .join('、')} —— 到「状态 → 连接方式」手动选一个，或用 gh_auth action=select`,
      { candidates },
    )
  }

  /** The installation a connection-less call starts from: pinned → last → single. */
  async function sessionInstallation() {
    // A saved hard pin answers without a network call, exactly like the old
    // single-installation record did: resolveAuth() runs on paths that must not
    // spend a request, and the npm login fallback depends on it (npm.test.mjs).
    const record = await readInstallRecord().catch(() => null)
    if (record && record.pinned && record.id) {
      if (!lastResolution) {
        lastResolution = {
          owner: '',
          repo: '',
          id: record.id,
          account: record.account || '',
          source: 'pinned',
          at: Date.now(),
        }
      }
      return { id: record.id, account: record.account || '', permissions: record.permissions || {}, source: 'pinned' }
    }
    try {
      return await resolveInstallation('', '')
    } catch {
      return undefined
    }
  }

  /** Token bookkeeping for the status page; `id` picks one, otherwise the newest. */
  function installationTokenInfo(id) {
    const entries = id ? [installationTokens.get(String(id))].filter(Boolean) : [...installationTokens.values()]
    const entry = entries[entries.length - 1]
    if (!entry) return null
    return {
      expiresAt: new Date(entry.expiresAt).toISOString(),
      valid: Date.now() < entry.expiresAt - INSTALL_TOKEN_MARGIN_MS,
      cached: installationTokens.size,
    }
  }

  /**
   * An installation access token, cached per installation id (D-07). Renewal keeps
   * the same five-minute margin, and a second installation never evicts the first.
   */
  async function installationToken(options = {}) {
    const scoped = options && typeof options === 'object' ? options : { force: options === true }
    const force = scoped.force === true
    const installation = await resolveInstallation(scoped.owner || '', scoped.repo || '')
    const key = String(installation.id)
    const cached = installationTokens.get(key)
    if (!force && cached && Date.now() < cached.expiresAt - INSTALL_TOKEN_MARGIN_MS) return cached.token
    const created = await call(`/app/installations/${installation.id}/access_tokens`, {
      method: 'POST',
      auth: 'app',
    })
    const expiresAt = created.expires_at ? Date.parse(created.expires_at) : Date.now() + 3600 * 1000
    installationTokens.set(key, { token: created.token, expiresAt })
    return created.token
  }

  /** Drop every cached installation answer; a new App or a reset invalidates all. */
  function forgetInstallations() {
    installationTokens.clear()
    resolutions.clear()
    lastResolution = null
  }

  /**
   * An explicit choice is a hard pin (D-07 branch 3): automatic matching must not
   * override it later, and the owner → id map learned so far is kept.
   */
  async function selectInstallation(id) {
    const list = await installations()
    const match = list.find((item) => String(item.id) === String(id))
    if (!match) throw new Error(`找不到 installation ${id}`)
    const record = await readInstallRecord()
    await writeRecord(INSTALL_CRED, {
      ...(record || {}),
      ...match,
      pinned: true,
      byOwner: (record && record.byOwner) || {},
    })
    // Only this installation's token is stale; the other owners keep theirs.
    installationTokens.delete(String(match.id))
    lastResolution = {
      owner: '',
      repo: '',
      id: Number(match.id),
      account: match.account || '',
      source: 'pinned',
      at: Date.now(),
    }
    return match
  }

  return {
    list: installations,
    record: readInstallRecord,
    remember: rememberOwner,
    resolve: resolveInstallation,
    session: sessionInstallation,
    token: installationToken,
    tokenInfo: installationTokenInfo,
    forget: forgetInstallations,
    select: selectInstallation,
    match: () => lastResolution,
  }
}
