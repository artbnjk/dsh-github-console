/**
 * Fake host context for the key-path tests (D-02).
 *
 * `createGithub(ctx, cfg, transport)` reaches the host through exactly one seam
 * — `ctx.get('credentials')` — but the real credentials service writes to disk,
 * so an OAuth exchange or a manifest callback would mutate the user's profile
 * if the test used it. This file provides the two services those paths touch,
 * with the semantics the shipped package documents (@deepseek-ai/dsh-credentials):
 *
 *   - `readRecord(key)` answers the stored record, or `undefined`;
 *   - `modifyRecord(key, mutation)` is the only write path and hands the
 *     mutation the record as it stands; returning `undefined` leaves the entry
 *     untouched (it does NOT delete it — deletion is `deleteRecord`);
 *   - `deleteRecord(key)` removes it.
 *
 * A record is `{ kind: 'grant', payload }`; a plain payload object is wrapped so
 * a test can seed `{ accessToken: '…' }` without spelling the envelope out.
 *
 * `approval` is here for batch B5: it answers exactly what it was configured
 * with and records every request, so the approval tests need no new scaffolding.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const RECORD_KEYS = ['kind', 'payload']

function asRecord(value) {
  if (value === undefined) return undefined
  const shaped = value && typeof value === 'object' && RECORD_KEYS.every((key) => key in value)
  return shaped ? value : { kind: 'grant', payload: value }
}

/**
 * Point the audit trail at a throw-away directory. `appendAudit()` writes under
 * `$DSH_HOME/storages/dsh-github-console/` (index.js:231-257); without this the
 * tests would either write into the real profile or silently fail on a sandbox
 * denial, and a test that depends on either is not reproducible.
 */
export function useTempAuditHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dgc-home-'))
  process.env.DSH_HOME = home
  return home
}

/**
 * The parts of `normalizeConfig()` (index.js:178-228) that `createGithub` and
 * the publishing helpers read. Kept in one place so a new config field shows up
 * in every flow test at once.
 */
export function testConfig(overrides = {}) {
  return {
    baseUrl: 'https://api.github.com',
    appName: '',
    publishBranch: 'main',
    topic: 'dsh-plugin',
    marketIndexUrls: [],
    maxPushBytes: 8 * 1024 * 1024,
    proxy: '',
    proxyPorts: [],
    dnsServers: [],
    bypassHosts: false,
    caFile: '',
    requestTimeoutMs: 5000,
    npmWorkflow: 'publish.yml',
    npmPollSeconds: 1,
    marketIndexPath: 'market/index.json',
    npmUser: '',
    authMode: 'auto',
    publishMode: 'auto',
    patEnvName: 'GITHUB_TOKEN',
    readOnly: false,
    ...overrides,
  }
}

export function fakeCtx({ credentials = {}, approval = 'allowed-once', approvalAvailable = true, services = {} } = {}) {
  const store = new Map()
  for (const [key, value] of Object.entries(credentials)) store.set(key, asRecord(value))
  /** Every committed write, in order: `{ key, at }`. */
  const writes = []
  /** A mutation that returned undefined: the entry was left untouched. */
  const noops = []
  /** Every `deleteRecord` call, in order. */
  const deletes = []
  const approvalRequests = []

  const service = {
    readRecord: async (key) => store.get(key),
    modifyRecord: async (key, mutation) => {
      const current = store.get(key)
      const next = await mutation(current === undefined ? undefined : structuredClone(current))
      if (next === undefined) {
        noops.push(key)
        return undefined
      }
      store.set(key, next)
      writes.push({ key, at: Date.now() })
      return next
    },
    deleteRecord: async (key) => {
      deletes.push(key)
      store.delete(key)
    },
  }

  const ctx = {
    get(name) {
      if (name === 'credentials') return service
      if (name === 'approval') return approvalAvailable ? { request: async (input) => (approvalRequests.push(input), approval) } : null
      return services[name] === undefined ? null : services[name]
    },
    effect(fn) {
      return fn()
    },
  }

  return {
    ctx,
    store,
    writes,
    noops,
    deletes,
    approvalRequests,
    /** The `payload` of a stored record, or undefined. */
    payload(key) {
      const record = store.get(key)
      return record && record.payload
    },
    /** How many times this key was written (a token must land exactly once). */
    writeCount(key) {
      return writes.filter((write) => write.key === key).length
    },
    keys() {
      return [...store.keys()].sort()
    },
  }
}
