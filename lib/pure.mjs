/**
 * Pure helpers shared by the host half and the tests.
 *
 * Nothing here touches cordis, credentials or the network, so `node --test` can
 * exercise it directly: the audit flagged that every rule lived inside one
 * 4700-line file where no test could reach it.
 */
import zlib from 'node:zlib'

// Files that must never be published by default, matched by name so the check
// does not depend on the file's content format.
export const DENY_FILE_PATTERNS = [
  /^\.env(\..+)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.aws$/i,
  /\.(pem|key|p12|pfx|jks|keystore|ppk)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^credentials(\.json)?$/i,
  /^\.?secrets?(\..+)?$/i,
]

export function isDeniedFile(filePath) {
  const name = String(filePath).split('/').pop()
  return DENY_FILE_PATTERNS.some((pattern) => pattern.test(name) || pattern.test(filePath))
}

/**
 * Files this plugin writes straight to the repository (the npm workflow, the
 * market index) are never in the local directory, so a delete-sync pass must
 * leave them alone — and a user's own workflows are not ours to remove either.
 */
export function isProtectedRemotePath(filePath) {
  const text = String(filePath)
  return text.startsWith('.github/workflows/') || text === '.github/dependabot.yml'
}

/**
 * `{ owner, repo }` for a repository-scoped API path, otherwise `{}` (D-07).
 * Absolute URLs (release-asset uploads go to uploads.github.com) are reduced to
 * their pathname first, so the same rule covers both shapes.
 */
export function repoScope(pathname) {
  const text = String(pathname || '')
  let path = text
  if (/^https?:\/\//i.test(text)) {
    try {
      path = new URL(text).pathname
    } catch {
      path = ''
    }
  }
  const match = /^\/repos\/([^/]+)\/([^/]+)(?:\/|$)/.exec(path)
  if (!match) return {}
  const decode = (value) => {
    try {
      return decodeURIComponent(value)
    } catch {
      return value
    }
  }
  return { owner: decode(match[1]), repo: decode(match[2]) }
}

