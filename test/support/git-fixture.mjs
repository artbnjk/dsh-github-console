/**
 * Hand-built repositories for the F-09a tests (docs/decisions/0007 §4.4).
 *
 * There is no real workspace to test against on this machine — and even if there
 * were, pointing the tests at *this* checkout would make criterion #1 dirty the
 * moment the tests themselves were edited. So every fixture is written byte by
 * byte into a temp directory: `.git/HEAD`, refs, `config`, a real `index` (with
 * v2's 8-byte padding) and loose objects, plus a packfile builder that can emit
 * `OBJ_OFS_DELTA` / `OBJ_REF_DELTA` entries so the delta decoder is exercised on
 * a case whose answer the test already knows.
 *
 * Nothing here shells out: it is the same `node:` toolkit the reader uses, which
 * also means a fixture bug cannot be excused as "git would have done it".
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { createHash } from 'node:crypto'

const sha1 = (buffer) => createHash('sha1').update(buffer).digest('hex')

/** `sha1("blob <len>\0" + bytes)` — git's own object id. */
export function objectId(type, body) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
  return sha1(Buffer.concat([Buffer.from(`${type} ${buffer.length}\0`, 'latin1'), buffer]))
}

export function writeLoose(gitDir, type, body) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
  const payload = Buffer.concat([Buffer.from(`${type} ${buffer.length}\0`, 'latin1'), buffer])
  const sha = sha1(payload)
  const file = path.join(gitDir, 'objects', sha.slice(0, 2), sha.slice(2))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, zlib.deflateSync(payload))
  return sha
}

/**
 * A real index, version 2 — or version 3 when an entry carries `extendedFlags`
 * (skip-worktree is `0x4000` there, which is the only way to express a sparse
 * checkout: v2 has no extended word). `flags` defaults to the path length, and
 * each entry is padded to a multiple of eight with at least one NUL — the layout
 * mistake this fixture exists to catch.
 */
export function buildIndex(entries) {
  const sorted = entries.slice().sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  const version = sorted.some((entry) => entry.extendedFlags !== undefined) ? 3 : 2
  const chunks = []
  const header = Buffer.alloc(12)
  header.write('DIRC', 0, 'latin1')
  header.writeUInt32BE(version, 4)
  header.writeUInt32BE(sorted.length, 8)
  chunks.push(header)
  for (const entry of sorted) {
    const fixed = Buffer.alloc(62)
    const [ctimeSec, ctimeNsec] = entry.ctime || entry.mtime || [0, 0]
    const [mtimeSec, mtimeNsec] = entry.mtime || [0, 0]
    fixed.writeUInt32BE(ctimeSec, 0)
    fixed.writeUInt32BE(ctimeNsec, 4)
    fixed.writeUInt32BE(mtimeSec, 8)
    fixed.writeUInt32BE(mtimeNsec, 12)
    fixed.writeUInt32BE(entry.dev || 0, 16)
    fixed.writeUInt32BE(entry.ino || 0, 20)
    fixed.writeUInt32BE(entry.mode === undefined ? 0o100644 : entry.mode, 24)
    fixed.writeUInt32BE(entry.uid || 0, 28)
    fixed.writeUInt32BE(entry.gid || 0, 32)
    fixed.writeUInt32BE(entry.size === undefined ? 0 : entry.size, 36)
    fixed.write(entry.sha, 40, 'hex')
    const extended = entry.extendedFlags === undefined ? null : Buffer.alloc(2)
    if (extended) extended.writeUInt16BE(entry.extendedFlags, 0)
    // CE_EXTENDED is derived from `extendedFlags`, never trusted from `flags`: an
    // index whose flags claim an extended word it does not carry is unparseable.
    const flags = ((entry.flags === undefined ? Math.min(0xfff, Buffer.byteLength(entry.path)) : entry.flags) & ~0x4000) | (extended ? 0x4000 : 0)
    fixed.writeUInt16BE(flags, 60)
    const name = Buffer.from(entry.path, 'utf8')
    const length = 62 + (extended ? 2 : 0) + name.length
    const parts = [fixed]
    if (extended) parts.push(extended)
    parts.push(name, Buffer.alloc(((length + 8) & ~7) - length, 0))
    chunks.push(...parts)
  }
  const body = Buffer.concat(chunks)
  return Buffer.concat([body, Buffer.from(sha1(body), 'hex')])
}

