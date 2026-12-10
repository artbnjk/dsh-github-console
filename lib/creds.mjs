/**
 * The credential keys, and the one guard that protects the credentials document.
 *
 * They live in a module of their own because several modules need them and a key
 * outside "<scope>/<id>" poisons the whole credentials document, so the guard has
 * to run once at import time instead of at each call site. lib/context.mjs
 * re-exports every key, so no consumer has to know which file owns them.
 */
export const APP_CRED = 'github-console/app'

export const INSTALL_CRED = 'github-console/install'

export const BRIDGE_CRED = 'github-console/bridge'

export const INDEX_CRED = 'github-console/index'

// Connection choices: GitHub App installation (default), a user PAT, or a token
// taken from an environment variable. The active one is remembered separately so
// switching does not throw away another connection's credentials.
export const PAT_CRED = 'github-console/pat'

export const AUTH_CRED = 'github-console/active'

// App user authorization (user-to-server): short-lived token plus a refresh token.
// 0.10.2 and earlier wrote BOTH authorization kinds here and told them apart with
// a `via` field; the two slots below replace it. The old key is never deleted —
// it is the only way to read a profile written before the split (0005 §2).
export const OAUTH_CRED = 'github-console/oauth'

// The two slots. Expiry, refresh token and the clear semantics differ per kind,
// so sharing one key meant clearing the callback authorization took the device
// one with it (0005 §7).
export const OAUTH_DEVICE_CRED = 'github-console/oauth-device'

export const OAUTH_CALLBACK_CRED = 'github-console/oauth-callback'

// The repository a tool call defaults to when the caller omits owner/name
// (docs/decisions/0007). A slot of its own, not a field on AUTH_CRED: that
// record's payload is `{ kind }` and its value domain is fixed by 0005 §1.2, so
// putting owner/name in it would pollute the connection kind.
export const WORKSPACE_CRED = 'github-console/workspace'

// A credential key outside "<scope>/<id>" poisons the whole credentials document
// and aborts the next startup, so refuse to run with a malformed key.
for (const key of [
  APP_CRED,
  INSTALL_CRED,
  BRIDGE_CRED,
  INDEX_CRED,
  PAT_CRED,
  AUTH_CRED,
  OAUTH_CRED,
  OAUTH_DEVICE_CRED,
  OAUTH_CALLBACK_CRED,
  WORKSPACE_CRED,
]) {
  if (!/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(key)) {
    throw new Error(`Invalid credential key "${key}": expected "<scope>/<id>"`)
  }
}
