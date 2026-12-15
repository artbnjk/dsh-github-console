/**
 * F-03/F-04 · the eight `/api/git` and `/api/repo` write routes are fence-bound.
 *
 * Why this file exists: the same shape of defect as V-07 (see
 * `test/readonly.test.mjs`). `f900708` added eight routes that reach GitHub
 * through `gh.call()`, and the whole suite stayed green when one of them was
 * rewired to skip `requireWrite()` — green means nothing if no test can go red.
 * The acceptance suite probes status/proposals, not these, so before this file
 * the write fence on them was asserted only by reading the source.
 *
 * Two properties, one per test:
 *   1. `readOnly: true` refuses all eight before any request leaves.
 *   2. Without `readOnly`, each of the five destructive writes still demands
 *      `confirm: true`; the two create routes do not, by contract (`0003` §1.7:
 *      appends are exempt because their undo lands on the delete route).
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createGithub } from '../index.js'
import { normalizeConfig } from '../lib/context.mjs'
import { readAudit } from '../lib/gh.mjs'
import { WORKSPACE_DIRTY } from '../lib/git-status.mjs'
import { createPanel } from '../lib/panel.mjs'
import { createJobStore } from '../lib/jobs.mjs'
import { createWorkspace } from '../lib/workspace.mjs'
import { fakeCtx, testConfig, useTempAuditHome } from './support/fake-ctx.mjs'
import { fakeTransport } from './support/fake-transport.mjs'
import { createRepo, writeLoose } from './support/git-fixture.mjs'

useTempAuditHome()

const BRIDGE_TOKEN = 'x'.repeat(64)

function recorder() {
  const state = { status: 0, body: '' }
  return {
    state,
    writeHead(status) {
      state.status = status
      return this
    },
    end(chunk) {
      if (chunk !== undefined) state.body = String(chunk)
    },
  }
}

function panelWith(config, services = {}, script = []) {
  const { ctx } = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } }, services })
  const cfg = normalizeConfig({ ...testConfig({ authMode: 'pat' }), ...config })
  const transport = fakeTransport(script)
  const gh = createGithub(ctx, cfg, transport)
  const app = { ui: {}, bridge: { token: BRIDGE_TOKEN, tokenPromise: null, attached: false } }
  const workspace = createWorkspace({ ctx, cfg })
  const panel = createPanel({ ctx, cfg, gh, compat: null, jobs: createJobStore(), app, resolveDir: () => '', discover: () => [], transport, workspace })
  return { panel, cfg, transport }
}

const BASE = { owner: 'o', name: 'n', branch: 'b', tag: 't', sha: 'a'.repeat(40) }

/** The eight write routes this batch added, with the body each one expects. */
const WRITES = [
  ['/github-console/api/git/branch/create', { ...BASE, source: 'main' }],
  ['/github-console/api/git/branch/delete', { ...BASE, confirm: true }],
  ['/github-console/api/git/tag/create', BASE],
  ['/github-console/api/git/tag/delete', { ...BASE, confirm: true }],
  ['/github-console/api/git/default-branch', { ...BASE, confirm: true }],
  ['/github-console/api/repo/update', { ...BASE, description: 'd', confirm: true }],
  ['/github-console/api/repo/create', { ...BASE, confirm: true }],
  ['/github-console/api/repo/delete', { ...BASE, confirm: true }],
]

/** The five that are `C` in the table *and* carry `confirm: true`. */
const NEED_CONFIRM = [
  '/github-console/api/git/branch/delete',
  '/github-console/api/git/tag/delete',
  '/github-console/api/git/default-branch',
  '/github-console/api/repo/update',
  '/github-console/api/repo/delete',
]

async function post(panel, pathname, body) {
  const { Readable } = await import('node:stream')
  const response = recorder()
  const request = Object.assign(Readable.from([JSON.stringify(body)]), {
    method: 'POST',
    url: pathname,
    headers: { authorization: `Bearer ${BRIDGE_TOKEN}` },
  })
  await panel.handleHttp(request, response, new URL(`http://127.0.0.1${pathname}`))
  return { status: response.state.status, json: JSON.parse(response.state.body || '{}') }
}

/** F2: issue a one-shot nonce bound to the exact payload the write route will receive. */
async function withNonce(panel, pathname, body) {
  const issued = await post(panel, '/github-console/api/write-nonce', { route: pathname, body })
  if (issued.status !== 200) return { ...body }
  return { ...body, nonce: issued.json.nonce }
}

