/**
 * D-04: the defaults that used to describe the author's own machine.
 *
 * The npm token page lives under the signed-in user's name, so the URL has to
 * follow whoever is connected now, and fall back to the generic page instead of
 * a name baked into the bundle. The other case is the publish workflow: the same
 * repository must keep getting byte-identical YAML, or every publish would show
 * up as a spurious commit.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { createGithub, npmPublishState, publishWorkflowYaml } from '../index.js'

const root = path.resolve(import.meta.dirname, '..')
// A directory without a package.json keeps the npm registry probe out of the
// test (name is empty, so no HTTP request is attempted).
const EMPTY_DIR = path.join(root, 'test', 'no-such-plugin-dir')

function fakeGh({ login = 'someone', defaultBranch = 'trunk', workflowText = '' } = {}) {
  const calls = []
  return {
    calls,
    async call(pathname, options = {}) {
      calls.push({ pathname, method: (options && options.method) || 'GET' })
      if (/^\/repos\/[^/]+\/[^/]+$/.test(pathname)) return { default_branch: defaultBranch }
      throw new Error(`unscripted request ${pathname}`)
    },
    async readFile(owner, repo, filePath, ref) {
      calls.push({ filePath, ref })
      if (!workflowText) {
        const error = new Error('Not Found')
        error.status = 404
        throw error
      }
      return { text: workflowText, sha: 'deadbeef' }
    },
    async viewerLogin() {
      return login
    },
  }
}

const cfg = { npmWorkflow: 'publish.yml', npmUser: '', publishBranch: '' }

test('the npm token url follows the authenticated login', async () => {
  const gh = fakeGh({ login: 'someone' })
  const state = await npmPublishState(gh, cfg, { owner: 'me', repo: 'plugin', dir: EMPTY_DIR })
  assert.equal(state.npmLogin, 'someone')
  assert.equal(state.urls.tokens, 'https://www.npmjs.com/settings/someone/tokens')
  // An empty publishBranch resolves to the repository's default branch, not 'main'.
  assert.equal(state.urls.workflow, 'https://github.com/me/plugin/blob/trunk/.github/workflows/publish.yml')
  // A configured login still wins: it is the only way to name a different account.
  const pinned = await npmPublishState(gh, { ...cfg, npmUser: 'pinned' }, { owner: 'me', repo: 'plugin', dir: EMPTY_DIR })
  assert.equal(pinned.urls.tokens, 'https://www.npmjs.com/settings/pinned/tokens')
})

test('without a login the npm token url falls back to the generic page', async () => {
  const state = await npmPublishState(fakeGh({ login: '' }), cfg, { owner: 'me', repo: 'plugin', dir: EMPTY_DIR })
  assert.equal(state.npmLogin, '')
  assert.equal(state.urls.tokens, 'https://www.npmjs.com/settings/')
})

test('publishWorkflowYaml is stable across calls', () => {
  const first = publishWorkflowYaml()
  const second = publishWorkflowYaml()
  assert.equal(first, second)
  assert.match(first, /^name: publish$/m)
  assert.match(first, /npm publish --provenance/)
  // Token fallback: NPM_TOKEN comes from repository secrets; id-token: write
  // still signs provenance, and setup-node writes the registry config.
  assert.match(first, /NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/)
  assert.match(first, /^\s+id-token: write$/m)
  assert.match(first, /registry-url: 'https:\/\/registry\.npmjs\.org'/)
  // Anything per-call (a timestamp, a random id) would turn every publish into a
  // spurious workflow change, so the body must not contain one.
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}/i.test(first), 'workflow must not embed a random id')
})

/** A credential service holding one payload per key, like the host's records. */
function fakeCredentials(records) {
  const store = new Map(Object.entries(records))
  const record = (key) => (store.has(key) ? { kind: 'grant', payload: store.get(key) } : undefined)
  return {
    readRecord: async (key) => record(key),
    modifyRecord: async (key, update) => {
      const next = await update(record(key) || null)
      if (next && next.payload) store.set(key, next.payload)
      return next
    },
    deleteRecord: async (key) => {
      store.delete(key)
    },
  }
}

function fakeTransport() {
  const calls = []
  return {
    calls,
    state: { preferred: '', lastRoute: '', proxy: '', attempts: [] },
    async request(url) {
      calls.push(String(url))
      throw new Error(`unexpected request ${url}`)
    },
    async detectProxy() {
      return ''
    },
    refresh() {},
  }
}

const ghCfg = { baseUrl: 'https://api.github.com', authMode: 'app', patEnvName: 'GITHUB_TOKEN' }

test('an App connection takes the login from the installation and never asks /user', async () => {
  // The seam this test needs: createGithub is already injection-based, so a fake
  // credential service plus a fake transport makes the request table observable.
  const personalTransport = fakeTransport()
  const appGh = createGithub(
    { get: (name) => (name === 'credentials' ? fakeCredentials({
      'github-console/active': { kind: 'app' },
      'github-console/app': { appId: '1', pem: 'dummy-pem', owner: 'app-owner' },
      'github-console/install': { id: 1, account: 'someone', permissions: {} },
    }) : null) },
    ghCfg,
    personalTransport,
  )
  const transport = fakeTransport()
  const appGh2 = createGithub(
    { get: (name) => (name === 'credentials' ? fakeCredentials({
      'github-console/active': { kind: 'app' },
      'github-console/app': { appId: '1', pem: 'dummy-pem', owner: 'app-owner' },
      // An org installation has no personal login: fall back to the App's owner.
      'github-console/install': { id: 2, account: '', permissions: {} },
    }) : null) },
    ghCfg,
    transport,
  )

  assert.equal(await appGh.viewerLogin(), 'someone')
  assert.equal(await appGh2.viewerLogin(), 'app-owner')
  // The point of the fix: no GET /user with an installation token (it is a 403),
  // so neither transport is ever touched.
  assert.deepEqual(personalTransport.calls, [])
  assert.deepEqual(transport.calls, [])
  // And the login reaches the npm URL that the panel renders.
  const state = await npmPublishState({ ...fakeGh({ login: await appGh.viewerLogin() }) }, cfg, {
    owner: 'me',
    repo: 'plugin',
    dir: EMPTY_DIR,
  })
  assert.equal(state.urls.tokens, 'https://www.npmjs.com/settings/someone/tokens')
})
