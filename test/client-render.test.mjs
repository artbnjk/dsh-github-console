/**
 * F-09b · the panel's local-changes tab, executed instead of parsed.
 *
 * `client.js` is a classic script that calls `require('react')` inside the host's
 * module loader, so React is not a dependency of this package and there is no
 * renderer on this machine. Everything the gate knew about this file until now
 * was "it parses": `vm.Script` catches a syntax error and nothing else. The
 * 262 lines F-09b added — a fourth repository tab, a side-by-side table — had
 * never run once.
 *
 * So this runs them: a minimal React stand-in (test/support/fake-react.mjs) whose
 * hook state survives a re-render, a `fetch` that answers the panel's own routes,
 * and the module's real `apply()`, so what gets rendered is the component the host
 * would mount. Nothing here judges layout; every assertion is "this copy reached
 * the screen", which is what fails when a component reads a field the answer does
 * not have.
 *
 * The answers are the ones lib/git-local.mjs actually produces (its three
 * `checked: false` reasons, its three `tooLarge` reasons, `binary`, `missing`),
 * because the field the client invents is the field the reader never sends.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'

import * as React from './support/fake-react.mjs'

const SOURCE = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const ok = (payload) => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) })

/** Only the routes this smoke test walks; anything else answers `{}` like a stub host. */
const BASE_ROUTES = {
  ui: { view: 'repos', sub: 'conn', nonce: 1, privacy: false },
  status: {},
  repos: { items: [], total: 0 },
  discover: { count: 0, items: [], roots: [] },
}

/**
 * Run client.js in a sandbox whose `require('react')` is the stand-in, then call
 * the module's own `apply()` so the component under test is the one the host gets
 * from the `main` slot — not a copy of the source pasted into this file.
 */
function loadClient(routes, options = {}) {
  let definition = null
  const noop = () => 0
  const fetch = async (url, options2) => {
    const path = String(url)
    const auth = (options2 && options2.headers && (options2.headers.Authorization || options2.headers.authorization)) || ''
    if (path.endsWith('/github-console/bridge/token')) {
      // Only a host that refuses the cookie ever gets here (see the N-01 test below).
      return options.rejectCookie
        ? ok({ token: 'T'.repeat(64) })
        : { ok: false, status: 401, text: async () => JSON.stringify({ error: 'unauthorized' }) }
    }
    if (path.endsWith('/github-console/bridge')) return ok(null)
    if (options.rejectCookie && auth !== `Bearer ${'T'.repeat(64)}`) {
      return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'unauthorized' }) }
    }
    const name = path.replace(/^.*\/api\//, '').split('?')[0]
    const body = options2 && options2.body ? JSON.parse(options2.body) : null
    const handler = routes[name]
    const payload = typeof handler === 'function' ? handler(body) : handler
    return ok(payload === undefined ? {} : payload)
  }
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (value) => { definition = value } },
      addEventListener: noop,
      removeEventListener: noop,
      location: { origin: 'http://localhost' },
      open: noop,
      confirm: () => true,
      prompt: () => null,
      // Only when a test asks for it: the panel must also work with no storage at
      // all, which is why every read and write is wrapped in try/catch.
      ...(options.localStorage ? { localStorage: options.localStorage } : {}),
    },
    fetch,
    console: { info: noop, warn: noop, error: noop },
    setTimeout: noop,
    clearTimeout: noop,
    setInterval: noop,
    clearInterval: noop,
  }
  vm.createContext(sandbox)
  new vm.Script(SOURCE, { filename: 'client.js' }).runInContext(sandbox)
  assert.ok(definition, 'client.js must register itself with the host module loader')
  const module = definition.factory((name) => {
    if (name === 'react') return React
    throw new Error(`client.js required ${name}, which this package does not depend on`)
  })
  let Page = null
  module.apply({
    slots: {
      inject: (name, run) => run(),
      register: (entry, component) => {
        if (entry.name === 'main') Page = component
      },
    },
  })
  assert.equal(typeof Page, 'function', 'apply() must register the panel page in the main slot')
  return Page
}

const isTab = (label) => (node) => node.props.role === 'tab' && React.text(node) === label
const rowFor = (path) => (node) => typeof node.props.onClick === 'function' && React.text(node).includes(path)

/**
 * Mount the panel, open 仓库 → 本地改动, optionally click one file, and return the
 * text that ended up on screen. Every step asserts it happened: a tab that stopped
 * being clickable would otherwise turn this into a test of the overview page.
 */
async function renderLocal({ status, diff, open = null }) {
  const Page = loadClient({ ...BASE_ROUTES, local: (body) => (body.what === 'status' ? status : diff) })
  await React.mount(React.createElement(Page, null))
  assert.equal(await React.click(React.getTree(), isTab('本地改动')), true, 'the 本地改动 tab must be a clickable tab')
  if (open) assert.equal(await React.click(React.getTree(), rowFor(open)), true, `the row for ${open} must be clickable`)
  return React.text(React.getTree())
}

