/**
 * F1-2 (0010 §3): the confirmation-name check shared by every tool registration.
 * Split out of lib/tools-register.mjs to keep that seam under its 90-line
 * ceiling. Runs before the tool body, before any network request and before any
 * audit row; a missing or mismatched name throws a coded error.
 */
import { confirmRequirementFor } from './destructive.mjs'

export const codedError = (code, message) => {
  const error = new Error(message)
  error.code = code
  return error
}

export function assertDestructiveConfirmation(name, call) {
  const requirement = confirmRequirementFor(name, call)
  if (!requirement || requirement.level !== 'A') return
  const requiredPhrase = requirement.phrase
  const label = `${name}${requirement.action ? `#${requirement.action}` : ''}`
  if (call.confirm !== true) {
    throw codedError('CONFIRM_REQUIRED', `${label} 必须显式确认：传 confirm: true 与 confirmName: "${requiredPhrase}"`)
  }
  const supplied = typeof call.confirmName === 'string' ? call.confirmName.trim() : ''
  if (!supplied) {
    throw codedError('CONFIRM_NAME_REQUIRED', `${label} 缺少 confirmName：请传入确认名 "${requiredPhrase}"`)
  }
  if (supplied !== requiredPhrase) {
    throw codedError('CONFIRM_NAME_MISMATCH', `${label} 的 confirmName 不匹配：期望 "${requiredPhrase}"`)
  }
}
