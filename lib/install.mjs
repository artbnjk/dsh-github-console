/**
 * The per-installation access-token cache (D-07) and the composition of the
 * resolution rules in lib/install-resolve.mjs.
 *
 * The factory receives the two seams it needs — `call` for the API and the
 * credential record helpers — and owns the one piece of state that must not
 * leak: the access-token cache per installation id. Which installation serves a
 * repository, the repository → installation cache, the learned owner → id map
 * and the hard pin all live next door.
 *
 * `call` must be the one from `createGithub()`: the read-only gate, the capability
 * matrix and the audit trail live inside it.
 */
import { createResolution } from './install-resolve.mjs'

// Re-exported for lib/gh.mjs, which was their published home before the split.
export { RESOLUTION_TTL_MS } from './install-resolve.mjs'

export const INSTALL_TOKEN_MARGIN_MS = 5 * 60 * 1000

export function createInstallations({ call, readRecord, writeRecord }) {
  // One installation access token per installation id (D-07): a session that
  // touches a personal repository and an organisation repository needs both, and
  // a single slot threw the first one away on every switch.
  const installationTokens = new Map() // String(id) -> { token, expiresAt }
  // Which installation serves a repository, and the caches that answer it
  // quickly, is lib/install-resolve.mjs.
  const resolution = createResolution({
    call,
    readRecord,
    writeRecord,
    dropToken: (id) => installationTokens.delete(String(id)),
  })
  const { resolve: resolveInstallation } = resolution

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
    resolution.forget()
  }

  return {
    list: resolution.list,
    record: resolution.record,
    remember: resolution.remember,
    resolve: resolveInstallation,
    session: resolution.session,
    token: installationToken,
    tokenInfo: installationTokenInfo,
    forget: forgetInstallations,
    select: resolution.select,
    match: resolution.match,
  }
}