const STATUS = {
  present: true,
  checked: true,
  reason: '',
  root: 'C:\\work\\demo',
  bare: false,
  ahead: 2,
  behind: 1,
  head: { branch: 'main', sha: 'abcdef0123456789', detached: false },
  operations: [],
  skipped: [],
  groups: {
    staged: [{ path: 'README.md', status: 'modified' }],
    changes: [{ path: 'src/a.mjs', status: 'modified' }],
    untracked: [{ path: 'notes.txt', status: 'untracked' }],
  },
}

const ROWS_DIFF = {
  missing: false,
  path: 'README.md',
  group: 'staged',
  sides: { left: 'present', right: 'present' },
  diff: {
    binary: false,
    tooLarge: false,
    identical: false,
    counts: { add: 1, del: 1, context: 0 },
    rows: [
      { type: 'del', left: { line: 1, text: 'one' }, right: null },
      { type: 'add', left: null, right: { line: 1, text: 'ONE' } },
    ],
  },
}

const emptyStatus = (extra) => ({ present: true, checked: true, reason: '', head: { branch: 'main', sha: '0123456' }, ahead: 0, behind: 0, ...extra, groups: { staged: [], changes: [], untracked: [] } })

test('the local tab renders a real status, its three groups, and both sides of one file', async () => {
  const text = await renderLocal({ status: STATUS, diff: ROWS_DIFF, open: 'README.md' })
  // The page itself, so a mount that produced nothing cannot pass silently.
  assert.match(text, /GitHub 控制台/)
  assert.match(text, /已暂存（1）/)
  assert.match(text, /未暂存（1）/)
  assert.match(text, /未跟踪（1）/)
  assert.match(text, /领先 2 · 落后 1/)
  // The two column titles come from the group being compared: HEAD → index.
  assert.match(text, /左：HEAD · 右：索引/)
  assert.match(text, /新增 1 行 · 删除 1 行/)
  // Both cells, with the old copy on the left and the new one on the right.
  assert.match(text, /1 one/)
  assert.match(text, /1 ONE/)
  assert.doesNotMatch(text, /读取中…/)
})

test('checked:false is said in words for each of the three reasons, never as a clean tree', async () => {
  // Answers copied from lib/git-local.mjs's own three returns, field for field:
  // a `no-root` one is `present: false` with no groups at all, and a bare
  // repository is `present: true`, `checked: false`, `ahead/behind: null`.
  const cases = [
    {
      reason: 'no-root',
      answer: { present: false, checked: false, reason: 'no-root', root: '', bare: false },
      copy: /宿主没有给出工作目录，绑定里也没有填/,
    },
    {
      reason: 'no-git',
      answer: { present: false, checked: false, reason: 'no-git', root: 'C:\\plain', bare: false },
      copy: /这个目录里没有 \.git/,
    },
    {
      reason: 'bare',
      answer: {
        present: true,
        checked: false,
        reason: 'bare',
        bare: true,
        root: 'C:\\bare',
        head: { branch: 'main', sha: '0123456', detached: false },
        ahead: null,
        behind: null,
        operations: [],
        skipped: [],
        groups: { staged: [], changes: [], untracked: [] },
      },
      copy: /这是个裸仓库，没有工作树可比/,
    },
  ]
  for (const item of cases) {
    const text = await renderLocal({ status: item.answer })
    assert.match(text, item.copy, `the ${item.reason} answer must be said in words`)
    assert.match(text, /未校验不等于干净/, `${item.reason} must not read as verified`)
    assert.match(text, /未校验/, `${item.reason} must not carry the 已校验 badge`)
    assert.doesNotMatch(text, /已校验/, `${item.reason} must not carry the 已校验 badge`)
    assert.doesNotMatch(text, /读取中…/, `${item.reason} must finish loading`)
    // No groups at all — including a bare answer, which does carry three empty
    // lists. See the note at the end of this file.
    assert.doesNotMatch(text, /已暂存（/, `${item.reason} must not render groups it does not have`)
  }
})

/**
 * The bare case is the one that used to slip through: `present: true` with three
 * empty groups rendered three "没有改动" under "未校验不等于干净". Not-checked and
 * checked-and-empty must never look alike, for any of the three reasons.
 */
