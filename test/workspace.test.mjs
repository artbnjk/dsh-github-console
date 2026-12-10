/**
 * Z-04 (docs/decisions/0007): the repository context.
 *
 * Two things this file exists to pin down, because both are easy to get wrong in
 * a way no gate catches:
 *
 * 1. The credential slot is the authority, not the closure. A second factory over
 *    the same slot must see the same binding — that is what "switching conversation
 *    does not lose the current repository" means.
 * 2. "Wrote" is not "persisted". This credential service has already been caught
 *    failing silently (0005 §7.4), so `bind()` reads the slot back and says which
 *    of the two happened instead of reporting success either way.
 *
 * `resolve()` carries the F-02a rules: arguments win but only as a pair, and an
 * unbound workspace is an error rather than a guess at some pinned installation.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fss from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { WORKSPACE_CRED } from '../lib/creds.mjs'
import { WORKSPACE_DIRTY, WORKSPACE_UNREADABLE } from '../lib/git-status.mjs'
import { createTools } from '../lib/tools.mjs'
import { createWorkspace } from '../lib/workspace.mjs'
import { fakeCtx, testConfig } from './support/fake-ctx.mjs'
import { createRepo } from './support/git-fixture.mjs'

/** A host whose credential service accepts the write and then quietly drops it. */
function silentCtx() {
  return {
    ctx: {
      get: (name) => (name === 'credentials' ? { readRecord: async () => undefined, modifyRecord: async () => undefined, deleteRecord: async () => {} } : null),
      effect: (fn) => fn(),
    },
  }
}

test('an empty slot reads as not bound, not as a repository with missing parts', async () => {
  const { ctx } = fakeCtx()
  const bound = await createWorkspace({ ctx, cfg: {} }).read()
  assert.deepEqual(bound, { owner: '', name: '', source: '', boundAt: '', gitRoot: '' })
})

test('a binding survives a new factory, so switching conversation keeps the repository', async () => {
  const { ctx, store } = fakeCtx()
  const first = createWorkspace({ ctx, cfg: {} })
  const written = await first.bind('deepseek-ai', 'deepseek-harness')
  assert.equal(written.ok, true)
  assert.equal(written.persisted, true)
  assert.equal(written.source, 'explicit')
  assert.ok(store.has(WORKSPACE_CRED))

  const second = createWorkspace({ ctx, cfg: {} })
  const read = await second.read()
  assert.equal(read.owner, 'deepseek-ai')
  assert.equal(read.name, 'deepseek-harness')
})

test('a credential service that swallows the write is reported, not called a success', async () => {
  const { ctx } = silentCtx()
  const result = await createWorkspace({ ctx, cfg: {} }).bind('owner', 'name')
  // `ok` stays true because nothing threw, but `persisted` is what a caller has to
  // branch on — this is the exact failure 0005 §7.4 found in the wild.
  assert.equal(result.persisted, false)
  assert.equal(result.owner, '')
})

test('binding needs both halves, and refuses to invent one', async () => {
  const { ctx } = fakeCtx()
  const workspace = createWorkspace({ ctx, cfg: {} })
  await assert.rejects(() => workspace.bind('', 'name'), /WORKSPACE_INVALID/)
  await assert.rejects(() => workspace.bind('owner', '  '), /WORKSPACE_INVALID/)
})

test('resolve() lets explicit arguments win and reports where the answer came from', async () => {
  const { ctx } = fakeCtx()
  const workspace = createWorkspace({ ctx, cfg: {} })
  await workspace.bind('bound-owner', 'bound-name')

  const explicit = await workspace.resolve({ owner: 'a', name: 'b', action: 'list' })
  assert.equal(explicit.source, 'args')
  assert.equal(explicit.args.owner, 'a')

  const defaulted = await workspace.resolve({ action: 'list' })
  assert.equal(defaulted.source, 'workspace')
  assert.equal(defaulted.args.owner, 'bound-owner')
  assert.equal(defaulted.args.name, 'bound-name')
  // The caller's own keys must survive the fill-in.
  assert.equal(defaulted.args.action, 'list')
})

