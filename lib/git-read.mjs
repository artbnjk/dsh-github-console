/**
 * The local git reader (docs/decisions/0007 §4.4, F-09a): files in, facts out.
 *
 * It decides nothing. "Is this workspace dirty?" is lib/git-status.mjs's
 * question, and "may the switch proceed?" is lib/workspace.mjs's — keeping the
 * three apart is what lets this file stay a parser instead of a policy.
 *
 * **No `child_process`.** The release path deliberately does not need a local git
 * binary (README; `scripts/commit-check.mjs` skips itself with `SKIP(no-git)`),
 * and a plugin that shelled out to `git` would be a second, invisible way to run
 * a program on the host. Everything here is `node:fs` / `node:crypto` over
 * documented files: `HEAD`, `refs/**`, `packed-refs`, `config`, `commondir`, the
 * index (v2/v3/v4) and the worktree. Object framing — loose objects, packfiles,
 * delta chains — lives in lib/git-pack.mjs, which this file re-exports nothing of.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { fail } from './git-pack.mjs'

const HEX40 = /^[0-9a-f]{40}$/

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/**
 * `.git` in `dir`, or `null` when there is none. A `.git` that exists but cannot
 * be understood throws instead: "not a repository" and "a repository I cannot
 * parse" lead a user to different actions (0007 §4.2's `no-git` vs
 * `WORKSPACE_UNREADABLE`).
 *
 * No upward search. The directory handed in is the one bound to the repository,
 * and walking up would let a file *outside* the workspace decide whether a switch
 * is blocked.
 */
export function resolveGitDir(dir) {
  if (!dir || typeof dir !== 'string') return null
  const dotGit = path.join(dir, '.git')
  let stat
  try {
    stat = fs.statSync(dotGit)
  } catch {
    return null
  }
  let gitDir = dotGit
  if (!stat.isDirectory()) {
    const text = readText(dotGit)
    const match = text === null ? null : /^gitdir:\s*(.+?)\s*$/m.exec(text)
    if (!match) throw fail(`${dotGit} 既不是目录，也不是一行 "gitdir: <path>"`)
    gitDir = path.resolve(dir, match[1])
  }
  if (!fs.existsSync(path.join(gitDir, 'HEAD'))) throw fail(`${gitDir} 里没有 HEAD`)
  // A linked worktree keeps objects/refs/config in the common dir and only
  // HEAD/index here, so every caller gets both paths and picks the right one.
  const pointer = readText(path.join(gitDir, 'commondir'))
  const commonDir = pointer && pointer.trim() ? path.resolve(gitDir, pointer.trim()) : gitDir
  return { gitDir, commonDir }
}

/** `HEAD` as `{ ref, sha }`: `ref` is `null` for a detached HEAD, `sha` then set. */
export function readHead(gitDir) {
  const text = readText(path.join(gitDir, 'HEAD'))
  if (text === null) throw fail('读不到 HEAD')
  const raw = text.trim()
  const match = /^ref:\s*(\S+)$/.exec(raw)
  if (match) return { ref: match[1], sha: null }
  if (!HEX40.test(raw)) throw fail(`HEAD 既不是 ref 也不是 40 位 sha：${raw.slice(0, 60)}`)
  return { ref: null, sha: raw }
}

/**
 * Every ref, `packed-refs` first then loose files — a loose ref always wins, which
 * is the rule §4.4 asks for and the one git uses.
 */
export function readRefs(commonDir) {
  const refs = new Map()
  const packed = readText(path.join(commonDir, 'packed-refs'))
  if (packed) {
    for (const line of packed.split('\n')) {
      if (!line || line[0] === '#' || line[0] === '^') continue
      const [sha, name] = line.trim().split(/\s+/)
      if (HEX40.test(sha) && name) refs.set(name, sha)
    }
  }
  const walk = (dir, prefix) => {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const name = `${prefix}/${entry.name}`
      if (entry.isDirectory()) walk(path.join(dir, entry.name), name)
      else if (entry.isFile()) {
        const sha = (readText(path.join(dir, entry.name)) || '').trim()
        if (HEX40.test(sha)) refs.set(name, sha)
      }
    }
  }
  walk(path.join(commonDir, 'refs'), 'refs')
  return refs
}

