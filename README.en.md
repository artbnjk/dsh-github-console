# GitHub console (dsh-github-console)

English | [中文](README.md)

The **GitHub console** for DSH: one sidebar panel that brings repositories, issues, pull requests and Actions, discussions, local changes and the publishing flow together; outside the panel the same surface is also **21** agent tools. The first open needs **no sign-in** — it only reads local files, scanning your workspaces for publishable plugins and running the checks; GitHub is contacted only once you register a private GitHub App under your own account, and the private key is written to the DSH credential service.

## Where it lives

Panel: the **GitHub console** entry in the sidebar; the section with the same name in Settings opens the same panel.

| Page | What it shows |
|---|---|
| **Overview** | version / connection / read-only gate, plus the health strip on top (quota · token renewal · audit size · host compatibility) |
| **Repositories** | five sub-tabs: **Files** / **Branches and tags** / **Issue and PR board** / **Discussions** / **Local changes** |
| **Inbox** | pull-based (no public ingress here, so no webhooks): the issues and pull requests waiting for you |
| **Activity** | recent events |
| **Settings** | four pages: **Connections** / **Approvals** / **Publish and market** / **Audit** |

- The repositories tab opens files and commits edits straight to the default branch (sha conflict protection, no automatic pull request).
- Agent tools (**21**, checked against the code — `scripts/check.mjs` compares the list with the registrations): gh_status, gh_auth, gh_audit, gh_ui, gh_approvals, gh_repos, gh_files, gh_issues, gh_pulls, gh_actions, gh_notifications, gh_code_search, gh_releases, gh_commits, gh_discussions, gh_projects, gh_gists, gh_batch, plugin_publish, plugin_release, plugin_market — reads and writes of one area live in one tool behind an `action`, so `gh_pulls#merge` asks for approval while `gh_pulls#list` is a read.
- **Five connection kinds**: GitHub App installation, App user authorization (OAuth callback), **device-code authorization (Device Flow)**, personal access token, environment variable.
- The panel and the tools are the same surface: both leave through the single exit `gh.call()`, so the read-only switch, the capability check and the audit row behave the same whoever starts the call.

Two shipped documents are worth opening first: **`docs/SELF-TEST.md`** is a 13-step self-test a stranger can run verbatim (command / expected output / what to do when it fails), and **`CHANGELOG.md`** carries the item-by-item 0.14.0 entry that says what this version changed and which acceptance check proves it.

## Icon and screenshots