test('half a pair is refused: /repos/owner/undefined would read as a 404', async () => {
  const { ctx } = fakeCtx()
  const workspace = createWorkspace({ ctx, cfg: {} })
  await workspace.bind('bound-owner', 'bound-name')
  await assert.rejects(() => workspace.resolve({ owner: 'a' }), /必须同时给出/)
  await assert.rejects(() => workspace.resolve({ name: 'b' }), /必须同时给出/)
  // An empty string counts as omitted, so "" + "b" is still half a pair.
  await assert.rejects(() => workspace.resolve({ owner: '', name: 'b' }), /必须同时给出/)
})

test('an unbound workspace is an error, never a guess at the pinned installation', async () => {
  const { ctx } = fakeCtx()
  await assert.rejects(() => createWorkspace({ ctx, cfg: {} }).resolve({ action: 'list' }), /WORKSPACE_UNSET/)
})

test('clear() unbinds, and says whether the slot really went away', async () => {
  const { ctx } = fakeCtx()
  const workspace = createWorkspace({ ctx, cfg: {} })
  await workspace.bind('owner', 'name')
  const cleared = await workspace.clear()
  assert.equal(cleared.persisted, true)
  assert.equal(cleared.owner, '')
  await assert.rejects(() => workspace.resolve({}), /WORKSPACE_UNSET/)
})