/** `stat` → the four fields an index entry records. */
function stamps(stat) {
  const seconds = Math.floor(stat.mtimeMs / 1000)
  const nanos = Math.round((stat.mtimeMs % 1000) * 1e6)
  return { mtime: [seconds, nanos], ctime: [Math.floor(stat.ctimeMs / 1000), Math.round((stat.ctimeMs % 1000) * 1e6)] }
}

function buildTree(gitDir, files) {
  const leaves = []
  const groups = new Map()
  for (const file of files) {
    const slash = file.path.indexOf('/')
    if (slash < 0) leaves.push({ name: file.path, sha: file.sha, mode: file.mode || 0o100644 })
    else {
      const head = file.path.slice(0, slash)
      if (!groups.has(head)) groups.set(head, [])
      groups.get(head).push({ ...file, path: file.path.slice(slash + 1) })
    }
  }
  const entries = leaves.slice()
  for (const [name, nested] of groups) entries.push({ name, sha: buildTree(gitDir, nested), mode: 0o40000 })
  entries.sort((left, right) => (left.name < right.name ? -1 : 1))
  const parts = []
  for (const entry of entries) {
    parts.push(Buffer.from(`${entry.mode.toString(8)} ${entry.name}\0`, 'utf8'), Buffer.from(entry.sha, 'hex'))
  }
  return writeLoose(gitDir, 'tree', Buffer.concat(parts))
}

/**
 * A repository builder. Every method that changes the worktree leaves the index
 * alone unless it says otherwise, so "committed", "staged" and "just edited" are
 * three separate states a test can put the fixture in.
 */
export function createRepo({ branch = 'main', config = '', head } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-git-'))
  const gitDir = path.join(root, '.git')
  fs.mkdirSync(path.join(gitDir, 'objects'), { recursive: true })
  fs.mkdirSync(path.join(gitDir, 'refs', 'heads'), { recursive: true })
  fs.writeFileSync(path.join(gitDir, 'HEAD'), head || `ref: refs/heads/${branch}\n`)
  fs.writeFileSync(path.join(gitDir, 'config'), config || '[core]\n\trepositoryformatversion = 0\n')
  const repo = {
    root,
    gitDir,
    tracked: [],
    branch,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true })
    },
    write(relative, text) {
      const file = path.join(root, relative)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text)
      return repo
    },
    read(relative) {
      return fs.readFileSync(path.join(root, relative), 'utf8')
    },
    remove(relative) {
      fs.rmSync(path.join(root, relative), { recursive: true, force: true })
      return repo
    },
    /** Write a ref (creating `refs/heads/…`, `refs/remotes/…` as needed). */
    ref(name, sha) {
      const file = path.join(gitDir, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, `${sha}\n`)
      return repo
    },
    packedRefs(lines) {
      fs.writeFileSync(path.join(gitDir, 'packed-refs'), `${lines.map(([sha, name]) => `${sha} ${name}`).join('\n')}\n`)
      return repo
    },
    marker(name) {
      const file = path.join(gitDir, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, '')
      return repo
    },
    /**
     * Rewrite the index from `paths` using each file's current bytes and stat.
     *
     * The blob is *written*, not just hashed. Staging is what puts content in the
     * object store, so a fixture that only recorded the id made the index lie
     * about `.git/objects`: anything that reads a staged blob (the F-09b diff)
     * hit "missing object" on a repository that claimed to have it. Writing loose
     * objects is a pure append — it changes no read the earlier tests rely on.
     */
    stage(paths = repo.tracked) {
      repo.tracked = [...new Set(paths)]
      const entries = repo.tracked.map((relative) => {
        const stat = fs.statSync(path.join(root, relative))
        const bytes = fs.readFileSync(path.join(root, relative))
        return { path: relative, sha: writeLoose(gitDir, 'blob', bytes), size: stat.size, mode: stat.mode & 0o111 ? 0o100755 : 0o100644, ...stamps(stat) }
      })
      fs.writeFileSync(path.join(gitDir, 'index'), buildIndex(entries))
      return repo
    },
    /**
     * Commit `files` (path → text) on top of the current branch, then stage them.
     * The tree carries every *tracked* file, not just the ones passed in — a
     * commit that silently dropped the previous files would make every later
     * assertion read "staged addition" instead of what the test is about.
     */
    commit(files, message = 'commit', { parents = null, branch: onto = branch } = {}) {
      for (const [relative, text] of Object.entries(files)) repo.write(relative, text)
      repo.tracked = [...new Set([...repo.tracked, ...Object.keys(files)])]
      // A committed file's blob has to exist, for the same reason staged ones do:
      // the tree names it, and a reader that follows the tree (HEAD → blob) would
      // otherwise find a name with no object behind it.
      const blobs = repo.tracked.map((relative) => ({ path: relative, sha: writeLoose(gitDir, 'blob', fs.readFileSync(path.join(root, relative))) }))
      const tree = buildTree(gitDir, blobs)
      const parentList = parents === null ? [repo.tip(onto)].filter(Boolean) : parents
      const lines = [`tree ${tree}`, ...parentList.map((sha) => `parent ${sha}`)]
      lines.push('author Test <test@example.com> 1700000000 +0000', 'committer Test <test@example.com> 1700000000 +0000', '', message)
      const sha = writeLoose(gitDir, 'commit', `${lines.join('\n')}\n`)
      repo.ref(`refs/heads/${onto}`, sha)
      repo.stage()
      return { sha, tree }
    },
    tip(name = branch) {
      try {
        return fs.readFileSync(path.join(gitDir, 'refs', 'heads', name), 'utf8').trim()
      } catch {
        return ''
      }
    },
  }
  return repo
}