test('an unchecked answer never prints "没有改动", for any of the three reasons', async () => {
  const answers = [
    { reason: 'no-root', answer: { present: false, checked: false, reason: 'no-root', root: '', bare: false }, copy: /宿主没有给出工作目录/ },
    { reason: 'no-git', answer: { present: false, checked: false, reason: 'no-git', root: 'C:\\plain', bare: false }, copy: /这个目录里没有 \.git/ },
    {
      reason: 'bare',
      answer: {
        present: true,
        checked: false,
        reason: 'bare',
        bare: true,
        root: 'C:\\bare',
        head: { branch: 'main', sha: '0123456', detached: false },
        ahead: null,
        behind: null,
        operations: [],
        skipped: [],
        groups: { staged: [], changes: [], untracked: [] },
      },
      copy: /这是个裸仓库，没有工作树可比/,
    },
  ]
  for (const item of answers) {
    const text = await renderLocal({ status: item.answer })
    assert.match(text, item.copy, `the ${item.reason} reason must still be said in words`)
    assert.match(text, /未校验不等于干净/, `${item.reason} must still warn that unchecked is not clean`)
    assert.doesNotMatch(text, /没有改动/, `${item.reason} must not claim an empty tree`)
    assert.doesNotMatch(text, /已暂存（|未暂存（|未跟踪（/, `${item.reason} must not render the three group headers`)
  }
})

test('a binary answer says binary and never reaches for rows', async () => {
  const text = await renderLocal({ status: STATUS, diff: { missing: false, diff: { binary: true } }, open: 'README.md' })
  assert.match(text, /二进制文件，不做行比对/)
  assert.doesNotMatch(text, /新增 \d+ 行/)
})

test('a too-large answer names the limit that was hit, and never assumes rows', async () => {
  const cases = [
    { diff: { binary: false, tooLarge: true, reason: 'bytes', limit: 1048576, bytes: 2097152 }, copy: /文件过大未比对：2097152 字节，上限 1048576/ },
    { diff: { binary: false, tooLarge: true, reason: 'lines', limit: 4000, lines: 9001, bytes: 100 }, copy: /文件过大未比对：9001 行，上限 4000/ },
    { diff: { binary: false, tooLarge: true, reason: 'edits', limit: 1500, bytes: 10, lines: 4 }, copy: /差异过多未逐行比对：超过 1500 处改动/ },
  ]
  for (const item of cases) {
    const text = await renderLocal({ status: STATUS, diff: { missing: false, diff: item.diff }, open: 'README.md' })
    assert.match(text, item.copy)
    assert.match(text, /未比对不等于相同/)
    assert.doesNotMatch(text, /新增 \d+ 行/, 'a file that was not compared must not report counts')
  }
})

test('an empty status says "没有改动" three times instead of rendering nothing', async () => {
  const text = await renderLocal({ status: emptyStatus({}) })
  assert.equal(text.split('没有改动').length - 1, 3)
  assert.match(text, /已暂存（0）/)
  assert.doesNotMatch(text, /已暂存（1）/)
})

test('an unknown ahead/behind and a detached HEAD are said in words', async () => {
  const text = await renderLocal({
    status: emptyStatus({ ahead: null, behind: null, head: { branch: '', sha: 'deadbee', detached: true } }),
  })
  assert.match(text, /未知（没有远端跟踪分支，或提交图太深）/)
  assert.match(text, /HEAD 不在任何分支上（detached）/)
  assert.match(text, /deadbee/)
})

test('a file that left its group is refused, not rendered as an empty diff', async () => {
  const text = await renderLocal({ status: STATUS, diff: { missing: true, reason: 'path', path: 'README.md' }, open: 'README.md' })
  assert.match(text, /这个文件不在刚才读到的那一组里/)
  assert.doesNotMatch(text, /未比对不等于相同|二进制文件/)
})

test('a route that answers {} is read as "no list", not as a TypeError', async () => {
  // `{}` is what a stub host, a version mismatch or a route with no body hands
  // back. The overview renders on mount, so this runs on first paint — and
  // `(discovered ? discovered.items : []).slice(...)` threw here before.
  const Page = loadClient({ ...BASE_ROUTES, discover: {} })
  await React.mount(React.createElement(Page, null))
  const text = React.text(React.getTree())
  assert.match(text, /GitHub 控制台/)
  assert.match(text, /先看本地：哪些目录可以发布/)
  assert.doesNotMatch(text, /扫描失败/)
})

/* Settled: an unchecked answer renders no groups.
 *
 * A bare repository is `present: true, checked: false, groups: { staged: [],
 * changes: [], untracked: [] }` — lib/git-local.mjs answers with three empty
 * lists, because a bare repo has no worktree to fill them. The panel used to
 * render those lists, so under the header "未校验不等于干净" the reader also saw
 * "没有改动" three times: three reassurances exactly where reassurance is the
 * last thing that is true. The group block is now gated on `checked === true`
 * (client.js, RepoLocal), so `no-root`, `no-git` and `bare` all say only why they
 * were not checked; a *checked* empty repository still says "没有改动" three
 * times, because there it is true.
 */

/* ---------------- 0.11.0: the health strip, onboarding and audit replay ------ */

/**
 * A status answer shaped like lib/health.mjs's (the route adds `health`), so the
 * strip renders from data the Host really sends rather than from a field a test
 * invented.
 */
