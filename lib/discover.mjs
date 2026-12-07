/**
 * Local plugin discovery: which directories look like a publishable DSH bundle,
 * and where a relative `dir` argument resolves from. Offline by design — the
 * panel shows local candidates before it asks for a GitHub sign-in.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { exists } from './publish.mjs'

// Directories that never contain a DSH plugin checkout worth listing, and that
// would make discovery slow in a large workspace.
export const DISCOVER_SKIP = new Set([
  'node_modules', '.git', '.pnpm-store', '.cache', 'dist', 'build', '.next',
  'sessions', 'storages', 'profiles', 'attachments', 'cache', 'dsh-runtimes',
  'media-desk', 'memory', 'llm-deepseek', 'skills',
])

export async function looksLikePlugin(dir) {
  const pkgPath = path.join(dir, 'package.json')
  const stat = await fs.stat(pkgPath).catch(() => null)
  if (!stat || !stat.isFile() || stat.size > 512 * 1024) return null
  const raw = await fs.readFile(pkgPath, 'utf8').catch(() => '')
  let pkg
  try {
    pkg = JSON.parse(raw)
  } catch {
    return null
  }
  const bundle = pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch ? String(pkg.dsh.bundle.patch) : ''
  const client = pkg.dsh && pkg.dsh.client ? true : false
  if (!bundle && !client) return null
  const dirStat = await fs.stat(dir).catch(() => null)
  const name = typeof pkg.name === 'string' ? pkg.name : ''
  return {
    dir,
    name,
    version: typeof pkg.version === 'string' ? pkg.version : '',
    description: typeof pkg.description === 'string' ? pkg.description : '',
    patch: bundle,
    hasClient: client,
    // A repository name GitHub accepts: drop the npm scope and any odd characters.
    suggestedRepo: name.replace(/^@[^/]+\//, '').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 90),
    mtime: dirStat ? dirStat.mtime.toISOString() : null,
  }
}

/**
 * Find publishable plugin checkouts without touching the network or GitHub, so
 * the panel has something useful to show before anyone signs in.
 */
export async function discoverPlugins(roots, limit = 40) {
  const candidates = []
  const seen = new Set()
  const scanned = []
  let examined = 0
  const budget = 600

  for (const root of roots) {
    const stat = await fs.stat(root).catch(() => null)
    if (!stat || !stat.isDirectory()) {
      scanned.push({ root, exists: false, found: 0 })
      continue
    }
    let found = 0
    const selfHit = await looksLikePlugin(root)
    if (selfHit && !seen.has(selfHit.dir)) {
      seen.add(selfHit.dir)
      candidates.push(selfHit)
      found += 1
    }
    let level1 = []
    try {
      level1 = await fs.readdir(root, { withFileTypes: true })
    } catch {
      level1 = []
    }
    for (const entry of level1) {
      if (candidates.length >= limit || examined >= budget) break
      if (!entry.isDirectory() || entry.name.startsWith('.') || DISCOVER_SKIP.has(entry.name)) continue
      examined += 1
      const dir = path.join(root, entry.name)
      const hit = await looksLikePlugin(dir)
      if (hit && !seen.has(hit.dir)) {
        seen.add(hit.dir)
        candidates.push(hit)
        found += 1
        continue
      }
      let level2 = []
      try {
        level2 = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        level2 = []
      }
      for (const child of level2) {
        if (candidates.length >= limit || examined >= budget) break
        if (!child.isDirectory() || child.name.startsWith('.') || DISCOVER_SKIP.has(child.name)) continue
        examined += 1
        const hit2 = await looksLikePlugin(path.join(dir, child.name))
        if (hit2 && !seen.has(hit2.dir)) {
          seen.add(hit2.dir)
          candidates.push(hit2)
          found += 1
        }
      }
    }
    scanned.push({ root, exists: true, found })
  }

  candidates.sort((a, b) => String(b.mtime || '').localeCompare(String(a.mtime || '')))
  return { roots: scanned, count: candidates.length, items: candidates, limited: candidates.length >= limit }
}

/**
 * Path resolution and discovery for this apply() call. A relative `dir` resolves
 * against the calling session's working directory, then the deployment default;
 * the profile directory is not a useful base for a user's plugin checkout.
 */
export function createWorkspacePaths(ctx) {
  // Relative plugin directories resolve against the calling session's working
  // directory, then the deployment default; the profile directory is not a
  // useful base for a user's plugin checkout.
  const sessionBase = (exec) => {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory) {
      const session = exec && exec.agent ? exec.agent.session : undefined
      if (session) {
        try {
          const directory = workingDirectory.get(session)
          if (typeof directory === 'string' && directory) return directory
        } catch {
          /* fall through */
        }
      }
      if (typeof workingDirectory.defaultDirectory === 'string' && workingDirectory.defaultDirectory) {
        return workingDirectory.defaultDirectory
      }
    }
    return process.cwd()
  }

  const resolveDir = (dir, exec) => {
    if (!dir) throw new Error('需要插件目录 dir')
    return path.isAbsolute(dir) ? path.normalize(dir) : path.resolve(sessionBase(exec), dir)
  }

  // Discovery must run before any sign-in: the panel shows local candidates and
  // an offline report first, and asks for GitHub only when the user publishes.
  // Project directories the user actually works in are the useful roots here;
  // the profile directory only holds installed links.
  const discoveryRoots = (extra) => {
    const roots = []
    const add = (value) => {
      if (typeof value !== 'string' || !value) return
      const normalized = path.normalize(value)
      if (!roots.includes(normalized)) roots.push(normalized)
    }
    add(extra)
    const registry = ctx.get('workspaceRegistry')
    if (registry && typeof registry.list === 'function') {
      try {
        for (const workspace of registry.list()) {
          if (!workspace) continue
          const directory =
            typeof workspace.directory === 'string'
              ? workspace.directory
              : typeof workspace.getDirectory === 'function'
                ? workspace.getDirectory()
                : typeof workspace.path === 'string'
                  ? workspace.path
                  : ''
          add(directory)
        }
      } catch {
        /* a registry that cannot list is not fatal for discovery */
      }
    }
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory && typeof workingDirectory.defaultDirectory === 'string') {
      add(workingDirectory.defaultDirectory)
    }
    add(process.cwd())
    return roots
  }

  const discover = (extra) => discoverPlugins(discoveryRoots(extra))

  return { sessionBase, resolveDir, discoveryRoots, discover }
}
