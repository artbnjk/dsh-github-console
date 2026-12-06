/**
 * Directory walk for publishing. Kept separate from the host half so the rules
 * (what is skipped, denied, truncated, and which mode a file gets) can be tested
 * with plain `node --test` instead of only through a live publish.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeniedFile } from './pure.mjs'

// Only machine-local or VCS internals are skipped: a bundle's runtime entry can
// legitimately live in lib/ or dist/, so those must be published.
export const SKIP_DIRS = new Set(['node_modules', '.git', '.pnpm-store', '.cache', '.turbo'])
export const MAX_FILES = 300
export const MAX_FILE_BYTES = 1024 * 1024

export async function collectFiles(root, budget, options = {}) {
  const maxFiles = options.maxFiles || MAX_FILES
  const maxFileBytes = options.maxFileBytes || MAX_FILE_BYTES
  const files = []
  const denied = []
  let total = 0
  let skipped = 0
  let truncated = false
  async function walk(dir) {
    let entries = []
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (files.length >= maxFiles) {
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
      // Credential-bearing files are refused by name before any content scan.
      if (isDeniedFile(relative)) {
        denied.push(relative)
        continue
      }
      const stat = await fs.stat(full).catch(() => null)
      if (!stat) continue
      if (stat.size > maxFileBytes) {
        skipped += 1
        continue
      }
      if (total + stat.size > budget) {
        skipped += 1
        continue
      }
      const content = await fs.readFile(full)
      total += content.length
      files.push({
        path: relative,
        content,
        // Preserve the executable bit so bin/*.sh survive the round trip.
        mode: stat.mode & 0o111 ? '100755' : '100644',
      })
    }
  }
  await walk(root)
  return { files, total, skipped, denied, truncated }
}