/**
 * `remote.origin.url` and the two `core.*` switches that change file identity. A
 * hand-rolled INI reader, because the bundle may not take a dependency for four
 * keys; sections, quoted values and comments are all `config` needs here.
 */
export function readConfig(commonDir) {
  const text = readText(path.join(commonDir, 'config')) || ''
  const values = new Map()
  let section = ''
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^[#;].*$/, '').replace(/\s+[#;].*$/, '').trim()
    if (!line) continue
    const header = /^\[([^\]]+)\]$/.exec(line)
    if (header) {
      section = header[1].trim().toLowerCase().replace(/"/g, '').replace(/\s+/, '.')
      continue
    }
    const pair = /^([A-Za-z0-9.-]+)\s*=\s*(.*)$/.exec(line)
    if (pair && section) values.set(`${section}.${pair[1].toLowerCase()}`, pair[2].trim().replace(/^"(.*)"$/, '$1'))
  }
  return {
    originUrl: values.get('remote.origin.url') || '',
    remotes: [...values.keys()].filter((key) => /^remote\.[^.]+\.url$/.test(key)).length,
    bare: (values.get('core.bare') || 'false') === 'true',
    ignoreCase: (values.get('core.ignorecase') || 'false') === 'true',
  }
}

/** `git@github.com:owner/name.git` / `https://…/owner/name` → `{ owner, name }`. */
export function parseRemoteUrl(url) {
  if (!url || typeof url !== 'string') return null
  const match = /(?:^|[:/])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.trim())
  if (!match) return null
  return { owner: match[1], name: match[2] }
}

const TYPE_MASK = 0o170000
const GITLINK = 0o160000
const SYMLINK = 0o120000

/**
 * The index, versions 2/3/4.
 *
 * The 8-byte padding is the trap: v2/v3 pad each entry to a multiple of eight
 * with at least one NUL, so the next entry cannot be found at a fixed stride. The
 * path is located by scanning to its NUL and the stride is rounded up from the
 * *measured* entry length. v4 drops the padding and prefix-compresses the path
 * against the previous entry instead, which is why it is a separate branch.
 */
export function parseIndex(buffer) {
  if (buffer.length < 32 || buffer.toString('latin1', 0, 4) !== 'DIRC') throw fail('index 头部不是 DIRC')
  const version = buffer.readUInt32BE(4)
  if (version < 2 || version > 4) throw fail(`index 版本 ${version} 不支持（只认 2/3/4）`)
  const count = buffer.readUInt32BE(8)
  const entries = []
  let offset = 12
  let previous = ''
  for (let i = 0; i < count; i += 1) {
    const start = offset
    if (offset + 62 > buffer.length) throw fail(`index 第 ${i} 项越界`)
    const entry = {
      ctime: [buffer.readUInt32BE(start), buffer.readUInt32BE(start + 4)],
      mtime: [buffer.readUInt32BE(start + 8), buffer.readUInt32BE(start + 12)],
      dev: buffer.readUInt32BE(start + 16),
      ino: buffer.readUInt32BE(start + 20),
      mode: buffer.readUInt32BE(start + 24),
      size: buffer.readUInt32BE(start + 36),
      sha: buffer.toString('hex', start + 40, start + 60),
      flags: buffer.readUInt16BE(start + 60),
    }
    offset += 62
    let extra = 0
    if (version >= 3 && entry.flags & 0x4000) {
      entry.extendedFlags = buffer.readUInt16BE(offset)
      offset += 2
      extra = 2
    }
    let name
    if (version === 4) {
      let strip = buffer[offset++]
      let length = strip & 0x7f
      while (strip & 0x80) {
        strip = buffer[offset++]
        length = ((length + 1) << 7) | (strip & 0x7f)
      }
      const end = scanNul(buffer, offset)
      name = previous.slice(0, previous.length - length) + buffer.toString('utf8', offset, end)
      offset = end + 1
    } else {
      const end = scanNul(buffer, offset)
      name = buffer.toString('utf8', offset, end)
      const length = 62 + extra + (end - offset)
      offset = start + ((length + 8) & ~7)
    }
    previous = name
    entries.push({ ...entry, path: name })
  }
  return { version, entries }
}