/* ---------------- packfiles ---------------- */

/** Git's own varint for a delta's two length prefixes. */
function pushVarint(out, value) {
  let rest = value
  do {
    let byte = rest & 0x7f
    rest = Math.floor(rest / 128)
    if (rest) byte |= 0x80
    out.push(byte)
  } while (rest)
}

/**
 * A delta from `base` to a new body, built from explicit operations so the test
 * picks which instruction kinds it exercises:
 *
 *   { copy: [offset, length] } → the `0x80` copy instruction
 *   { insert: 'text' }         → a literal run (≤ 127 bytes each)
 */
export function encodeDelta(base, operations) {
  const source = Buffer.isBuffer(base) ? base : Buffer.from(base, 'utf8')
  const out = []
  const target = []
  for (const operation of operations) {
    if (operation.copy) target.push(source.subarray(operation.copy[0], operation.copy[0] + operation.copy[1]))
    else target.push(Buffer.isBuffer(operation.insert) ? operation.insert : Buffer.from(operation.insert, 'utf8'))
  }
  const body = Buffer.concat(target)
  pushVarint(out, source.length)
  pushVarint(out, body.length)
  for (const operation of operations) {
    if (operation.copy) {
      const [offset, length] = operation.copy
      if (!length) throw new Error('encodeDelta: a 0-length copy means 0x10000, spell it out')
      // 0x0f | 0x70: every offset and size byte present, so the encoding is
      // fixed-width and cannot drift from the flags that announce it.
      out.push(0x80 | 0x0f | 0x70)
      for (let i = 0; i < 4; i += 1) out.push(((offset / 0x100 ** i) | 0) & 0xff)
      for (let i = 0; i < 3; i += 1) out.push(((length / 0x100 ** i) | 0) & 0xff)
    } else {
      const bytes = Buffer.isBuffer(operation.insert) ? operation.insert : Buffer.from(operation.insert, 'utf8')
      for (let at = 0; at < bytes.length; at += 127) {
        const slice = bytes.subarray(at, at + 127)
        out.push(slice.length)
        for (const byte of slice) out.push(byte)
      }
    }
  }
  return { delta: Buffer.from(out), body }
}

/**
 * Write `pack-<id>.pack` + `.idx` into `objects/pack`, built from `specs`:
 *
 *   { type: 'blob' | 'commit' | 'tree', body }
 *   { type: 'ofs-delta', base: <index of an earlier spec>, delta, body }
 *   { type: 'ref-delta', base: <index of an earlier spec>, delta, body }
 *   { type: 'ref-delta', baseSha: <any 40-hex>, delta, body }
 *
 * `baseSha` exists for the pack that lies: it lets a fixture name a base that is
 * not an earlier spec — including the entry's own id, which is the cycle the
 * depth guard is supposed to stop.
 *
 * `body` is the *resolved* content, which is what the test then expects the
 * reader to produce; the sha in the index is computed from it.
 */