function statusWithHealth(health) {
  return {
    version: '0.11.0',
    configured: true,
    app: { appId: 1, name: 'demo', slug: 'demo' },
    installation: { id: 7, account: 'me' },
    installations: [{ id: 7, account: 'me', accountType: 'User' }],
    installationToken: { expiresAt: new Date(Date.now() + 3600000).toISOString(), valid: true },
    publish: { branch: '', topic: 'dsh-plugin', marketIndexUrls: [] },
    auth: { kind: 'app', account: 'me', capabilities: { repoRead: true, repoWrite: true }, readOnly: false, readOnlyGate: false, readOnlySource: '' },
    compat: { version: '0.3.0-rc.1', supported: true, missing: [], degraded: [] },
    stats: { requests: 12, notModified: 3, cached: 2, rateLimited: 0 },
    limits: { core: { limit: 5000, remaining: 4990, resetAt: null } },
    repositoryCount: 2,
    workspace: { owner: '', name: '' },
    health,
  }
}

const HEALTH = {
  level: 'warn',
  items: [
    { key: 'quota', level: 'ok', remaining: 4990, limit: 5000, resetAt: null },
    { key: 'token', level: 'warn', leftMs: 9 * 60 * 1000 },
    { key: 'audit', level: 'ok', bytes: 1024, limit: 2 * 1024 * 1024 },
    { key: 'host', level: 'ok', version: '0.3.0-rc.1' },
  ],
}

const buttonWith = (label) => (node) => typeof node.props.onClick === 'function' && React.text(node) === label

test('V-01: the health strip renders all four items and offers the one fix that matters', async () => {
  const Page = loadClient({ ...BASE_ROUTES, status: statusWithHealth(HEALTH) })
  await React.mount(React.createElement(Page, null))
  const text = React.text(React.getTree())
  assert.match(text, /健康/)
  assert.match(text, /配额 4990\/5000/)
  assert.match(text, /令牌 9 分钟后到期/)
  assert.match(text, /审计 1 KB\/2\.0 MB/)
  assert.match(text, /宿主 0\.3\.0-rc\.1/)
  // The worst item is the token, so the button goes to the connection page.
  assert.match(text, /去处理/)
})

test('V-01: an unread quota says unknown, never a healthy zero', async () => {
  const health = {
    level: 'unknown',
    items: [
      { key: 'quota', level: 'unknown' },
      { key: 'token', level: 'bad', reason: 'no-connection' },
      { key: 'audit', level: 'unknown' },
      { key: 'host', level: 'unknown' },
    ],
  }
  const Page = loadClient({ ...BASE_ROUTES, status: statusWithHealth(health) })
  await React.mount(React.createElement(Page, null))
  const text = React.text(React.getTree())
  assert.match(text, /配额未知/)
  assert.match(text, /未连接/)
  assert.match(text, /审计体积未知/)
  assert.match(text, /宿主未探测/)
  // "unknown" must never be dressed as a number nobody measured.
  assert.doesNotMatch(text, /配额 0\/0/)
})

test('F-13: an audit row hands back the command that reproduces it, without a token', async () => {
  const routes = {
    ...BASE_ROUTES,
    status: statusWithHealth(HEALTH),
    audit: {
      path: '/home/audit.ndjson',
      summary: { returned: 1, refused: 0 },
      items: [
        {
          at: '2026-12-10T01:02:03.000Z',
          action: 'POST /repos/me/repo/issues',
          ok: true,
          account: 'app',
          requestId: 'A1:B2',
          ms: 210,
          replay: {
            url: 'https://api.github.com/repos/me/repo/issues',
            verb: 'POST',
            bodyRequired: true,
            requestId: 'A1:B2',
            ms: 210,
            command: "curl -X POST 'https://api.github.com/repos/me/repo/issues' -H 'Authorization: Bearer $GITHUB_TOKEN' -d @body.json",
          },
        },
      ],
    },
  }
  const Page = loadClient(routes)
  await React.mount(React.createElement(Page, null))
  assert.equal(await React.click(React.getTree(), isTab('设置')), true, 'the 设置 tab must be clickable')
  assert.equal(await React.click(React.getTree(), isTab('审计')), true, 'the 审计 sub-tab must be clickable')
  const before = React.text(React.getTree())
  assert.match(before, /重放/, 'the row must offer a replay button')
  assert.equal(await React.click(React.getTree(), buttonWith('重放')), true, 'the replay button must be clickable')
  const after = React.text(React.getTree())
  assert.match(after, /curl -X POST/)
  assert.match(after, /等价命令/)
  assert.match(after, /请求 ID A1:B2 · 耗时 210 ms/)
  assert.match(after, /@body\.json/)
  // The one promise a copied command must keep.
  assert.doesNotMatch(after, /Bearer [A-Za-z0-9]{8,}/)
})

