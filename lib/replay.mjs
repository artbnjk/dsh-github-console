/**
 * F-13: an audit row you can actually re-run.
 *
 * The trail under `storages/dsh-github-console/audit.ndjson` records `METHOD path`
 * per write. That is enough to *know* what happened and not enough to reproduce
 * it, which is the difference between a log and evidence. This module turns one
 * row into the command a person would type.
 *
 * Two deliberate limits, both printed rather than hidden:
 *
 * 1. **No token.** The command carries `$GITHUB_TOKEN`, never the value — the
 *    plugin has never had the right to put a credential in a file, and a copied
 *    command must not be the way one gets there.
 * 2. **No body.** `writeAudit()` never records a request body, because bodies
 *    carry secrets (`encrypted_value`) and comment text. So a write's command
 *    reads its body from `@body.json`, and `bodyRequired` tells the panel to say
 *    so instead of implying the line is complete.
 *
 * No imports: pure string shaping, testable with no host.
 */

/** Endpoints that are absolute already (uploads.github.com, /graphql). */
function absolute(pathname) {
  return /^https?:\/\//i.test(String(pathname || ''))
}

/**
 * The command for one audit row. `pathname` is what the row's `action` holds
 * after the method (`POST /repos/o/n/issues`), and may be an absolute URL.
 */
export function curlFor({ method = 'GET', pathname = '', baseUrl = 'https://api.github.com' } = {}) {
  const verb = String(method || 'GET').toUpperCase()
  const url = absolute(pathname) ? String(pathname) : `${baseUrl}${pathname}`
  const head = [
    `curl -X ${verb}`,
    `'${url}'`,
    `-H 'Authorization: Bearer $GITHUB_TOKEN'`,
    `-H 'Accept: application/vnd.github+json'`,
    `-H 'X-GitHub-Api-Version: 2022-11-28'`,
  ]
  const writes = verb !== 'GET' && verb !== 'HEAD'
  return {
    url,
    verb,
    // Reads are complete as printed; a write needs its body supplied by hand.
    bodyRequired: writes,
    command: writes ? [...head, `-H 'Content-Type: application/json'`, '-d @body.json'].join(' ') : head.join(' '),
  }
}

/**
 * Split an audit row's `action` (already `METHOD path`) into the command, so the
 * panel and `gh_audit` share one parser instead of two regexes that drift.
 */
export function replayOf(row, baseUrl = 'https://api.github.com') {
  if (!row || !row.action) return null
  const match = /^([A-Z]+)\s+(.+)$/.exec(String(row.action))
  if (!match) return null
  const replay = curlFor({ method: match[1], pathname: match[2], baseUrl })
  return {
    ...replay,
    requestId: row.requestId || '',
    ms: typeof row.ms === 'number' ? row.ms : null,
  }
}

/** Whole rows, each carrying its own `replay` (null when it cannot be parsed). */
export function withReplay(rows, baseUrl = 'https://api.github.com') {
  return (Array.isArray(rows) ? rows : []).map((row) => ({ ...row, replay: replayOf(row, baseUrl) }))
}
