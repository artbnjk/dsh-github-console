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
 *   github-console/workspace { owner, name, source, boundAt, gitRoot } (current repo)
 * Installation access tokens are memory-only with a one hour life.
 */
import { hostCompatible, probeHost, readHostVersionInfo } from './lib/compat.mjs'
import { createApprovalGate } from './lib/approval.mjs'
import { createAppContext, normalizeConfig, PREFIX } from './lib/context.mjs'
import { createWorkspacePaths } from './lib/discover.mjs'
import { appendAudit, createGithub } from './lib/gh.mjs'
import { createTransport } from './lib/http.mjs'
import { createJobStore } from './lib/jobs.mjs'
import { npmPublishState, publishWorkflowYaml } from './lib/npm.mjs'
import { createPanel, PUBLIC_ROUTES } from './lib/panel.mjs'
import { connectionSnapshot, createProposals } from './lib/proposals.mjs'
import { branchProtection, gitWrite, publishBranchOf, pushFiles, pushViaPullRequest } from './lib/publish.mjs'
import { createTools } from './lib/tools.mjs'
import { createWorkspace } from './lib/workspace.mjs'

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

/**
 * The host calls `apply(ctx, config)` and nothing else. The third argument is a
 * node:test seam only: it can replace the ledger factory so a test can count
 * constructions (module-level mocking needs a runner flag this project does not
 * pass), and nothing a host supplies, a tool call or a panel route can reach it.
 */
export function apply(ctx, rawConfig, seams = {}) {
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
  // 0004: the proposal ledger is bound to the connection that created the
  // proposal, so a switch voids it instead of migrating it. The panel approves
  // in it and the `gh_approvals` tool reads, rejects and executes in it.
  //
  // 0004 §6.3 degradation, judged on use instead of once here. The rule it
  // protects: without a panel nothing can ever approve a proposal, so creating
  // the ledger would leave the agent queueing actions nobody can release —
  // `gh_approvals` answers PANEL_UNAVAILABLE instead. Reading
  // `features.panelRoutes` at apply time broke that rule's own premise: a host
  // that mounts `webServer` later (attachWeb below) does get the panel, so the
  // queue must exist, but the apply-time probe was false and the ledger stayed
  // null forever. Reachability is now the *fact* — `app.bridge.attached`, set
  // only after `register()` really ran — and not the probe, because a webServer
  // with `getOrigin` and no `register` satisfies the probe and can never mount;
  // trusting the probe would rebuild the same unreleasable queue. The first real
  // use creates the ledger, every later use reuses that instance.
  let ledger = null
  const proposalsOf = () => {
    if (ledger) return ledger
    if (!app.bridge.attached) return null
    ledger = (seams.createProposals || createProposals)({
      resolveConnection: async () => connectionSnapshot(await gh.resolveAuth()),
      appendAudit,
      // 0004 §7.1: the compensation is itself a GitHub write, so it is handed to
      // gh rather than performed here — which is what keeps call()'s read-only
      // gate, the capability matrix and the audit row in front of it.
      runUndo: (record, row) => gh.undoProposal(record, row),
    })
    return ledger
  }
  const workspace = createWorkspace({ ctx, cfg })
  // F-01: the panel serves the command catalog, but the tools read the panel's
  // bridge status, so the registry has to be assembled after the panel. The
  // holder keeps that order without a second copy of the surface: the panel gets
  // a getter, and the array it returns is the same array the host registers.
  const registry = { definitions: [] }
  const panel = createPanel({
    ctx,
    cfg,
    gh,
    compat,
    jobs,
    app,
    resolveDir,
    discover,
    transport,
    proposalsOf,
    workspace,
    toolDefinitions: () => registry.definitions,
  })

  // A host that mounts webServer later still gets the routes, exactly once; the
  // names below are what the pre-split wiring used.
  const handlePanelHttp = panel.handleHttp

  const attachWeb = (webServer) => {
    if (!webServer || app.bridge.attached) return
    // The order of the next two statements is the whole guarantee. `attached` is
    // what `/api/status` (and `gh_status`) reports as `bridge.webAttached`, so
    // claiming it before the capability check made a host whose webServer has no
    // `register` read as "mounted" while nothing was mounted — the same
    // "reported the failure as a success" defect this bundle keeps hunting. It
    // was also irreversible: the guard above reads `attached`, so the false claim
    // refused every later attempt, including a late `ctx.inject` callback with a
    // working server. Return first, claim only what really happened.
    if (typeof webServer.register !== 'function') return
    // Set before `register` hands the handler over, because it is also what
    // `proposalsOf()` reads: the ledger may already be asked for inside the same
    // tick, and a ledger built after this fact is a ledger with an approver.
    app.bridge.attached = true
    ctx.effect(() =>
      webServer.register({
        kind: 'prefix',
        path: PREFIX,
        auth: (request) => (PUBLIC_ROUTES.has(request.url.pathname) ? 'anonymous' : 'required'),
        handler: (request, response) => handlePanelHttp(request, response, new URL(request.url || '/', 'http://127.0.0.1')),
      }),
    )
    // N-01: no tapIndex / index-inject hook here any more. Both used to publish the
    // bridge token into the page as `window.__DGH_BRIDGE__`, which handed the
    // panel's only credential to every script in the document. The client half now
    // asks `${PREFIX}/bridge` for an HttpOnly cookie instead, so the page keeps
    // working while the token stays unreadable from inside it.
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
    proposalsOf,
    workspace,
    bridgeStatus: panel.bridgeStatus,
    webOrigin: panel.webOrigin,
    attachIndexToMarket: panel.attachIndexToMarket,
  })
  for (const definition of tools) ctx.effect(() => ctx.tools.register(definition))
  // Published after registration so the palette's first read already sees the
  // whole surface; before this line `/api/commands` answers an empty catalog,
  // which the panel renders as "no commands" rather than as a failed load.
  registry.definitions = tools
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