test('V-10: the first visit to settings says where publishing went, and only once', async () => {
  const store = {
    value: null,
    getItem() {
      return this.value
    },
    setItem(key, value) {
      this.value = value
    },
  }
  const Page = loadClient({ ...BASE_ROUTES, status: statusWithHealth(HEALTH) }, { localStorage: store })
  await React.mount(React.createElement(Page, null))
  assert.equal(await React.click(React.getTree(), isTab('设置')), true, 'the 设置 tab must be clickable')
  assert.match(React.text(React.getTree()), /第一次进设置：三件事/)
  assert.equal(await React.click(React.getTree(), buttonWith('知道了')), true, 'the dismiss button must be clickable')
  assert.doesNotMatch(React.text(React.getTree()), /第一次进设置：三件事/)
  assert.equal(store.value, '1', 'dismissing must persist, or the card returns on every reload')
})

test('N-01 fallback: a host that refuses the cookie still gets a working panel', async () => {
  // The real failure, reproduced: `/bridge` answers 200 and the browser stores
  // nothing, so every `/api/*` arrives without a cookie. Before the fallback the
  // panel sat on the word "unauthorized" with no status, no health strip and a
  // bogus version. It must now recover through the fenced `/bridge/token`.
  const Page = loadClient({ ...BASE_ROUTES, status: statusWithHealth(HEALTH) }, { rejectCookie: true })
  await React.mount(React.createElement(Page, null))
  const text = React.text(React.getTree())
  assert.doesNotMatch(text, /unauthorized/)
  assert.match(text, /0\.11\.0/)
  assert.match(text, /配额 4990\/5000/)
  // And on a host that does accept the cookie, nothing asks for the fallback: the
  // token is not held by the page unless it has to be.
  const healthy = loadClient({ ...BASE_ROUTES, status: statusWithHealth(HEALTH) })
  await React.mount(React.createElement(healthy, null))
  assert.doesNotMatch(React.text(React.getTree()), /unauthorized/)
})

