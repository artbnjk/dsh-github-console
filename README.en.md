# GitHub console (dsh-github-console)

English | [中文](README.md)

A GitHub plugin for DSH: register a private GitHub App under your own account, then use a sidebar panel or agent tools to browse repositories, read and write files, review issues / pull requests / Actions, publish local plugins to GitHub, release to npm from GitHub Actions, and generate a self-hosted market index.

## Where it lives

- Sidebar entry **GitHub console** → the main panel (Status / Repositories / Inbox / Publish / Market / Board / Audit)
- A section with the same name in Settings → the same panel
- The repositories tab opens files and commits edits straight to the default branch (sha conflict protection, no automatic pull request)
- Agent tools (**41**, checked against the code): gh_status, gh_auth, gh_audit, gh_repos, gh_tree, gh_file_read, gh_file_write, gh_issues, gh_issue_create, gh_issue_comment, gh_pulls, gh_pull_create, gh_pull_merge, gh_pull_detail, gh_pull_comment, gh_pull_review, gh_issue_update, gh_actions, gh_actions_rerun, gh_actions_log, gh_workflows, gh_workflow_dispatch, gh_notifications, gh_notifications_read, gh_code_search, gh_releases, gh_commits, gh_compare, gh_batch, gh_board, gh_ui, plugin_discover, plugin_preflight, plugin_publish, plugin_publish_status, plugin_release_asset, plugin_npm_publish, plugin_market_index, plugin_market_attach, plugin_market_probe, plugin_market_readiness
- Five connection kinds: GitHub App installation, App user authorization (OAuth callback), **device-code authorization (Device Flow)**, personal access token, environment variable

Two shipped documents are worth opening first: **`docs/SELF-TEST.md`** is a 12-step self-test a stranger can run verbatim (command / expected output / what to do when it fails), and **`CHANGELOG.md`** carries the item-by-item 0.10.0 entry that says what changed and which acceptance check proves it.

## First open: no sign-in required

The panel scans your workspace for plugin directories declaring `dsh.bundle.patch` and runs the checks on request — **scanning and checking read local files only; nothing is uploaded and no GitHub account is needed**. If the scan misses your checkout, type a parent directory and scan again.

After the checks pass, the publish wizard asks three things: the plugin to publish, the account to publish to, and the repository name (defaults to the `package.json` name). Branch, release notes and npm publishing live under Advanced.

## Publishing to npm (guided, runs in GitHub Actions)

Click **Check state** under Publish → Advanced → npm. The panel tells you which step you are on and gives the button and copyable values for it:

| State | Panel shows | You do |
|---|---|---|
| `needs-first-publish` | "First: publish once on npm" plus three steps | create an npm granular token → open the Secrets page → add a secret named `NPM_TOKEN` (copy button in the panel) → click "Generate the workflow and publish" |
| `ready` | "Ready" plus five values, each with a Copy button | fill Provider / user / repository / workflow file / allowed action into npm's Trusted Publisher page once |
| `needs-workflow` | workflow missing | click "Generate the workflow and publish" |

The npm token URL follows **the signed-in GitHub account** (`https://www.npmjs.com/settings/<login>/tokens`); with no GitHub connection it falls back to the generic `https://www.npmjs.com/settings/` instead of guessing a username. Set `npmUser` to pin one.