test('the module keeps the boundaries 0007 §2 drew', async () => {
  const source = await fs.readFile(new URL('../lib/workspace.mjs', import.meta.url), 'utf8')
  // D-03 S0: state lives in the closure, so no module boundary can reach a second
  // owner for it.
  assert.doesNotMatch(source, /^let /m)
  // `workspace → discover → publish` would be a new edge, and the two "workspace"
  // meanings must never be merged.
  assert.doesNotMatch(source, /from '\.\/discover\.mjs'/)
  assert.doesNotMatch(source, /from '\.\/context\.mjs'/)
  assert.doesNotMatch(source, /index\.js'/)
  assert.match(source, /from '\.\/creds\.mjs'/)
})

/* ---------------- F-02a · the tool surface ---------------- */

/** Every repository tool, and one action of it that addresses a repository. */
const REPO_ACTIONS = {
  gh_repos: 'tree',
  gh_files: 'read',
  gh_issues: 'list',
  gh_pulls: 'list',
  gh_actions: 'runs',
  gh_releases: 'list',
  gh_commits: 'list',
}

function toolsFor(gh, workspace) {
  return createTools({
    gh,
    cfg: testConfig(),
    jobs: {},
    compat: () => ({}),
    app: { ui: {} },
    resolveDir: (dir) => dir,
    discover: async () => ({}),
    transport: {},
    approval: { run: (_name, _args, execute) => execute(), status: () => ({}) },
    proposalsOf: () => null,
    workspace,
    bridgeStatus: () => ({}),
    webOrigin: () => '',
    attachIndexToMarket: async () => ({}),
  })
}

/** A `gh` that records what it was asked for and answers with an empty object. */
function recordingGh() {
  const calls = []
  const record = (method) => async (...args) => {
    calls.push({ method, args })
    return {}
  }
  return {
    calls,
    call: record('call'),
    readTree: record('readTree'),
    readFile: record('readFile'),
    listIssues: record('listIssues'),
    listPulls: record('listPulls'),
    listRuns: record('listRuns'),
    listReleases: record('listReleases'),
    listCommits: record('listCommits'),
    listRepositories: record('listRepositories'),
  }
}

test('the tool bodies refuse half a pair, so nothing depends on host schema validation', async () => {
  const { ctx } = fakeCtx()
  const workspace = createWorkspace({ ctx, cfg: {} })
  await workspace.bind('bound-owner', 'bound-name')
  const gh = recordingGh()
  const definitions = toolsFor(gh, workspace)

  for (const [name, action] of Object.entries(REPO_ACTIONS)) {
    const tool = definitions.find((entry) => entry.name === name)
    assert.ok(tool, `${name} is not registered`)
    // `required` no longer lists owner/name, and 0007 §6 records that whether the
    // host enforces `required` at all is unverified — so the body is the guard.
    await assert.rejects(() => tool.execute({ action, owner: 'only-owner' }), /必须同时给出/, `${name} accepted half a pair`)
    await assert.rejects(() => tool.execute({ action, name: 'only-name' }), /必须同时给出/, `${name} accepted half a pair`)
  }
  // Not one GitHub request was built from an `undefined` half.
  assert.deepEqual(gh.calls, [])
})

test('omitting both defaults to the bound repository and says so in the answer', async () => {
  const { ctx } = fakeCtx()
  const workspace = createWorkspace({ ctx, cfg: {} })
  await workspace.bind('bound-owner', 'bound-name')
  const gh = recordingGh()
  const tool = toolsFor(gh, workspace).find((entry) => entry.name === 'gh_commits')

  const value = await tool.execute({ action: 'list' })
  assert.deepEqual(value.resolved, { owner: 'bound-owner', name: 'bound-name', source: 'workspace' })
  assert.deepEqual(gh.calls, [{ method: 'listCommits', args: ['bound-owner', 'bound-name', { ref: undefined, path: undefined, limit: undefined }] }])
})

test('an unbound workspace refuses instead of guessing at the pinned installation', async () => {
  const { ctx } = fakeCtx()
  const gh = recordingGh()
  const tool = toolsFor(gh, createWorkspace({ ctx, cfg: {} })).find((entry) => entry.name === 'gh_commits')
  await assert.rejects(() => tool.execute({ action: 'list' }), /WORKSPACE_UNSET/)
  assert.deepEqual(gh.calls, [])
})

test('a tool that does not address a repository keeps working with nothing bound', async () => {
  const { ctx } = fakeCtx()
  const gh = recordingGh()
  const tool = toolsFor(gh, createWorkspace({ ctx, cfg: {} })).find((entry) => entry.name === 'gh_repos')
  const value = await tool.execute({ action: 'list' })
  // No `resolved`, because no repository was addressed — and crucially no error.
  assert.equal(value.resolved, undefined)
  assert.deepEqual(gh.calls.map((entry) => entry.method), ['listRepositories'])
})

test('the schema dropped owner/name only where the workspace may fill them in', async () => {
  const snapshot = JSON.parse(await fs.readFile(new URL('./fixtures/tools.snapshot.json', import.meta.url), 'utf8'))
  const byName = new Map(snapshot.tools.map((tool) => [tool.name, tool]))
  for (const name of Object.keys(REPO_ACTIONS)) {
    const required = byName.get(name).parameters.required
    assert.ok(!required.includes('owner') && !required.includes('name'), `${name} still requires owner/name`)
  }
  // 0007 §4.1 rules 4-5: `repo` is a single value that must not degrade into a
  // site-wide search, and a batch's targets carry their own repository — defaulting
  // either would silently aim work at the wrong place.
  assert.deepEqual(byName.get('gh_code_search').parameters.required, ['q', 'repo'])
  assert.deepEqual(byName.get('gh_batch').parameters.properties.targets.items.required, ['owner', 'name'])
})

/* ---------------- F-02b: the gate in bind() ---------------- */

/**
 * 0007 §4.2/§4.3: switching the current repository must not silently leave
 * uncommitted work behind. The five criteria live in lib/git-status.mjs; what is
 * tested here is that `bind()` asks, and that "I could not read it" is not
 * mistaken for "clean".
 */
const ORIGIN = '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:owner/name.git\n'

function committedRepo({ pushed = true } = {}) {
  const repo = createRepo({ config: ORIGIN })
  repo.commit({ 'README.md': 'hello\n' }, 'first')
  if (pushed) repo.ref('refs/remotes/origin/main', repo.tip())
  return repo
}

test('bind() refuses a dirty gitRoot and says which criteria were hit', async () => {
  const repo = committedRepo()
  try {
    repo.write('README.md', 'HELLO\n')
    const { ctx } = fakeCtx()
    const workspace = createWorkspace({ ctx, cfg: {} })
    await assert.rejects(
      () => workspace.bind('owner', 'name', { gitRoot: repo.root, source: 'git-remote' }),
      (error) => {
        assert.equal(error.code, WORKSPACE_DIRTY)
        assert.equal(error.dirty, true)
        assert.deepEqual(error.reasons, [1])
        assert.match(error.message, /#1/)
        return true
      },
    )
    // Nothing was written, so the slot still reads as unbound.
    assert.equal((await workspace.read()).owner, '')
  } finally {
    repo.cleanup()
  }
})

test('bind() proceeds for a clean gitRoot, and for no gitRoot at all', async () => {
  const repo = committedRepo()
  try {
    const { ctx } = fakeCtx()
    const workspace = createWorkspace({ ctx, cfg: {} })
    const bound = await workspace.bind('owner', 'name', { gitRoot: repo.root })
    assert.equal(bound.persisted, true)
    assert.equal(bound.gitRoot, repo.root)

    const plain = fss.mkdtempSync(path.join(os.tmpdir(), 'dsh-plain-'))
    try {
      // A directory with no `.git` is not a repository: there is no uncommitted
      // work to lose, so §4.2 says "not checked", not "refuse".
      assert.equal((await createWorkspace({ ctx, cfg: {} }).bind('owner', 'two', { gitRoot: plain })).persisted, true)
    } finally {
      fss.rmSync(plain, { recursive: true, force: true })
    }
  } finally {
    repo.cleanup()
  }
})

test('the gate propagates an unreadable repository rather than binding anyway', async () => {
  const repo = committedRepo()
  try {
    fss.writeFileSync(path.join(repo.gitDir, 'index'), 'not an index')
    const { ctx } = fakeCtx()
    await assert.rejects(
      () => createWorkspace({ ctx, cfg: {} }).bind('owner', 'name', { gitRoot: repo.root }),
      (error) => error.code === WORKSPACE_UNREADABLE,
    )
  } finally {
    repo.cleanup()
  }
})

/* ---------------- F-02b: where the gate looks (0007 §4.3) ---------------- */

/**
 * The defect these tests exist for is an assembly gap, not a rule: `bind()` accepted
 * a `gitRoot` that nothing in the bundle ever produced, so the dirty check answered
 * `no-git` on every real switch — a gate that was always true. §4.3 therefore names
 * a producer, and `checked` is what stops "not looked at" reading like "clean".
 */

/** A ctx whose `get` throws for `workingDirectory`, as lib/compat.mjs:36-38 warns. */
function serviceThrows() {
  const { ctx } = fakeCtx()
  return {
    get(name) {
      if (name === 'workingDirectory') throw new Error('unknown service: workingDirectory')
      return ctx.get(name)
    },
    effect: (fn) => fn(),
  }
}

/** A ctx that hands over a `workingDirectory` whose default directory itself throws. */
function getterThrows() {
  const { ctx } = fakeCtx({
    services: {
      workingDirectory: {
        get defaultDirectory() {
          throw new Error('reading the property threw')
        },
      },
    },
  })
  return ctx
}

const hostDefaulting = (directory) => fakeCtx({ services: { workingDirectory: { defaultDirectory: directory } } }).ctx

test('with no explicit root and no host directory, bind() succeeds and says it did not check', async () => {
  const { ctx } = fakeCtx()
  const bound = await createWorkspace({ ctx, cfg: {} }).bind('owner', 'name')
  assert.equal(bound.ok, true)
  assert.equal(bound.persisted, true)
  assert.equal(bound.checked, false)
  assert.equal(bound.reason, 'no-root')
  assert.equal(bound.gitRoot, '')
})

test('a host that cannot answer for its working directory must not brick bind()', async () => {
  // compat.mjs:30 declares `workingDirectory` soft and :36-38 says `ctx.get` itself
  // may throw. Either failing must degrade to "not checked", never to a refusal:
  // a missing host service is not a reason the user cannot switch repository.
  for (const [name, ctx] of [
    ['the lookup throws', serviceThrows()],
    ['the property getter throws', getterThrows()],
    ['the service is absent', fakeCtx().ctx],
  ]) {
    const bound = await createWorkspace({ ctx, cfg: {} }).bind('owner', name)
    assert.equal(bound.persisted, true, name)
    assert.equal(bound.checked, false, name)
    assert.equal(bound.reason, 'no-root', name)
  }
})

test('a root that is not a repository is "not checked", which is not "clean"', async () => {
  const plain = fss.mkdtempSync(path.join(os.tmpdir(), 'dsh-plain-'))
  try {
    const { ctx } = fakeCtx()
    const bound = await createWorkspace({ ctx, cfg: {} }).bind('owner', 'name', { gitRoot: plain })
    assert.equal(bound.persisted, true)
    assert.equal(bound.checked, false)
    assert.equal(bound.reason, 'no-git')
  } finally {
    fss.rmSync(plain, { recursive: true, force: true })
  }
})

test('the host default directory is really read: a dirty one refuses the switch', async () => {
  // Priority 2 (0007 §4.3). Without this the whole gate is decoration on the host
  // path, which is the only path a panel click takes.
  const repo = committedRepo()
  try {
    repo.write('README.md', 'HELLO\n')
    repo.marker('REVERT_HEAD')
    await assert.rejects(
      () => createWorkspace({ ctx: hostDefaulting(repo.root), cfg: {} }).bind('owner', 'name'),
      (error) => {
        assert.equal(error.code, WORKSPACE_DIRTY)
        // #1 the edit, #4 the interrupted revert; #2 does not fire (pushed, not ahead).
        assert.deepEqual(error.reasons, [1, 4])
        return true
      },
    )
  } finally {
    repo.cleanup()
  }
})

test('an explicit root wins over the host default, and the report says which was read', async () => {
  const clean = committedRepo()
  const dirty = committedRepo()
  try {
    dirty.write('README.md', 'HELLO\n')
    const ctx = hostDefaulting(dirty.root)
    // Explicit beats the host default: this must not throw even though the host
    // directory is dirty, or the override would be worthless.
    const bound = await createWorkspace({ ctx, cfg: {} }).bind('owner', 'name', { gitRoot: clean.root })
    assert.equal(bound.checked, true)
    assert.equal(bound.reason, undefined)
    assert.equal(bound.gitRoot, clean.root)
    // And with nothing explicit the host default is what gets checked, and stored.
    const viaHost = await createWorkspace({ ctx: hostDefaulting(clean.root), cfg: {} }).bind('owner', 'two')
    assert.equal(viaHost.checked, true)
    assert.equal(viaHost.gitRoot, clean.root)
  } finally {
    clean.cleanup()
    dirty.cleanup()
  }
})

/* ---------------- F-09b · the panel is the only producer of a root ---------------- */

test('the panel sends the root it was given, or the field would be decoration', async () => {
  // A tripwire on the client source, not a render test: this bundle has no DOM
  // harness, and the defect this guards against is a *missing argument*, which no
  // amount of rendering would catch either — `workspace.bind` falls back to the
  // host default silently, so a form that collected the directory and dropped it
  // would look identical to one that never asked.
  //
  // 0007 §4.3: `get` is the declared host surface (lib/compat.mjs:30) and
  // `defaultDirectory` is not part of it, so on a host that implements only what it
  // declared the gate has no root — `checked: false` on every bind — unless the
  // panel supplies one. That is the gap this field closes.
  const client = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, /api\('workspace\/bind', \{ owner: wsOwner, name: wsName, gitRoot: wsRoot\.trim\(\) \}\)/)
  // And the answer has to be shown, or "bound" reads as "verified".
  assert.match(client, /wsVerdict\.checked \? t\('已校验'\) : t\('未校验'\)/)
  assert.match(client, /localReasonLabel\(wsVerdict\.reason\)/)
  assert.match(client, /maskPath\(wsVerdict\.gitRoot \|\| ''\)/)
})
