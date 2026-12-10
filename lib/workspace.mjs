/**
 * This is the *repository* context (which `owner/name` a call defaults to), not the
 * local-directory one in `lib/discover.mjs` (`createWorkspacePaths`). Two different
 * things share the word "workspace"; they must never be merged.
 *
 * The binding is cross-session state — switching conversation must not lose the
 * current repository — so the authority is the credential slot, not this closure;
 * the closure only holds a read cache, the shape lib/proposals.mjs uses.
 *
 * `ctx` arrives as a parameter (D-03 S0: no module-level `let`, so no module
 * boundary can reach a second, hidden owner). Only `./creds.mjs` is imported: it
 * owns the key names, and pulling in `./discover.mjs` would add a
 * `workspace → discover → publish` edge for nothing.
 */
import { WORKSPACE_CRED } from './creds.mjs'
import { checkWorkspace } from './git-status.mjs'

const EMPTY = { owner: '', name: '', source: '', boundAt: '', gitRoot: '' }

export function createWorkspace({ ctx, cfg }) {
  // `cfg` arrives with F-02b's dirty check; F-02a has no configuration to read, and
  // inventing a use would be a second owner for a value lib/context.mjs normalizes.
  void cfg
  let cached = EMPTY
  let loaded = false

  function credentials() {
    try {
      return ctx && typeof ctx.get === 'function' ? ctx.get('credentials') : null
    } catch {
      return null
    }
  }

  /** The binding as stored, or the empty one. Never hands out the cache itself. */
  async function read() {
    if (!loaded) {
      const service = credentials()
      const record = service ? await service.readRecord(WORKSPACE_CRED).catch(() => undefined) : undefined
      const payload = record && record.payload && typeof record.payload === 'object' ? record.payload : {}
      const text = (value) => (typeof value === 'string' ? value : '')
      // Shape-validated rather than trusted: a half-written slot must read as
      // "not bound", not as a repository with a missing name.
      cached = {
        owner: text(payload.owner),
        name: text(payload.name),
        source: text(payload.source),
        boundAt: text(payload.boundAt),
        gitRoot: text(payload.gitRoot),
      }
      loaded = true
    }
    return { ...cached }
  }

  /**
   * F-02b (0007 §4.2/§4.3). The five dirty criteria *and* the question "which
   * directory" live in lib/git-status.mjs, which reads `.git/` directly; this
   * module stays about which repository is current. An explicit `gitRoot`, else
   * the host's default working directory, else `{ checked: false, reason:
   * 'no-root' }` — "not checked" is never a refusal and never a silent pass.
   */
  async function assertClean(options = {}) {
    return checkWorkspace(ctx, typeof options.gitRoot === 'string' ? options.gitRoot : '')
  }

  async function bind(owner, name, options = {}) {
    const next = {
      owner: String(owner || '').trim(),
      name: String(name || '').trim(),
      source: options.source === 'git-remote' ? 'git-remote' : 'explicit',
      boundAt: new Date().toISOString(),
      gitRoot: '',
    }
    if (!next.owner || !next.name) throw new Error('WORKSPACE_INVALID：owner 和 name 都不能为空')
    // No accessibility check (0007 §1.3): proving reachability costs a GitHub
    // request, which would make "set the current repository" a hidden outbound call.
    const verdict = await assertClean(options)
    // Store the directory that was actually read — a host default counts — so
    // `read()` can answer "what was this binding verified against". Empty when
    // nothing was checked; `checked` is what tells those two apart.
    next.gitRoot = verdict.root
    const service = credentials()
    if (!service) throw new Error('凭据服务不可用，无法保存当前仓库')
    await service.modifyRecord(WORKSPACE_CRED, async () => ({ kind: 'grant', payload: next }))
    // "Wrote" is not "persisted": this credential service has already been caught
    // failing silently (0005 §7.4), so the slot is read back and the answer says
    // which of the two happened.
    loaded = false
    const back = await read()
    return { ok: true, persisted: back.owner === next.owner && back.name === next.name, checked: verdict.checked, reason: verdict.reason, ...back }
  }

  async function clear() {
    const service = credentials()
    if (service) await service.deleteRecord(WORKSPACE_CRED).catch(() => {})
    loaded = false
    const back = await read()
    return { ok: true, persisted: !back.owner && !back.name, ...back }
  }

  /**
   * 0007 §4.1: arguments win, but only as a pair. Half a pair would build
   * `/repos/owner/undefined/...`, which GitHub answers 404 — an agent cannot tell
   * that apart from "no such repository", so it is refused instead of guessed at.
   * Nothing falls back to `resolveInstallation`: pinned/last/single is the rule for
   * *installations*, not for *repositories*.
   */
  async function resolve(args) {
    const given = (value) => value !== undefined && value !== null && value !== ''
    const owner = given(args.owner)
    const name = given(args.name)
    if (owner !== name) throw new Error('owner 与 name 必须同时给出：只给一个会拼出错误的仓库路径')
    if (owner) return { args, owner: args.owner, name: args.name, source: 'args' }
    const bound = await read()
    if (!bound.owner || !bound.name) {
      throw new Error('WORKSPACE_UNSET：还没有绑定当前仓库，请先在面板绑定，或显式传 owner 和 name')
    }
    return {
      args: { ...args, owner: bound.owner, name: bound.name },
      owner: bound.owner,
      name: bound.name,
      source: 'workspace',
    }
  }

  return { read, bind, clear, resolve, assertClean }
}
