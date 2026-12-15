/**
 * Host compatibility gate and startup capability probe.
 *
 * The host decides `engines.dsh` itself: `dsh-app-boot` calls
 * `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`, so
 * this module must agree with that decision instead of re-deriving it from
 * `semverCore()` — that one drops the "-rc.5" suffix and would call a version
 * compatible that the host refuses to load (a panel that says "compatible"
 * while the bundle is blocked is worse than no field at all).
 *
 * The gate below follows that same includePrerelease semantics for the 0.3.x
 * line, and can be unit tested: 0.3.0-rc.1 → true, 0.3.0 → true, 0.3.0-alpha.1
 * → false, 0.2.2-rc.5 → false, 0.4.0 → false.
 *
 * `tools` is deliberately absent from SURFACES: `export const inject = ['tools']`
 * means apply() never runs without it, so probing it would be dead code. A
 * missing service is reported per surface instead of taking the plugin down:
 * no credentials is fatal (tools still register but answer AUTH_REQUIRED), no
 * webServer means no panel, no pluginMarket downgrades the market tab.
 */
import fs from 'node:fs'
import path from 'node:path'

/** Kept next to package.json's value so a reader can compare them at a glance. */
export const HOST_RANGE = '>=0.3.0-rc.1 <0.4.0-0'

export const SURFACES = [
  { service: 'credentials', methods: ['readRecord', 'modifyRecord'], feature: 'signIn', fatal: true },
  { service: 'webServer', methods: ['register', 'getOrigin'], feature: 'panelRoutes' },
  { service: 'workspaceRegistry', methods: ['list'], feature: 'discoveryRoots' },
  { service: 'workingDirectory', methods: ['get'], feature: 'relativeDirs', soft: true },
  { service: 'pluginMarket', methods: ['setIndexes', 'listIndexes'], feature: 'marketAttach' },
]

/**
 * Which host services exist and answer the methods this bundle calls. `ctx.get`
 * may throw for an unknown service on some hosts, so every lookup is guarded:
 * a probe must never be the reason apply() fails.
 */
export function probeHost(ctx) {
  const missing = []
  const features = { agentTools: true }
  for (const surface of SURFACES) {
    let service = null
    try {
      service = ctx && typeof ctx.get === 'function' ? ctx.get(surface.service) : null
    } catch {
      service = null
    }
    const ok = Boolean(service) && surface.methods.every((method) => typeof service[method] === 'function')
    features[surface.feature] = ok || Boolean(surface.soft)
    if (!ok && !surface.soft) {
      missing.push({ service: surface.service, methods: surface.methods.slice(), feature: surface.feature, fatal: Boolean(surface.fatal) })
    }
  }
  const degraded = Object.entries(features)
    .filter(([, value]) => !value)
    .map(([key]) => key)
  return { missing, features, degraded }
}

/** 0.3.0-rc.1+ / 0.3.x → true; 0.2.x and 0.4.x → false (matches includePrerelease). */
export function hostCompatible(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(version || '').trim())
  if (!match) return false
  const [major, minor, patch] = [+match[1], +match[2], +match[3]]
  if (major !== 0 || minor !== 3) return false
  if (patch > 0 || !match[4]) return true
  // 0.3.0-<pre>: only rc.1 and above (semver: numeric < alpha, then lexical/numeric compare)
  const pre = match[4].split('.')
  const min = ['rc', 1]
  for (let i = 0; i < Math.max(pre.length, min.length); i++) {
    const a = pre[i]
    const b = min[i]
    if (a === undefined) return false
    if (b === undefined) return true
    const an = /^\d+$/.test(a)
    const bn = /^\d+$/.test(b)
    if (an && bn) { if (+a !== +b) return +a > +b; continue }
    if (an !== bn) return !an // numeric < non-numeric
    if (a !== b) return a > b
  }
  return true
}

/**
 * Where the installed host manifest may live, in the order worth trying.
 *
 * `DSH_INSTALL_DIR` is set for plugins launched through the CLI, but the Desktop
 * main process does not carry it — measured on 0.3.0-rc.1: the variable is absent
 * while `<resources>/app.asar/dsh` is readable. So the Electron layout is a real
 * candidate, not a guess: the packaged CLI ships at `<resources>/app.asar/dsh`
 * and a source launch at `<resources>/dsh`.
 */
export function hostVersionCandidates(env = process.env, resources = process.resourcesPath) {
  const candidates = []
  const push = (file) => {
    if (typeof file === 'string' && file && !candidates.includes(file)) candidates.push(file)
  }
  const manifest = (...parts) => path.join(...parts, 'package.json')
  const dir = env && typeof env.DSH_INSTALL_DIR === 'string' ? env.DSH_INSTALL_DIR.trim() : ''
  if (dir) push(manifest(dir))
  if (typeof resources === 'string' && resources) {
    push(manifest(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
    push(manifest(resources, 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  return candidates
}

/**
 * The installed host version plus the manifest it came from. Reading can fail per
 * candidate (an ASAR path is only readable where Electron's fs patch is active),
 * which is why the source is reported: a diagnostic that says "unknown" without
 * saying where it looked cannot be acted on.
 */
export function readHostVersionInfo(env = process.env, resources = process.resourcesPath) {
  for (const file of hostVersionCandidates(env, resources)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      const version = typeof pkg.version === 'string' ? pkg.version.trim() : ''
      if (version) return { version, source: file }
    } catch {
      /* not this layout; try the next candidate */
    }
  }
  return { version: '', source: '' }
}

/**
 * The installed host version. An empty string is a normal result: it means no
 * candidate was readable here, and callers must report "unknown" rather than
 * "unsupported" — claiming incompatibility without a version is the split-brain
 * this module exists to avoid.
 */
export function readHostVersion(env = process.env, resources = process.resourcesPath) {
  return readHostVersionInfo(env, resources).version
}