test('privacy mode masks the audit path and the installation id, as SELF-TEST §10 promises', async () => {
  // The promise existed in docs/SELF-TEST.md §10 ("installation id 显示为 •••") and
  // was not implemented: a real capture showed `C:\Users\…\.dsh\storages\…\audit.ndjson`
  // and `id 189378838` in the clear. A screenshot that is "safe to share" cannot
  // depend on the reader not noticing.
  const routes = {
    ...BASE_ROUTES,
    status: statusWithHealth(HEALTH),
    audit: { path: 'C:\\Users\\someone\\.dsh\\storages\\dsh-github-console\\audit.ndjson', summary: { returned: 1, refused: 0 }, items: [] },
  }
  const Page = loadClient(routes)
  await React.mount(React.createElement(Page, null))
  // The switch lives on the first-run card; without it nothing is masked.
  assert.equal(await React.click(React.getTree(), buttonWith('隐私：关')), true, 'the privacy switch must be clickable')
  assert.equal(await React.click(React.getTree(), isTab('设置')), true, 'the 设置 tab must be clickable')
  assert.equal(await React.click(React.getTree(), isTab('审计')), true, 'the 审计 sub-tab must be clickable')
  const text = React.text(React.getTree())
  assert.doesNotMatch(text, /C:\\Users\\/, 'an absolute home path survived privacy mode')
  assert.doesNotMatch(text, /id 189378838|id 7\b/, 'a raw installation id survived privacy mode')
  assert.match(text, /~~?|~\//, 'the masked path should still be shown, just masked')
})

/* ---------------- F-12: the discussions tab, rendered ---------------- */

/**
 * Answers copied field for field from what `lib/discussions.mjs` returns: the
 * client must read `totalCount` / `returned` / `pageInfo.cursor` and the shape of
 * `items[]`, and a field it invents is a field the reader never sends.
 */
const DISCUSSIONS_LIST = {
  owner: 'o',
  name: 'n',
  totalCount: 3,
  returned: 2,
  pageInfo: { cursor: 'CUR2', hasNextPage: true },
  items: [
    { id: 'D_1', number: 2, title: 'How do I publish?', closed: false, answered: false, author: 'o', category: 'Q&A', commentCount: 4, createdAt: '', updatedAt: '', url: '' },
    { id: 'D_2', number: 3, title: 'Answered one', closed: true, answered: true, author: 'b', category: 'Show and tell', commentCount: 1, createdAt: '', updatedAt: '', url: '' },
  ],
}

/**
 * Open 仓库 → (click the repository) → 讨论 and return what is on screen.
 *
 * The extra click is not decoration: `repoRef()` answers `null` until a repository
 * is selected, and a tab that silently loads nothing would make every assertion
 * below pass against an empty page.
 */
async function renderDiscussions(answer) {
  const Page = loadClient({
    ...BASE_ROUTES,
    repos: { total: 1, items: [{ fullName: 'o/n', owner: 'o', name: 'n', private: false, description: '', updatedAt: '' }] },
    // `tree` answers `readTree`'s shape, not `{items}`: clicking a repository opens
    // the file list, and a stub missing `entries` would break the page before the
    // tab under test ever renders.
    tree: { ref: 'main', returned: 0, truncated: false, entries: [] },
    discussions: answer,
  })
  await React.mount(React.createElement(Page, null))
  assert.equal(await React.click(React.getTree(), rowFor('o/n')), true, 'the repository row must be clickable')
  assert.equal(await React.click(React.getTree(), isTab('讨论')), true, 'the 讨论 tab must be a clickable tab')
  return React.text(React.getTree())
}

test('the discussions tab renders the page it read, its two states and the cursor hint', async () => {
  const text = await renderDiscussions(DISCUSSIONS_LIST)
  // The counter proves both numbers were read, not just the length of the page.
  assert.match(text, /讨论（共 3 条，已取回 2 条）/)
  assert.match(text, /#2 How do I publish\?/)
  assert.match(text, /Q&A · 未回答/)
  assert.match(text, /Show and tell · 已回答 · 已关闭/)
  // `hasNextPage` is what turns "there is more" from a guess into a sentence.
  assert.match(text, /还有更多/)
  // And the page never offers a write: the three writes live in the tool surface,
  // where the approval card can see them.
  assert.match(text, /只读：发帖 \/ 标答案 \/ 关闭请用 gh_discussions/)
})

test('a repository with no discussions says so instead of rendering an empty card', async () => {
  const text = await renderDiscussions({
    owner: 'o',
    name: 'n',
    totalCount: 0,
    returned: 0,
    pageInfo: { cursor: '', hasNextPage: false },
    items: [],
  })
  assert.match(text, /这个仓库没有讨论（或没启用 Discussions）。/)
  assert.doesNotMatch(text, /还有更多/)
})

test('the tab auto-load effect re-runs when the connection lands, not only when the tab is switched', () => {
  // The real failure (0002 §8.9): the panel was switched to 讨论 before `/api/status`
  // answered, `repoRef()` had no installation account to name a repository, so the
  // load returned early — and the effect never ran again, because `status` was not
  // one of its dependencies. The row rendered and nothing else ever loaded; the
  // screenshot run only got data by switching the tab out and back.
  //
  // Pinned as a source assertion because the race needs the status answer to land
  // *after* the tab switch, which the fake host (one settle per interaction) cannot
  // order. The behavioural half stays covered by the two tests above: once the
  // effect runs with a repository in hand, the page renders.
  assert.match(SOURCE, /\}, \[view, sub, api, repoTab, status\]\)/)
  // ... and `status` has to be declared above the effect, or the dependency array
  // reads a `const` in its temporal dead zone and every render throws.
  const statusAt = SOURCE.indexOf('const [status, setStatus] = useState(null)')
  const effectAt = SOURCE.indexOf('else if (view === \'repos\' && repoTab === \'discussions\'')
  assert.ok(statusAt > 0 && effectAt > 0, 'both the status state and the discussions branch must exist')
  assert.ok(statusAt < effectAt, 'the status state must be declared before the effect that lists it')
})

/* ---------------- F1-3: destructive preview + confirmName dialog ---------------- */

async function openRepoGit(routes) {
  const Page = loadClient({
    ...BASE_ROUTES,
    status: statusWithHealth(HEALTH),
    repos: { total: 1, items: [{ fullName: 'o/n', owner: 'o', name: 'n', private: false, description: '', updatedAt: '' }] },
    tree: { ref: 'main', return: 0, truncated: false, entries: [] },
    git: {
      record: { name: 'n', visibility: 'private', defaultBranch: 'main', archived: false },
      branches: [],
      tags: [],
      creation: { allowed: false, kind: 'app', reason: '需要 PAT', remedy: '去连接方式设置' },
    },
    ...routes,
  })
  await React.mount(React.createElement(Page, null))
  assert.equal(await React.click(React.getTree(), isTab('仓库')), true, 'the 仓库 tab must be clickable')
  assert.equal(await React.click(React.getTree(), rowFor('o/n')), true, 'the repository row must be clickable')
  assert.equal(await React.click(React.getTree(), isTab('分支与标签')), true, 'the 分支与标签 tab must be clickable')
  await React.settle()
  return Page
}

const PREVIEW_DELETE = (body) => ({
  dryRun: true,
  preview: true,
  tool: body.tool,
  action: body.action,
  destructive: true,
  level: 'A',
  target: 'o/n',
  impact: '删除仓库 o/n——不可恢复',
  undo: { capability: 'none', hint: '删除前请先克隆备份' },
  confirm: { required: true, nameRequired: true, confirmName: 'o/n' },
  wouldSend: false,
  audited: false,
  approvalAsked: false,
  notes: 'preview 只读',
})