test('readOnly refuses all eight write routes before any request leaves', async () => {
  for (const [pathname, body] of WRITES) {
    const { panel, transport } = panelWith({ readOnly: true })
    const result = await post(panel, pathname, await withNonce(panel, pathname, body))
    // The write gate answers 500 today because `requireWrite()` throws a bare
    // Error; what matters here is that it never reached the transport.
    assert.notEqual(result.status, 200, `${pathname} was allowed while readOnly was on`)
    assert.equal(transport.calls.length, 0, `${pathname} issued a request while readOnly was on`)
  }
})

test('the five destructive writes still refuse a body without confirm: true', async () => {
  for (const pathname of NEED_CONFIRM) {
    const { panel, transport } = panelWith({ readOnly: false })
    const payload = { ...BASE, confirm: false }
    const result = await post(panel, pathname, await withNonce(panel, pathname, payload))
    assert.equal(result.status, 400, `${pathname} accepted a write without confirm`)
    assert.equal(result.json.code, 'INVALID')
    assert.equal(transport.calls.length, 0, `${pathname} issued a request without confirm`)
  }
})

test('the two create routes do not demand confirm, and that is the contract', async () => {
  // `0003` §1.7: an append is exempt. If a later change makes these demand
  // confirm, this test is the place that says the contract moved on purpose.
  for (const pathname of ['/github-console/api/git/branch/create', '/github-console/api/git/tag/create']) {
    const { panel } = panelWith({ readOnly: false })
    const result = await post(panel, pathname, { ...BASE, source: 'main' })
    assert.notEqual(result.json.code, 'INVALID', `${pathname} started demanding confirm`)
  }
})

/* ---------------- F-02b: the binding route is a producer of the git root ---------------- */

const BIND = '/github-console/api/workspace/bind'
const ORIGIN = '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:owner/name.git\n'

test('the bind route hands its gitRoot to the gate, and never claims a check it did not run', async () => {
  // 0007 §4.3. The panel is the only producer of a binding, so this route is where
  // a root either reaches lib/git-status.mjs or is silently dropped — exactly the
  // assembly gap that made F-02b's dirty check answer `no-git` on every real switch.
  const repo = createRepo({ config: ORIGIN })
  repo.commit({ 'README.md': 'hello\n' }, 'first')
  repo.ref('refs/remotes/origin/main', repo.tip())
  try {
    const clean = await post(panelWith({ readOnly: false }).panel, BIND, { owner: 'o', name: 'n', gitRoot: repo.root })
    assert.equal(clean.status, 200)
    assert.equal(clean.json.persisted, true)
    assert.equal(clean.json.checked, true)

    repo.write('README.md', 'HELLO\n')
    const dirty = await post(panelWith({ readOnly: false }).panel, BIND, { owner: 'o', name: 'n', gitRoot: repo.root })
    assert.equal(dirty.status, 500)
    assert.equal(dirty.json.code, WORKSPACE_DIRTY)

    // No explicit root and a host with no working directory: the answer has to say
    // "not checked", or a 200 would read as "verified clean".
    const bare = await post(panelWith({ readOnly: false }).panel, BIND, { owner: 'o', name: 'n' })
    assert.equal(bare.status, 200)
    assert.equal(bare.json.checked, false)
    assert.equal(bare.json.reason, 'no-root')

    // Priority 2 through the same route: the host's default directory is the root.
    const host = panelWith({ readOnly: false }, { workingDirectory: { defaultDirectory: repo.root } })
    const viaHost = await post(host.panel, BIND, { owner: 'o', name: 'n' })
    assert.equal(viaHost.json.code, WORKSPACE_DIRTY)
    assert.equal(viaHost.status, 500)
  } finally {
    repo.cleanup()
  }
})

/* ---------------- F-12: the discussions route is a read ---------------- */

const DISCUSSIONS = '/github-console/api/discussions'

/**
 * One page of discussions, then one discussion. Two entries with `times: 1`
 * because both match `/graphql` and the fake always picks the first unused match.
 */