export function writePack(gitDir, specs, options = {}) {
  const packDir = path.join(gitDir, 'objects', 'pack')
  fs.mkdirSync(packDir, { recursive: true })
  const header = Buffer.alloc(12)
  header.write('PACK', 0, 'latin1')
  header.writeUInt32BE(2, 4)
  header.writeUInt32BE(specs.length, 8)
  const chunks = [header]
  const offsets = []
  const rows = []
  let offset = 12
  const typeCodes = { commit: 1, tree: 2, blob: 3 }
  for (const [index, spec] of specs.entries()) {
    offsets.push(offset)
    const body = Buffer.isBuffer(spec.body) ? spec.body : Buffer.from(spec.body, 'utf8')
    const kind = spec.type === 'ofs-delta' ? 6 : spec.type === 'ref-delta' ? 7 : typeCodes[spec.type]
    if (!kind) throw new Error(`writePack: 未知类型 ${spec.type}`)
    const declared = spec.type === 'ofs-delta' || spec.type === 'ref-delta' ? spec.delta.length : body.length
    const parts = []
    let rest = declared
    let byte = (kind << 4) | (rest & 0x0f)
    rest = Math.floor(rest / 16)
    while (rest) {
      parts.push(byte | 0x80)
      byte = rest & 0x7f
      rest = Math.floor(rest / 128)
    }
    parts.push(byte)
    const headerBytes = Buffer.from(parts)
    let extra = Buffer.alloc(0)
    if (spec.type === 'ofs-delta') {
      let distance = offset - offsets[spec.base]
      const encoded = []
      encoded.push(distance & 0x7f)
      while ((distance = Math.floor(distance / 128)) > 0) {
        distance -= 1
        encoded.unshift(0x80 | (distance & 0x7f))
      }
      extra = Buffer.from(encoded)
    } else if (spec.type === 'ref-delta') {
      extra = Buffer.from(spec.baseSha || rows[spec.base].sha, 'hex')
    }
    const deflated = zlib.deflateSync(spec.type === 'ofs-delta' || spec.type === 'ref-delta' ? spec.delta : body)
    const entry = Buffer.concat([headerBytes, extra, deflated])
    chunks.push(entry)
    offset += entry.length
    const resolvedType = spec.resolvedType || (spec.type.endsWith('delta') ? 'blob' : spec.type)
    rows.push({ sha: objectId(resolvedType, body), offset: offsets[index] })
  }
  const packBody = Buffer.concat(chunks)
  const pack = Buffer.concat([packBody, Buffer.from(sha1(packBody), 'hex')])
  const name = `pack-${sha1(pack).slice(0, 8)}`
  fs.writeFileSync(path.join(packDir, `${name}.pack`), pack)
  const sorted = rows.slice().sort((left, right) => (left.sha < right.sha ? -1 : 1))
  const fanout = Buffer.alloc(1024)
  for (let i = 0; i < 256; i += 1) {
    fanout.writeUInt32BE(sorted.filter((row) => parseInt(row.sha.slice(0, 2), 16) <= i).length, i * 4)
  }
  const packTrailer = Buffer.from(sha1(pack), 'hex')
  let idxBody
  if (options.idxVersion === 1) {
    // F3-3: classic v1 .idx — no magic/version header, 256-entry fanout, then
    // 24-byte (offset u32, sha 20) entries in sha order, then pack + idx sha1.
    const entries = []
    for (const row of sorted) {
      const one = Buffer.alloc(24)
      one.writeUInt32BE(row.offset, 0)
      one.write(row.sha, 4, 'hex')
      entries.push(one)
    }
    idxBody = Buffer.concat([fanout, ...entries, packTrailer])
  } else {
    const idxHeader = Buffer.alloc(8)
    idxHeader[0] = 0xff
    idxHeader.write('tOc', 1, 'latin1')
    idxHeader.writeUInt32BE(2, 4)
    const shas = Buffer.concat(sorted.map((row) => Buffer.from(row.sha, 'hex')))
    const crcs = Buffer.alloc(sorted.length * 4)
    const offsetTable = Buffer.alloc(sorted.length * 4)
    for (const [index, row] of sorted.entries()) offsetTable.writeUInt32BE(row.offset, index * 4)
    idxBody = Buffer.concat([idxHeader, fanout, shas, crcs, offsetTable, packTrailer])
  }
  fs.writeFileSync(path.join(packDir, `${name}.idx`), Buffer.concat([idxBody, Buffer.from(sha1(idxBody), 'hex')]))
  return { pack: path.join(packDir, `${name}.pack`), shas: rows.map((row) => row.sha), idxVersion: options.idxVersion === 1 ? 1 : 2 }
}
