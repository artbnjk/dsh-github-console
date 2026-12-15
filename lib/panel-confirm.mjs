/**
 * F1-3 (0010 §3/§4): server-side confirmation-name check for destructive panel
 * write routes. Split out of lib/panel-routes.mjs in F2 so the nonce wiring fits
 * without raising the route table's 640-line ceiling.
 */
import { confirmNameFor } from './destructive.mjs'
import { sendJson } from './http.mjs'

export function panelConfirmRejected(response, tool, action, args) {
  const call = { ...args, ...(action ? { action } : {}) }
  const phrase = confirmNameFor(tool, call)
  if (!phrase) return false
  if (args.confirm !== true) {
    sendJson(response, 400, { error: `此操作需要 confirm: true 与 confirmName: "${phrase}"`, code: 'INVALID' })
    return true
  }
  const supplied = typeof args.confirmName === 'string' ? args.confirmName.trim() : ''
  if (supplied !== phrase) {
    sendJson(response, 400, {
      error: `confirmName 必须是 "${phrase}"`,
      code: supplied ? 'CONFIRM_NAME_MISMATCH' : 'CONFIRM_NAME_REQUIRED',
    })
    return true
  }
  return false
}