const confirmNameInput = (node) =>
  node.type === 'input' && /输入确认名/.test(String(node.props.placeholder || ''))

test('F1-3: a destructive delete previews impact/undo, fetches a nonce, and submits only the typed confirmName', async () => {
  const calls = []
  await openRepoGit({
    preview: (body) => {
      calls.push(['preview', body])
      return PREVIEW_DELETE(body)
    },
    'write-nonce': (body) => {
      calls.push(['write-nonce', body])
      return { nonce: 'nonce-abc123', method: 'POST', route: body.route, expiresAt: '2026-12-16T00:20:00.000Z', ttlMs: 300000 }
    },
    'repo/delete': (body) => {
      calls.push(['repo/delete', body])
      return { ok: true }
    },
  })
  assert.equal(await React.click(React.getTree(), buttonWith('删除仓库…')), true, 'the delete entry must stay reachable')
  assert.equal(await React.click(React.getTree(), buttonWith('确认删除仓库')), true, 'the warning step must lead to the preview dialog')
  await React.settle()
  const shown = React.text(React.getTree())
  assert.match(shown, /确认破坏性操作/)
  assert.match(shown, /删除仓库 o\/n——不可恢复/)
  assert.match(shown, /不可撤销/)
  assert.match(shown, /删除前请先克隆备份/)
  assert.match(shown, /请输入确认名：o\/n/)
  assert.equal(calls.filter((entry) => entry[0] === 'repo/delete').length, 0, 'no write before the user confirms')
  assert.equal(calls.filter((entry) => entry[0] === 'write-nonce').length, 0, 'no nonce before the user confirms')
  assert.deepEqual(calls[0], ['preview', { tool: 'gh_repos', action: 'delete', args: { owner: 'o', name: 'n' } }])

  const confirmButton = () => React.query(React.getTree(), buttonWith('确认执行'))[0]
  assert.equal(confirmButton().props.disabled, true, 'confirm must be disabled while the input is empty')
  React.query(React.getTree(), confirmNameInput)[0].props.onChange({ target: { value: 'o/x' } })
  await React.settle()
  assert.equal(confirmButton().props.disabled, true, 'a wrong name must keep confirm disabled')
  React.query(React.getTree(), confirmNameInput)[0].props.onChange({ target: { value: ' o/n ' } })
  await React.settle()
  assert.equal(confirmButton().props.disabled, false, 'a trimmed exact confirmName enables confirm')
  assert.equal(await React.click(React.getTree(), buttonWith('确认执行')), true)
  await React.settle()
  const nonceCalls = calls.filter((entry) => entry[0] === 'write-nonce')
  const writes = calls.filter((entry) => entry[0] === 'repo/delete')
  const finalPayload = { owner: 'o', name: 'n', confirm: true, confirmName: 'o/n' }
  assert.equal(nonceCalls.length, 1, 'exactly one write-nonce request after confirmation')
  assert.equal(writes.length, 1, 'exactly one write after confirmation')
  assert.deepEqual(nonceCalls[0][1], { route: '/github-console/api/repo/delete', body: finalPayload }, 'the nonce must bind the full route and final payload')
  assert.deepEqual(writes[0][1], { ...finalPayload, nonce: 'nonce-abc123' }, 'the write must carry the one-time nonce')
  const order = calls.map((entry) => entry[0])
  assert.ok(order.indexOf('preview') < order.indexOf('write-nonce') && order.indexOf('write-nonce') < order.indexOf('repo/delete'), 'preview → write-nonce → write order')
  assert.doesNotMatch(React.text(React.getTree()), /确认破坏性操作/, 'the dialog closes after the write succeeds')
})

test('F1-3: a server refusal keeps the dialog open with its error, and cancel closes it without writing', async () => {
  const calls = []
  await openRepoGit({
    preview: (body) => {
      calls.push(['preview', body])
      return PREVIEW_DELETE(body)
    },
    'write-nonce': (body) => {
      calls.push(['write-nonce', body])
      return { nonce: 'nonce-abc123', method: 'POST', route: body.route, expiresAt: '2026-12-16T00:20:00.000Z', ttlMs: 300000 }
    },
    'repo/delete': (body) => {
      calls.push(['repo/delete', body])
      throw new Error('confirmName 必须是 "o/n"')
    },
  })
  assert.equal(await React.click(React.getTree(), buttonWith('删除仓库…')), true)
  assert.equal(await React.click(React.getTree(), buttonWith('确认删除仓库')), true)
  await React.settle()
  React.query(React.getTree(), confirmNameInput)[0].props.onChange({ target: { value: 'o/n' } })
  await React.settle()
  assert.equal(await React.click(React.getTree(), buttonWith('确认执行')), true)
  await React.settle()
  const afterError = React.text(React.getTree())
  assert.match(afterError, /confirmName 必须是 "o\/n"/, 'the server error must be shown, not swallowed')
  assert.match(afterError, /确认破坏性操作/, 'the dialog must stay open after a refusal')
  assert.equal(calls.filter((entry) => entry[0] === 'write-nonce').length, 1)
  assert.deepEqual(calls.filter((entry) => entry[0] === 'repo/delete')[0][1], { owner: 'o', name: 'n', confirm: true, confirmName: 'o/n', nonce: 'nonce-abc123' })
  assert.equal(await React.click(React.getTree(), buttonWith('取消')), true, 'cancel must be clickable')
  await React.settle()
  assert.doesNotMatch(React.text(React.getTree()), /确认破坏性操作/, 'cancel closes the dialog')
})

