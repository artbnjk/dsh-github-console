/**
 * Splitting a file list into several Git Data commits (D-06).
 *
 * Two GitHub limits drive the numbers below, and neither is optional:
 *
 *   - `GET /git/trees/{sha}?recursive=1` answers at most **100,000 entries** and
 *     roughly **7 MB** of JSON. The push reads the remote tree back to
 *     (a) diff away files that are gone locally and (b) verify the executable
 *     bit, so one enormous tree makes the read itself fail.
 *   - `POST /git/trees` refuses a body that is too large with
 *     `422 Tree SHA cannot be created / Consider building the tree incrementally`.
 *     A single request therefore cannot carry an arbitrary number of blobs, no
 *     matter how patient the client is.
 *
 * 250 files and 6 MiB per commit stay far below both: a 4,000-file repository
 * needs 16 requests instead of one request that dies at the limit, and each of
 * those requests is still a full commit on the branch, so a failure halfway
 * leaves a resumable history instead of nothing.
 *
 * Pure module: no imports and no I/O, so `scripts/check.mjs` can insist that the
 * runtime stays dependency-free and `test/chunk.test.mjs` exercises it directly.
 */

export const MAX_FILES_PER_COMMIT = 250

export const MAX_BYTES_PER_COMMIT = 6 * 1024 * 1024

/** `''` for a repository-root file, otherwise everything before the last slash. */
function directoryOf(filePath) {
  const text = String(filePath)
  const slash = text.lastIndexOf('/')
  return slash < 0 ? '' : text.slice(0, slash)
}

/** Byte length of one entry; blobs are uploaded as base64 of exactly these bytes. */
function sizeOf(file) {
  const content = file && file.content
  if (Buffer.isBuffer(content)) return content.length
  if (typeof content === 'string') return Buffer.byteLength(content)
  return Number(file && file.size) || 0
}

function positive(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/**
 * Order-independent of the caller: the same input always produces the same
 * partition, which is what makes "batch 2/3" reproducible in a report.
 *
 * @param {Array<{path: string, content?: Buffer|string, size?: number}>} files
 * @returns {Array<{files: Array<object>, bytes: number}>}
 */
export function chunkFiles(files, options = {}) {
  const maxFilesPerCommit = positive(options.maxFilesPerCommit, MAX_FILES_PER_COMMIT)
  const maxBytesPerCommit = positive(options.maxBytesPerCommit, MAX_BYTES_PER_COMMIT)

  // Directory aggregation first: files that live together are committed
  // together, so one batch is a coherent slice of the repository (one directory,
  // usually one module) instead of an arbitrary cut through the middle of it.
  const byDirectory = new Map()
  for (const file of Array.isArray(files) ? files : []) {
    if (!file || typeof file.path !== 'string' || !file.path) continue
    const directory = directoryOf(file.path)
    if (!byDirectory.has(directory)) byDirectory.set(directory, [])
    byDirectory.get(directory).push(file)
  }

  // Codepoint order rather than localeCompare(): the partition has to be
  // identical in every process and on every machine, and a locale-dependent
  // collation is not. Files inside one directory keep their input order.
  const directories = [...byDirectory.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))

  const chunks = []
  let current = { files: [], bytes: 0 }
  for (const directory of directories) {
    for (const file of byDirectory.get(directory)) {
      const size = sizeOf(file)
      const over = current.files.length >= maxFilesPerCommit || current.bytes + size > maxBytesPerCommit
      // `current.files.length` is the crucial guard: a single file larger than a
      // whole batch cannot be split, so it gets a batch of its own instead of an
      // endless flush. collect.mjs routes files above `maxRepoFileBytes` (20 MiB by
// default) into release assets, so
      // this only happens when a caller passes a smaller byte budget on purpose.
      if (current.files.length && over) {
        chunks.push(current)
        current = { files: [], bytes: 0 }
      }
      current.files.push(file)
      current.bytes += size
    }
  }
  if (current.files.length) chunks.push(current)
  return chunks
}

/** How many files and bytes the partition holds, for the job detail line. */
export function chunkSummary(chunks) {
  const list = Array.isArray(chunks) ? chunks : []
  return {
    batches: list.length,
    files: list.reduce((total, chunk) => total + chunk.files.length, 0),
    bytes: list.reduce((total, chunk) => total + chunk.bytes, 0),
    sizes: list.map((chunk) => chunk.files.length),
  }
}
