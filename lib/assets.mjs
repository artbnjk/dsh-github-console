/**
 * Release assets: the tarball writer and the two GitHub upload paths.
 *
 * Split out of lib/publish.mjs when the batch loop pushed that module past its
 * line budget. Nothing here is batch-aware — it takes bytes and a tag, and it
 * talks to GitHub through `gh.call()`, which is the single write gate (read-only,
 * capability, audit). The asset *set* is decided by lib/collect.mjs, and the
 * per-file result list below exists so a publish can never claim success while an
 * upload quietly failed.
 */
import zlib from 'node:zlib'
import { errorMessage } from './http.mjs'

/**
 * Minimal ustar writer plus gzip, so a release asset can be produced without
 * depending on a system tar or an npm install.
 */
export function buildTarball(files, prefix = 'package') {
  const blocks = []
  const header = (name, size, mtime) => {
    const buffer = Buffer.alloc(512)
    const write = (value, offset, length) => buffer.write(value.slice(0, length), offset, length, 'utf8')
    write(name, 0, 100)
    write(`${(0o644).toString(8)}\0`, 100, 8)
    write(`${(0).toString(8)}\0`, 108, 8)
    write(`${(0).toString(8)}\0`, 116, 8)
    write(`${size.toString(8)}\0`, 124, 12)
    write(`${Math.floor(mtime / 1000).toString(8)}\0`, 136, 12)
    write('        ', 148, 8)
    write('0', 156, 1)
    write('ustar\0', 257, 6)
    write('00', 263, 2)
    let sum = 0
    for (const byte of buffer) sum += byte
    write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8)
    return buffer
  }
  const now = Date.now()
  for (const file of files) {
    // ustar splits long paths into prefix/name at a slash before byte 100.
    let name = `${prefix}/${file.path}`
    let tail = name
    if (Buffer.byteLength(name) > 100) {
      const slash = name.lastIndexOf('/', 155)
      if (slash > 0 && Buffer.byteLength(name.slice(slash + 1)) <= 100) {
        tail = name.slice(slash + 1)
        const dir = name.slice(0, slash)
        const buffer = Buffer.alloc(512)
        buffer.write(tail, 0, 100, 'utf8')
        buffer.write(`${(0o644).toString(8)}\0`, 100, 8)
        buffer.write('0000000\0', 108, 8)
        buffer.write('0000000\0', 116, 8)
        buffer.write(`${file.content.length.toString(8)}\0`, 124, 12)
        buffer.write(`${Math.floor(now / 1000).toString(8)}\0`, 136, 12)
        buffer.write('        ', 148, 8)
        buffer.write('0', 156, 1)
        buffer.write('ustar\0', 257, 6)
        buffer.write('00', 263, 2)
        buffer.write(dir, 345, Math.min(155, Buffer.byteLength(dir)))
        let sum = 0
        for (const byte of buffer) sum += byte
        buffer.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8)
        blocks.push(buffer)
        blocks.push(file.content)
        const pad = (512 - (file.content.length % 512)) % 512
        if (pad) blocks.push(Buffer.alloc(pad))
        continue
      }
    }
    blocks.push(header(name, file.content.length, now))
    blocks.push(file.content)
    const pad = (512 - (file.content.length % 512)) % 512
    if (pad) blocks.push(Buffer.alloc(pad))
  }
  blocks.push(Buffer.alloc(1024))
  return zlib.gzipSync(Buffer.concat(blocks), { level: 9 })
}

export async function attachReleaseAsset(gh, owner, repo, version, fileName, buffer) {
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  const tag = `v${version}`
  let release = await gh.call(`${repoPath}/releases/tags/${encodeURIComponent(tag)}`).catch(() => null)
  if (!release) return { uploaded: false, reason: `Release ${tag} 还不存在：先发布一次` }
  const upload = async (name) => {
    const assets = Array.isArray(release.assets) ? release.assets : []
    const existing = assets.find((asset) => asset.name === name)
    if (existing) {
      await gh.call(`${repoPath}/releases/assets/${existing.id}`, { method: 'DELETE' }).catch(() => {})
    }
    return gh.call(
      `https://uploads.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`,
      {
        method: 'POST',
        rawBody: true,
        headers: { 'Content-Type': 'application/gzip', Accept: 'application/vnd.github+json' },
        body: buffer,
      },
    )
  }
  const uploaded = await upload(fileName)
  // A version-free duplicate keeps releases/latest/download/<name> alive: the
  // storefront list warns that a versioned name rots on the next release.
  let versionFree = null
  const versionFreeName = fileName.replace(new RegExp(`-${version.replace(/\./g, '\\.')}(?=\\.tgz$)`), '')
  if (versionFreeName !== fileName) {
    versionFree = await upload(versionFreeName).catch(() => null)
  }
  return {
    uploaded: true,
    id: uploaded.id,
    name: uploaded.name,
    size: uploaded.size,
    url: uploaded.browser_download_url,
    tag,
    versionFreeName: versionFree ? versionFree.name : '',
    versionFreeUrl: versionFree ? versionFree.browser_download_url : '',
  }
}

/**
 * Release assets live in one namespace per release, so two files called
 * `icon.png` in different directories cannot both keep their name. The base name
 * stays the default (that is what a browser download link looks like); a
 * collision spells the path with `__`.
 */
export function assetUploadNames(assets) {
  const list = Array.isArray(assets) ? assets : []
  const counts = new Map()
  for (const asset of list) {
    const base = String(asset.path).split('/').pop()
    counts.set(base, (counts.get(base) || 0) + 1)
  }
  return list.map((asset) => {
    const base = String(asset.path).split('/').pop()
    return { name: counts.get(base) > 1 ? String(asset.path).replace(/\//g, '__') : base, asset }
  })
}

/**
 * Upload the files collect.mjs classified into `assets` (D-06): a file larger than
 * `maxRepoFileBytes` (20 MiB by default, judged by size only — never by extension,
 * so documentation images stay in the tree) becomes a Release asset instead of a
 * tree entry. One result per
 * file with its name and size, so the job can list what a user may download —
 * staying silent here would be the very invisible drop this batch removes.
 */
export async function uploadReleaseAssets(gh, owner, repo, version, assets) {
  const uploaded = []
  for (const { name, asset } of assetUploadNames(assets)) {
    const bytes = asset.content
    let result = null
    try {
      result = await attachReleaseAsset(gh, owner, repo, version, name, bytes)
    } catch (error) {
      result = { uploaded: false, reason: errorMessage(error) }
    }
    uploaded.push({
      path: asset.path,
      name: result && result.name ? result.name : name,
      size: Number.isFinite(asset.size) ? asset.size : bytes.length,
      uploaded: Boolean(result && result.uploaded),
      reason: (result && result.reason) || '',
      url: (result && result.url) || '',
    })
  }
  return uploaded
}