test('F1-3: a preview without a confirmName fails closed and opens no dialog', async () => {
  const calls = []
  await openRepoGit({
    preview: (body) => {
      calls.push(['preview', body])
      return { ...PREVIEW_DELETE(body), confirm: { required: false, nameRequired: false, confirmName: '' } }
    },
    'write-nonce': (body) => {
      calls.push(['write-nonce', body])
      return { nonce: 'nonce-abc123', method: 'POST', route: body.route, expiresAt: '2026-12-16T00:20:00.000Z', ttlMs: 300000 }
    },
    'repo/delete': (body) => {
      calls.push(['repo/delete', body])
      return { ok: true }
    },
  })
  assert.equal(await React.click(React.getTree(), buttonWith('删除仓库…')), true)
  assert.equal(await React.click(React.getTree(), buttonWith('确认删除仓库')), true)
  await React.settle()
  assert.match(React.text(React.getTree()), /预览没有返回确认名，操作已取消/)
  assert.doesNotMatch(React.text(React.getTree()), /确认破坏性操作/)
  assert.equal(calls.filter((entry) => entry[0] === 'repo/delete').length, 0)
  assert.equal(calls.filter((entry) => entry[0] === 'write-nonce').length, 0)
})

test('F2: NONCE_EXPIRED keeps the dialog open with a clear hint and never silently fetches a second nonce', async () => {
  const calls = []
  await openRepoGit({
    preview: (body) => {
      calls.push(['preview', body])
      return PREVIEW_DELETE(body)
    },
    'write-nonce': (body) => {
      calls.push(['write-nonce', body])
      return { nonce: 'nonce-expired', method: 'POST', route: body.route, expiresAt: '2026-12-16T00:20:00.000Z', ttlMs: 300000 }
    },
    'repo/delete': (body) => {
      calls.push(['repo/delete', body])
      throw Object.assign(new Error('nonce expired'), { code: 'NONCE_EXPIRED', status: 409 })
    },
  })
  assert.equal(await React.click(React.getTree(), buttonWith('删除仓库…')), true)
  assert.equal(await React.click(React.getTree(), buttonWith('确认删除仓库')), true)
  await React.settle()
  React.query(React.getTree(), confirmNameInput)[0].props.onChange({ target: { value: 'o/n' } })
  await React.settle()
  assert.equal(await React.click(React.getTree(), buttonWith('确认执行')), true)
  await React.settle()
  const shown = React.text(React.getTree())
  assert.match(shown, /确认已过期，请关闭弹窗后重新点击并再次输入确认名/, 'the expiry hint must be clear and actionable')
  assert.match(shown, /确认破坏性操作/, 'the dialog must stay open so the user can retry after re-confirming')
  assert.equal(calls.filter((entry) => entry[0] === 'write-nonce').length, 1, 'no automatic silent nonce re-issue')
  assert.equal(calls.filter((entry) => entry[0] === 'repo/delete').length, 1, 'no automatic replay of the write')
})

test('F2: a non-destructive append write still submits directly without write-nonce', async () => {
  const calls = []
  await openRepoGit({
    'write-nonce': (body) => {
      calls.push(['write-nonce', body])
      return { nonce: 'should-not-be-used', method: 'POST', route: body.route, expiresAt: '2026-12-16T00:20:00.000Z', ttlMs: 300000 }
    },
    'git/tag/create': (body) => {
      calls.push(['git/tag/create', body])
      return { ok: true }
    },
  })
  const tagInput = React.query(React.getTree(), (node) => node.type === 'input' && /新标签名/.test(String(node.props.placeholder || '')))[0]
  assert.ok(tagInput, 'the tag name input must be visible')
  tagInput.props.onChange({ target: { value: 'v1.0.1' } })
  await React.settle()
  assert.equal(await React.click(React.getTree(), buttonWith('创建标签')), true)
  await React.settle()
  assert.equal(calls.filter((entry) => entry[0] === 'write-nonce').length, 0, 'append writes must not request a nonce')
  const creates = calls.filter((entry) => entry[0] === 'git/tag/create')
  assert.equal(creates.length, 1)
  assert.deepEqual(creates[0][1], { owner: 'o', name: 'n', tag: 'v1.0.1' })
})
