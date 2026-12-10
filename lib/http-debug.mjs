/**
 * Error shapes and network diagnostics, split out of lib/http.mjs (D-03) when
 * that file sat at exactly 640/640 and a network change had no line to land in.
 *
 * What moved is the part that *reads an error and names it*: the error class, the
 * message helper, the failure → code / hint mapping, the DNS diagnosis, the
 * pre-send certificate table and the bypass decision that uses it. The transport
 * stayed in lib/http.mjs — createTransport(), the proxy probe, the hosts-file
 * bypass, the CA file, the timeouts, the write throttle, the route order and the
 * retry policy are untouched, and the transport's request method is still called
 * from lib/http.mjs and nowhere else. Nothing here decides whether a request may
 * leave: every caller still reaches GitHub through gh.call().
 *
 * rawRequest() deliberately stayed in lib/http.mjs next to the transport, and not
 * because it is a decision — it closes over nothing and would have moved cleanly.
 * scripts/acceptance.mjs A05 reads the route order by slicing the concatenated
 * host source from routesFor() to that function's declaration; scripts/host-source.mjs
 * concatenates lib/*.mjs in name order, so this module sorts *before* http.mjs and
 * a copy of that declaration here would truncate the slice to nothing and turn A05
 * red for a reason no reader of either file could see.
 */

import { promises as dnsPromises } from 'node:dns'
import { bypassReason, codeFromMessage, shouldBypass } from './pure.mjs'

export class GhError extends Error {
  constructor(status, code, message, detail) {
    super(message)
    this.name = 'GhError'
    this.status = status
    this.code = code
    this.detail = detail
  }
}

export function errorMessage(error) {
  if (error instanceof GhError) return error.message
  return error instanceof Error ? error.message : String(error)
}

/**
 * A bare "fetch failed" hides everything worth knowing, so surface the cause
 * code and, for the common local-proxy/hosts cases, what to do about it.
 */
export function describeFetchFailure(error) {
  // The host may put the TLS failure on the error itself, with no `cause` (0002 §8.9).
  const own = error && (error.code || codeFromMessage(error.message))
  const codes = own ? [String(own)] : []
  let cause = error && error.cause
  let depth = 0
  while (cause && depth < 5) {
    // The host may report a TLS failure as text only: map it back (codeFromMessage).
    if (cause.code) codes.push(String(cause.code))
    else if (cause.message) codes.push(codeFromMessage(cause.message) || String(cause.message))
    cause = cause.cause
    depth += 1
  }
  const text = codes.join(' / ')
  const hint =
    text.includes('UNABLE_TO_VERIFY_LEAF_SIGNATURE') ||
    text.includes('SELF_SIGNED_CERT_IN_CHAIN') ||
    text.includes('DEPTH_ZERO_SELF_SIGNED_CERT')
      ? 'GitHub 域名的证书不被 Node 信任：通常是 GitHub 加速工具写入 hosts 后，由本地中间人证书应答。关掉加速工具并清理 hosts 中的 GitHub 条目，或改用系统代理。'
      : text.includes('ENOTFOUND') || text.includes('EAI_AGAIN')
        ? '域名解析失败：检查 DNS / hosts / 代理是否在运行。'
        : text.includes('ECONNREFUSED')
          ? '连接被拒绝：本机 hosts 可能把域名指向了 127.0.0.1，而该端口的代理没有运行。'
          : text.includes('ETIMEDOUT') || text.includes('UND_ERR_CONNECT_TIMEOUT')
            ? '连接超时：网络或代理不通。'
            : ''
  return { message: `网络请求失败（${text || 'unknown'}）`, codes, hint }
}

/**
 * DNS is resolved by the same process that makes the request, so a hosts entry
 * that points GitHub at localhost is visible here without any network call.
 */
export async function describeDns(host) {
  try {
    const addresses = await dnsPromises.lookup(host, { all: true })
    const list = addresses.map((item) => `${item.address}/${item.family}`)
    const local = addresses.some(
      (item) =>
        item.address === '127.0.0.1' ||
        item.address === '::1' ||
        item.address.startsWith('127.') ||
        item.address === '0.0.0.0',
    )
    return {
      host,
      addresses: list,
      localRedirect: local,
      hint: local
        ? `${host} 被解析到本机地址（${list.join(', ')}）：通常是 GitHub 加速工具写入的 hosts 重定向，或本地代理未运行。浏览器可能仍能打开 GitHub，但本插件的网络请求会失败。`
        : '',
    }
  } catch (error) {
    return { host, addresses: [], localRedirect: false, hint: `解析 ${host} 失败：${errorMessage(error)}` }
  }
}

/**
 * Failures that provably happen before any request byte reaches the server: the
 * TLS handshake is rejected, or the connection is refused outright. Only these
 * may be replayed for a non-idempotent request after a hosts hijack; ECONNRESET,
 * EPIPE and timeouts can strike after delivery and are excluded on purpose.
 */
export const PRE_SEND_FAILURES =
  /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME_INVALID|ECONNREFUSED/

/**
 * Whether this failure may be replayed over the public-DNS route (`0002` §8.9):
 * hosts hijack + certificate/connection failure, no bypass already in force, and
 * only for a request that provably never reached GitHub.
 *
 * @returns {string} the reason to remember on success, or '' to skip the retry
 */
export function bypassDecision({ hostsHit, errorCodes, idempotent, cfgBypass, bypassed } = {}) {
  if (cfgBypass || bypassed || !shouldBypass({ hostsHit, errorCodes })) return ''
  const codes = (Array.isArray(errorCodes) ? errorCodes : [errorCodes]).join(' ')
  if (!idempotent && !PRE_SEND_FAILURES.test(codes)) return ''
  return bypassReason({ hostsHit, errorCodes })
}

/** The hostname a URL points at; '' when the URL itself is unusable. */
export function describeHost(url) {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}
