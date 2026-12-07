/**
 * DSH GitHub Console — Host half.
 *
 * Assembly only: read the config, build the app context, wire the web surface and
 * the tool registry, and re-export the seams that scripts/ and node:test use.
 * Everything the plugin *does* lives in lib/ (D-03).
 *
 * Secrets live only in the DSH credential service:
 *   github-console/app      { appId, pem, slug, name, htmlUrl, owner, clientId, clientSecret }
 *   github-console/install  { id, account, permissions }   (which installation to use)
 *   github-console/bridge   { token }                      (panel API bearer token)
 * Installation access tokens are memory-only with a one hour life.
 */
import { hostCompatible, probeHost, readHostVersionInfo } from './lib/compat.mjs'
import { createApprovalGate } from './lib/approval.mjs'
import { createAppContext, normalizeConfig, PREFIX } from './lib/context.mjs'
import { createWorkspacePaths } from './lib/discover.mjs'
import { createGithub } from './lib/gh.mjs'
import { createTransport } from './lib/http.mjs'
import { createJobStore } from './lib/jobs.mjs'
import { npmPublishState, publishWorkflowYaml } from './lib/npm.mjs'
import { createPanel } from './lib/panel.mjs'
import { branchProtection, gitWrite, publishBranchOf, pushFiles, pushViaPullRequest } from './lib/publish.mjs'
import { createTools } from './lib/tools.mjs'

/* ------------------------------------------------------------------ */
/* Host compatibility                                                  */
/* ------------------------------------------------------------------ */

/**
 * Host compatibility, so an incompatible host and a host that merely lacks a
 * surface are both visible instead of one opaque failure. The version is read
 * once (it cannot change while the process runs); the surface probe is repeated
 * on every read because `webServer` and `pluginMarket` can be mounted after
 * apply() — reporting them as missing once and forever would be a lie.
 */
function createCompat(ctx) {
  // The version is read once (it cannot change while the process runs) together
  // with the manifest it came from, so a status card that says "unknown" can also
  // say where it looked. `supported` stays null when no version could be read:
  // "unknown" and "incompatible" must not collapse into one value.
  const info = readHostVersionInfo()
  const snapshot = {
    version: info.version,
    versionSource: info.source,
    supported: null,
    missing: [],
    degraded: [],
    features: {},
  }
  const refresh = () => {
    const probed = probeHost(ctx)
    snapshot.missing = probed.missing
    snapshot.degraded = probed.degraded
    snapshot.features = probed.features
    snapshot.supported = snapshot.version ? hostCompatible(snapshot.version) : null
    return snapshot
  }
  refresh()
  return refresh
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

export const inject = ['tools']

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  // Probed before anything else registers, so a broken host is reported by the
  // panel that did come up instead of only by a missing tool.
  const compat = createCompat(ctx)
  const transport = createTransport(cfg)
  // D-03 S0: the state apply() shares with the panel routes, the tools and the
  // publish orchestration lives in one explicit container, so a module boundary
  // cannot reach it except through a parameter.
  const app = createAppContext({ cfg, ctx, transport })
  const gh = createGithub(ctx, cfg, transport)
  const jobs = createJobStore()
  // Relative plugin directories resolve against the calling session's working
  // directory, then the deployment default (lib/discover.mjs).
  const { resolveDir, discover } = createWorkspacePaths(ctx)
  const panel = createPanel({ ctx, cfg, gh, compat, jobs, app, resolveDir, discover, transport })

  // A host that mounts webServer later still gets the routes, exactly once; the
  // names below are what the pre-split wiring used.
  const handlePanelHttp = panel.handleHttp
  const bridgeInfo = panel.bridgeInfo

  const attachWeb = (webServer) => {
    if (!webServer || app.bridge.attached) return
    app.bridge.attached = true
    if (typeof webServer.register === 'function') {
      ctx.effect(() =>
        webServer.register({
          kind: 'prefix',
          path: PREFIX,
          handler: (request, response) => handlePanelHttp(request, response, new URL(request.url || '/', 'http://127.0.0.1')),
        }),
      )
    }
    if (typeof webServer.tapIndex === 'function') {
      ctx.effect(() =>
        webServer.tapIndex((html) => {
          const payload = JSON.stringify(bridgeInfo()).replace(/</g, '\\u003c')
          const script = `<script>window.__DGH_BRIDGE__=${payload}</script>`
          return html.includes('</head>') ? html.replace('</head>', `${script}</head>`) : `${html}${script}`
        }),
      )
    }
  }

  const existingWeb = ctx.get('webServer')
  if (existingWeb) attachWeb(existingWeb)
  else if (typeof ctx.inject === 'function') {
    ctx.effect(() =>
      ctx.inject(['webServer'], (scoped) => {
        attachWeb(scoped.webServer)
      }),
    )
  }

  // The index-inject event is the documented way to publish a window global for
  // the client half; keep it as well because tapIndex is not always available.
  ctx.effect(() =>
    ctx.on('webserver/index-inject', (table) => {
      const info = bridgeInfo()
      if (info.token) table.push({ kind: 'global', name: '__DGH_BRIDGE__', value: info })
    }),
  )

  // D-12: one listener, bound to this plugin's effect so a reload removes it. It
  // answers `ask` only for this bundle's destructive tools and only when an
  // approval service exists; everything else defers to the host default, because a
  // host's `ask` with no seam to route it is denied fail-closed and would lock the
  // feature off in a composition that simply mounted no ApprovalService.
  const approval = createApprovalGate(ctx)
  ctx.effect(() => ctx.on('tools/pre-execute', approval.handler))

  const tools = createTools({
    gh,
    cfg,
    jobs,
    compat,
    app,
    resolveDir,
    discover,
    transport,
    approval,
    bridgeStatus: panel.bridgeStatus,
    webOrigin: panel.webOrigin,
    attachIndexToMarket: panel.attachIndexToMarket,
  })
  for (const definition of tools) ctx.effect(() => ctx.tools.register(definition))
}

// Exported for scripts/ and node:test only: the host reads `inject` and `apply`
// and ignores everything else, and these carry rules that cannot be reached
// through a tool call (the npm token URL, the workflow YAML), need a fake
// transport to be observable at all (createGithub's viewerLogin dispatch), or
// sit behind the publish job's preflight (the Git Data push chain, the protected
// branch fallback). Nothing here is used by the plugin at runtime.
export {
  createGithub,
  gitWrite,
  pushFiles,
  branchProtection,
  pushViaPullRequest,
  npmPublishState,
  publishBranchOf,
  publishWorkflowYaml,
}