Why a human step: npm only allows a trusted publisher for a package that **already exists** ([npm docs](https://docs.npmjs.com/trusted-publishers/)), and this machine has no npm. The first publish therefore goes through GitHub Actions with a token; every later version uses OIDC and no secret at all.

## Installing (three ways, none needs npm)

```
# 1. git (commit-pinned, most reproducible)
dsh plugin add git+https://github.com/artbnjk/dsh-github-console.git#<commit>

# 2. Release asset (download the .tgz, unpack, then Plugins → Add plugin)
#    version-free asset: releases/latest/download/dsh-github-console.tgz
#    versioned asset:    releases/download/v<version>/dsh-github-console-<version>.tgz

# 3. Self-hosted market index: add it under Settings → Plugins → Discover / market sources
http://127.0.0.1:<DSH port>/github-console/market/index.json
```

## Icon and screenshots

- Plugin icon: `icon.svg` (DSH accepts SVG for a plugin's own manifest).
- Raster icons: `assets/icon-512.png`, `icon-180.png`, `icon-96.png` for catalog cards, which only accept GitHub-hosted PNG/JPEG/WebP and reject SVG or third-party image hosts.
- Panel screenshots (captured from a real install; `screenshots.json` sets their order, 1–8 images). Turn on **Privacy: on** in the panel first: local paths render as `~/…`, local plugin names as `@local/•••`, and the installation id is masked, so a shared screenshot carries no machine detail:

| Status | Publish | Market | Repositories |
|---|---|---|---|
| ![Status: App, installation, token expiry and the capability matrix](assets/screenshots/01-status.png) | ![Publish wizard: three-step form plus local discovery](assets/screenshots/02-publish.png) | ![Market: index generation and one-click market source](assets/screenshots/03-market.png) | ![Repositories: file tree, code search and commit history](assets/screenshots/04-repos.png) |

| Inbox | Board | Audit |
|---|---|---|
| ![Inbox: notifications, issues and PRs, batch actions](assets/screenshots/05-inbox.png) | ![Board: four state columns with counts](assets/screenshots/06-board.png) | ![Audit: every write recorded, filterable by refused or succeeded](assets/screenshots/07-audit.png) |

## Listing on dshmarket (awesome-dsh-plugin)

That is a **central catalog**: open a pull request against `awesome-dsh-plugin/awesome-dsh-plugin` with `data/plugins/<owner>__<repo>.yml`. One file is the whole submission; the READMEs are generated from `data/plugins/`, never edited by hand. The panel's "Check dshmarket listing rules" runs the rules item by item and prints a ready-to-paste entry.

Difference from a self-hosted index: your own index is **your JSON pinned to a git source**, visible immediately and unmoderated; the dshmarket list is **curated** and appears after a pull request is merged. Both can coexist.

## Self-hosted market index (one click)

Two steps on the Market tab:

1. **Generate / refresh the market index** → writes a format-1 `market/index.json` into the repository (git source plus the current commit, with icon, title, description, keywords and `engines.dsh`) and caches a copy in the credential service.
2. **Add to the DSH market sources** → calls `pluginMarket.setIndexes` and then **reads it straight back through the market service** as proof: an entry with its default version means Discover can see it.

The address is the plugin's own same-origin route `http://127.0.0.1:<port>/github-console/market/index.json`, with the icon served at `/github-console/icon.svg`, so it installs on this machine even when `raw.githubusercontent.com` or a CDN is unreachable. Share the public repository URL with other people.

The market service caches for ten minutes; after refreshing the index, wait for the cache or restart to see the new version.

## First connection (three steps)

1. Sidebar → Status → **Register a GitHub App**. The plugin opens the local `/github-console/setup` page, which submits your manifest form to GitHub.
2. Click **Create GitHub App** on the GitHub page (the name is editable). It returns to `/github-console/callback`, where the plugin exchanges the `code` for `id + pem` and stores them in the credential service.
3. Click **Install App** on the callback page and install the App on your account or organization; then click **Refresh status**. Multiple installations need no switching — see below.

The manifest flow must finish within **one hour**; the `state` is single-use and valid for five minutes.

## Multiple installations: matched per repository

With the App installed on a personal account and an organisation, **there is nothing to switch in the panel**: every request resolves the installation for that repository —

1. `GET /repos/{owner}/{repo}/installation` (App JWT) answers it, which is GitHub's recommended lookup;
2. a 404/403 means this App cannot see the repository, so the owner is matched against `account.login` in the installation list;
3. a manual selection in the panel still wins — it is a hard pin;
4. only when none of those match does the call fail, as `AUTH_INSTALLATION_UNMATCHED` with every candidate listed (not a bare `AUTH_MISSING`).

Installation tokens are cached per installation id (the one-hour lifetime GitHub grants, refreshed five minutes early) and repository resolutions for five minutes. The status page shows where the installation came from: `gh_status.installationMatch.source` is `auto` / `pinned` / `single`, rendered as "auto match (repository owner/repo)", "manual choice" and "the only installation", and `installations[].resolvedFor` says which repository each installation last served.

## Credentials

| Key | Contents | Written by |
|---|---|---|
| `github-console/app` | App ID, PEM private key, slug, client_id/secret | the manifest callback |
| `github-console/install` | the selected installation (with `pinned` / `byOwner`) | panel or tools |
| `github-console/bridge` | bearer token for the panel API | created and persisted by the plugin |

- Installation tokens are **never written to disk**: a one-hour in-memory cache, refreshed five minutes early.
- The panel only ever sees status (configured, account, expiry); it never receives the private key or a token.
- No hard-coded secret ships in the repository or the package; every user registers their own App.
- Revoking: "Clear the local App credentials" removes this machine's record; delete the App itself on GitHub → Settings → Applications.

## Connections (five, switchable in the panel)

| Kind | How | What it can do | Cost |
|---|---|---|---|
| **GitHub App** (default) | register → install → select installation | repository read/write, PRs, issues, Actions, workflows; **cannot read notifications or search code** | one-hour installation token, narrowest surface |
| **Device-code authorization** (recommended) | tick Enable Device Flow in the App settings → click "Device-code authorization" → enter the 8-character code | adds a user identity on top of the App permissions: **code search works**; notifications still do not (see below) | eight-hour user token, refreshed automatically |
| **App user authorization (OAuth callback)** | register the callback `http://127.0.0.1:<port>/github-console/oauth/callback` in the App settings → authorize from the panel | same as device code | the callback must be re-registered when the port changes |
| **Personal access token** | paste it in the panel; stored in the credential service, only the last four characters are shown | full user-level capability (notifications, code search, creating personal repositories) | long-lived token; use fine-grained with an expiry |
| **Environment variable** | set `patEnvName` (default `GITHUB_TOKEN`); nothing is persisted | same as a PAT | you manage the variable |

- The choice is stored under `github-console/active`; switching never drops the other connection's credential. `authMode` can pin `app|oauth|pat|env`.
- **A remembered choice is a preference, not a lock** (since 0.10.1): the kind used last is tried first, and the others stay as fallbacks; only `authMode` is an explicit pin. **An expired OAuth token whose refresh failed is skipped** instead of being handed to GitHub (which answered every call with an opaque `Bad credentials`); `gh_status.connections.oauth` reports `expired` / `refreshable` / `reason`, and the panel tells you to authorize again.
- **Notifications need a PAT or an environment token**: GitHub does not expose `/notifications` to GitHub App tokens (including App user tokens); the API answers `Resource not accessible by integration`.
- Status → Connection shows the **capability matrix** (code read/write, PRs, issues, Actions, workflows, administration, notifications, code search); dimmed means the active connection cannot do it.
- **Read-only downgrade**: with `readOnly: true`, **every** write request — panel route or agent tool — is refused at the single exit `gh.call()` and recorded, so no tool can bypass it.
- **Audit trail**: each write request (method + path + connection kind + result + approval channel) is appended to `$DSH_HOME/storages/dsh-github-console/audit.ndjson`, refused writes included; read it with `gh_audit` or the Audit tab.

## Approval: destructive tools ask a human

Merging a pull request, re-running CI, batch actions, dispatching a workflow, closing an issue, publishing a plugin / npm release / release asset: these are irreversible, and they no longer rely on a model remembering `confirm: true`.

- The plugin answers `ask` on `tools/pre-execute`, so the host hands those calls to its approval seam and a human decides on the approval card.
- A refusal is the host's own error — `APPROVAL_REJECTED` (declined) / `APPROVAL_CANCELLED` (withdrawn) / `APPROVAL_UNAVAILABLE` (no channel) — and **no GitHub request is sent**, so no write row appears in the audit either.
- A host that mounts no approval service **degrades**: the tool still requires `confirm: true` and the audit row records `approval: 'unavailable'` (visible on the status page and in `gh_status`).
- Non-destructive actions — opening an issue, reopening one, editing labels — never raise a card, so you are not trained to approve without reading.
- Writes you click in the panel **never raise the card** (there is no agent there, so the approval seam cannot be reached): the audit row records `approval: 'panel-nonce'` and its `detail` gains `via=panel`. That is a channel marker for "the human clicked this", not a server-issued one-shot nonce check (panel writes stay protected by the same-origin route plus the bridge token — see Known deviations).

With an approval policy of `never`, every destructive action is refused; for unattended use, prefer the panel path or turn on `readOnly`.

## Publishing a plugin

The Publish tab needs two things: the local plugin directory (absolute, or relative to the workspace) and the target `owner/repo` (**the repository must already exist** and be granted to the App).

Steps (all over the GitHub REST API: no local git, and no `npm install` / `prepare` / `postinstall` is ever executed):

1. **Checks** — `package.json` (BOM tolerated), `dsh.bundle.patch`, entry files, README/LICENSE/.gitignore, secret patterns, local absolute paths, npm name/version collision, **denied file names** (`.env*`, `.npmrc`, `*.pem/key/p12`, `id_rsa*`, `credentials.json` block the run), **any byte-budget drop blocks the run** (never silent), **branch protection probe**
2. **Repository** — confirm it is reachable (otherwise a `github.com/new?name=…` link appears)
3. **Push (batched commits)** — collect files (skipping `node_modules` and `.git`), aggregate by directory and commit through blobs → tree → commit → ref in batches:
   - **at most 250 files / 6 MiB per batch** (`maxFilesPerCommit` / `maxPushBytes`, both **per batch**); more than that is split automatically, and the old "300 files and we stop" ceiling is gone. The step detail shows `push n/m` while it happens (for example `push 2/3: N files in this batch`), and the commit message carries `(2/3)`
   - the ref moves after every batch, so a 5xx halfway leaves a **resumable history**: the result reports `completedCommits` and `resumeFrom`, which you paste back into `plugin_publish` instead of pushing again from scratch
   - **a protected branch switches to a pull request automatically**: the same batches go onto a temporary `dsh-publish/v<version>-<ts>` branch → PR opened → squash-merged → branch deleted (earlier merged `dsh-publish/*` branches pruned too). When reviews are required the plugin does not fake a merge: it reports the PR link and **skips the release**, because a tag must not point at code outside the branch. `publishMode`: `auto` (default, follows branch protection) / `direct` / `pr`
   - **Delete sync**: files present remotely but not locally are deleted, except `.github/workflows/*` and `.github/dependabot.yml`, which are protected paths
   - **Executable bit**: local executables are committed as `100755`, everything else as `100644`, and the committed tree is read back for verification
4. **Topic** — read the existing topics, merge the configured `topic` (default `dsh-plugin`) and write them back; needs `Administration: write`, and a missing permission skips the step instead of failing the publish
5. **Release** — `v<version>`; an existing tag is skipped with a note. **A single file above `maxRepoFileBytes` (20 MiB by default) leaves the tree and is uploaded as a Release asset** — decided by size only, never by extension; colliding asset names flatten their path, and a second, version-free name is kept for `releases/latest/download/`
6. **Market probe** — npm, the repository topic, the release tag and every index in `config.marketIndexUrls`

A failed probe is reported as `unknown`, never as unlisted — listing usually lags one to two days.

npm and the market indexes are probed through the plugin's own transport, so they obey the same proxy, DNS and CA settings as GitHub requests.

## Configuration (`config` of `cordis.patch.yml`)

| Field | Default | Meaning |
|---|---|---|
| `baseUrl` | `https://api.github.com` | point it at GHES if needed |
| `appName` | empty | App name; defaults to `DSH GitHub Console <random suffix>` |
| `publishBranch` | empty | empty = the repository's `default_branch`; a value overrides it |
| `publishMode` | `auto` | `auto` follows branch protection; `direct` always pushes; `pr` always opens a pull request |
| `topic` | `dsh-plugin` | topic merged during publishing |
| `marketIndexUrls` | `[]` | format-1 JSON indexes to probe |
| `maxFilesPerCommit` | `250` | **per batch** file cap (clamped to 10000; anything invalid falls back to 250) |
| `maxPushBytes` | `6291456` (6 MiB) | **per batch** byte budget; an old profile with 8 MiB still works — it is read as the per-batch budget now |
| `maxRepoFileBytes` | `20971520` (20 MiB) | a single file above this becomes a Release asset (capped at 100 MiB in code) |
| `proxy` | empty | explicit proxy such as `http://127.0.0.1:7897`; when empty, `proxyPorts` and `HTTPS_PROXY` are probed |
| `proxyPorts` | `[7897,7890,1080,...]` | local proxy ports to probe |
| `dnsServers` | `['223.5.5.5','119.29.29.29']` | public resolvers used only when a hijack is proven (code fallback also adds `114.114.114.114`) |
| `bypassHosts` | `false` | **the hosts file is honoured by default**; `true` forces the public-DNS route |
| `caFile` | empty | PEM to trust for a corporate proxy or GHES |
| `requestTimeoutMs` | `20000` | per-request timeout |
| `npmUser` | empty | empty = follow the signed-in account; set it to pin the npm token page to one user |
| `npmWorkflow` | `publish.yml` | npm publish workflow file name inside the repository |
| `npmPollSeconds` | `90` | how long to wait for the dispatched run |
| `marketIndexPath` | `market/index.json` | market index path committed to the repository |
| `authMode` | `auto` | `auto|app|oauth|pat|env`: which connection kind is preferred |
| `patEnvName` | `GITHUB_TOKEN` | environment variable holding a token |
| `readOnly` | `false` | refuse every write at the single exit and record it |
| `writeThrottlePerSecond` | `1` | rate for duplicate-sensitive writes (issues, comments, merges, dispatches), capped at 20 |
| `gitWritePerSecond` | `5` | rate for content-addressed Git Data writes (blob/tree/commit/ref), capped at 20 |

## Networking: works with or without a proxy

The route order is **proxy (configured or detected) → system DNS direct → public DNS direct**, the winning route is remembered, and a proxy toggle is re-probed within 30 seconds. **The machine's own hosts file and VPN are honoured by default**: the public-DNS route is used only when two pieces of evidence coincide — the hosts file maps the domain to a loopback address *and* a certificate or connection failure is observed — and the reason is recorded.

This exists for one common situation: after installing a GitHub accelerator (Watt Toolkit, Steam++, …) the hosts file points `api.github.com` at `127.0.0.1`, where the accelerator answers with its own certificate. Browsers trust it, Node and Electron do not, and requests fail with `fetch failed`. The plugin resolves the real address through public DNS and connects directly, so it **works without turning the accelerator off**; `gh_status`'s `network` field shows the active route (for example `direct:public-dns`), the resolved addresses, `bypass` (whether hosts is no longer being honoured) and `bypassReason` (why). The panel shows the same explanation as `network.hint` when a bypass happened — it never silently rewrites your system settings.

## Host compatibility

- `engines.dsh` in `package.json` is `">=0.2.1-0 <0.3.0-0"`: the host evaluates it with `includePrerelease` semantics, so `0.2.2-rc.5` is accepted and `0.3.0-rc.1` is refused.
- **Once 0.3 ships, this plugin refuses to load** — a deliberate trade (worse to load and break than to refuse), and a compatible release follows within 48 hours.
- The Status card carries a **Host compatibility** row: the current host version ("compatible 0.2.2-rc.5") or "host version out of the supported range", together with any missing host service (`webServer` missing = no panel routes, `pluginMarket` missing = the market tab degrades, `credentials` missing = fatal).
- The panel and `gh_status.compat` use the same judge (`lib/compat.mjs`), so it cannot claim compatibility for a version the host refuses to load.

## Idempotency: a retry does not create a second object

GitHub has no server-side idempotency key, so this can only be best effort:

- Five create-class tools accept an optional `idempotencyKey`: `gh_issue_create`, `gh_issue_comment`, `gh_pull_create`, `gh_pull_comment`, `gh_workflow_dispatch`. A second call with the same key sends no request and returns the first result marked `deduped: true`.
- The ledger is local: `$DSH_HOME/storages/dsh-github-console/idempotency.ndjson`, one line per key, 7-day TTL, rotated to `.1` past 2 MB (same policy as the audit trail).
- Creating an issue or a pull request additionally probes by exact title as a **hint** (GitHub's search index lags; a hit is reported as `foundBy: 'search'`). The ledger is the judge, the search is secondary.
- **Dedupe across machines or `$DSH_HOME` values is not promised**: another machine means another ledger.
- The write throttle belongs to the same story: duplicate-sensitive writes run at 1/s (burst 5), Git Data writes at 5/s (burst 20), reads are never throttled. Both rates are configurable, invalid values fall back and anything above 20 is capped.

## Tool arguments worth knowing

The 41 tool names and schemas are locked verbatim by `test/fixtures/tools.snapshot.json` (renaming, dropping or reshaping one turns `scripts/check.mjs` red). Only the easy-to-miss arguments are listed here:

- `idempotencyKey` (optional): the five create-class tools above.
- `confirm` (must be `true`): `gh_pull_merge`, `gh_actions_rerun`, `gh_batch`, `gh_workflow_dispatch`, `plugin_publish`, `plugin_npm_publish`, `plugin_release_asset`; `gh_issue_update` only when `state: closed` (reopening needs none). With an approval channel this is the "this is a real run" signal; without one it is the only confirmation left.

## Tests and consistency

```bash
npm test                            # 15 files, 91 cases (node --test, TAP summary)
node scripts/check.mjs              # tool count, version, line ceilings, import direction, security markers, tool snapshot
node scripts/check-i18n.mjs         # every t('…') key exists in locale/panel-en.json and nothing is unused
node scripts/check-release.mjs      # package / PLUGIN_VERSION / CHANGELOG / market index agree
node scripts/acceptance.mjs         # A01…A13 (FAIL exits 1, SKIP does not)
node scripts/commit-check.mjs       # commit message rules (prints SKIP(no-git) on a machine without git)
```

`npm run gate` chains those six (CI's `ci.yml` runs the same set). **Sandbox / Windows note**: `node --test` fails with `spawn EPERM` unless it gets `--experimental-test-isolation=none` and an explicit file list — `npm test` already expands to that, and a manual single-file run needs the same flag.

Module map (`index.js` is assembly only, 167 lines; the behaviour lives in the 20 modules under `lib/`, one job each):

| Module | Job |
|---|---|
| `lib/gh.mjs` | the single write gate `call()` (readOnly / capability / audit), GitHub API surface, `gh_status` |
| `lib/http.mjs` | transport: proxy / DNS / hosts bypass / CA / timeouts / retries / throttle |
| `lib/tools.mjs` | the 41 tool definitions and their execution |
| `lib/panel.mjs` | same-origin `/github-console` routes, bridge token, panel API |
| `lib/publish.mjs` | preflight, batched Git Data push, PR fallback, release, branch resolution |
| `lib/jobs.mjs` | the publish job state machine (preflight → repo → push → topics → release → market) |
| `lib/collect.mjs` | directory walk: denied names, oversized files as assets, budget drops, executable bit |
| `lib/chunk.mjs` | batch partition (≤250 files / ≤6 MiB, aggregated by directory) |
| `lib/assets.mjs` | tarball writer and Release asset uploads |
| `lib/install.mjs` | installation resolution (repository → account → pin) and the per-id token cache |
| `lib/approval.mjs` | the destructive set, the `tools/pre-execute` gate and the `approval` audit marker |
| `lib/idempotency.mjs` | the idempotency ledger and the two write buckets |
| `lib/compat.mjs` | host version judge and the startup capability probe |
| `lib/hosts.mjs` | hosts file parsing (the evidence a bypass needs) |
| `lib/secure.mjs` | constant-time token comparison |
| `lib/pure.mjs` | pure rules: denied names, protected paths, capability mapping, market document, ZIP |
| `lib/context.mjs` | config normalisation, credential key guard, the explicit shared context |
| `lib/discover.mjs` | workspace plugin discovery and relative directory resolution |
| `lib/market.mjs` | market index generation, listing rules, probes and the local copy |
| `lib/npm.mjs` | npm publish state machine and the workflow YAML |

`test/pure.test.mjs`, `test/collect.test.mjs` and `test/chunk.test.mjs` cover the pure rules; `test/flows/*` drive oauth / manifest / push / protected / retry through a fake transport and a fake ctx; `test/approval.test.mjs`, `test/idempotency.test.mjs` and `test/installation.test.mjs` cover approval, idempotency and multi-installation resolution.

## Known limitations

- **Creating personal repositories is outside the API**: a GitHub App installation token cannot call `POST /user/repos`. Create the repository first, or create it empty and let the plugin push.
- **No npm on this machine**: npm publishing runs in GitHub Actions with a trusted publisher (OIDC); nothing invokes npm locally and no npm token is stored here.
- Third-party market pull requests are not opened automatically: your awesome-dsh-plugin entry still needs one pull request from you (the panel generates the fields).
- No webhook receiver (no public ingress here), so the inbox polls.
- The checks are static reads: a detected secret blocks the publish and reports the line.
- Write requests (`POST/PATCH/DELETE`) are **not retried**: a timed-out write may already have taken effect, and a retry would duplicate the issue or comment. Only reads and `PUT` (optimistic locking through the contents API `sha`) are retried; content-addressed Git Data writes have their own 5xx-only retry.
- The post-push executable-bit verification reads GitHub's result; local `chmod` semantics are limited on Windows, so the executable-bit unit test only really runs on Linux CI.
- **GHES is untested**: pointing `baseUrl` at GHES follows the documented REST paths, but no real GHES instance was exercised.
- **Branch names containing `/` are untested**: the `%2F` encoding for a branch such as `feature/x` in API paths was never exercised; a publish branch without a slash is the safe choice.
- **Cross-machine idempotency is not promised**: the ledger is local.
- **Throttling slows a large publish**: duplicate-sensitive writes are deliberately 1/s, Git Data writes follow `gitWritePerSecond` (5/s by default) and batches pause at least a second. Raise the two rates (capped at 20) if that hurts, but do not remove the pacing.

## Known deviations (recorded honestly)

- **Three line ceilings sit above the plan's table**: `lib/gh.mjs` 1680 (raised by 40 for D-14/D-15 in 0.10.1, recorded), `lib/tools.mjs` 1170, `lib/idempotency.mjs` 370. Those numbers are the measured size after a verbatim move plus a margin, not new targets; the ceilings live only in `LINE_LIMITS` of `scripts/check.mjs`, and raising one requires a stated reason. **Follow-up**: `createGithub()` is still a single ~1.6k-line closure; split the OAuth cluster first (token / refresh / status / device flow → `lib/oauth.mjs`), then by request family.
- **D-09 lands as configuration plus a check script only**: there is no git on this machine, so `changeset version` is not run; the four copies of the version are kept in step by `scripts/check-release.mjs` and a manual step.
- **D-10's local gate spins safely**: `SKIP(no-git)` is not a pass; the real gate is CI (`commitlint` / `scripts/commit-check.mjs`).
- **Panel write paths have no one-shot nonce**: `approval: 'panel-nonce'` is a channel marker today (`usingApproval('panel-nonce')` plus `via=panel` in the detail), not a server-issued, single-use nonce check; panel writes remain protected by the same-origin route and the bridge token (constant-time comparison). The check the plan asked for in §4.12 item 6 is still a follow-up.

## Security

- The private key, installation tokens and the bridge token stay on the Host side. The panel talks to the same-origin `/github-console/api/*` with `Authorization: Bearer`; without the token the answer is 401, and the token comparison is constant time (sha256 digest first, then `timingSafeEqual`).
- **HTTP routes go through the host's trust fence** (since 0.10.1): every `/github-console/*` request except the market index asks `ctx.connection.requestRejection()` first — the host's Host/Origin allow-list defeats DNS rebinding and cross-site calls, an unauthenticated caller gets 401, and a rejection answers 403/401 without entering any business branch. `gh_status.bridge.admission` reports whether the fence is active (a host that mounts no `connection` service degrades to the bridge-token check and says so).
- **The market index is anonymous on purpose**: `/github-console/market/index.json` skips the fence because the host-side market reader fetches it without a browser session, and the document is the same JSON the repository publishes — no secret.
- The callback and setup routes are registered on the local web server only; no extra port is opened.
- No error message contains credential material.
- **One write gate**: `readOnly`, the capability check and the approval marker all sit on `gh.call()`, shared by tools and panel routes, so neither can bypass them; every write request, accepted or refused, is audited.
- **Audit rotation**: `audit.ndjson` is renamed to `audit.ndjson.1` past 2 MB (one previous file kept), so long-running use cannot fill the disk.
- **Rate-limit visibility**: the Status tab shows the remaining core / search / graphql quota and its reset time (read at most once a minute).

## License

MIT
