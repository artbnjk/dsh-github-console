/**
 * Directory walk for publishing. Kept separate from the host half so the rules
 * (what is denied, what travels as a release asset, what a budget drops, and
 * which mode a file gets) can be tested with plain `node --test` instead of only
 * through a live publish.
 *
 * Every list this module returns is meant to be *shown* (D-06): the previous
 * version counted two kinds of loss in one invisible `skipped` number, and
 * preflight still said "ready", so a publish could quietly ship half a plugin.
 * The return value therefore has a slot for each reason a file does not become a
 * repository blob:
 *
 *   denied          refused by file name (credentials) — preflight blocks
 *   assets          larger than `maxRepoFileBytes` — uploaded as Release assets
 *   droppedByBudget over the caller's byte budget — preflight blocks
 *
 * Only *size* decides what counts as an asset, never the file extension. A
 * screenshot or an icon that a README links by path, or that a market entry needs
 * GitHub to host as a PNG, has to stay in the tree; classifying by extension threw
 * exactly those files out of the repository and turned "stop dropping silently"
 * into "drop on purpose".
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeniedFile } from './pure.mjs'

// Only machine-local or VCS internals are skipped: a bundle's runtime entry can
// legitimately live in lib/ or dist/, so those must be published.
export const SKIP_DIRS = new Set(['node_modules', '.git', '.pnpm-store', '.cache', '.turbo'])

// Preview callers (the panel, a tarball of a directory) still get a hard cap.
// The push path passes `maxFiles: Infinity` and is capped per batch by
// lib/chunk.mjs instead, so the cap can never be the reason a publish stops.
export const MAX_FILES = 300

/**
 * Files above this size travel as a Release asset instead of a repository blob.
 *
 * The number is deliberately conservative: GitHub refuses a single blob over
 * 100 MB outright, and even a 20 MiB file makes tree reads (the delete diff, the
 * executable-bit read-back) and clones expensive. Everything below it is a normal
 * repository file that lib/chunk.mjs spreads over several commits, so a 12 MiB
 * directory publishes fine without becoming a download.
 */
export const MAX_REPO_FILE_BYTES = 20 * 1024 * 1024

function modeOf(stat) {
  // Preserve the executable bit so bin/*.sh survive the round trip.
  return stat.mode & 0o111 ? '100755' : '100644'
}

/**
 * @param {string} root directory to walk
 * @param {number} [budget] total byte budget; `Infinity` (the publish path) never
 *   drops anything, a finite value reports every drop in `droppedByBudget`
 * @param {{maxFiles?: number, maxRepoFileBytes?: number}} [options]
 */
export async function collectFiles(root, budget = Number.POSITIVE_INFINITY, options = {}) {
  const maxFiles = options.maxFiles === undefined ? MAX_FILES : options.maxFiles
  const maxRepoFileBytes = options.maxRepoFileBytes || MAX_REPO_FILE_BYTES
  const limit = Number.isFinite(budget) && budget > 0 ? budget : Number.POSITIVE_INFINITY
  const files = []
  const assets = []
  const denied = []
  // No separate `oversize` list any more: with the extension rule gone, "too big
  // for the tree" IS the asset definition, and a second list could only drift.
  const droppedByBudget = []
  let bytes = 0
  let assetBytes = 0
  let truncated = false
  // The cap counts every collected entry (blobs and assets), because both cost a
  // read here and either one can blow up a preview that asked for a small list.
  const atCap = () => files.length + assets.length >= maxFiles
  async function walk(dir) {
    let entries = []
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (atCap()) {
        // Stop scanning and say so, instead of silently dropping the rest.
        truncated = true
        return
      }
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(full)
        continue
      }
      if (!entry.isFile()) continue
      const relative = path.relative(root, full).split(path.sep).join('/')
      // Order is fixed and credentials win over everything else: a 30 MiB .pem is
      // refused, it never becomes a "release asset".
      if (isDeniedFile(relative)) {
        denied.push(relative)
        continue
      }
      const stat = await fs.stat(full).catch(() => null)
      if (!stat) continue
      if (stat.size > maxRepoFileBytes) {
        const content = await fs.readFile(full).catch(() => null)
        if (!content) continue
        assets.push({ path: relative, content, size: content.length, mode: modeOf(stat) })
        assetBytes += content.length
        continue
      }
      if (bytes + stat.size > limit) {
        // Only reachable when a caller set a byte budget on purpose; preflight
        // turns this into a block, so it can never hide behind a green check.
        droppedByBudget.push({ path: relative, size: stat.size })
        continue
      }
      const content = await fs.readFile(full).catch(() => null)
      if (!content) continue
      files.push({ path: relative, content, mode: modeOf(stat) })
      bytes += content.length
    }
  }
  await walk(root)
  return {
    files,
    assets,
    denied,
    droppedByBudget,
    totals: { files: files.length, assets: assets.length, bytes, assetBytes, entries: files.length + assets.length },
    // One definition only, and it is the budget one: `truncated` already says
    // "I stopped at the file cap", so folding it in here would make two visible
    // signals disagree at preflight.
    complete: droppedByBudget.length === 0,
    truncated,
  }
}