const DISCUSSION_SCRIPT = [
  {
    method: 'POST',
    match: '/graphql',
    times: 1,
    reply: {
      body: {
        data: {
          repository: {
            discussions: {
              totalCount: 1,
              pageInfo: { endCursor: 'CUR1', hasNextPage: false },
              nodes: [
                {
                  id: 'D_1',
                  number: 2,
                  title: 'How do I publish?',
                  closed: false,
                  createdAt: '2026-01-01T00:00:00Z',
                  updatedAt: '2026-01-02T00:00:00Z',
                  url: 'https://github.com/o/n/discussions/2',
                  author: { login: 'o' },
                  answer: null,
                  category: { name: 'Q&A' },
                  comments: { totalCount: 0 },
                },
              ],
            },
          },
        },
      },
    },
  },
  {
    method: 'POST',
    match: '/graphql',
    times: 1,
    reply: {
      body: {
        data: {
          repository: {
            discussion: {
              id: 'D_1',
              number: 2,
              title: 'How do I publish?',
              body: 'body',
              closed: false,
              closedAt: null,
              stateReason: null,
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-02T00:00:00Z',
              url: 'https://github.com/o/n/discussions/2',
              author: { login: 'o' },
              answer: null,
              category: { id: 'DIC_1', name: 'Q&A', isAnswerable: true },
              comments: { totalCount: 0, pageInfo: { endCursor: '', hasNextPage: false }, nodes: [] },
            },
          },
        },
      },
    },
  },
]

test('the discussions route is a read: it answers under readOnly, writes no audit row', async () => {
  // Same argument as the local view above, one layer up: a GraphQL read is an HTTP
  // POST, so a route that inherited the write guard would vanish exactly when the
  // user turns read-only on to be careful.
  const { panel, transport } = panelWith({ readOnly: true }, {}, DISCUSSION_SCRIPT)
  // Counted around the two calls rather than "the file has no graphql rows": the
  // whole suite shares one audit directory under `--experimental-test-isolation=none`,
  // and a thread mutation from another file legitimately leaves a row that says
  // `graphql`.
  const before = (await readAudit({ limit: 500 })).length

  const list = await post(panel, DISCUSSIONS, { what: 'list', owner: 'o', name: 'n', limit: 5 })
  assert.equal(list.status, 200, JSON.stringify(list.json))
  assert.equal(list.json.totalCount, 1)
  assert.equal(list.json.items[0].title, 'How do I publish?')
  assert.equal(list.json.pageInfo.cursor, 'CUR1')

  const detail = await post(panel, DISCUSSIONS, { what: 'detail', owner: 'o', name: 'n', number: 2 })
  assert.equal(detail.status, 200, JSON.stringify(detail.json))
  assert.equal(detail.json.number, 2)
  assert.equal(detail.json.category.isAnswerable, true)

  // Both went out through `call()` as GraphQL queries: no audit row for a read.
  assert.equal(transport.count('POST', '/graphql'), 2)
  assert.equal((await readAudit({ limit: 500 })).length, before, 'a GraphQL read wrote an audit row')
})

/* ---------------- F-09b: the local view's reads are reads ---------------- */

const LOCAL = '/github-console/api/local'

test('the local-changes routes answer under readOnly and demand no confirm', async () => {
  // The point of putting this here: `readOnly: true` refuses every write *before*
  // the request leaves, so a route that kept a `requireWrite()` would answer 403
  // and this test would see it. A read that inherited the write gate would make the
  // whole local view disappear exactly when a user turns the gate on to be careful.
  const repo = createRepo({ config: ORIGIN })
  repo.commit({ 'README.md': 'one\ntwo\n' }, 'first')
  // The fixture records the blob hash without writing the object; the diff reads it,
  // so HEAD's copy (which is also the index's) has to exist on disk.
  writeLoose(repo.gitDir, 'blob', Buffer.from('one\ntwo\n'))
  repo.write('README.md', 'one\nTWO\n')
  try {
    const { panel } = panelWith({ readOnly: true }, { workingDirectory: { defaultDirectory: repo.root } })
    const status = await post(panel, LOCAL, { what: 'status' })
    assert.equal(status.status, 200, JSON.stringify(status.json))
    assert.equal(status.json.checked, true)
    assert.deepEqual(status.json.groups.changes, [{ path: 'README.md', status: 'modified' }])
    assert.equal(status.json.groups.staged.length, 0)

    const diff = await post(panel, LOCAL, { what: 'diff', group: 'changes', path: 'README.md' })
    assert.equal(diff.status, 200, JSON.stringify(diff.json))
    assert.equal(diff.json.missing, false)
    assert.deepEqual(diff.json.diff.counts, { add: 1, del: 1, context: 1 })

    // Neither body carried `confirm: true`, so a route that started demanding it
    // would answer 400 here instead of 200.
    assert.equal(diff.json.requiresConfirm, undefined)
  } finally {
    repo.cleanup()
  }
})
