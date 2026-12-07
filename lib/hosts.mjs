/**
 * The system hosts file, read the way the resolver reads it.
 *
 * `makeBypassLookup()` in index.js deliberately ignores the hosts file (that is
 * the whole point of the public-DNS route), so it cannot be used to decide
 * whether a domain is being hijacked. These two functions answer exactly that
 * question: `parseHosts()` stays pure so it can be unit tested with pasted
 * text, and `readHostsFile()` only does the IO.
 */
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * The address this host is mapped to in a hosts file, or '' when it is absent.
 *
 * Handles what real hosts files contain: `#` comments (whole-line and trailing),
 * several aliases on one line, IPv6 (including `::1` and a `%zone` suffix),
 * CRLF line endings, tabs as separators, a trailing dot on a name, and mixed
 * case. IPv4-mapped IPv6 answers are normalised to plain IPv4 so callers only
 * have to compare against `127.0.0.1` / `0.0.0.0` / `::1`.
 */
export function parseHosts(text, host) {
  const wanted = String(host || '').trim().toLowerCase().replace(/\.$/, '')
  if (!wanted) return ''
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    const address = parts[0].trim()
    const names = parts.slice(1).map((name) => name.trim().toLowerCase().replace(/\.$/, ''))
    if (!address || !names.includes(wanted)) continue
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
    return mapped ? mapped[1] : address
  }
  return ''
}

/** Path of the hosts file this platform resolves through. */
export function hostsFilePath(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const root = (env && (env.WINDIR || env.SystemRoot)) || 'C:\\Windows'
    return path.join(root, 'System32', 'drivers', 'etc', 'hosts')
  }
  return '/etc/hosts'
}

/**
 * The hosts file as text, or '' when it cannot be read (a locked file, a
 * sandbox, a platform without one): a missing hosts file must never turn into a
 * failed request, it only means "no hijack proof".
 */
export async function readHostsFile(env = process.env, platform = process.platform) {
  try {
    return await fs.readFile(hostsFilePath(env, platform), 'utf8')
  } catch {
    return ''
  }
}
