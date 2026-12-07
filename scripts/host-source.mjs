/**
 * Where the host half lives.
 *
 * D-03 split the 5.5k-line index.js into `index.js` (assembly only) plus one
 * module per responsibility under `lib/`. The scripts that assert something
 * about the host half — the version constant, the audit markers, the replay
 * gate, the capability strings — must keep asserting it without caring which
 * file it sits in, or the split would silently turn them into no-ops.
 *
 * `hostSource()` returns every host file concatenated in a stable order
 * (index.js first, then lib/*.mjs by name), so a marker search still finds the
 * one occurrence it always found.
 */
import fs from 'node:fs'
import path from 'node:path'

/** Relative paths of every host-half file, in the order they are concatenated. */
export function hostFiles(root) {
  const files = ['index.js']
  const libDir = path.join(root, 'lib')
  if (fs.existsSync(libDir)) {
    for (const name of fs.readdirSync(libDir).sort()) {
      if (name.endsWith('.mjs')) files.push(`lib/${name}`)
    }
  }
  return files
}

export function hostSource(root) {
  return hostFiles(root)
    .map((relative) => fs.readFileSync(path.join(root, relative), 'utf8').replace(/^\uFEFF/, ''))
    .join('\n')
}
