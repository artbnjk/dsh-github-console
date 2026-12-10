/**
 * The on-disk object format (docs/decisions/0007 §4.4, F-09a): loose objects and
 * packfiles, including `OBJ_OFS_DELTA` / `OBJ_REF_DELTA`.
 *
 * Split out of lib/git-read.mjs because they answer different questions — this
 * file knows how bytes are framed, that one knows which bytes `.git/` holds — and
 * because this half is the part a real repository makes hard: on the audit copy
 * of this very bundle, 115 of its 133 packed objects are deltas, up to a chain
 * depth of 8. Loose-only support would work on a repository right after
 * `git init` and on nothing else.
 *
 * Imports `node:` only, so it stays unit-testable with no host and no repository
 * (scripts/check.mjs `PURE_MODULES`).
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

/** The one code a caller may branch on: "I could not read this". */
export const GIT_UNREADABLE = 'GIT_UNREADABLE'

export function fail(message) {
  const error = new Error(`${GIT_UNREADABLE}：${message}`)
  error.code = GIT_UNREADABLE
  return error
}

const HEX40 = /^[0-9a-f]{40}$/
const TYPE_NAMES = { 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' }

// git's own default `core.deltaBaseCacheLimit` chain guard is 50; being generous
// here still bounds a corrupt pack that points at itself. It has to be the depth
// the *chain* was entered at, not 0: a REF_DELTA resolves its base through
// readObject(), and re-entering at 0 made this cap apply to OFS chains only —
// a self-referencing REF_DELTA ran the stack out (RangeError) instead of failing.
const MAX_DELTA_DEPTH = 128

/**
 * A reader bound to one repository's `objects/`. State lives in this closure
 * (D-03 S0: no module-level `let`), and `close()` releases the pack handles — a
 * check that runs on every `bind()` must not leak one descriptor per pack.
 *
 * `multi-pack-index` is deliberately ignored: every `.idx` is consulted instead.
 * That is correct rather than merely acceptable — an object is stored in exactly
 * one pack, so the union of the indexes is the same lookup set.
 */
export function createReader(commonDir) {
  const objectsDir = path.join(commonDir, 'objects')
  const memo = new Map()
  let packs = null

  function packList() {
    if (packs) return packs
    packs = []
    let names = []
    try {
      names = fs.readdirSync(path.join(objectsDir, 'pack'))
    } catch {
      names = []
    }
    for (const name of names.sort()) {
      if (!name.endsWith('.idx')) continue
      const idxPath = path.join(objectsDir, 'pack', name)
      let offsets
      try {
        offsets = parsePackIndex(fs.readFileSync(idxPath))
      } catch (error) {
        throw fail(`pack 索引 ${name}：${error.message}`)
      }
      packs.push({ name, packPath: idxPath.slice(0, -4) + '.pack', offsets, fd: null })
    }
    return packs
  }

  function fdOf(pack) {
    if (pack.fd === null) {
      try {
        pack.fd = fs.openSync(pack.packPath, 'r')
      } catch (error) {
        throw fail(`打不开 ${pack.name}.pack：${error.message}`)
      }
    }
    return pack.fd
  }

  function readLoose(key) {
    const file = path.join(objectsDir, key.slice(0, 2), key.slice(2))
    let raw
    try {
      raw = fs.readFileSync(file)
    } catch {
      return null
    }
    let body
    try {
      body = zlib.inflateSync(raw)
    } catch (error) {
      throw fail(`loose 对象 ${key} 解压失败：${error.message}`)
    }
    const nul = body.indexOf(0)
    if (nul < 0) throw fail(`loose 对象 ${key} 没有头部 NUL`)
    const header = body.toString('latin1', 0, nul).split(' ')
    if (header.length !== 2) throw fail(`loose 对象 ${key} 头部异常`)
    return { type: header[0], data: body.subarray(nul + 1) }
  }

  /**
   * Inflate the zlib stream that starts at `offset`, growing the read window
   * until the stream fits. `inflateSync` tolerates trailing bytes but reports a
   * truncated stream as `Z_BUF_ERROR`, which is how the two cases are told apart
   * — a short read means the whole tail was already in the window.
   */
  function inflateAt(pack, offset) {
    const fd = fdOf(pack)
    let size = 1 << 16
    for (;;) {
      const buffer = Buffer.allocUnsafe(size)
      const read = fs.readSync(fd, buffer, 0, size, offset)
      try {
        return zlib.inflateSync(buffer.subarray(0, read))
      } catch (error) {
        if (read < size || size > 1 << 27) throw fail(`${pack.name}@${offset} 解压失败：${error.message}`)
        size <<= 2
      }
    }
  }

  function entryAt(pack, offset, depth) {
    if (depth > MAX_DELTA_DEPTH) throw fail(`${pack.name}@${offset} 的 delta 链超过 ${MAX_DELTA_DEPTH} 层`)
    const head = Buffer.allocUnsafe(64)
    const read = fs.readSync(fdOf(pack), head, 0, 64, offset)
    if (read < 2) throw fail(`${pack.name}@${offset} 读不到对象头`)
    let pos = 0
    let byte = head[pos++]
    const kind = (byte >> 4) & 7
    // The size varint is not needed (each object is inflated whole), but its
    // continuation bytes must be consumed to find where the zlib stream starts.
    while (byte & 0x80) {
      if (pos >= read) throw fail(`${pack.name}@${offset} 的对象头被截断`)
      byte = head[pos++]
    }
    if (kind !== 6 && kind !== 7) {
      const name = TYPE_NAMES[kind]
      if (!name) throw fail(`${pack.name}@${offset} 的对象类型 ${kind} 不认识`)
      return { type: name, data: inflateAt(pack, offset + pos) }
    }
    let base
    if (kind === 6) {
      // OBJ_OFS_DELTA: a variable-length *distance* back from this entry, not an
      // absolute offset, so a pack can be rewritten without touching bases.
      let cursor = read > pos ? head[pos++] : -1
      if (cursor < 0) throw fail(`${pack.name}@${offset} 的 OFS_DELTA 基偏移被截断`)
      let distance = cursor & 0x7f
      while (cursor & 0x80) {
        if (pos >= read) throw fail(`${pack.name}@${offset} 的 OFS_DELTA 基偏移被截断`)
        cursor = head[pos++]
        distance = ((distance + 1) << 7) | (cursor & 0x7f)
      }
      const baseOffset = offset - distance
      if (baseOffset < 12 || baseOffset >= offset) throw fail(`${pack.name}@${offset} 的 OFS_DELTA 基偏移越界`)
      base = entryAt(pack, baseOffset, depth + 1)
    } else {
      // OBJ_REF_DELTA: the base by sha, which may live in another pack or loose.
      pos += 20
      const baseSha = head.toString('hex', pos - 20, pos)
      if (!HEX40.test(baseSha)) throw fail(`${pack.name}@${offset} 的 REF_DELTA 基 sha 被截断`)
      base = readObject(baseSha, depth + 1)
    }
    // The header's size field is the *delta's* length, not the result's; the
    // target size is the delta's own second varint.
    return { type: base.type, data: applyDelta(base.data, inflateAt(pack, offset + pos)) }
  }

  function readObject(sha, depth = 0) {
    const key = String(sha || '').toLowerCase()
    if (!HEX40.test(key)) throw fail(`${JSON.stringify(sha)} 不是 40 位 sha`)
    const hit = memo.get(key)
    if (hit) return hit
    let found = null
    for (const pack of packList()) {
      const offset = pack.offsets.get(key)
      if (offset !== undefined) {
        found = entryAt(pack, offset, depth)
        break
      }
    }
    if (!found) found = readLoose(key)
    if (!found) throw fail(`对象 ${key} 既不在 loose 也不在任一 pack 里`)
    if (memo.size > 20000) memo.clear()
    memo.set(key, found)
    return found
  }

  return {
    readObject,
    readTree: (sha) => parseTree(readObject(sha).data),
    readCommit: (sha) => parseCommit(readObject(sha).data),
    close() {
      for (const pack of packs || []) {
        if (pack.fd === null) continue
        try {
          fs.closeSync(pack.fd)
        } catch {
          /* already closed */
        }
        pack.fd = null
      }
    },
  }
}

/** `.idx` v2 (magic `\377tOc`) or the v1 layout (no magic, 24-byte entries). */
export function parsePackIndex(buffer) {
  if (buffer.length < 1024 + 24) throw new Error('索引太小')
  const v2 = buffer[0] === 0xff && buffer.toString('latin1', 1, 4) === 'tOc'
  const map = new Map()
  if (!v2) {
    const count = buffer.readUInt32BE(255 * 4)
    for (let i = 0; i < count; i += 1) {
      const at = 1024 + i * 24
      if (at + 24 > buffer.length) throw new Error('v1 索引项越界')
      map.set(buffer.toString('hex', at + 4, at + 24), buffer.readUInt32BE(at))
    }
    return map
  }
  if (buffer.readUInt32BE(4) !== 2) throw new Error(`pack 索引版本 ${buffer.readUInt32BE(4)} 不支持`)
  const count = buffer.readUInt32BE(8 + 255 * 4)
  const shaBase = 8 + 1024
  const offsetBase = shaBase + count * 24
  const largeBase = offsetBase + count * 4
  if (largeBase + 40 > buffer.length) throw new Error('v2 索引长度与条目数不符')
  for (let i = 0; i < count; i += 1) {
    const sha = buffer.toString('hex', shaBase + i * 20, shaBase + i * 20 + 20)
    const packed = buffer.readUInt32BE(offsetBase + i * 4)
    let offset = packed
    if (packed & 0x80000000) {
      // 32-bit offset table overflowed: the index into the 64-bit table is the
      // low 31 bits, which only a pack past 2 GiB can reach.
      const at = largeBase + (packed & 0x7fffffff) * 8
      if (at + 8 > buffer.length) throw new Error('大偏移表越界')
      offset = Number(buffer.readBigUInt64BE(at))
    }
    map.set(sha, offset)
  }
  return map
}

function need(delta, pos, size) {
  if (pos + size > delta.length) throw fail('delta 指令越过数据末尾')
}

// A delta declares its *result* size in its header, before a single instruction
// runs, so a corrupt or hostile pack could ask for 2 GiB of zeroed memory from a
// forty-byte entry. 256 MiB is the ceiling: this bundle's own largest artefact
// budget is a 6 MiB push batch (cordis.patch.yml `maxPushBytes`) and the tree /
// log reads stay far below that, so a blob past 256 MiB is not a workspace file a
// bind is going to compare — it is a pack that needs a look, which is the answer
// GIT_UNREADABLE already means everywhere else.
const MAX_DELTA_TARGET = 256 * 1024 * 1024

/**
 * The delta format (Documentation/technical/pack-format.txt): source size,
 * target size, then copy-from-base (`0x80`) / insert-literal instructions.
 */
export function applyDelta(base, delta) {
  let pos = 0
  const varint = () => {
    let value = 0
    let shift = 0
    let byte
    do {
      need(delta, pos, 1)
      byte = delta[pos++]
      value += (byte & 0x7f) * 2 ** shift
      shift += 7
    } while (byte & 0x80)
    return value
  }
  const sourceSize = varint()
  const targetSize = varint()
  if (sourceSize !== base.length) throw fail(`delta 声明的源大小 ${sourceSize} 与基对象 ${base.length} 不符`)
  if (targetSize > MAX_DELTA_TARGET) throw fail(`delta 声明的目标大小 ${targetSize} 字节，超过 ${MAX_DELTA_TARGET} 字节上限`)
  const out = Buffer.alloc(targetSize)
  let written = 0
  while (pos < delta.length) {
    const command = delta[pos++]
    if (command & 0x80) {
      let copyFrom = 0
      let copySize = 0
      const byte = () => {
        need(delta, pos, 1)
        return delta[pos++]
      }
      // The 4 offset bytes and 3 size bytes are each present only if their flag
      // bit is set, which is why this cannot be read at a fixed stride.
      if (command & 0x01) copyFrom += byte()
      if (command & 0x02) copyFrom += byte() * 0x100
      if (command & 0x04) copyFrom += byte() * 0x10000
      if (command & 0x08) copyFrom += byte() * 0x1000000
      if (command & 0x10) copySize += byte()
      if (command & 0x20) copySize += byte() * 0x100
      if (command & 0x40) copySize += byte() * 0x10000
      if (copySize === 0) copySize = 0x10000
      if (copyFrom + copySize > base.length) throw fail('delta 复制区间超出基对象')
      base.copy(out, written, copyFrom, copyFrom + copySize)
      written += copySize
    } else if (command) {
      need(delta, pos, command)
      delta.copy(out, written, pos, pos + command)
      written += command
      pos += command
    } else {
      throw fail('delta 指令 0 是保留值')
    }
  }
  if (written !== targetSize) throw fail(`delta 结果 ${written} 字节，头部声明 ${targetSize}`)
  return out
}

function parseTree(data) {
  const entries = []
  let pos = 0
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos)
    const nul = data.indexOf(0, space + 1)
    if (space < 0 || nul < 0 || nul + 21 > data.length) throw fail('tree 条目被截断')
    entries.push({
      mode: parseInt(data.toString('latin1', pos, space), 8),
      name: data.toString('utf8', space + 1, nul),
      sha: data.toString('hex', nul + 1, nul + 21),
    })
    pos = nul + 21
  }
  return entries
}

function parseCommit(data) {
  const text = data.toString('utf8')
  const blank = text.indexOf('\n\n')
  const head = blank < 0 ? text : text.slice(0, blank)
  const tree = /^tree ([0-9a-f]{40})$/m.exec(head)
  return {
    tree: tree ? tree[1] : '',
    parents: head
      .split('\n')
      .filter((line) => line.startsWith('parent '))
      .map((line) => line.slice(7, 47)),
    message: blank < 0 ? '' : text.slice(blank + 2),
  }
}
