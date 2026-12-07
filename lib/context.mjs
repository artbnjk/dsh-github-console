/**
 * Host-facing constants, configuration normalisation and the app context.
 *
 * The credential keys live here because several modules need them and a key
 * outside "<scope>/<id>" poisons the whole credentials document, so the guard has
 * to run once at import time instead of at each call site.
 *
 * apply() shares mutable state with the panel routes, the tools and the publish
 * orchestration. That state is one explicit object (`createAppContext`) passed as a
 * parameter: there is no module-level `let`, so no module boundary can reach it by
 * accident (D-03 S0).
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const APP_CRED = 'github-console/app'

export const INSTALL_CRED = 'github-console/install'

export const BRIDGE_CRED = 'github-console/bridge'

export const INDEX_CRED = 'github-console/index'

// Connection choices: GitHub App installation (default), a user PAT, or a token
// taken from an environment variable. The active one is remembered separately so
// switching does not throw away another connection's credentials.
export const PAT_CRED = 'github-console/pat'

export const AUTH_CRED = 'github-console/active'

// App user authorization (user-to-server): short-lived token plus a refresh token.
export const OAUTH_CRED = 'github-console/oauth'

export const DEFAULT_API = 'https://api.github.com'

export const PREFIX = '/github-console'

// The bundle root, not this file's directory: locale/ and icon.svg sit next to
// package.json, and PLUGIN_DIR moved here from index.js when the host half was
// split (lib/context.mjs → plugin root).
export const PLUGIN_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

// A credential key outside "<scope>/<id>" poisons the whole credentials document
// and aborts the next startup, so refuse to run with a malformed key.
for (const key of [APP_CRED, INSTALL_CRED, BRIDGE_CRED, INDEX_CRED, PAT_CRED, AUTH_CRED, OAUTH_CRED]) {
  if (!/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(key)) {
    throw new Error(`Invalid credential key "${key}": expected "<scope>/<id>"`)
  }
}

export function normalizeConfig(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  // A write rate: a finite number, at least 1, at most 20 (the ceiling
  // lib/idempotency.mjs clamps to as well). Anything else falls back, so a typo
  // in cordis.patch.yml cannot switch the pacing off by accident.
  const rate = (value, fallback) => (Number.isFinite(value) && value >= 1 ? Math.min(20, Math.floor(value)) : fallback)
  return {
    baseUrl:
      typeof config.baseUrl === 'string' && config.baseUrl
        ? config.baseUrl.replace(/\/+$/, '')
        : DEFAULT_API,
    appName: typeof config.appName === 'string' ? config.appName.trim() : '',
    // An empty publishBranch means "whatever the repository's default_branch is"
    // (see resolvePublishBranch below); forcing 'main' here would push into the
    // wrong branch on every repository that never renamed its default.
    publishBranch: typeof config.publishBranch === 'string' ? config.publishBranch.trim() : '',
    topic: typeof config.topic === 'string' && config.topic ? config.topic : 'dsh-plugin',
    marketIndexUrls: Array.isArray(config.marketIndexUrls)
      ? config.marketIndexUrls.filter((item) => typeof item === 'string' && /^https?:\/\//.test(item))
      : [],
    // D-06: both limits are per *batch*, not per publish — the push is split by
    // lib/chunk.mjs. An old profile that still carries the 8 MiB value keeps
    // working (same key, it is simply read as the per-batch budget now), and a
    // missing value means 6 MiB, which keeps one POST /git/trees far below the
    // 422 "build the tree incrementally" wall.
    maxPushBytes:
      Number.isFinite(config.maxPushBytes) && config.maxPushBytes > 0 ? config.maxPushBytes : 6 * 1024 * 1024,
    maxFilesPerCommit:
      Number.isFinite(config.maxFilesPerCommit) && config.maxFilesPerCommit > 0
        ? Math.min(10000, Math.floor(config.maxFilesPerCommit))
        : 250,
    // A single file above this size leaves the tree and becomes a Release asset.
    // Size is the only criterion (never the extension): a README icon or a market
    // screenshot has to stay in the repository. 20 MiB is conservative — GitHub
    // refuses a blob over 100 MB and every megabyte in a tree is paid on clone.
    maxRepoFileBytes:
      Number.isFinite(config.maxRepoFileBytes) && config.maxRepoFileBytes > 0
        ? Math.min(100 * 1024 * 1024, Math.floor(config.maxRepoFileBytes))
        : 20 * 1024 * 1024,
    // Network: honour the machine's own resolution unless the user asks otherwise.
    // A polluted hosts file (GitHub accelerators) is handled by one automatic,
    // proven bypass instead of by ignoring the system default forever.
    proxy: typeof config.proxy === 'string' ? config.proxy.trim() : '',
    proxyPorts: Array.isArray(config.proxyPorts)
      ? config.proxyPorts.filter((port) => Number.isInteger(port) && port > 0 && port < 65536)
      : [7897, 7890, 1080, 10808, 10809, 2080, 8888],
    dnsServers: Array.isArray(config.dnsServers)
      ? config.dnsServers.filter((server) => typeof server === 'string' && server)
      : ['223.5.5.5', '119.29.29.29', '114.114.114.114'],
    bypassHosts: config.bypassHosts === true,
    caFile: typeof config.caFile === 'string' ? config.caFile.trim() : '',
    requestTimeoutMs:
      Number.isFinite(config.requestTimeoutMs) && config.requestTimeoutMs > 0 ? config.requestTimeoutMs : 20000,
    // Publishing extras: the npm workflow lives in the repository, and the
    // optional self-hosted market index is one JSON file next to the code.
    npmWorkflow: typeof config.npmWorkflow === 'string' && config.npmWorkflow ? config.npmWorkflow : 'publish.yml',
    npmPollSeconds:
      Number.isFinite(config.npmPollSeconds) && config.npmPollSeconds > 0 ? config.npmPollSeconds : 90,
    marketIndexPath:
      typeof config.marketIndexPath === 'string' && config.marketIndexPath
        ? config.marketIndexPath
        : 'market/index.json',
    npmUser: typeof config.npmUser === 'string' ? config.npmUser.trim() : '',
    // Connection selection: 'auto' prefers App, then PAT, then the environment.
    authMode: ['auto', 'app', 'oauth', 'pat', 'env'].includes(config.authMode) ? config.authMode : 'auto',
    // Publishing path: 'auto' switches to a pull request when the branch is
    // protected, 'direct' always pushes, 'pr' always goes through a PR.
    publishMode: ['auto', 'direct', 'pr'].includes(config.publishMode) ? config.publishMode : 'auto',
    patEnvName: typeof config.patEnvName === 'string' && config.patEnvName ? config.patEnvName : 'GITHUB_TOKEN',
    readOnly: config.readOnly === true,
    // D-13: two write rates, because two kinds of write exist. Requests whose
    // resend would create a duplicate (issues, comments, merges, dispatches) stay
    // at 1/s; content-addressed Git Data writes — safe to replay, and already
    // retried on 5xx by gitWrite() — get 5/s so a publish is not paced to a crawl.
    writeThrottlePerSecond: rate(config.writeThrottlePerSecond, 1),
    gitWritePerSecond: rate(config.gitWritePerSecond, 5),
  }
}

/**
 * The mutable state apply() shares between the panel routes, the tools and the
 * publish orchestration. Kept in one explicit container so the same value can
 * never be reached through a second, hidden owner: every consumer receives it
 * as a parameter (D-03 S0). `transport` is the one routing object apply()
 * builds, and the panel tab state plus the bridge credential are the two pieces
 * that more than one entry point writes to.
 */
export function createAppContext({ cfg, ctx, transport }) {
  return {
    cfg,
    ctx,
    transport,
    // Panel tab remote control: the agent asks the open panel to show a tab,
    // which is how documentation screenshots are taken without synthetic input
    // into the DSH window (that surface is closed by policy).
    ui: { tab: '', privacy: null, nonce: 0 },
    // Panel API bearer token (created once) and whether the web server accepted
    // our routes; both are read by the status route and a tool at any time.
    bridge: { token: '', attached: false, tokenPromise: null },
  }
}
