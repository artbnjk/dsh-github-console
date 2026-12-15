/**
 * Consistency check for the bundle. Fails when the tool count in README or the
 * locale files drifts from the tools actually registered in index.js, and when
 * either file no longer parses.
 *
 *   node scripts/check.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'
import { hostSource } from './host-source.mjs'

const root = path.resolve(import.meta.dirname, '..')
const problems = []
const notes = []

function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8')
}

// The host half is index.js plus lib/*.mjs (D-03); assert against all of it.
const host = hostSource(root)
const client = read('client.js')

// index.js is an ES module (dynamic import parses and evaluates its top level,
// which only declares functions); client.js is a classic script.
try {
  await import(pathToFileURL(path.join(root, 'index.js')).href)
  notes.push('index.js: parses')
} catch (error) {
  problems.push(`index.js: ${error.message}`)
}
try {
  new vm.Script(client, { filename: 'client.js' })
  notes.push('client.js: parses')
} catch (error) {
  problems.push(`client.js: ${error.message}`)
}

// F3-2 (0012): client.js is generated from client-src/*.js in filename order.
// Hand edits to client.js are rejected; edit the fragments and rebuild.
try {
  const builder = await import(pathToFileURL(path.join(root, 'scripts', 'build-client.mjs')).href)
  const assembled = builder.assembleClient()
  if (assembled.text !== client.replace(/^\uFEFF/, '')) {
    problems.push('client.js: differs from client-src/*.js concatenation (run node scripts/build-client.mjs)')
  } else {
    notes.push(`client.js: matches ${assembled.files.length} client-src fragments`)
  }
} catch (error) {
  problems.push(`client.js concat: ${error.message}`)
}

const tools = [...host.matchAll(/^\s{4}name: '((?:gh|plugin)_[a-z_]+)'/gm)].map((match) => match[1])
const unique = [...new Set(tools)]
if (!unique.length) problems.push('index.js: no tool registrations found')
notes.push(`tools registered: ${unique.length}`)

const pkg = JSON.parse(read('package.json'))
if (pkg.version !== host.match(/PLUGIN_VERSION = '([^']+)'/)[1]) {
  problems.push(`version mismatch: package.json ${pkg.version} vs index.js`)
}

// D-03 safety net: the 41 tool definitions are captured from the running module
// (apply() against a stub host) and compared verbatim with the fixture, so the
// module split cannot rename a tool, drop one, or edit a schema by accident.
try {
  const snapshot = await import(pathToFileURL(path.join(root, 'scripts', 'tools-snapshot.mjs')).href)
  const result = await snapshot.checkSnapshot()
  if (!result.ok) {
    for (const problem of result.problems) problems.push(`tools snapshot: ${problem}`)
  } else {
    notes.push(`tools snapshot: ${result.count}/${result.count} identical`)
  }
} catch (error) {
  problems.push(`tools snapshot: ${error.message}`)
}

// Compatibility gate: the host evaluates engines.dsh with { includePrerelease:
// true }, so an upper bound is the only thing that keeps the next minor out —
// ">=0.3.0-rc.1 <0.4.0" would still admit 0.4.0-rc.1.
const enginesRange = pkg.engines && pkg.engines.dsh
if (typeof enginesRange !== 'string' || !/<\s*0\.4\.0-0\s*$/.test(enginesRange.trim())) {
  problems.push(`package.json: engines.dsh needs the upper bound "<0.4.0-0" (got ${JSON.stringify(enginesRange)})`)
} else {
  notes.push(`engines.dsh: ${enginesRange.trim()}`)
}

// The bundle's own verdict must agree with that gate, or the status page would
// claim compatibility for a version the host refuses to load.
try {
  const compat = await import(pathToFileURL(path.join(root, 'lib', 'compat.mjs')).href)
  if (typeof compat.hostCompatible !== 'function' || typeof compat.probeHost !== 'function') {
    problems.push('lib/compat.mjs: hostCompatible/probeHost missing')
  } else {
    for (const [version, expected] of [
      ['0.3.0-rc.1', true],
      ['0.3.0', true],
      ['0.3.1', true],
      ['0.3.0-alpha.1', false],
      ['0.2.2-rc.5', false],
      ['0.4.0', false],
    ]) {
      if (compat.hostCompatible(version) !== expected) {
        problems.push(`lib/compat.mjs: hostCompatible('${version}') should be ${expected}`)
      }
    }
    notes.push('lib/compat.mjs: hostCompatible agrees with engines.dsh')
  }
} catch (error) {
  problems.push(`lib/compat.mjs: ${error.message}`)
}

try {
  const hosts = await import(pathToFileURL(path.join(root, 'lib', 'hosts.mjs')).href)
  if (typeof hosts.parseHosts !== 'function' || hosts.parseHosts('127.0.0.1 api.github.com', 'api.github.com') !== '127.0.0.1') {
    problems.push('lib/hosts.mjs: parseHosts does not return the mapped address')
  }
} catch (error) {
  problems.push(`lib/hosts.mjs: ${error.message}`)
}

/* ---------------- D-08: the token compare must be constant time ---------------- */