function scanNul(buffer, from) {
  const end = buffer.indexOf(0, from)
  if (end < 0) throw fail('index 的路径没有结尾 NUL')
  return end
}

export function readIndex(gitDir) {
  let buffer
  try {
    buffer = fs.readFileSync(path.join(gitDir, 'index'))
  } catch (error) {
    if (error && error.code === 'ENOENT') return { version: 0, entries: [], missing: true }
    throw fail(`读不到 index：${error.message}`)
  }
  return parseIndex(buffer)
}

/** Git's blob id: `sha1("blob <len>\0" + bytes)`. */
export function hashBlob(buffer) {
  const head = Buffer.from(`blob ${buffer.length}\0`, 'latin1')
  return createHash('sha1').update(head).update(buffer).digest('hex')
}

/**
 * Does the worktree file still hash to the blob the index recorded?
 *
 * Both line-ending forms are accepted. Repositories store LF, but a Windows
 * checkout (git-for-windows defaults `core.autocrlf=true`) keeps CRLF on disk, so
 * a byte-for-byte comparison would call every touched file modified — 20 of the
 * 127 files in this bundle's own audit copy. The alternative, reading the user's
 * **global** git config to learn which form to expect, would make the answer
 * depend on the machine and leave the unit tests non-hermetic; the only thing
 * given up here is "a change that *only* rewrites line endings", which a
 * repository storing LF would call clean anyway once committed.
 */
export function blobMatches(bytes, sha) {
  if (hashBlob(bytes) === sha) return true
  if (!bytes.includes(0x0d)) return false
  const lf = Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
  return hashBlob(lf) === sha
}

/**
 * `.gitignore` / `.gitattributes` patterns → RegExp. `**` crosses directories,
 * `*` and `?` do not, everything else is literal. Character classes are not
 * supported — stated in the README's limits rather than half-implemented.
 *
 * A `**` followed by a slash means "zero or more directories", so the slash stays
 * inside `(?:.*\/)?`. Compiling the pair to `.*` made `**` + `/build` match
 * `mybuild`: an ignored `**` + `/dist` would call an untracked `mydist` clean.
 */
export function globToRegExp(pattern) {
  let out = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]
    if (char === '*') {
      if (pattern[i + 1] !== '*') out += '[^/]*'
      else if (pattern[i + 2] === '/') {
        out += '(?:.*/)?'
        i += 2
      } else {
        out += '.*'
        i += 1
      }
    } else if (char === '?') out += '[^/]'
    else out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`)
}

export function statFile(file) {
  try {
    return fs.statSync(file)
  } catch {
    return null
  }
}

export const FILE_MODES = { TYPE_MASK, GITLINK, SYMLINK }

/**
 * `logs/refs/stash`, one entry per line: `<before> <after> <who> <when> <zone>\t<msg>`.
 * A missing reflog (never stashed) is an empty list, not an error. It lives here
 * rather than in lib/git-status.mjs because it is a `.git` file parse and no
 * policy: §4.2 excludes stash from the dirty criteria, so the status module only
 * reports it.
 */
export function readStashLog(commonDir) {
  const text = readText(path.join(commonDir, 'logs', 'refs', 'stash'))
  if (text === null) return []
  return text
    .split('\n')
    .filter(Boolean)
    .map((line, i) => {
      const tab = line.indexOf('\t')
      const [before, after, who, when, timezone] = (tab < 0 ? line : line.slice(0, tab)).split(' ')
      return { index: i, before, sha: after, who, when, timezone, message: tab < 0 ? '' : line.slice(tab + 1) }
    })
}