/** Which capability a write to this path needs; coarse but conservative. */
export function capabilityFor(pathname, method) {
  if (method === 'GET' || method === 'HEAD') return ''
  if (/\/actions\/workflows\/[^/]+\/dispatches|\/actions\/runs\/[^/]+\/rerun/.test(pathname)) return 'workflowsWrite'
  if (/\/actions\//.test(pathname)) return 'actionsWrite'
  if (/\/issues(\/|$)/.test(pathname)) return 'issueWrite'
  if (/\/pulls(\/|$)/.test(pathname)) return 'pullWrite'
  if (/\/topics/.test(pathname)) return 'adminWrite'
  return 'repoWrite'
}

/**
 * Certificate failures an accelerator's local man-in-the-middle produces, and
 * the connection failures it produces when its listener is not running. Both
 * have to count: the second kind is the more common symptom, and matching only
 * certificates would bring the original outage back for those users.
 */
const CERT_FAILURES = /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_CERT_ALTNAME_INVALID|DEPTH_ZERO_SELF_SIGNED_CERT/
const CONN_FAILURES = /ECONNREFUSED|ECONNRESET|EPIPE/

/**
 * Should this process stop honouring the system resolver for this domain?
 *
 * Only when the hosts file really maps the host to the loopback (or to the
 * wildcard address) AND the failure is one such a local man-in-the-middle
 * causes. A connection failure without a hosts entry is an ordinary network
 * problem and must not silently reroute DNS.
 */
export function shouldBypass({ hostsHit, errorCodes } = {}) {
  const hit = String(hostsHit || '').trim().toLowerCase()
  const hijacked = hit === '127.0.0.1' || hit === '::1' || hit === '0.0.0.0'
  if (!hijacked) return false
  const codes = Array.isArray(errorCodes) ? errorCodes.join(' ') : String(errorCodes || '')
  return CERT_FAILURES.test(codes) || CONN_FAILURES.test(codes)
}

/** Same judgement as shouldBypass(), phrased for the status page; '' when false. */
export function bypassReason({ hostsHit, errorCodes } = {}) {
  if (!shouldBypass({ hostsHit, errorCodes })) return ''
  const codes = Array.isArray(errorCodes) ? errorCodes.join(' ') : String(errorCodes || '')
  return CERT_FAILURES.test(codes) ? 'hosts→回环 + 证书不受信' : 'hosts→回环 + 本地连接被拒'
}

/**
 * The TLS code behind an error *message*.
 *
 * Plain Node puts the code on `cause.code`; the host's fetch reports a certificate
 * failure as text only — `unable to verify the first certificate; if the root CA is
 * installed locally…` — with no code anywhere. Both shapes reach
 * `describeFetchFailure()`, and the text-only shape is why the hosts bypass never
 * fired on 2026-12-10: every matcher looks for the CODE (`0002` §8.9).
 */
export function codeFromMessage(message) {
  const text = String(message || '')
  if (/unable to verify the first certificate/i.test(text)) return 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
  if (/self[- ]signed certificate/i.test(text)) return 'SELF_SIGNED_CERT_IN_CHAIN'
  if (/unable to get local issuer certificate/i.test(text)) return 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'
  if (/certificate has expired|CERT_HAS_EXPIRED/i.test(text)) return 'CERT_HAS_EXPIRED'
  return ''
}

export function marketIndexDocument({
  pkg,
  owner,
  repo,
  commit,
  entryTitle,
  entryDescription,
  iconPath,
  previous,
  entries,
  now = Date.now(),
}) {
  const repositoryUrl = `https://github.com/${owner}/${repo}`
  const relativeIcon = iconPath ? `../${String(iconPath).replace(/^\.\//, '')}` : '../icon.svg'
  const engines =
    pkg.engines && typeof pkg.engines.dsh === 'string' && pkg.engines.dsh.trim() && !pkg.engines.dsh.startsWith('workspace:')
      ? { dsh: pkg.engines.dsh.trim() }
      : {}
  // Keep the timestamp stable for a version that is already indexed, so a
  // re-generated index does not look like a new release.
  const previousVersion =
    previous && Array.isArray(previous.plugins) ? previous.plugins.find((item) => item && item.name === pkg.name) : undefined
  const previousTimestamp =
    previousVersion && Array.isArray(previousVersion.versions)
      ? (previousVersion.versions.find((item) => item && item.version === pkg.version) || {}).publishTimestamp
      : undefined
  const plugin = {
    name: pkg.name,
    title: entryTitle || pkg.name,
    description: entryDescription || pkg.description || pkg.name,
    icon: relativeIcon,
    author: owner,
    repository: { url: repositoryUrl },
    metadata: {
      keywords: Array.isArray(pkg.keywords) ? pkg.keywords.filter((item) => typeof item === 'string').slice(0, 20) : [],
    },
    versions: [
      {
        version: pkg.version,
        publishTimestamp: Number.isInteger(previousTimestamp) ? previousTimestamp : Math.floor(now / 1000),
        source: { type: 'git', url: repositoryUrl, commit },
        engines,
      },
    ],
  }
  if (pkg.homepage && /^https?:\/\//.test(pkg.homepage)) plugin.homepage = pkg.homepage
  // Optional extra entries let one repository index several installable plugins.
  const extra = Array.isArray(entries)
    ? entries
        .filter((item) => item && typeof item.name === 'string' && item.name)
        .map((item) => ({
          name: item.name,
          title: item.title || item.name,
          description: item.description || item.name,
          icon: item.icon ? `../${String(item.icon).replace(/^\.\//, '')}` : relativeIcon,
          author: owner,
          repository: { url: repositoryUrl },
          metadata: { keywords: [] },
          versions: [
            {
              version: item.version || pkg.version,
              publishTimestamp: Number.isInteger(item.publishTimestamp) ? item.publishTimestamp : Math.floor(now / 1000),
              source: {
                type: 'git',
                url: repositoryUrl,
                commit: item.commit || commit,
                ...(item.path ? { path: item.path } : {}),
              },
              engines,
            },
          ],
        }))
    : []
  return {
    format: 1,
    title: `${owner} DSH plugin index`,
    description: 'Self-hosted DSH plugin index generated by the GitHub console.',
    metadata: {},
    plugins: [plugin, ...extra],
  }
}

/**
 * Minimal deflate-only ZIP reader for GitHub's log archives. Sizes come from the
 * central directory because the entries use data descriptors.
 */
export function unzipEntries(buffer) {
  const entries = []
  let eocd = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 70000); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  const read = (offset) => {
    const method = buffer.readUInt16LE(offset + 10)
    const compressed = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    const localOffset = buffer.readUInt32LE(offset + 42)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const data = buffer.subarray(dataStart, dataStart + compressed)
    let text = ''
    try {
      text = method === 0 ? data.toString('utf8') : zlib.inflateRawSync(data).toString('utf8')
    } catch {
      text = ''
    }
    entries.push({ name, text })
  }
  if (eocd >= 0) {
    const count = buffer.readUInt16LE(eocd + 10)
    let offset = buffer.readUInt32LE(eocd + 16)
    for (let index = 0; index < count; index++) {
      if (buffer.readUInt32LE(offset) !== 0x02014b50) break
      const nameLength = buffer.readUInt16LE(offset + 28)
      const extraLength = buffer.readUInt16LE(offset + 30)
      const commentLength = buffer.readUInt16LE(offset + 32)
      read(offset)
      offset += 46 + nameLength + extraLength + commentLength
    }
    if (entries.length) return entries
  }
  // Fallback: walk local headers (works when sizes are present).
  let offset = 0
  while (offset + 30 <= buffer.length) {
    if (buffer.readUInt32LE(offset) !== 0x04034b50) break
    const method = buffer.readUInt16LE(offset + 8)
    const compressed = buffer.readUInt32LE(offset + 18)
    const nameLength = buffer.readUInt16LE(offset + 26)
    const extraLength = buffer.readUInt16LE(offset + 28)
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString('utf8')
    const dataStart = offset + 30 + nameLength + extraLength
    const data = buffer.subarray(dataStart, dataStart + compressed)
    let text = ''
    try {
      text = method === 0 ? data.toString('utf8') : zlib.inflateRawSync(data).toString('utf8')
    } catch {
      text = ''
    }
    entries.push({ name, text })
    offset = dataStart + compressed
  }
  return entries
}

/* ---------------- F-08: the one merge verdict ---------------- */

/** A finished check run with one of these conclusions is a failure. */
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'])
/** The legacy commit-status API spells failure two ways. */
const FAILED_STATUSES = new Set(['failure', 'error'])

const nameOf = (item, fallback) => String((item && (item.name || item.context)) || fallback || '')

/**
 * The single judgement a merger needs, out of the three answers it used to be
 * scattered across: the pull (`mergeable` / `mergeable_state` / `draft`), its
 * check runs and its legacy commit statuses.
 *
 * **Three states, not a JSON dump.** `checks.state` is `failure` when any check
 * finished unsuccessfully, `pending` when anything has not finished — including
 * the case of no checks at all, because an empty list is not evidence of success
 * — and `success` only when every check finished and none failed. `summary` is
 * one sentence, which is what the agent is supposed to read; the named checks
 * ride alongside so a message can say *which* one broke.
 *
 * Pure on purpose: no request, no host, so the three inputs are unit-testable and
 * the tool body stays a fetch. `blockers` is ordered the way a human triages —
 * conflict first (nobody can merge), then draft, then checks.
 *
 * @param {{pull?: object, checkRuns?: object, status?: object}} input the three
 *   raw answers (`GET /pulls/{n}`, `/commits/{sha}/check-runs`, `/commits/{sha}/status`)
 * @returns {object} `{checks, blockers, canMerge, advice, ...}`
 */
export function mergeVerdict(input = {}) {
  const pull = (input && input.pull) || {}
  const runs = input && input.checkRuns && Array.isArray(input.checkRuns.check_runs) ? input.checkRuns.check_runs : []
  const statuses = input && input.status && Array.isArray(input.status.statuses) ? input.status.statuses : []
  const failed = [
    ...runs.filter((run) => run.status === 'completed' && FAILED_CONCLUSIONS.has(String(run.conclusion))).map((run) => nameOf(run, run.id)),
    ...statuses.filter((item) => FAILED_STATUSES.has(String(item.state))).map((item) => nameOf(item, 'commit status')),
  ]
  const pending = [
    ...runs.filter((run) => run.status !== 'completed').map((run) => nameOf(run, run.id)),
    ...statuses.filter((item) => String(item.state) === 'pending').map((item) => nameOf(item, 'commit status')),
  ]
  const total = runs.length + statuses.length
  const state = failed.length ? 'failure' : pending.length || !total ? 'pending' : 'success'
  const list = (names) => names.slice(0, 5).join('、')
  const summary =
    state === 'failure'
      ? `${failed.length}/${total} 项检查失败（${list(failed)}）`
      : state === 'success'
        ? `${total} 项检查全部通过`
        : total
          ? `${pending.length}/${total} 项检查还没完成（${list(pending)}）`
          : '没有任何检查项，无法确认这次改动曾经通过'
  const mergeable = pull.mergeable === undefined ? null : pull.mergeable
  const mergeableState = String(pull.mergeable_state || '')
  const draft = Boolean(pull.draft)
  const blockers = []
  if (mergeable === false || mergeableState === 'dirty') {
    blockers.push(`与 base 冲突（mergeable_state=${mergeableState || 'dirty'}），GitHub 不能自动合并`)
  } else if (mergeable === null || mergeableState === 'unknown') {
    blockers.push('GitHub 还没算完可合并性（mergeable=null），几秒后再 gate 一次')
  }
  if (draft) blockers.push('仍是草稿：先 draft: false 再合并')
  if (state !== 'success') blockers.push(summary)
  const advice = blockers.length
    ? mergeable === false || mergeableState === 'dirty'
      ? `把 base 合进 head 再重算：gh_pulls action=update-branch number=${pull.number || ''}`
      : draft
        ? `gh_pulls action=draft draft=false number=${pull.number || ''}`
        : state === 'failure'
          ? '修复失败的检查（或说明为何跳过）后再 gate'
          : '等检查跑完再 gate 一次'
    : '可以合并：gh_pulls action=merge'
  return {
    number: pull.number,
    title: pull.title || '',
    state: pull.state || '',
    head: pull.head ? pull.head.ref : '',
    base: pull.base ? pull.base.ref : '',
    headSha: pull.head ? pull.head.sha : '',
    draft,
    mergeable,
    mergeableState,
    checks: { state, total, passed: total - failed.length - pending.length, failed, pending, summary },
    blockers,
    canMerge: blockers.length === 0,
    advice,
  }
}