- Plugin icon: `icon.svg` (DSH accepts SVG for a plugin's own manifest).
- Raster icons: `assets/icon-512.png`, `icon-180.png`, `icon-96.png` for catalog cards, which only accept GitHub-hosted PNG/JPEG/WebP and reject SVG or third-party image hosts.
- Panel screenshots (captured from a real install; `screenshots.json` sets their order, 1–8 images, four today). Turn on **Privacy: on** in the panel first: local paths render as `~/…`, local plugin names as `@local/•••`, and the installation id is masked, so a shared screenshot carries no machine detail:

| Overview (with the health strip) | Repositories (five sub-tabs) | Discussions | Settings → Publish and market |
|---|---|---|---|
| ![Overview: version, connection, read-only gate, plus quota / token / audit size / host](assets/screenshots/01-overview.png) | ![Repositories: files, branches and tags, issue/PR board, discussions, local changes](assets/screenshots/02-repos.png) | ![Discussions: one page of the list; opening and deleting a thread live in the tool surface](assets/screenshots/04-discussions.png) | ![Publish and market is now one page inside settings, with the first-run card](assets/screenshots/03-settings-publish.png) |

> The audit page is deliberately not published: its rows are the evidence itself and their `action` text carries real installation ids — rewriting that would falsify the trail (see `docs/SELF-TEST.md` §13.6).

## First open: no sign-in required

The panel scans your workspace for plugin directories declaring `dsh.bundle.patch` and runs the checks on request — **scanning and checking read local files only; nothing is uploaded and no GitHub account is needed**. If the scan misses your checkout, type a parent directory and scan again.

After the checks pass, the publish wizard asks three things: the plugin to publish, the account to publish to, and the repository name (defaults to the `package.json` name). Branch, release notes and npm publishing live under Advanced.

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
| `github-console/oauth-callback` | callback-based App user authorization (access / refresh token) | `action=oauth-start` after the browser callback |
| `github-console/oauth-device` | device-code App user authorization (access / refresh token) | `action=device-start` + `device-poll` |
| `github-console/oauth` | the **shared** slot used up to 0.10.2; read-only | migrated lazily on the first slot read, **never deleted automatically** |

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

- The choice is stored under `github-console/active`; switching never drops the other connection's credential. `authMode` can pin `auto|app|pat|env|oauth-callback|device`.
- **A remembered choice is a preference, not a lock** (since 0.10.1): the kind used last is tried first, and the others stay as fallbacks; only `authMode` is an explicit pin. **An expired OAuth token whose refresh failed is skipped** instead of being handed to GitHub (which answered every call with an opaque `Bad credentials`); `gh_status.connections` reports `expired` / `refreshable` / `reason` separately for `oauth-callback` and `oauth-device` (the two slots have their own expiry and refresh token), and the panel tells you to authorize again.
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
- Writes you click in the panel **never raise the card** (there is no agent there, so the approval seam cannot be reached): the audit row records `approval: 'panel-nonce'` and its `detail` gains `via=panel`.
- **The judgement is no longer a tool-name list**: the table (`docs/decisions/0003`) now holds **23 A rows / 27 C rows / 1 inherited row**, and `gh_status.approval.asksFor` is generated from it — **23 entries** in the format `<tool>[#<action>][:<key>=<value>]` (with `asksForFormat`), listing only entries the gate can judge *and* that are really registered. `reopen` / `label` / `comment` on `gh_batch` no longer raise a card; closing an issue appears as the conditional entry `gh_issues#update:state=closed`.
- **Proposal queue (panel)**: an A-level action can be queued (`POST /github-console/api/proposals`) and approved by a human. `proposals.ndjson` and the audit trail are two files with opposite failure policies: a failed ledger append **blocks** (`LEDGER_WRITE_FAILED`), a failed audit append is still swallowed. The nonce is stored as sha256 and returned in plaintext exactly once; five wrong nonces void the proposal; neither `GET /api/proposals` nor `gh_approvals#list` ever returns it.
- **The panel's approval page can only list and reject**: `gh_approvals#approve` and the panel's approve button share one ledger path, and executing an approved proposal needs the plaintext nonce from the create response — it is shown once, never stored, and stripped by `list`, so **no surface can replay it**. That follows directly from the nonce storage rule (0004 §6.3 point 2) rather than being an oversight, so the page says so out loud.
- **An agent may not approve itself**: `pending → executing` always throws `PROPOSAL_NOT_APPROVED`. That is a security boundary, not a setting.
- **F1: preview first, then type the confirmation name (0.14.0)**: write tools with `confirm` accept `preview: true` (`dryRun: true` is an alias; for `plugin_release#npm_publish`, `dryRun` still means the workflow's `npm publish --dry-run`, so only `preview: true` previews). A preview returns target, impact, undo capability/backup hint and `confirmName`, and sends **no GitHub request, opens no approval card and writes no audit row**. The 23 A-level actions require `confirm: true` plus the exact `confirmName` (`owner/name` for repository actions, the gist id, or the batch target repositories); missing or mismatched names throw `CONFIRM_NAME_REQUIRED` / `CONFIRM_NAME_MISMATCH` before any request or audit row. Approval cards show the confirmation object. Destructive panel buttons show the preview (impact and whether it is reversible) first and require typing the confirmation name before submitting.
- **F1 undo boundary (stated honestly)**: only 2 proposal actions are undoable in-tool (`gh_issues#update:state=closed` partial, `gh_batch:op=close` full). Branch/tag deletion is C-level; its result returns the deleted ref `sha` and a rebuild record (`branch-create` / `tag-create` accept a 40-hex sha). Actions that cannot be undone — deleting a repository, deleting/overwriting Actions secrets, merging a PR, deleting discussions/gists, removing project items, publishing — are marked `undo: none/partial/manual` with backup advice in previews, tool descriptions and `docs/decisions/0003` §2.1; no fake undo button is offered.
- **F3: complexity split and git parsing boundaries (0.14.0)**: `lib/gh.mjs`, `lib/publish.mjs` and `lib/proposals.mjs` moved cohesive blocks verbatim to `lib/gh-audit.mjs`, `lib/publish-release.mjs` and `lib/proposals-core.mjs` (same-name re-exports); `client.js` is deterministically assembled from `client-src/*.js` (`node scripts/build-client.mjs`, checked byte-for-byte by `check.mjs`; still one runtime bundle, zero new dependencies); `test/git-edge-fixtures.test.mjs` covers shallow clone, missing objects, submodule, symlink, CRLF/newline-only, >2000-commit history, pack idx v1/v2, OFS/REF delta and linked worktree without spawning git, keeping `WORKSPACE_UNREADABLE` fail-closed.
- **F2: one-shot nonces for destructive panel writes (0.14.0)**: 11 destructive POST routes (`repo/delete`, `repo/update`, `git/branch/delete`, `git/tag/delete`, `git/default-branch`, `pull/merge`, `issue/update` close only, `workflows/dispatch`, `publish/run`, `npm/dispatch`, `release/asset`) require a nonce from `POST /github-console/api/write-nonce` after the preview/confirmName step. The service stores only sha256 hashes in memory (5-minute TTL, single consumption, voided after five failures), bound to method + route + final body hash + connection snapshot + bridge identity; the plaintext is returned once. Order is host route auth → bridge token (401 first, no failure burn) → nonce → confirmName → `gh.call()`. Missing/wrong/expired/replayed/wrong-payload/wrong-connection/wrong-bridge are refused with zero GitHub requests and zero write audit rows. `approval: 'panel-nonce'` remains the legacy channel marker; real nonce evidence is the separate `panel.nonce-issued` / `panel.nonce-consumed` / `panel.nonce-reject` audit rows. Low-risk reads/writes keep same-origin + bridge token only.

With an approval policy of `never`, every destructive action is refused; for unattended use, prefer the panel path or turn on `readOnly`.

## Discussions and Projects v2: the two new faces in this version

### Discussions (`gh_discussions`, seven `action`s)

`list` / `detail` / `comment` / `answer` / `close` / **`create`** / **`delete`**. GitHub exposes no REST endpoint for Discussions — **GraphQL is the only way in** — but the exit is still `gh.call()`, so the read-only gate, the capability check and the audit row stay in place. The panel's Discussions tab reads the `list` page.

- **`create` (open a thread, no card)**: `title` and the **category** are required, `body` is optional. The category parameter is `category` — give its **name** (matched case-insensitively against the repository's categories; a name that matches nothing is refused with the usable names listed) or a `DC_…` / `DIC_…` id; `categoryId` is the same parameter under its GraphQL name, and **passing both is an error**. The category is **never defaulted and never guessed** (it decides who sees the thread). An append-only write, so it accepts `idempotencyKey` and a retry opens no second thread.
- **`delete` (A level)**: takes `number` only. The whole thread and every reply disappear and **GitHub has no restore endpoint**, so it needs `confirm: true` and goes through the approval card; `close` can at least be reopened on the web page, `delete` leaves nothing to reopen.
- **`close` is A level too**: `reason` is `RESOLVED` / `OUTDATED` / `DUPLICATE` (default `RESOLVED`) and the answer reports `previousState`.
- Capability boundary: writes use `repoWrite`. The App needs Discussions write permission; **without it you get GitHub's raw GraphQL error, not `NO_CAPABILITY`** — this file deliberately adds no new capability key (a wrong one would refuse every App-connected write).

### Repository-level Projects v2 (`gh_projects`, the twenty-first tool)

Four `action`s: `list` / `add` / `set-field` / `remove`. **Repository-level only** — user-level and organization-level boards are not in this tool (they need another id space), so the shape matches the rest of the surface: `owner` + `name`.

- `project` is the **number in the board URL**, not a `PVT_…` node id; all four actions need it.
- `list`: one page of items plus their field values, cursor-paginated (send `pageInfo.cursor` back for the next page; it never pages through by itself).
- `add`: `content { type: 'issue' | 'pull_request', number }`, with the node id resolved inside the tool (a free `contentId` is not accepted); accepts `idempotencyKey`.
- `set-field`: `field` is a field name or a `PVTF_…` / `PVTSSF_…` id (a name matching several fields is refused, never first-one-wins); `value` is exactly one of `{ text } | { number } | { date } | { singleSelectOptionId } | { iterationId }`; it reads the current value first and returns it as `previous`, so **sending `previous` back undoes the change**.
- `remove` (A level): deletes the item from the project and returns its field values as `previous` — status / iteration / custom values die with the item and cannot be read back afterwards (the issue or pull request itself stays).
- Capability boundary: writes **reuse `repoWrite`**; there is no `projectWrite` key. The App needs Projects permission (`organization_projects` / `repository_projects`), or a user token carrying the `project` scope; **without it GitHub answers a GraphQL error (`INVALID`), not `NO_CAPABILITY`**.
- The panel has **no project tab yet**: Projects v2 is tool-only for now (see Known limitations).

## Publishing a plugin (part of the console)

Publishing is not a separate entry point: it is the **Settings → Publish and market** page plus the `plugin_publish` / `plugin_release` / `plugin_market` tools. Panel and tools drive the same job state machine, so the steps, the audit rows and the failure messages are identical whichever you start from.

### The publish wizard (three steps)

The Publish page needs two things: the local plugin directory (absolute, or relative to the workspace) and the target `owner/repo` (**the repository must already exist** and be granted to the App). The wizard asks three things — the plugin, the account and the repository name (defaults to the `package.json` name); branch, release notes and npm publishing live under Advanced.

### The steps

All over the GitHub REST API: no local git, and no `npm install` / `prepare` / `postinstall` is ever executed.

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

### Publishing to npm (guided, runs in GitHub Actions)

Click **Check state** under Publish → Advanced → npm. The panel tells you which step you are on and gives the button and copyable values for it:

| State | Panel shows | You do |
|---|---|---|
| `needs-first-publish` | "First: publish once on npm" plus three steps | create an npm granular token → open the Secrets page → add a secret named `NPM_TOKEN` (copy button in the panel) → click "Generate the workflow and publish" |
| `ready` | "Ready" plus five values, each with a Copy button | fill Provider / user / repository / workflow file / allowed action into npm's Trusted Publisher page once |
| `needs-workflow` | workflow missing | click "Generate the workflow and publish" |

The npm token URL follows **the signed-in GitHub account** (`https://www.npmjs.com/settings/<login>/tokens`); with no GitHub connection it falls back to the generic `https://www.npmjs.com/settings/` instead of guessing a username. Set `npmUser` to pin one.

Why a human step: npm only allows a trusted publisher for a package that **already exists** ([npm docs](https://docs.npmjs.com/trusted-publishers/)), and this machine has no npm. The first publish therefore goes through GitHub Actions with a token; every later version uses OIDC and no secret at all.

### Self-hosted market index (one click)

Two steps on the Market tab:

1. **Generate / refresh the market index** → writes a format-1 `market/index.json` into the repository (git source plus the current commit, with icon, title, description, keywords and `engines.dsh`) and caches a copy in the credential service.
2. **Add to the DSH market sources** → calls `pluginMarket.setIndexes` and then **reads it straight back through the market service** as proof: an entry with its default version means Discover can see it.

The address is the plugin's own same-origin route `http://127.0.0.1:<port>/github-console/market/index.json`, with the icon served at `/github-console/icon.svg`, so it installs on this machine even when `raw.githubusercontent.com` or a CDN is unreachable. Share the public repository URL with other people.

The market service caches for ten minutes; after refreshing the index, wait for the cache or restart to see the new version.

### Listing on dshmarket (awesome-dsh-plugin)

That is a **central catalog**: open a pull request against `awesome-dsh-plugin/awesome-dsh-plugin` with `data/plugins/<owner>__<repo>.yml`. One file is the whole submission; the READMEs are generated from `data/plugins/`, never edited by hand. The panel's "Check dshmarket listing rules" runs the rules item by item and prints a ready-to-paste entry.

Difference from a self-hosted index: your own index is **your JSON pinned to a git source**, visible immediately and unmoderated; the dshmarket list is **curated** and appears after a pull request is merged. Both can coexist.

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
| `authMode` | `auto` | `auto|app|pat|env|oauth-callback|device`: which connection kind is preferred |
| `patEnvName` | `GITHUB_TOKEN` | environment variable holding a token |
| `readOnly` | `false` | refuse every write at the single exit and record it |
| `writeThrottlePerSecond` | `1` | rate for duplicate-sensitive writes (issues, comments, merges, dispatches), capped at 20 |
| `gitWritePerSecond` | `5` | rate for content-addressed Git Data writes (blob/tree/commit/ref), capped at 20 |

## Networking: works with or without a proxy

The route order is **proxy (configured or detected) → system DNS direct → public DNS direct**, the winning route is remembered, and a proxy toggle is re-probed within 30 seconds. **The machine's own hosts file and VPN are honoured by default**: the public-DNS route is used only when two pieces of evidence coincide — the hosts file maps the domain to a loopback address *and* a certificate or connection failure is observed — and the reason is recorded.

This exists for one common situation: after installing a GitHub accelerator (Watt Toolkit, Steam++, …) the hosts file points `api.github.com` at `127.0.0.1`, where the accelerator answers with its own certificate. Browsers trust it, Node and Electron do not, and requests fail with `fetch failed`. The plugin resolves the real address through public DNS and connects directly, so it **works without turning the accelerator off**; `gh_status`'s `network` field shows the active route (for example `direct:public-dns`), the resolved addresses, `bypass` (whether hosts is no longer being honoured) and `bypassReason` (why). The panel shows the same explanation as `network.hint` when a bypass happened — it never silently rewrites your system settings.

## Host compatibility

- `engines.dsh` in `package.json` is `">=0.3.0-rc.1 <0.4.0-0"`: it supports DSH `0.3.0-rc.1` and `0.3.x`, does **not** support `0.2.x`, and refuses `0.4.x` (prereleases included); `hostCompatible()` in `lib/compat.mjs` applies the same `includePrerelease` semantics.
- The Status card carries a **Host compatibility** row: the current host version ("compatible 0.3.0-rc.1") or "host version out of the supported range", together with any missing host service (`webServer` missing = no panel routes, `pluginMarket` missing = the market tab degrades, `credentials` missing = fatal).
- The panel and `gh_status.compat` use the same judge (`lib/compat.mjs`), so it cannot claim compatibility for a version the host refuses to load.

## Idempotency: a retry does not create a second object

GitHub has no server-side idempotency key, so this can only be best effort:

- Five create-class actions accept an optional `idempotencyKey`: `gh_issues#create`, `gh_issues#comment`, `gh_pulls#create`, `gh_pulls#comment`, `gh_actions#dispatch`. A second call with the same key sends no request and returns the first result marked `deduped: true`. (`gh_discussions#comment`, `gh_discussions#create`, `gh_gists#create` and `gh_projects#add` accept it too, with the same meaning.)
- The ledger is local: `$DSH_HOME/storages/dsh-github-console/idempotency.ndjson`, one line per key, 7-day TTL, rotated to `.1` past 2 MB (same policy as the audit trail).
- Creating an issue or a pull request additionally probes by exact title as a **hint** (GitHub's search index lags; a hit is reported as `foundBy: 'search'`). The ledger is the judge, the search is secondary.
- **Dedupe across machines or `$DSH_HOME` values is not promised**: another machine means another ledger.
- The write throttle belongs to the same story: duplicate-sensitive writes run at 1/s (burst 5), Git Data writes at 5/s (burst 20), reads are never throttled. Both rates are configurable, invalid values fall back and anything above 20 is capped.

## Tool arguments worth knowing

The 21 tool names and schemas are locked verbatim by `test/fixtures/tools.snapshot.json` (renaming, dropping or reshaping one turns `scripts/check.mjs` red). Only the easy-to-miss arguments are listed here:

- `idempotencyKey` (optional): `gh_issues#create`, `gh_issues#comment`, `gh_pulls#create`, `gh_pulls#comment`, `gh_actions#dispatch`, `gh_discussions#create`, `gh_discussions#comment`, `gh_gists#create`, `gh_projects#add`.
- `confirm` (must be `true`): `gh_pulls#merge`, `gh_pulls#review` (when `event` is `APPROVE` / `REQUEST_CHANGES`; `COMMENT` needs none), `gh_actions#rerun`, `gh_actions#dispatch`, `gh_batch`, `gh_releases#create`, `gh_releases#asset`, `gh_files#write`, `gh_issues#update` (**any** update, not only a close), `gh_discussions#answer`, `gh_discussions#delete`, `gh_projects#set-field`, `gh_projects#remove`, `plugin_publish#publish`, `plugin_publish#resume`, `plugin_release#asset`, `plugin_release#npm_publish`. With an approval channel this is the "this is a real run" signal; without one it is the only confirmation left.
- `category` / `categoryId` (opening a discussion): pass one, never both; the category is required.
- `project` / `itemId` (Projects v2): `project` is the number in the board URL, `itemId` is the `items[].id` from `list` (the same issue in two projects is two item ids).
- `preview` / `dryRun` / `confirmName` (F1): `preview: true` (or `dryRun: true`, except `plugin_release#npm_publish`) returns a read-only preview; the 23 A-level actions require `confirm: true` plus the preview's `confirmName` (`owner/name`, gist id or batch target repositories), rejected before any request otherwise.

## Tests and consistency

```bash
npm test                            # 51 files, 482 cases (481 pass / 1 skipped; node --test, TAP summary)
node scripts/build-client.mjs --check # client.js matches client-src/*.js concatenation (edit sources then build:client)
node scripts/check.mjs              # tool count 21, version, line ceilings, import direction, security markers, tool snapshot (21/21 today)
node scripts/check-i18n.mjs         # every t('…') key exists in locale/panel-en.json and nothing is unused (497/497 today)
node scripts/check-release.mjs      # package / PLUGIN_VERSION / CHANGELOG / market index agree (0.14.0 today)
node scripts/gates.mjs              # 22 gates (22/22 today)
node scripts/acceptance.mjs         # A01…A15 (FAIL exits 1, SKIP does not)
node scripts/commit-check.mjs       # commit message rules (prints SKIP(no-git) on a machine without git)
```

`npm run gate` chains those seven (CI's `ci.yml` runs the same set). **Sandbox / Windows note**: `node --test` fails with `spawn EPERM` unless it gets `--experimental-test-isolation=none` and an explicit file list — `npm test` already expands to that, and a manual single-file run needs the same flag.

Module map (`index.js` is assembly only, 234 lines; the behaviour lives in the 70 modules under `lib/`, one job each — the 39 below are the structural ones):

| Module | Job |
|---|---|
| `lib/gh.mjs` | the single write gate `call()` (readOnly / capability / audit), GitHub API surface, `gh_status` |
| `lib/http.mjs` | transport: proxy / DNS / hosts bypass / CA / timeouts / retries / throttle; `PLUGIN_VERSION` lives here too |
| `lib/tools.mjs` | the 5 console tools (status / auth / audit / ui / approvals) and the entry point that hands registration to the other tool modules |
| `lib/tools-repo.mjs` | the 8 repository tools (files / issues / actions / notifications / code_search / releases / commits / batch) |
| `lib/tools-git.mjs` | `gh_repos`: the repository record and the ref actions |
| `lib/tools-pulls.mjs` | `gh_pulls`, merge gate included |
| `lib/tools-social.mjs` | the `gh_discussions` and `gh_gists` definitions |
| `lib/tools-projects.mjs` | the `gh_projects` definition and its four opening paragraphs |
| `lib/tools-plugin.mjs` | the 3 publishing tools (publish / release / market) |
| `lib/panel.mjs` | same-origin `/github-console` routes, bridge token, panel API |
| `lib/publish.mjs` | preflight, batched Git Data push, PR fallback, release, branch resolution |
| `lib/jobs.mjs` | the publish job state machine (preflight → repo → push → topics → release → market) |
| `lib/collect.mjs` | directory walk: denied names, oversized files as assets, budget drops, executable bit |
| `lib/chunk.mjs` | batch partition (≤250 files / ≤6 MiB, aggregated by directory) |
| `lib/assets.mjs` | tarball writer and Release asset uploads |
| `lib/install.mjs` | installation resolution (repository → account → pin) and the per-id token cache |
| `lib/approval.mjs` | the `tools/pre-execute` gate and the `approval` audit marker (judgement in `lib/destructive.mjs`; previews and unconfirmed names never open a card) |
| `lib/destructive.mjs` | the judgement table itself: 23 A / 27 C / 1 inherited, rows as data, one loop building the intents; rows carry preview/confirmPhrase/undo/undoHint |
| `lib/destructive-fields.mjs` / `lib/destructive-query.mjs` | F1 pure fields (values/undo metadata/preview flag) and queries (rowFor/intentFor/confirmNameFor/previewForCall), acyclic and dependency-free |
| `lib/tool-confirm.mjs` / `lib/tool-kit.mjs` | F1 confirmation-name guard (CONFIRM_NAME_REQUIRED/MISMATCH) and shared parameters/refusal copy |
| `lib/panel-nonce.mjs` / `lib/panel-confirm.mjs` | F2 one-shot write-nonce service (hash storage/TTL/single use/5-failure void/binding material) and server-side confirm-name helper |
| `lib/gh-audit.mjs` | F3 verbatim audit trail split out of `lib/gh.mjs` (same-name re-export) |
| `lib/publish-release.mjs` | F3 verbatim topics/publish-branch/Release split out of `lib/publish.mjs` (same-name re-export) |
| `lib/proposals-core.mjs` | F3 verbatim constants/helpers/connectionSnapshot split out of `lib/proposals.mjs` (re-export) |
| `client-src/*.js` + `scripts/build-client.mjs` | F3 client source fragments (9 files, 260–674 lines, line ceilings registered) and zero-dependency deterministic concatenation into `client.js` (3,768 lines, single entry bundle) |
| `lib/refs-revert.mjs` | `revertPull` moved verbatim out of `lib/refs.mjs` (re-exported in place by refs.mjs) |
| `lib/discussions.mjs` | the discussion GraphQL documents and shaping (list / detail / comment / answer / close / create / delete) |
| `lib/gists.mjs` | the five gist REST endpoints and the `PAT_REQUIRED` gap |
| `lib/projects.mjs` | repository-level Projects v2 GraphQL operations and the field-value projection |
| `lib/idempotency.mjs` | the idempotency ledger and the two write buckets |
| `lib/compat.mjs` | host version judge and the startup capability probe |
| `lib/hosts.mjs` | hosts file parsing (the evidence a bypass needs) |
| `lib/secure.mjs` | constant-time token comparison |
| `lib/pure.mjs` | pure rules: denied names, protected paths, capability mapping, market document, ZIP |
| `lib/context.mjs` | config normalisation, credential key guard, the explicit shared context |
| `lib/discover.mjs` | workspace plugin discovery and relative directory resolution |
| `lib/market.mjs` | market index generation, listing rules, probes and the local copy |
| `lib/npm.mjs` | npm publish state machine and the workflow YAML |

`test/pure.test.mjs`, `test/collect.test.mjs` and `test/chunk.test.mjs` cover the pure rules; `test/flows/*` drive oauth / manifest / push / protected / retry through a fake transport and a fake ctx; `test/approval.test.mjs`, `test/idempotency.test.mjs` and `test/installation.test.mjs` cover approval, idempotency and multi-installation resolution, and `test/projects.test.mjs` / `test/discussions-gists.test.mjs` cover the two faces this version adds.

## Known limitations

- **The undo window is five minutes and covers 2 proposals**: a `done` proposal in the panel's approval queue can be undone if and only if its row in `docs/decisions/0003` §2 says "yes / partial" **and** the undo itself is not an A-level action. By that rule only `gh_issues#update:state=closed` (**partial**: `state_reason` is not restored) and `gh_batch:op=close` (lossless) qualify. The window starts at the `done` event's **`finishedAt`**, not at creation or approval; an unreadable `finishedAt` **closes** the undo path (fail-closed) instead of degrading to "from now". Undo is panel-only; the agent has no entry. An undo grant expires after 60 seconds. Five failed undo nonces close that proposal's undo path only — they never turn a `done` proposal into `voided`. If the `undone` event line is lost, the panel says "undo result unknown, needs a human" and **never resends** — the remote may already have undone it.
- **Switching the current repository checks the workspace, but only when a local git repository can be located**: the plugin **reads `.git/` files directly** (it never runs git, and never spawns a git binary) and looks for five things — (1) uncommitted changes in the worktree, including untracked files; (2) commits the local branch has that `refs/remotes/origin/<branch>` does not (`ahead > 0`); (3) a detached HEAD; (4) an interrupted rebase / merge / cherry-pick / revert / bisect; (5) an `index.lock`. Any hit raises `WORKSPACE_DIRTY` with the criterion numbers and the switch is not written. A `.git/` that cannot be parsed (pack decode failure, unsupported index version, missing object) raises `WORKSPACE_UNREADABLE` — it is **never** treated as clean. When no repository root can be located, nothing is checked and the answer says `checked: false` with a reason (`no-root` / `no-git`); **the UI must say so**, because "not checked" and "checked and clean" are different promises. Known edges: a `bare` repository, or a directory with no worktree, is not checked (there is nothing to lose there); `skip-worktree` entries (files a sparse checkout left off disk) are not treated as deletions, while `intent-to-add` still counts as a real change; criterion (2) falls back to "differing sha means dirty" when the commit graph is unreachable (shallow clone, missing objects, more than 2000 commits on one side), so **"committed but not pushed" may be reported dirty**; a branch that is only behind is not. Only the root and per-directory `.gitignore` plus `.git/info/exclude` are read — **not the global excludesFile**, and `.gitignore` character classes (`[abc]`) are unsupported. Submodule directories are not counted as untracked. **A change that only alters line endings (LF/CRLF) counts as clean** (git with `autocrlf=false` would report it). `.gitattributes` is not read. Binding also **does not check whether the repository is reachable**: that needs a GitHub request, which would turn "set the current repository" into an implicit outbound call; the first real call discovers it.
- **Creating personal repositories is outside the API**: a GitHub App installation token cannot call `POST /user/repos`. Create the repository first, or create it empty and let the plugin push.
- **No npm on this machine**: npm publishing runs in GitHub Actions; 0.14.0 still uses a short-lived granular `NPM_TOKEN` secret (expires 2026-12-22; rotate it or switch back to a Trusted Publisher/OIDC). Nothing invokes npm locally, and the plugin itself neither stores nor uses an npm token.
- Third-party market pull requests are not opened automatically: your awesome-dsh-plugin entry still needs one pull request from you (the panel generates the fields).
- No webhook receiver (no public ingress here), so the inbox polls.
- The checks are static reads: a detected secret blocks the publish and reports the line.
- Write requests (`POST/PATCH/DELETE`) are **not retried**: a timed-out write may already have taken effect, and a retry would duplicate the issue or comment. Only reads and `PUT` (optimistic locking through the contents API `sha`) are retried; content-addressed Git Data writes have their own 5xx-only retry.
- The post-push executable-bit verification reads GitHub's result; local `chmod` semantics are limited on Windows, so the executable-bit unit test only really runs on Linux CI.
- **GHES is untested**: pointing `baseUrl` at GHES follows the documented REST paths, but no real GHES instance was exercised.
- **Branch names containing `/` are untested**: the `%2F` encoding for a branch such as `feature/x` in API paths was never exercised; a publish branch without a slash is the safe choice.
- **`gh_notifications#mark_read` marks one thread per call**: GitHub returns no per-item result for that endpoint, so a batch would leave a partially-succeeded state nobody can see. It therefore takes a single `threadId` (or `all: true` for everything). That is a capability narrowed by 0002, not a regression.
- **Cross-machine idempotency is not promised**: the ledger is local.
- **Only 2 of the 23 A-level actions can be undone inside the tool**: `gh_issues#update:state=closed` (reopen with `state=open`, but `state_reason` is not restored) and `gh_batch:op=close` (`op=reopen` reopens the targets that **actually closed**, and it is the only fully lossless undo). `gh_files#write` can be restored by hand, but it is **C-level**, never becomes a proposal and is **not covered by the undo window** — nor is it one of the 23 A-level actions. **Deleting a repository, deleting a label, deleting a milestone, `update-branch` and `revert` all lack an in-tool undo path**: a deleted repository cannot be restored; deleting a label strips it from **every issue that carried it** (the DELETE answers 204 with no affected list, so the tool reads one page first); deleting a milestone removes it from every issue and its number is never reused; `update-branch` is a real merge write whose undo needs the ref moved back to the old sha, which this plugin cannot do; `revert` writes a new commit, and reverting that is an undo of the undo. **Deleting or overwriting an Actions secret (`gh_repos#secret-delete`, or `gh_repos#secret-set` with `overwrite: true`) belongs here too** — GitHub never returns a secret's value by design, so after either one **nobody can recover the old value**; being able to write a new one is not the same as being able to restore the old one. Only the copy you kept can bring it back. Merging, re-running, dispatching, creating a release, uploading an asset, publishing a plugin or to npm cannot be undone here either. Closing a discussion (`gh_discussions#close`) and deleting a gist (`gh_gists#delete`) have no in-tool undo as well: the first can be reopened on GitHub, the second cannot be restored at all. **Deleting a discussion (`gh_discussions#delete`) and removing a project item (`gh_projects#remove`) have none either**: the first leaves nothing to reopen, the second loses the item's field values (status / iteration / custom) while the issue or pull request itself stays.
- **A file write onto a protected branch is refused in the tool body**: the gate only sees `exec.arguments`, so this condition never enters `asksFor`; the tool asks GitHub itself and throws `BRANCH_PROTECTED`. An unreadable protection setting (`protected: null`) does not block.
- **Projects v2 is tool-only and the panel has no project tab**: the Discussions tab only reads the list, so opening or deleting a thread, adding an item, changing a field and removing an item all live in the tool surface (`gh_projects` / `gh_discussions`). The panel not doing admin-style bulk work is deliberate: those actions need `confirm` and a card, and there is no agent in the panel.
- **An App installation token needs the matching permission to write discussions or projects, and a missing permission reports GitHub's own error**: both faces reuse existing capability keys (`repoWrite`), so an App without Discussions write permission or without Projects permission gets a GraphQL error (`INVALID`), **not `NO_CAPABILITY`**. The fix is to grant the permission and re-authorize the App, or to use a user token carrying the `project` scope.
- **The proposal queue needs the panel**: without a host webServer there is no panel and no queue (`PANEL_UNAVAILABLE`), so A-level actions fall back to the host approval card and then to `confirm: true`.
- **Proposals are not deduped across processes**: the same honest boundary as the idempotency ledger — two processes may each queue the same intent.
- **The device-code slot has no clear action**: of the 11 `gh_auth` actions only `oauth-clear` exists, and it clears the **callback slot only** (`deviceKept` in the result tells you the device-code authorization is still there). To drop the device slot, run `device-start` + `device-poll` again to overwrite it, or delete `github-console/oauth-device` in the credential service by hand.
- **Old credentials are never cleaned up automatically**: a record written to `github-console/oauth` before the split is read-only and is not deleted during migration (it is what makes a rollback possible). Remove it explicitly in the credential service.
- **Throttling slows a large publish**: duplicate-sensitive writes are deliberately 1/s, Git Data writes follow `gitWritePerSecond` (5/s by default) and batches pause at least a second. Raise the two rates (capped at 20) if that hurts, but do not remove the pacing.
- **Tool results are capped at 24 KB** (`lib/budget.mjs`): arrays lose their tail and long strings are cut, and the answer carries `truncated` (`limitBytes` / `bytes` / `originalBytes` / `dropped[{path,kept,had}]`). `total` is always `null` — `had` is the page that arrived, not the server total, so the panel says "total unknown" instead of inventing a number. Page through or lower `limit` for the whole set. Values JSON cannot express (a cycle, a BigInt) are returned as they are.
- **Audit rows are replayable, but the command holds no token and no body**: `replay.command` carries `$GITHUB_TOKEN` as a placeholder; a write reads `-d @body.json` and reports `bodyRequired: true`, because the trail deliberately never records request bodies (ciphertext and comment text live there). One command per row; supply the body yourself.
- **Conditional reads cover `GET` only**: `If-None-Match` with a 304 reusing the previous answer (cache bounded at 120 entries, keyed by method + URL). **Writes never take the conditional path** — a cached answer cannot stand in for a state decision. `gh_status.stats` reports `notModified` (304 hits) and `cached` (endpoints holding a validator).
- **The health strip can say "unknown", which is not "fine"**: when the quota cannot be read (no connection, `/rate_limit` failed) the item is `unknown`, not green. The strip spends no quota of its own — it reads data `gh_status` already fetched plus one local `stat`.
- **Keyboard shortcuts stay out of text fields**: `?` `:` `/` `j` `k` `Enter` are ignored inside `input` / `textarea` / `select`, so typing is never swallowed. `j`/`k` act on the inbox pull request list.

## Known deviations (recorded honestly)

- **Three line ceilings sit above the plan's table**: `lib/gh.mjs` 1680 (raised by 40 for D-14/D-15 in 0.10.1, recorded), `lib/idempotency.mjs` 370, `lib/destructive.mjs` 550 (measured 476/550 after D6; the ceiling itself did not move). Those numbers are the measured size after a verbatim move plus a margin, not new targets; the ceilings live only in `LINE_LIMITS` of `scripts/check.mjs`, and raising one requires a stated reason. **`lib/discussions.mjs` is this version's fourth**: 340 → 380 (measured 378), because of the two new constant documents and the category lookup `create` needs — recorded beside its ceiling. **`lib/tools.mjs` is the counter-example**: after the historical 41→18 tool-surface consolidation the text got *longer* (every description rewritten, every `action` branch spelled out), so instead of raising the ceiling the surface was split by responsibility into `lib/tools.mjs`(350) / `lib/tools-repo.mjs`(500) / `lib/tools-plugin.mjs`(340), all three registering through one shared `register`, which is why the approval wrapper and the registration order cannot diverge between them.
- **D-09 lands as configuration plus a check script only**: there is no git on this machine, so `changeset version` is not run; the four copies of the version are kept in step by `scripts/check-release.mjs` and a manual step.
- **D-10's local gate spins safely**: `SKIP(no-git)` is not a pass; the real gate is CI (`commitlint` / `scripts/commit-check.mjs`).
- **F3 complexity and git boundaries**: `client.js` remains the host's single entry bundle (3,768 lines) but its sources live in `client-src/*.js` and are concatenated deterministically by `scripts/build-client.mjs` (edit sources then rebuild, not `client.js` directly); host modules keep callers unchanged via same-name re-exports. The git edge fixtures add shallow clone, missing objects, submodule, symlink, CRLF/newline-only, >2000-commit history, idx v1/v2, OFS/REF delta and linked worktree coverage without spawning git. Submodule contents are no longer reported as superproject untracked files; CRLF against an LF blob is clean (line-ending equivalence only), while an added newline is modified; unreadable stays `WORKSPACE_UNREADABLE`, never clean/no-git.
- **Panel write nonces cover 11 destructive POST routes, not every write**: 0.14.0 (F2) adds one-shot nonces to `repo/delete`, `repo/update`, `git/branch/delete`, `git/tag/delete`, `git/default-branch`, `pull/merge`, `issue/update` (state=closed only), `workflows/dispatch`, `publish/run`, `npm/dispatch`, `release/asset` (in-memory sha256 only, 5-minute TTL, single use, voided after five failures; bound to method+route+final body hash excluding nonce+connection snapshot+bridge identity; plaintext returned once). Missing/wrong/expired/replayed are refused with zero GitHub requests. **Other low-risk writes/reads and append-style writes still rely only on host route auth + same-origin + bridge token**; `approval: 'panel-nonce'` remains the legacy channel marker, not nonce verification; `app.ui.nonce` (tab switching) and proposal nonces are separate. The **proposal approval/undo path** keeps its own 0004 nonce semantics.
- **F1 undo coverage (real scope)**: the in-tool proposal undo still covers 2 A-level actions (issue close partial, batch close full); `gh_repos#branch-delete` / `tag-delete` are C-level and return the deleted ref `sha` plus an `undo` record rebuilt via `branch-create` / `tag-create` with a 40-hex sha; `variable-set`, `variable-delete` and `default-branch` return `previous`; `thread-resolve` is undone with `resolve: false`. Every other A-level row is marked `undo: none/partial/manual` with backup advice in previews and tool descriptions; no fake undo button is offered.
- **The execution entry for approved proposals is wired**: `gh_approvals#approve` calls `proposals.execute()` (`lib/tools.mjs`); a panel approval only moves the proposal to `approved`, and that tool then runs it and returns the result.
- **A deduped proposal gets no nonce**: re-issuing one would let a stale page approve a proposal you are no longer looking at. Reject it and create a new one instead.

## Security

- The private key, installation tokens and the bridge token stay on the Host side. The panel talks to the same-origin `/github-console/api/*` with `Authorization: Bearer`; without the token the answer is 401, and the token comparison is constant time (sha256 digest first, then `timingSafeEqual`).
- **The bridge token has two transports** (fixed in 0.11.0): the default is an HttpOnly + `SameSite=Strict` cookie the page script cannot read, but inside the real host the panel may run on an opaque-origin surface where the cookie is dropped outright (symptom: `bridge.token ok=true` followed by `cookie=absent` on every `/api/*`, a whole page of 401s). A `GET /github-console/bridge/token` that **also requires WebServer route auth (`required`) + same-origin** is the fallback, used by the client only after the cookie path fails, and the token lives in memory only (no `localStorage`, no DOM, no page global). Both paths write an audit row (`bridge.token` / `bridge.token-bearer`); a refusal records `bridge.reject` with presence and length only, never the value. See `docs/decisions/0008` §7.
- **Route admission goes through the host's WebServer route auth** (since 0.13.0): `/github-console/*` is registered with an `auth` selector — only the market index `/github-console/market/index.json` is `anonymous`; every other path (including `/api/*`, `/bridge`, `/bridge/token`, `/setup`) is `required`. The anonymous index still passes the host's Host/Origin source policy; `/api/*` still checks the bridge token first (HttpOnly cookie first, bearer fallback, constant-time comparison), and an unauthenticated private route is refused by the host before any business branch runs. `gh_status.bridge.admission` has only two values: `webServer` (WebServer mounted) or `none` (not mounted). The old `connection` fence compatibility branch was removed together with 0.2.x support (see `docs/decisions/0009`).
- **The market index is anonymous on purpose**: `/github-console/market/index.json` is the only `anonymous` route in route auth because the host-side market reader fetches it without a browser session; it still passes the host's Host/Origin source policy, and the document is the same JSON the repository publishes — no secret.
- The callback and setup routes are registered on the local web server only; no extra port is opened.
- No error message contains credential material.
- **One write gate**: `readOnly`, the capability check and the approval marker all sit on `gh.call()`, shared by tools and panel routes, so neither can bypass them; every write request, accepted or refused, is audited. **The two GraphQL faces this version adds (discussions, Projects v2) leave through the same exit** — there is no second outbound path.
- **Audit rotation**: `audit.ndjson` is renamed to `audit.ndjson.1` past 2 MB (one previous file kept), so long-running use cannot fill the disk.
- **Rate-limit visibility**: the Status tab shows the remaining core / search / graphql quota and its reset time (read at most once a minute).

## License

MIT