// The helper exists, behaves, and is what the panel gate calls. The substring
// search below is deliberately blunt: it catches the old comparison reappearing
// anywhere in the host half (index.js plus lib/*.mjs), including a new route.
try {
  const secure = await import(pathToFileURL(path.join(root, 'lib', 'secure.mjs')).href)
  if (typeof secure.safeEqual !== 'function') {
    problems.push('lib/secure.mjs: safeEqual is missing')
  } else if (secure.safeEqual('a'.repeat(64), 'a'.repeat(64)) !== true || secure.safeEqual('a', 'a'.repeat(64)) !== false) {
    problems.push('lib/secure.mjs: safeEqual does not compare tokens the way the gate expects')
  } else {
    notes.push('lib/secure.mjs: safeEqual (constant-time, digest-first) in place')
  }
} catch (error) {
  problems.push(`lib/secure.mjs: ${error.message}`)
}
if (host.includes('!== expected')) {
  problems.push('host half: a bridge token is compared with !== (D-08 wants lib/secure.mjs safeEqual)')
}
if (!/safeEqual\(bearerToken\(request\), expected\)/.test(read('lib/panel.mjs'))) {
  problems.push('lib/panel.mjs: the /api/ gate does not call safeEqual()')
}

// The tool count must be read from the sentence that *lists* the tools, not from
// `readme.includes('N 个')`: that substring also matched "21 个 A 级动作" further
// down, so a README claiming 20 tools stayed green while the code registered 21
// (measured in the Projects v2 batch). One pattern per language, and the failure
// message names the number, the file and the count the code registers.
for (const [file, pattern] of [
  ['README.md', /Agent 工具（\*\*(\d+) 个\*\*/],
  ['README.en.md', /Agent tools \(\*\*(\d+)\*\*/],
]) {
  const declared = pattern.exec(read(file))
  if (!declared) {
    problems.push(`${file}: the tool-list sentence (Agent 工具（**N 个**） / Agent tools (**N**)) is missing`)
  } else if (Number(declared[1]) !== unique.length) {
    problems.push(`${file}: the tool list says ${declared[1]} tools, code registers ${unique.length}`)
  }
}

for (const locale of ['locale/zh.json', 'locale/en.json']) {
  const text = read(locale)
  const declared = /(\d+)\s*(?:个\s*)?gh_\*/.exec(text) || /(\d+)\s+gh_\*/.exec(text)
  if (!declared) {
    problems.push(`${locale}: no "<n> gh_*" count in meta.description`)
  } else if (Number(declared[1]) !== unique.length) {
    problems.push(`${locale}: says ${declared[1]} tools, code registers ${unique.length}`)
  }
}

// Guard rails from the audit: every capability gate must exist, and the token
// refresh path must not assume an App installation.
for (const marker of ['READ_ONLY', 'NO_CAPABILITY', 'appendAudit', 'isDeniedFile', 'persistLocalIndex']) {
  if (!host.includes(marker)) problems.push(`index.js: missing audit marker ${marker}`)
}
if (/const token = await installationToken\(\)\n\s*\/\/ The archive/.test(host)) {
  problems.push('index.js: runLog still assumes an installation token')
}

/* ---------------- D-03: the module split must hold ---------------- */

/**
 * Line ceilings. The plan's §3.1 table is the source, except where the verbatim
 * code is larger than the estimate that produced it — createGithub() alone is
 * 1,485 lines (plan: 900), createTransport() is 305 (plan: 450 for the whole
 * http module) and the 41 tool literals are 1,062 (plan: 900). Those three
 * ceilings are set to the measured size plus a small margin instead of being
 * left red; the numbers are listed here so the next edit sees the real budget.
 *
 * These are tripwires, not targets: when a batch outgrows one, the code moves to
 * a new module (D-03 keeps the graph acyclic) instead of the number moving. Batch
 * B4 did exactly that — lib/install.mjs (D-07 resolution) and lib/assets.mjs
 * (tarball + release uploads) were split out, so lib/gh.mjs and lib/publish.mjs
 * stayed inside their original ceilings.
 *
 * 0.10.1 raised lib/gh.mjs 1640 → 1680 for D-14 (an expired OAuth token is refused
 * instead of being offered, plus the status summary). That is a registered
 * exception, not a habit: the next addition to this file should split the OAuth
 * cluster into lib/oauth.mjs (token, refresh, status, device flow), which is where
 * gh.mjs gets back under the old ceiling.
 */
const LINE_LIMITS = {
  'index.js': 300,
  'lib/context.mjs': 160,
  // 640 → 560: this file sat at exactly 640/640, so the next network change had
  // nowhere to land. The error shapes and the diagnostics moved out instead of
  // raising the number (D-03's rule: the code moves, the ceiling does not): that
  // split took GhError, errorMessage, describeFetchFailure, describeDns, the
  // PRE_SEND_FAILURES table, bypassDecision and describeHost to lib/http-debug.mjs.
  // What stays here is the transport itself — sockets, proxy, DNS override, CA,
  // timeouts, throttle, route order and the retry decision — so the ceiling still
  // protects one responsibility. Measured 552/560; the margin is for that network
  // work, not for a second judgement of "may this request leave".
  'lib/http.mjs': 560,
  // The diagnosis half of the old lib/http.mjs, split out when that file had no
  // line left: the error class, the message helper, the failure → code / hint
  // mapping, the DNS description, the pre-send certificate table and the bypass
  // decision that reads it. It names a failure and never decides whether a request
  // may leave — `transport.request(` must not appear here, and rawRequest() stayed
  // behind in lib/http.mjs because scripts/acceptance.mjs A05 reads the route order
  // by slicing the host source up to that declaration, and this module sorts
  // before http.mjs. Measured 132/200; the margin is for the next accelerator shape
  // a user reports (a resolver that lies, a CA that expired), not for a second
  // definition of "network failure".
  'lib/http-debug.mjs': 200,
  'lib/gh.mjs': 1680,
  // The issue / pull request conversation face, split out of lib/gh.mjs while that
  // file sat at 1,679/1,680 with nine responsibilities in one closure: list, open,
  // comment, merge, review, edit and the read-only board. It reaches GitHub only
  // through the `call()` injected by createGithub, so the read-only fence, the
  // capability matrix and the audit row are untouched — what moved is the closure,
  // not a decision. Measured 234; the margin is for F-08's merge gate (a rule that
  // has to read the pull before it merges) and F-11's label / milestone arms.
  'lib/gh-conversation.mjs': 300,
  // The Actions face, same split and the same `call()` seam: runs, re-run,
  // workflows, a named dispatch and the log tail. `runLog()` keeps its fetch in
  // lib/gh.mjs (`readRunLogArchive`) because a log download is a signed-objects
  // redirect that needs `cfg.baseUrl` and the transport; only the shaping moved.
  // Measured 92; the margin is for the run / job detail a panel route will ask
  // for, not for a second endpoint family.
  'lib/gh-actions.mjs': 120,
  'lib/publish.mjs': 850,
  'lib/install.mjs': 300,
  'lib/assets.mjs': 200,
  'lib/npm.mjs': 480,
  'lib/market.mjs': 480,
  'lib/jobs.mjs': 320,
  // The panel reached 950/950 with both the page routes and the `/api/*` table
  // inside it, because five route batches (V-05, V-07, N-01, Z-04, G-06) each
  // added arms next to the fence. Raising 950 would only have moved the same red
  // one batch later, so the surface split instead: the bodies went to
  // lib/panel-routes.mjs and lib/panel-pages.mjs and this file shrank to 358.
  //
  // The ceiling stays high on purpose — the margin is for the route-admission
  // cluster that cannot live anywhere else (PUBLIC_ROUTES, the host route auth
  // selector wiring, the bridge token transport, the `/api/*` credential check
  // and the `usingApproval` wrapper, whose order is 0004 §6.1's invariant), not
  // for route arms. A new route arm
  // belongs in lib/panel-routes.mjs; if this file grows past the fence's own
  // needs, the split was wrong.
  'lib/panel.mjs': 700,
  // The `/api/*` dispatch table, one exact-match arm per route plus the proposal
  // regex arm that must stay last. Measured 511 after the split. The margin is
  // for the F-group panel routes (F-02b's dirty-check answer, docs/decisions/0007
  // §4.3) — arms, not logic: every rule these arms apply still lives in
  // lib/gh.mjs, and this module decides nothing about whether a request may
  // reach it.
  'lib/panel-routes.mjs': 640,
  // F2 (0011): the one-shot write-nonce service and the confirm-name helper
  // moved out of lib/panel-routes.mjs so the table stayed under its 640 ceiling.
  'lib/panel-nonce.mjs': 240,
  'lib/panel-confirm.mjs': 50,
  // D2 of the round-3 handoff, done in the F-12 batch because the table reached
  // 635/640 and the discussions arm needed the room: the market index builder
  // (47 lines) and the probe arm moved here. They are arm *bodies*, not a second
  // dispatch table — the route strings stay in lib/panel-routes.mjs and every
  // request still leaves through `gh.call()`. Measured 81; the margin is the next
  // arm body that outgrows a three-line call.
  'lib/panel-routes-publish.mjs': 150,
  // The page surface (setup, callback, oauth/callback, device, locale, icon and
  // the anonymous market index). Measured 223. It holds no credential and no
  // fence, so the margin is for the next HTML answer, not for a second decision
  // point — the host fence and the `/api/*` gate both stay in lib/panel.mjs.
  'lib/panel-pages.mjs': 300,
  // V-01: the console's own health (quota / token renewal / audit size / host
  // verdict) and the status route's whole answer. It is a new module rather than
  // a few lines in lib/panel-routes.mjs for the reason that file's own comment
  // gives: the dispatch table was at 634/640, and a builder folded into an arm
  // makes the table stop being a table. Measured 178; the margin is for the
  // second consumer (gh_status could carry the same item list) and the metric a
  // panel user asks for next, not for a second judgement of what "bad" means.
  'lib/health.mjs': 200,
  // F-15: the 24 KB ceiling on a tool result. Its own module because it is a pure
  // algorithm over JSON (no host, no network, no credential) that three call sites
  // share, and because lib/tools.mjs has three lines left. Measured 225; the margin
  // is for the options a second caller needs (a byte budget per tool, say), not for
  // a second definition of "truncated".
  'lib/budget.mjs': 245,
  // F-13: an audit row as a command you can re-run. Pure string shaping, no
  // imports, so the "no token, no body" promises are unit-testable. Measured 70.
  'lib/replay.mjs': 90,
  // B5 grew the tool surface by two features (D-12 approval, D-13 idempotency):
  // five optional parameters, eight rewritten descriptions, the extra `confirm`
  // on two plugin tools and the approval wrapper in `register`. The shared front
  // door moved out to lib/idempotency.mjs (`createWriteOnce`) *first*, which took
  // 19 lines back out of this file (1,168 → 1,149); the rest of the growth is
  // parameters and description text, and the ceiling keeps a ~20-line margin.
  //
  // The 41→18 collapse (docs/decisions/0002) then shrank the surface but grew the
  // text: 18 tools carry 15 rewritten descriptions plus the net-new actions, so
  // the module split in three instead of raising this number. Measured 314.
  'lib/tools.mjs': 350,
  // D-group split (round 3): the register seam — defaults, the approval channel and
  // the F-15 budget — moved out of lib/tools.mjs when that file had three lines
  // left. It is the one place all tools pass through, so it earned its own file
  // rather than a raise. Measured 53.
  'lib/tools-register.mjs': 90,
  // D-group split (round 3): the proposal read projection (0004 §5/§7.7) out of
  // lib/proposals.mjs at 695/700. The projection is the part that grows; the state
  // machine does not. Measured 89.
  'lib/proposals-view.mjs': 120,
  // The repository half of the same surface: eight tools since gh_repos moved to
  // lib/tools-git.mjs and gh_pulls to lib/tools-pulls.mjs. The margin is for the
  // parameters a future read needs, not for logic — every rule these tools apply
  // lives in lib/gh.mjs. The F-group P1 writes that land here are F-11's label /
  // milestone actions on gh_issues; F-08's merge gate follows gh_pulls into its
  // own file instead.
  'lib/tools-repo.mjs': 500,
  // gh_pulls, split out of lib/tools-repo.mjs (498/500) rather than raising that
  // ceiling: eight actions with a paragraph each, and F-08's merge gate adds a
  // parameter to `merge` next. It registers through the same `register` and the
  // same `scoped` wrapper handed in by lib/tools-repo.mjs, so the approval wrapper
  // and the F-02a workspace default cannot differ between the files. Measured 121.
  'lib/tools-pulls.mjs': 200,
  // The git-object half of that surface (gh_repos). Split out of
  // lib/tools-repo.mjs rather than raising *its* ceiling: gh_repos carries one
  // paragraph and one enum value per action, and the refs / repository-record
  // actions land here next, so the margin is for description text. Measured 57.
  'lib/tools-git.mjs': 200,
  // What both repository modules refuse with: `confirm`, the missing-argument
  // list and the F-02a workspace default. It is a leaf (imports nothing) so the
  // two files cannot word the same refusal differently. Measured 40.
  'lib/tool-kit.mjs': 90,
  // F3-1 (0.14.0) verbatim splits: gh.mjs → gh-audit.mjs, publish.mjs →
  // publish-release.mjs, proposals.mjs → proposals-core.mjs (originals re-export;
  // old ceilings unchanged). F3-2 splits client.js sources into client-src/*;
  // client.js is the deterministic concatenation checked below.
  'lib/gh-audit.mjs': 130,
  'lib/publish-release.mjs': 120,
  'lib/proposals-core.mjs': 200,
  'client-src/00-prelude.js': 340,
  'client-src/10-ui.js': 600,
  'client-src/20-dialog.js': 150,
  'client-src/30-repo.js': 560,
  'client-src/40-console-state.js': 720,
  'client-src/50-console-actions.js': 640,
  'client-src/60-console-views-a.js': 620,
  'client-src/70-console-views-b.js': 540,
  'client-src/80-page-apply.js': 100,
  'client.js': 3900,
  // F1-2 split the confirmation-name guard out of lib/tools-register.mjs; F1-1/F1-2
  // split the pure field helpers and table-query functions out of
  // lib/destructive.mjs so its 550-line ceiling stayed untouched (0010).
  'lib/tool-confirm.mjs': 60,
  'lib/destructive-fields.mjs': 220,
  'lib/destructive-query.mjs': 220,
  // F1-4 moved revertPull() out of lib/refs.mjs (verbatim, re-exported from
  // refs.mjs) when the recorded-sha undo fields pushed refs.mjs past 260.
  'lib/refs-revert.mjs': 140,
  // F-04: branches, tags, branch protection and the default branch. Path builders
  // over gh.call() plus the two conditions the gate cannot judge (the default
  // branch and a protected branch may not be deleted). Measured 205.
  'lib/refs.mjs': 260,
  // F-03: the repository record (rename, visibility, archive, delete) and the one
  // gap an installation token cannot close. Measured 141.
  'lib/repo-admin.mjs': 200,
  // F-11: the label and milestone taxonomy — seven endpoints, none of them
  // issue-scoped, plus the shapes that carry a milestone's progress. It is its own
  // module for the same reason lib/refs.mjs is: lib/gh-conversation.mjs had 66
  // lines left and F-08's merge gate claims them, and folding a second domain into
  // that file would put "where is the issue logic" back to two answers. Measured
  // 194; the margin is the label list read (the taxonomy is browsable next) and
  // the due-on parsing, not a second decision point — every request still leaves
  // through `gh.call()`.
  'lib/labels.mjs': 210,
  // F-06: an issue's timeline and a pull request's review threads. Split out of
  // lib/gh.mjs (1,675/1,680) rather than raising *that* ceiling, because this is
  // the one place in the bundle that speaks GraphQL — REST has no endpoint for
  // resolving a thread, and the PRRT_ id only exists in GraphQL. Keeping the
  // exception in one small file is what lets "gh.call() is the single exit" stay
  // literally true while a second API shape exists. Measured 189; the margin is
  // for the pagination first: 100 threads / 50 comments is one page.
  'lib/threads.mjs': 230,
  // F-12: the discussions face — the bundle's second (and last) module that names
  // GraphQL, because REST publishes no endpoint for Discussions at all. It exists
  // instead of growing lib/gh.mjs for the reason lib/threads.mjs does: keeping the
  // exception in one small file is what lets "gh.call() is the single exit" stay
  // literally true. Measured 314, of which the five constant documents are ~70;
  // the margin is the category read and the second page of comments.
  'lib/discussions.mjs': 380, // 340 → 380 (0002 §8.4 predicted "near 340"): the two new constant documents + the category/id lookup `create` needs, measured 378
  // F-12: gists — five REST endpoints over the account, plus the PAT_REQUIRED gap
  // an installation token cannot close. Measured 162; the margin is the pagination
  // a second page needs, not a second decision point.
  'lib/gists.mjs': 200,
  // F-12: the two definitions themselves (0002 §8). Split out of lib/tools-repo.mjs,
  // which measured 431/500 before this batch, instead of raising that ceiling — the
  // same move lib/tools-git.mjs and lib/tools-pulls.mjs already made. Measured 139;
  // the margin is description text.
  'lib/tools-social.mjs': 200,
  // F-12's second half: Projects v2 (0002 §8.10). The bundle's third module that
  // names GraphQL (after lib/threads.mjs and lib/discussions.mjs), same exception —
  // every request still leaves through `gh.call()`, so `scripts/gates.mjs`'s
  // `transport.request(` allow-list does not grow. Measured 445, of which the five
  // constant documents are ~60 and `boxValue()` / the field-value projection ~60;
  // the margin is for the six GitHub-side unknowns in §8.10.6 (an option-name
  // lookup, a value type this projection does not read yet), not for a second
  // judgement of "readable".
  'lib/projects.mjs': 480,
  // The one definition itself: 94 lines measured, mostly the paragraph that has to
  // say "repository-level only", "Projects permission", "remove loses field values"
  // and "previous is only readable on five field types" — 0002 §8.10.7 makes those
  // four sentences part of the contract, so the margin is description text.
  'lib/tools-projects.mjs': 140,
  // The publishing half: three tools, measured 303.
  'lib/tools-plugin.mjs': 340,
  'lib/discover.mjs': 260,
  // F-01: the command registry. Definitions in, plain data out — no network, no
  // state — so the palette (and F-16's `:` / `/` line later) read one generator
  // instead of a hand-written list that drifts silently. Measured 156; the margin
  // is for the fields a second surface needs, not for a second list.
  'lib/commands.mjs': 240,
  // F-01: four search wrappers over gh.call(). Thin on purpose — every rule
  // (read-only gate, capability matrix, audit) stays behind call(), so the only
  // thing this file may grow is a scope. Measured 110.
  'lib/search.mjs': 180,
  'lib/pure.mjs': 400,
  'lib/collect.mjs': 200,
  'lib/compat.mjs': 150,
  'lib/hosts.mjs': 120,
  'lib/secure.mjs': 60,
  'lib/approval.mjs': 230,
  // The judgement table (docs/decisions/0003) replaced the eight-name list. It is
  // data, not logic: 19 rows, each carrying both spellings, the condition and the
  // reason text the approval card reads. The ceiling keeps a margin for the rows
  // the tool-surface batch will add, not for logic — matching, resolution and the
  // asksFor generator are the ~90 lines at the bottom.
  //
  // 0.10.3 raised this 450 → 470 for the four `gh_repos` write rows (F-03/F-04).
  // The table is data, not logic: each new tool action needs its own row because
  // `matches()` keys on `tool` + `action`, so the ceiling grows with the surface
  // it describes. Splitting the table would make "where is the judgement table"
  // have two answers, which 0003 §0 forbids.
  //
  // The F-group P1 batch raised this 470 → 520 for its three write rows (F-07
  // secrets, F-08's merge gate, F-11 labels / milestones). The split that solved
  // lib/gh.mjs above is not available here, for two independent reasons:
  //
  //   1. These are *data*, not behaviour. Every row is one `{tool, action, cond,
  //      level}` record and `matches()` locates it by `tool` + `action`, so three
  //      new tool actions are three new rows no matter which file they sit in.
  //   2. A lib/judgement-table.mjs imported from here is structurally impossible:
  //      this file is in `PURE_MODULES` (scripts/check.mjs:391) and that set may
  //      import `node:` only (scripts/check.mjs:399). Dropping it from the set
  //      would buy the split at the price of "the table is unit-testable with no
  //      host at all" (lib/destructive.mjs:3-5, lib/pure.mjs:1-7), which is the
  //      property that makes a judgement table worth having.
  //
  // The 50-line margin is for those write rows — `parse`, `resolve`, `asksFor`
  // and the intent builders at the bottom are ~90 lines and none of them grows.
  //
  // F-07b raised this 520 → 550 for `secret-set`. Two rows, not one,
  // because the harm has two cases and they have different levels: overwriting an
  // existing secret destroys a value nobody can read back (A), while creating a
  // name that did not exist destroys nothing (C). The split that solved
  // lib/gh.mjs above is still not available here, for the two reasons recorded
  // above: the rows are data, and this file is in `PURE_MODULES`, so a
  // judgement-table module beside it is structurally impossible.
  //
  // **The second raise (470 → 520 → 550) was the last one, because D6 did the move
  // this comment used to ask for.** The growth used to be one `intent` closure per
  // `A` row; the table now carries its words as data — `says: {reason, display}`
  // templates over the values `values()` derives, with one loop building the
  // closure — so a row costs its own sentence and nothing else. Measured 456/550
  // once D6 landed, and 472/550 after the Projects v2 / discussion-delete batch, so
  // 550 is enough for the next batch as well. If the rows ever reach it again, the
  // answer is still to make more of a row data, not to move this number: matching,
  // resolution and `asksFor` at the bottom are the ~90 lines that cannot.
  'lib/destructive.mjs': 550,
  // F-07b: the SealedBox. Salsa20 / HSalsa20 / Poly1305 / XSalsa20-Poly1305,
  // BLAKE2b with a chosen digest length and the seal/open pair — ~110 lines of
  // that are the arithmetic, the rest is why each layer exists and which vector
  // pins it. Its own module because nothing else in the bundle needs a cipher,
  // and because it is in `PURE_MODULES` below: `node:crypto` and nothing else, so
  // every layer is testable against libsodium's published vectors with no host.
  'lib/nacl-sealed.mjs': 380,
  // F-07/F-07b: the Actions settings half of `gh_repos` — the six actions, their
  // parameters, the description paragraph and the dispatch arm. It is not a
  // second registration: `gh_repos` is one tool, so what moved is the data that
  // did not fit in lib/tools-git.mjs's 200-line ceiling (which went 198 → 162).
  'lib/tools-settings.mjs': 160,
  // The proposal ledger (docs/decisions/0004): the event file, the fold, the
  // blocking append, the 8-state machine, the nonce verification and the three
  // entry points the panel and the future gh_approvals tool call. It is
  // deliberately its own module — lib/idempotency.mjs hard-codes a record shape
  // and swallows append failures, which is the opposite of what a permission
  // ledger needs. Measured 495, then 533 after the panel read path landed:
  // `listForPanel` plus the in-memory plaintext map are what let a human approve
  // a proposal an agent queued (0004 §6.3 step 3), while the agent-side `list`
  // keeps stripping the nonce.
  //
  // 0.10.3 raised this 545 → 610, and then 610 → 700, both for G-06, the undo
  // window (0004 §7). Like the lib/gh.mjs exception above, that is a registered
  // exception and not a habit.
  //
  // **The estimate in 0004 §7.8 was wrong by 2.5×, and that is worth recording so
  // the next plan does not trust it.** §7.8 says this section needs "about 65
  // lines" and that 610 would hold it. Measured: 533 → 695, i.e. **+162 lines**.
  // Nothing in the implementation was padding — the two-phase nonce, the eight
  // failure modes, the three crash-safety segments, the unknown-state guard, the
  // evict exception, the three `view()` fields, the panel-side plaintext nonce and
  // the `UNDOABLE` projection are all written down in §7.1–§7.7. Plan from the
  // contract's behaviour list, not from its line estimate.
  //
  // The undo path is NOT a second responsibility, which is why it is still not
  // split out: it is the same ledger, the same fold and the same append, answering
  // one more question about a record that already exists. §7.3 in particular keeps
  // undo OUT of the state machine (8 states, 9 transitions, unchanged), so nothing
  // here widens the fold — and the "one file grew a second job" rule this table
  // defends (D-03) therefore does not apply. Splitting it would parameterise
  // `records` / `append` / `commit` / `audit` / `undoNonces` across a module
  // boundary and put the crash-safety ordering in two files.
  'lib/proposals.mjs': 700,
  // Measured 354. The growth is the D-13 revision: the two write policies (a fast
  // Git Data bucket and a duplicate-sensitive one) plus their pair factory, the
  // `writeKind()` classification that picks between them, and oncePerKey() with
  // the ledger behind it. The ceiling keeps a ~15-line margin.
  'lib/idempotency.mjs': 370,
  // The repository context (docs/decisions/0007): which `owner`/`name` a tool call
  // defaults to when the caller omits them, persisted in one credential slot. It is
  // deliberately its own module — lib/context.mjs has 8 lines of budget left and
  // this is stateful business logic, not host-facing constants. **Estimated ~100;
  // the module does not exist yet, so this ceiling is registered before the code
  // so the first implementation cannot grow unbounded.** The margin covers the
  // F-02b dirty-check hook, which lands after F-09 (docs/decisions/0007 §4.3) and
  // adds the git-view adapter call plus the `reasons` array, not logic of its own.
  'lib/workspace.mjs': 130,
  // F-09a: the local git reader (docs/decisions/0007 §4.4). Two modules, not one,
  // because they answer different questions: git-pack.mjs knows how object bytes
  // are framed (loose, packfile, OFS/REF delta, the index's delta chains) and
  // git-read.mjs knows which files `.git/` holds (`HEAD`, refs, config, index,
  // worktree). Measured 337 and 282; the margin is for the format arms still
  // unproven on this machine (index v4 in the wild, `.idx` v1, a thin pack) and
  // not for a second responsibility — nothing here decides "dirty".
  //
  // git-pack.mjs is in `PURE_MODULES` below: it imports `node:` only, so the
  // delta decoder — the part with the worst failure mode — is unit-testable with
  // no host and no repository.
  'lib/git-pack.mjs': 370,
  'lib/git-read.mjs': 310,
  // The untracked walk and the `.gitignore` rules it obeys, split out of
  // lib/git-status.mjs at 435/440 so the F-09a defect batch had room in that
  // file. A new ceiling for a new module, not a raise: measured 112.
  'lib/git-untracked.mjs': 130,
  // F-09a's view and F-02b's gate (0007 §4.2): staged / unstaged / untracked with
  // paths, ahead / behind, the interrupted operation, the stash, and
  // `dirtyReasons()` → #1–#5. Measured 397. The margin is for the panel's read
  // path (F-09b) and for the ahead/behind walk, which today stops honestly at
  // "unknown" instead of guessing.
  'lib/git-status.mjs': 440,
  // F-09b: the line diff behind the panel's side-by-side view. Its own module, and
  // not a few lines inside lib/git-status.mjs, for three reasons: git-status.mjs
  // has 46 lines of room and the algorithm needs more; it must stay *pure* (no
  // fs) so the walk is testable with two strings and no repository; and
  // lib/git-read.mjs had **one** line left, so the diff could not live beside the
  // reader either. Measured 238. The ceiling is new, not a raise, and the margin
  // is for the options a second caller (the tool surface, or a commit diff) needs
  // — not for a second algorithm: the answer set (binary / not compared / rows)
  // is fixed.
  'lib/git-diff.mjs': 300,
  // F-09b: the two sides of one file — HEAD's blob, the index's blob, the worktree
  // file — assembled for the panel and handed to lib/git-diff.mjs. It is not in
  // lib/git-status.mjs because that file answers "is this dirty" without ever
  // reading content (it hashes and stops), and not in lib/git-read.mjs because
  // that file is at 309/310. Measured 173. The margin is for the third source a
  // commit diff would add (HEAD~1 → HEAD), not for a second diff algorithm.
  'lib/git-local.mjs': 240,
}

/** `wc -l` semantics: newline count, plus one for a file without a final newline. */
function lineCount(text) {
  const newlines = (text.match(/\n/g) || []).length
  return text.endsWith('\n') || text.length === 0 ? newlines : newlines + 1
}

const lineReport = []
for (const [file, limit] of Object.entries(LINE_LIMITS)) {
  const target = path.join(root, file)
  if (!fs.existsSync(target)) {
    problems.push(`${file}: missing (the D-03 split expects it)`)
    continue
  }
  const count = lineCount(read(file))
  if (count > limit) problems.push(`${file}: ${count} lines > limit ${limit}`)
  lineReport.push(`${file} ${count}/${limit}`)
}
notes.push(`line ceilings: ${lineReport.join(' · ')}`)

// index.js is assembly only: the transport seam must not reappear there.
if (/transport\.request\(/.test(read('index.js'))) {
  problems.push('index.js: transport.request( must stay inside lib/http.mjs')
}

// Import direction: index.js → lib/*, lib/* never back to index.js, the pure
// modules only reach for node:, and the lib graph has no cycle.
//
// approval.mjs left the pure set when the destructive tool list moved to
// lib/destructive.mjs: it now imports that one leaf, which imports nothing
// itself. The rule it still satisfies is the one that matters — no runtime
// package, and the graph stays acyclic.
const libDir = path.join(root, 'lib')
const libFiles = fs.existsSync(libDir) ? fs.readdirSync(libDir).filter((name) => name.endsWith('.mjs')).sort() : []
const PURE_MODULES = new Set(['pure.mjs', 'compat.mjs', 'hosts.mjs', 'chunk.mjs', 'secure.mjs', 'idempotency.mjs', 'destructive.mjs', 'destructive-fields.mjs', 'destructive-query.mjs', 'git-pack.mjs', 'git-diff.mjs', 'nacl-sealed.mjs'])
const edges = new Map()
for (const file of libFiles) {
  const text = read(`lib/${file}`)
  const specs = [...text.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((match) => match[1])
  const local = []
  for (const spec of specs) {
    if (spec.startsWith('node:')) continue
    if (PURE_MODULES.has(file)) {
      // F1 (0010): a pure module may import another pure module in the set
      // (destructive.mjs → destructive-query.mjs → destructive-fields.mjs);
      // anything else — a runtime package or argv-driven code — is still refused.
      const pureLocal = spec.startsWith('./') && PURE_MODULES.has(spec.slice(2))
      if (!pureLocal) problems.push(`lib/${file}: the pure modules may only import node: or another pure module (found ${spec})`)
    }
    if (!spec.startsWith('./') && !spec.startsWith('../')) {
      problems.push(`lib/${file}: runtime dependency on a package (${spec}) — the runtime must stay dependency-free`)
      continue
    }
    if (/(^|\/)index\.js$/.test(spec)) {
      problems.push(`lib/${file}: imports index.js (the dependency direction is index.js → lib/*)`)
      continue
    }
    const target = path.posix.normalize(path.posix.join('lib', spec))
    if (!target.startsWith('lib/')) {
      problems.push(`lib/${file}: import escapes lib/ (${spec})`)
      continue
    }
    local.push(target.slice('lib/'.length))
  }
  edges.set(file, local)
}
const visiting = new Set()
const visited = new Set()
function walk(file, trail) {
  if (visiting.has(file)) {
    problems.push(`lib dependency cycle: ${[...trail, file].join(' → ')}`)
    return
  }
  if (visited.has(file)) return
  visiting.add(file)
  for (const next of edges.get(file) || []) if (edges.has(next)) walk(next, [...trail, file])
  visiting.delete(file)
  visited.add(file)
}
for (const file of libFiles) walk(file, [])
notes.push(`lib modules: ${libFiles.length}, dependency graph acyclic`)
if (!/^export function apply\(/m.test(read('index.js')) || !/^export const inject = /m.test(read('index.js'))) {
  problems.push('index.js: must still export apply() and inject itself (the host reads them there)')
}

console.log(notes.join('\n'))
if (problems.length) {
  console.error('\nPROBLEMS:')
  for (const problem of problems) console.error(`- ${problem}`)
  process.exit(1)
}
console.log('\ncheck passed')
