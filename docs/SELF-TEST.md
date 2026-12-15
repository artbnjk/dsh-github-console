# 自测清单（SELF-TEST）

给外部用户和发布前自查用。每步三段：**命令**（可复制）／**期望**（能一字不差对照的行）／**失败时怎么办**。
跑完全部 13 步再提 release，跑不动的那一步连同命令输出一起贴进 issue。

约定：

- `~/…` 表示你自己的本机路径，别把它替换成真路径再贴出来。
- `<owner>/<repo>`、`<包名>`、`<端口>` 都是占位符。
- `$DSH_HOME` 是宿主给插件设的环境变量（通常是 `~/.dsh`）；`$NODE` 指运行 DSH 的那个 node，
  在插件目录里直接 `node` 也可以。
- 下面的命令都在**插件目录**（`~/…/dsh-github-console`）里执行，除非另注。
- 任何一步都不需要、也不允许把令牌粘进命令或文档。

完整环境参考：插件 `0.14.0`、DSH `0.3.0-rc.1` 或 `0.3.x`（支持区间 `>=0.3.0-rc.1 <0.4.0-0`；当前运行时为 `0.3.0-rc.2`）、Windows 11 / macOS / Linux 均可。

---

## 1 本地门禁：一致性 / i18n / 版本 / gates / 单元测试

**命令**

```bash
node scripts/check.mjs
node scripts/check-i18n.mjs
node scripts/check-release.mjs
node scripts/gates.mjs
npm test
```

`npm test` 展开的是 `node --test --experimental-test-isolation=none <package.json scripts.test 里的全部文件>`。
手动跑单个文件时**必须**带 `--experimental-test-isolation=none`，否则沙箱里会 `spawn EPERM`：

```bash
node --test --experimental-test-isolation=none test/pure.test.mjs
```

**期望**

```
check passed
```
```
i18n coverage ok
```
```
versions consistent: 0.14.0 (package/index/changelog/market)
```
```
22/22 gates passed
```
`npm test` 末段是 TAP 汇总，`# fail 0`、`# cancelled 0`；退出码 0。

**失败时怎么办**

- `check.mjs` 报 `tools registered: N` 与 README/locale 不符 → 改文档与词典，不要改快照；
  报 `lib/xxx.mjs` 超过行数上限 → 拆模块，不要抬上限。
- `check-i18n.mjs` 报 `MISSING` → 界面新文案没进 `locale/panel-en.json`；报 `UNUSED` → 词典里有死键，删掉。
- `check-release.mjs` 报版本不一致 → 四处版本（package / `lib/http.mjs` 的 `PLUGIN_VERSION` / CHANGELOG / market 索引）不同步。
- `gates.mjs` 报某项 `FAIL` → 不要绕过或改阈值：按失败项修复不变量（单写闸门、路由准入、工具数、客户端 apply 等）。
- 测试报 `spawn EPERM` → 少了 `--experimental-test-isolation=none`，不是代码问题。

## 2 总验收 `acceptance.mjs`

**命令**

```bash
node scripts/acceptance.mjs
# 只跑一条：
node scripts/acceptance.mjs --only A02
```

**期望** 15 行 `Axx` 判定（A01–A15），`PASS` 之外只允许两类：

```
A01 PASS range=>=0.3.0-rc.1 <0.4.0-0 lower=ok upper=blocked compat=ok probe=ok judge=semver@DSH-runtime
A02 PASS tests=N fail=0 skipped=N flows=4/4 files=N
A03 PASS tools=21/21 index.js=N lines lib=N modules
A05 PASS bypassDefault=false route=direct:system-dns cases=7/7
A07 PASS cases=6/6 branches=5/5 cache=map resolvedFor=yes
A08 PASS timingSafeEqual=used panelToken401=yes
A10 PASS 0 violations in N commits (range …)
A11 PASS files=<n> steps=<n>
A12 PASS rejected=no-request allowed-once=1 request …
A13 PASS dedupe=1/2 …
```

（`…` 处是随实现演进的细节，判据是行首的 `PASS`／`FAIL`，不是那串数字。）

- `A07 manual:` / `A12 manual:` 两行是**人工项提示**，不算失败；它们对应的动作就是本文件的第 6、4 步。
- `SKIP(no-credential)` 表示没连接 GitHub，**不算通过**；本文件第 3 步起都需要真实连接。
- 有 `FAIL` 时退出码 1，末尾打印 `N check(s) failed`。

**失败时怎么办**

- `FAIL` 行自带细节（`fail=2: <用例名>`）：先单独跑那条用例，再回看本文件第 1 步。
- `A02` 报 `scripts.test lists files that do not exist` → 测试文件改名了，`package.json` 没跟上。
- `A10` 报 `SKIP(no-git)` → 本机没有 git，属正常降级；CI 上必须是真的 `0 violations`。

## 3 状态页四项事实

**命令**（面板动作即可，不需要敲命令）

1. 打开 DSH → 设置 → 插件 → **GitHub 控制台**（或左侧栏同名入口）；
2. 看页面顶部「宿主 / 连接 / 安装 / 网络」这四格；
3. 想拿原始 JSON 就对 Agent 说：`gh_status`。

**期望**

- **宿主兼容**：`compat.version` = 当前宿主版本（例如 `0.3.0-rc.1` 或 `0.3.0-rc.2`，必须在 `engines.dsh` 区间内），
  `compat.supported` = `true`，`compat.degraded` = `[]`（面板上显示「宿主兼容：是」）。
  当前 `engines.dsh` 为 `>=0.3.0-rc.1 <0.4.0-0`（支持 0.3.0-rc.1 及 0.3.x，不支持 0.2.x，拒绝 0.4.x）；
  若宿主版本在区间外，插件会**拒绝加载**，状态页会是别的东西。
- **连接方式**：`auth.kind` 为 `app` / `oauth` / `pat` / `env` 之一，并显示账户名与 `auth.readOnly`。
- **installation 匹配来源**：`installationMatch` ∈ `auto(repo)` / `pinned(manual)` / `single`；
  只装了一个安装时是 `single`，装了多个且按仓库解析出来时是 `auto(repo)`。
- **网络线路**：`network.route` = `proxy` / `direct:public-dns` / `direct:system-dns` 之一，
  `network.addresses` 非空；`network.localRedirect: true` 且线路仍是 `direct:public-dns`
  说明检测到 hosts 劫持并已绕开（GitHub 加速工具场景）。

**失败时怎么办**

- 四格里有 `—`：对应服务缺失。`compat.missing` 会点名缺哪个服务（`webServer` 缺失 = 面板路由没注册）。
- `network.route` 为空：还没发过请求，点一次「刷新」；一直为空则看 `network.hint`。
- `auth.kind` 是 `none`：按第 3 步的「连接方式」先连接，别在没连上时判断其他字段。

## 4 审批卡与拒绝语义（`gh_pulls action=merge`）

**命令**

1. 在 DSH 的审批设置里，把 `gh_pulls` 的策略设为 `ask`（`0003` 判定表里 `gh_pulls#merge` 是无条件 A 级，默认就会弹卡）；
2. 对 Agent 说：`gh_pulls action=merge owner=<owner> name=<repo> number=<n>`（**不要**加 `confirm: true`）；
3. 审批卡弹出后点「拒绝」；
4. 对 Agent 说：`gh_audit limit=5`。

**期望**

- 弹出审批卡，卡上写明要合并的 `<owner>/<repo> #<n>`；
- 拒绝后工具返回宿主错误 `APPROVAL_REJECTED`（撤回是 `APPROVAL_CANCELLED`，没有审批通道是 `APPROVAL_UNAVAILABLE`）；
- `gh_audit` 里**没有**这次合并的写行（一条 `PATCH /pulls/<n>/merge` 都不该出现）：
  拒绝发生在写闸门之前，请求一次都没发出去。

**失败时怎么办**

- 没有审批卡而是直接合并了 → 检查是否给了 `confirm: true`（`confirm` 只对「无审批通道」的场景兜底），
  以及审批策略是否真的是 `ask`。
- 返回 `APPROVAL_UNAVAILABLE` 说明当前会话没有审批通道（例如在后台任务里跑）；这是 fail-closed 的正常结果，
  请在**交互会话**里重试。
- 审计里出现了写行 → 这是缺陷，请把 `gh_audit` 的那几行贴进 issue（脱敏后）。

### 4.1 只读预览与确认名（0.14.0 / F1）

以下第 3、4 步是**拒绝路径**（应在发任何 GitHub 请求前被拒），不要真的对真实仓库执行删除/合并；真实删除/合并/覆盖密钥等 A 级动作不在普通自测里演练。

**命令**

1. 对 Agent 说：`gh_repos action=delete owner=<owner> name=<repo> preview: true`（或同义别名 `dryRun: true`）；
2. 对 Agent 说：`gh_audit limit=5`；
3. 对 Agent 说：`gh_repos action=delete owner=<owner> name=<repo> confirm: true`（故意不带 `confirmName`）；
4. 再对 Agent 说：`gh_repos action=delete owner=<owner> name=<repo> confirm: true confirmName=<错误的名字>`；
5. 打开面板里任意破坏性按钮（例如分支/标签删除、仓库设置里的删除），点到预览弹窗为止，**不确认**（或只在测试仓库里完成输入名称确认）。

**期望**

- 第 1 步返回只读预览对象：`dryRun: true` / `preview: true`、`destructive: true`、`level: "A"`、`target`、`impact`、`undo`、`confirm.confirmName`，以及 `wouldSend: false`、`audited: false`、`approvalAsked: false`；
  它**不向 GitHub 发请求、不弹审批卡、不写审计**（第 2 步 `gh_audit` 与预览前一致）；
- 第 3 步缺少确认名被拒：错误码 `CONFIRM_NAME_REQUIRED`，不发出任何 GitHub 请求、不写审计；
- 第 4 步确认名不匹配被拒：错误码 `CONFIRM_NAME_MISMATCH`，同样零请求、零审计；
- 第 5 步面板先展示预览（影响面、是否可撤销、备份建议），必须输入与目标逐字一致的确认名（仓库 `owner/name` 或资源名）后才能提交；取消或输入错误时不发送写请求；
- 0.14.0 起 11 条破坏性面板写路由另需一次性 nonce（见 4.2）；其它普通写仍只有通道标记 `panel-nonce`，同源 + 桥令牌 + 宿主 route auth 模型未变。

**失败时怎么办**

- 预览就发出了写请求、弹了审批卡或写了审计 → 属缺陷，请把工具返回与 `gh_audit` 脱敏行贴进 issue（不要贴真实令牌、私钥或真实仓库内容）。
- 缺少或写错 `confirmName` 竟然执行了 → 立即停止，不要在真实仓库重试，按 `SECURITY.md` 私下报告。
- 面板跳过预览直接提交、或不输入确认名就能提交 → 记录版本与隐私模式截图，对照 `docs/decisions/0010` 提 issue。

### 4.2 面板破坏性写一次性 nonce（0.14.0 / F2）

以下只在测试 profile / 测试仓库或本地夹具上演练；拒绝路径应在发任何 GitHub 请求前返回。不要把真实 nonce 值贴进 issue/日志。

**命令**

1. 对 Agent 说：`gh_audit action="panel.nonce" limit=10`，先确认当前有无记录；
2. 在面板里打开一个破坏性按钮（如测试仓库的删除分支/仓库设置），完成预览并输入确认名后取消（不应产生 nonce 或写请求）；若在测试仓库实际确认提交，观察成功后 `gh_audit` 是否出现 `panel.nonce-issued` 与 `panel.nonce-consumed`；
3. 用测试脚本（带当前会话桥凭据，勿打印值）向 `/github-console/api/repo/delete` 直接 POST 不带 `nonce` 的体，期望 400 `NONCE_REQUIRED`；
4. 向 `/github-console/api/write-nonce` 用同一最终 body 取 nonce 后提交一次（成功或业务错误），再用同一 nonce 重放一次，期望 400 `NONCE_INVALID`（重放）且无第二次 GitHub 写请求；
5. 等 5 分钟后再用旧 nonce，或修改最终 body 后提交，期望 `NONCE_EXPIRED` / `NONCE_INVALID`；
6. 无桥凭据直接请求上述路由（带或不带 nonce），期望 401（桥令牌在 nonce 之前），随后用有效凭据与未用过 nonce 仍可用；
7. 普通低风险读/追加写（如 `POST /github-console/api/status`、`git/tag/create`）不带 nonce 仍正常工作。

**期望**

- 服务端只在内存保存 nonce 的 sha256；TTL 5 分钟、单次消费、失败 5 次作废；绑定 method+route+最终 body 哈希（排除 nonce）+连接快照+桥身份；
- 缺失/错误/重放/过期/错 payload/错连接/错桥身份全部被拒且**零 GitHub 写请求**（只有 `panel.nonce-reject` 拒绝审计行，不产生写审计行）；
- 成功提交产生 `panel.nonce-issued` / `panel.nonce-consumed` 审计，写审计行仍带旧通道标记 `approval: 'panel-nonce'`（两者独立，均不含 nonce 明文）；
- 未认证请求先 401，不消耗 nonce 失败次数；低风险读写不回归。

**失败时怎么办**

- 无 nonce 仍写成功、或重放/过期 nonce 仍写成功 → 立即停止并私下报告安全问题，附版本与脱敏响应；
- 普通读/追加写被要求 nonce → 记录路由与版本，对照 `docs/decisions/0011` 提 issue；
- 审计出现 nonce 明文或令牌/私钥 → 停止并私下报告，切勿贴原文。

## 5 只读降级（`readOnly: true`）

**命令**

1. 在插件配置（`cordis.patch.yml` 的 `config`）里加 `readOnly: true`，重载插件；
2. 对 Agent 说：`gh_status`，确认 `auth.readOnly` = `true`；
3. 对 Agent 说：`gh_issues action=create owner=<owner> name=<repo> title=<标题> body=<正文>`（任意写工具都行）；
4. 对 Agent 说：`gh_audit limit=5`。

**期望**

- `gh_status.auth.readOnly` = `true`，`readOnlyReason` = `配置里把 readOnly 设成了 true`；
- 写工具被拒，错误码 `READ_ONLY`，消息含 `只读模式已开启（readOnly: true），写操作已拒绝`；
- 读工具（`gh_status`、`gh_issues` 的 `action=board` / `action=list`）照常工作；
- `gh_audit` 里**留痕**一行 `ok: false`、`detail: readOnly` —— 被拒的写也要有审计，这是有意设计。

**失败时怎么办**

- 写操作成功 → 说明它绕过了唯一写闸门 `call()`，属严重缺陷，立即报。
- 审计里没有拒绝行 → 同上，`writeAudit()` 没接在 `call()` 里。
- 记下这一行审计原文（不含令牌）作为证据。

## 6 双账号：个人 + 组织各装一次

**命令**

1. 用**你自己注册**的那个 App，在你个人账号下安装一次，只勾选一个测试仓库；
2. 用**同一个** App，再在一个组织下安装一次，勾选组织里的一个测试仓库；
3. 面板「连接」页点「刷新安装」，确认 `installationCount` = `2`；
4. 对 Agent 说：`gh_status`，看 `installationMatch` 与每个 `installations[].resolvedFor`；
5. **不要改任何设置**，直接对 Agent 说：`gh_issues action=board owner=<组织> name=<repo>`（换成组织那个仓库），
   再对个人仓库说一次 `gh_issues action=board owner=<owner> name=<repo>`。

**期望**

- `installationMatch` = `auto(repo)`；
- `installations[]` 里两个条目各带 `resolvedFor`：`<个人>/<repo>` 与 `<组织>/<repo>`，互不覆盖；
- 两个仓库的 `gh_issues action=board` 都成功，用的分别是各自的安装令牌——中间不需要手动切仓库、
  也不需要把 `installationId` 写进配置；
- 两个安装都没有的仓库，错误体里**列出候选**（哪个安装能访问哪些仓库），而不是沉默失败。

**失败时怎么办**

- 只有 `single`、且 `resolvedFor` 为空 → 安装令牌没按仓库解析：看 `installations[].repositorySelection`
  是否为 `all`；`all` 与 `selected` 的解析路径不同。
- 换仓库后 403 → 令牌是上一个仓库的（缓存键没带仓库）；等 1 分钟令牌自然过期再试，
  或把 `resolvedFor` 与错误体一起贴进 issue。
- 这一条是**人工项**（`acceptance` 的 `A07 manual:` 指向它），没人能替你跑。

## 7 分批发布：一个 ≥300 文件的仓库

**命令**

1. 准备一个**测试仓库**（别用生产仓库），本地目录里放 ≥300 个文件（其中放一个带执行位的脚本，
   Linux/macOS 下 `chmod +x`，Windows 下用 git 记录的执行位）；
2. 对 Agent 说：`plugin_publish action=publish dir=~/…/my-plugin owner=<owner> repo=<repo> confirm: true`；
3. 拿到 job id 后对 Agent 说：`plugin_publish action=status jobId=<job id>`；
4. 回读远端：对 Agent 说 `gh_repos action=tree owner=<owner> name=<repo> ref=<分支>`；
5. 本地对照：`find ~/…/my-plugin -type f | sed "s|^~/…/my-plugin/||" | sort > ~/local.txt`
   （Windows 用 `Get-ChildItem -Recurse -File` 等价写法）。

**期望**

- 预检不 block，且**没有任何文件被静默丢弃**：`files` / `assets` / `droppedByBudget` 三个数字都看得见，
  `complete` = `true`；
- `plugin_publish action=status` 的步骤里能看到 `push 1/2：本批 N 个文件`、`push 2/2：本批 M 个文件`
  （>300 文件必然分批，每批 ≤250 文件 / ≤6 MB），最终汇总 `push n/n：… （每批 a/b/c） → <分支> @ <sha7>`；
- 提交信息是 `… (1/2)`、`… (2/2)`，仍是合法的 Conventional Commits（第 1 步/CI 会验）；
- `gh_repos action=tree` 的路径集合与本地 `sort` 结果**全等**（数量与路径逐条相同），
  执行位在回读的 `mode` 里是 `100755`；
- 远端 `.github/workflows/*` 没被这次推送删掉（删除同步的保护名单）。

**失败时怎么办**

- 中途 500：job 会留下 `completedCommits` 与 `resumeFrom`，把它填回 `plugin_publish` 继续，
  不要从头重推（会多出空提交）。
- 文件数对不上：先看 `droppedByBudget` 是否非空（预检就该 block）；
  再看是不是命中了敏感文件名（`.env*`、`*.pem|key|p12`、`id_rsa*`、`credentials.json`）。
- 执行位丢了：本机是 Windows 时 `chmod` 语义受限，用 `git update-index --chmod=+x` 之类的办法确认源目录里真有执行位。

## 8 npm 发布：GitHub Actions（当前 `NPM_TOKEN` secret，计划切 Trusted Publisher/OIDC）

**命令**

1. 对 Agent 说：`plugin_npm_publish dir=~/…/my-plugin owner=<owner> repo=<repo> confirm: true`；
2. 等 run 结束后回读（**1–5 分钟内** registry 才可见，单次 404 不代表失败）：

```bash
npm view <包名> dist-tags --json
npm view <包名>@<版本> dist.attestations --json
```

3. 对 Agent 说：`gh_actions owner=<owner> name=<repo>`，确认最新一次 `publish.yml` 是 `success`。

**期望**

- `dist-tags.latest` = 刚发的 `<版本>`；
- `dist.attestations` 非空（有 `url` 与 provenance），由 `id-token: write` 与 npm 签发流程产生；
- **当前口径**：`publish.yml` 通过 GitHub Actions Secret `NPM_TOKEN` 鉴权（短期 granular token，仅 `dsh-github-console`、Read and write、Bypass 2FA，**2026-12-22 到期**；计划切换 npm Trusted Publisher/OIDC）；
  **插件本身不保存、不使用 npm 令牌**，本机不执行 `npm publish`、不读取 `NODE_AUTH_TOKEN`；不要在命令、日志、文档里写 token 值；
- 首个版本是例外：npm 无法给还不存在的包挂 trusted publisher，首版需人工发一次（或用仓库 secret 发），
  之后的版本才走无令牌 OIDC（当前尚未切换成功）。

**失败时怎么办**

- `dist-tags.latest` 还是旧版本：等 1–5 分钟再查，最多轮询几次；同时看 run 日志里的 `npm publish` 结尾。
- `attestations` 为空：run 没有 `id-token: write` 权限，或 npm 侧未完成 provenance/发布鉴权配置；对照 `publish.yml` 与 run 日志排查。
- run 红：用 `gh_actions_log` 看 step 日志尾部；常见原因是版本号已存在（幂等：同版本会跳过而不是报错）或 `NPM_TOKEN` 已过期/缺失（2026-12-22 到期，届时轮换 secret 或切 OIDC）。

## 9 市场索引：生成、pin 到提交、可读

**命令**

1. 对 Agent 说：`plugin_market_index dir=~/…/my-plugin owner=<owner> repo=<repo>`；
2. 用宿主给的端口读回：

```bash
curl -s "http://127.0.0.1:<端口>/github-console/market/index.json"
```

3. 对 Agent 说：`plugin_market_attach`（把这条索引加进本机的市场源）。

**期望**

- 索引是 `format: 1`，里面 `target` 指向**提交级**的安装规格（`git+https://…@<commit>&path:/…`），
  不是分支名——分支会漂，提交不会；
- HTTP `200`，`content-type: application/json`，内容是完整的一篇索引文档（多条目的 `entries[]`）；
- 这个路由**匿名可读**（市场读取方没有凭据），只暴露生成的索引文档本身；
- 对 Agent 说 `plugin_market_probe name=<包名>`，报 `published: true`（或 `unknown`，绝不报 `absent`）。

**失败时怎么办**

- `404 还没有生成市场索引`：先执行第 1 步生成；
- `401`：你访问的是 `/github-console/api/*`（需要桥令牌），索引地址是 `/github-console/market/index.json`；
- 索引里的 `target` 是分支而不是提交：说明生成时仓库里还没有可 pin 的提交，push 一次再生成。

## 10 隐私模式截图

**命令**

1. 打开插件面板，点右上角的「隐私：关」→ 变成「隐私：开」；
2. 依次截图：总览页、仓库页、讨论页、设置 → 发布与市场页（顺序见 `screenshots.json`）；
3. 图片存到 `assets/screenshots/`，按 `screenshots.json` 的顺序命名。

**期望**

- 本机绝对路径显示为 `~/…`（例如 `~/…/my-plugin`），不再出现盘符或账户名；
- 本地插件名显示为 `@local/•••`；installation id 显示为 `•••`；
- 四张图里都搜不到你的账户名、真实仓库名、令牌前缀。

**失败时怎么办**

- 还有真实路径 → 关掉重开隐私模式（开关作用于渲染层），或直接不截这一屏；
- **不要**截「设置 → 账号与余额」——那里会带邮箱前缀与余额，与插件无关。

## 11 审计与写节流

**命令**

```bash
tail -n 5 "$DSH_HOME/storages/dsh-github-console/audit.ndjson"
ls -l "$DSH_HOME/storages/dsh-github-console/"
```

**期望**

- 每行一个 JSON，至少含 `at` / `action`（`"METHOD /path"`）/ `ok` / `account`；
  写请求无论成功或被拒都有行（被拒的 `ok: false` 且 `detail` 写明原因，例如 `readOnly`）；
- 同一 job 内的连续写之间**至少隔 1 秒**（写节流），跨 job 的突发不等；
- 文件超过 2 MB 时出现 `audit.ndjson.1`（只保留上一份，不会无限增长）：
  长期运行后 `ls` 能看到它，且 `audit.ndjson` 从空开始重新累积。

**失败时怎么办**

- 写了却看不到行 → 该请求没走 `call()`，属缺陷；
- 审计里出现令牌原文 → 立即报告（这是安全缺陷，走 `SECURITY.md`）；
- 目录不存在 → 还没发生过任何写操作，先做一次第 5 步的写尝试再看。

## 12 已知限制（设计取舍，不是缺陷）

**命令**

```bash
# 读 README 的「已知限制」小节，与下面这份清单对照
sed -n '/## 已知限制/,/^## /p' README.md
# Windows PowerShell：
# Select-String -Path README.md -Pattern '## 已知限制' -Context 0,20
```

**期望**

打印出来的条目与下面这份清单**逐条对应**（文字可能更新，条目数不应突然变多或少掉一整类）。
下面每一条都是有意为之：提 issue 时请说明为什么值得改，而不是当成 bug。

- **个人仓库创建不在 API 内**：App 安装令牌结构上不能调 `POST /user/repos`，先建仓或建空仓再让插件推送。
- **不在本机执行 npm**：发布走 GitHub Actions；当前通过仓库 Secret `NPM_TOKEN`（短期 granular token，2026-12-22 到期，计划切 Trusted Publisher/OIDC），本机与插件零 npm 调用、零 npm 令牌保存/使用。
- **不自动提交第三方市场 PR**：awesome-dsh-plugin 的条目仍需你提一次 PR（面板可生成字段）。
- **不接收 webhook**：本机没有公网入口，收件箱是拉取式（`gh_notifications` 主动读）。
- **写请求不自动重试**：`POST/PATCH/DELETE` 单次；超时后可能已在服务端生效，重发会重复建 issue/评论。
  读请求与 `PUT`（contents API 用 `sha` 做乐观锁）才重试；Git Data 的内容寻址写单独只重试 5xx。
- **执行位只做回读校验**：本机是 Windows 时本地 `chmod` 语义受限，执行位相关的用例因此在 Linux CI 上才真跑。
- **私钥与令牌只在 Host 侧**：面板拿不到原文，只能看到账户名、id 与到期时间；
  `readOnly: true` 时写操作在唯一写闸门被拒，并照样留审计。
- **合并 / 重跑 / 发布类工具需要审批**：`ask` 策略下弹审批卡；会话没有审批通道时需显式 `confirm: true`
  （fail-closed，不会因为"没通道"就放行）。

**失败时怎么办**

- 这条没有"失败"可言。若你认为某条限制应该被打破，请按 `.github/ISSUE_TEMPLATE/feature.yml`
  说清场景与代价（权限、可回滚性、与其他取舍的冲突）。
- 若 README 与本清单**互相矛盾**，那是文档漂移：以 README 为准并提 issue（说明是哪一条、哪一行）。

---

## 13 面板自省、冷安装演练与发布纪律（0.11.0 起；0.14.0 增补）

这一节都是**面板上看得见**的项，静态门禁证明不了；契约在 `docs/decisions/0008`。

**13.1 健康条（V-01）**

1. 打开面板，看标题下面那条：应有「健康」+ 四项——配额、令牌、审计、宿主，每项前面一个小圆点；
2. 断开连接（`gh_auth` 的 `pat-clear`，或面板里清掉凭据）再刷新：配额应变「配额未知」、
   令牌应变「未连接」——**不是**绿色、也不是「配额 0/0」；
3. 点右侧「去处理」：应跳到「设置 → 连接方式」。

判定：「未知」不算通过。`unknown` 与 `ok` 必须能从文字上分开。

**13.2 审计重放（F-13）**

1. 设置 → 审计 → 点「全部」；
2. 任一行点「重放」：应展开「请求 ID … · 耗时 … ms」与一条 `curl` 命令；
3. 命令里只能是 `$GITHUB_TOKEN`，**搜不到任何真实令牌片段**；写请求的命令以 `-d @body.json` 结尾，
   并有一句「审计不记录请求体」的说明。

**13.3 输出预算（F-15）**

```
gh_audit { "action": "list", "limit": 500 }
```

期望：结果里出现 `truncated`，`dropped` 指出被砍的是哪个字段、`kept` 多少、`had` 多少，
`total` 是 `null`。**不能**出现「悄悄少给一半、且没有任何说明」的结果。

**13.4 请求统计（F-14）**

在同一页刷新一次审计，`gh_status.stats` 的 `notModified` 应增长（条件读命中 304），
`cached` 是当前持有验证器的端点数。写请求不会命中 304。

**13.5 键盘流（F-16）**

1. 按 `?`：出现快捷键表；`Esc` 关闭；
2. 按 `:`、`/`：命令面板打开，输入框提示分别变成「输入命令名…」「搜索 issues / 仓库…」；
3. 收件箱里按 `j` / `k`：PR 列表高亮上下移动，`Enter` 打开那一条；
4. 在任意输入框里按 `j`：应该只打出一个字母，**不能**移动列表。

**13.6 截图（当前 4 张，顺序见 `screenshots.json`）**

面板信息架构是 5 个视图（总览 / 仓库 / 收件箱 / 动态 / 设置）+ 4 个设置子页
（连接方式 / 审批队列 / 发布与市场 / 审计）。`screenshots.json` 按顺序列出**当前四张**：

| 文件 | 拍的是什么 |
|---|---|
| `01-overview.png` | 顶栏（版本/连接/只读闸门）+ **健康条四项** + 发现卡 + 总览卡 |
| `02-repos.png` | 仓库视图与五个子页签（文件 / 分支与标签 / Issue·PR 看板 / 讨论 / 本地改动） |
| `04-discussions.png` | 讨论页签：列表只读一页，开贴与删帖在工具面 |
| `03-settings-publish.png` | 「发布与市场」降级为设置里的一页 + 首次进设置的引导卡 |

**审计页有意不对外发**：它的每一行就是证据本身，`action` 里带真实 installation id
（例如 `POST /app/installations/<id>/access_tokens`），而隐私模式只该遮蔽**本机路径与本地面板名**，
改写证据文本等于伪造证据。要分享审计页请自己打码后再发。

旧的 `01-status.png` / `02-publish.png` / … / `07-audit.png` 是 0.10.x 的界面，**已不在清单里**，
留在目录里仅作历史对照。

**拍法（有桌面控制时）**：面板右上角「隐私：开」→ 用宿主的视图切换（本插件是 `gh_ui {view, sub, privacy}`）
逐页切 → 截图 → 按窗口区域裁到面板列 → 存 `assets/screenshots/`。

**13.7 干净 profile 冷安装演练（F4-3；本轮未执行 · 未验证）**

> 演练由**人**在隔离环境执行。本轮只补步骤与证据模板，**没有执行冷安装演练，没有停用/卸载当前插件，没有修改 profile 或凭据存储**；下面的证据模板留空由执行人填写。不得写入真实凭据、令牌、Cookie、真实仓库内容或完整本机路径。

**步骤**

1. **备份 / 隔离**：把当前插件安装目录与 `$DSH_HOME/storages/dsh-github-console/` 备份到 `~/…/dsh-github-console-backup-<日期>`（证据里只写 `~/…`），另建证据目录 `~/…/cold-install-evidence-<日期>`；
2. **停用当前插件（由人决定，当前轮不做）**：若在现有 profile 上演练，先 `plugin_manager set_bundle dsh-github-console enabled:false`；若使用隔离 profile / 临时 `$DSH_HOME`，不要动当前 profile；
3. **准备空 profile / 隔离目录**：新建独立 profile 或隔离的 `$DSH_HOME`（例如 `~/…/cold-profile-<日期>`），确认其中没有 `github-console/*` 凭据（`app` / `install` / `pat` / `oauth` / `oauth-device` / `oauth-callback` / `active` / `bridge` / `index` / `workspace`），也不带旧的市场索引缓存；
4. **获取安装包**：从目标版本（0.14.0）的 GitHub Release 下载双资产 `dsh-github-console-0.14.0.tgz` 与 `dsh-github-console.tgz`，或使用本地构建的 `dsh-github-console-0.14.0.tgz`；记录文件大小与 SHA-256，解压到隔离目录（不要用 `link:` 指向源目录做长期安装）；
5. **安装**：在隔离环境中通过 DSH 插件安装入口从上述 `.tgz` / 目录安装，记录命令与输出摘要（脱敏）；
6. **刷新页面 / `gh_status` 回读**：刷新页面（Client 改动必须刷新才生效），运行 `gh_status`，记录 `version`、`compat.version`、`compat.supported`、`bridge.admission`、工具数量（21）与 `approval.asksFor` 数量（23）；确认侧栏入口、设置分区与主面板都在，控制台出现 `[github-console] client applied`；
7. **只读冒烟**：不写入真实凭据；如确需连接，使用低权限/测试凭据并在演练后清除（不在证据里写令牌）。按本文件第 3 步核对状态四项，再做只读调用（如 `gh_repos action=list`、`gh_issues action=list`）；不执行任何写操作；
8. **记录与清理**：记录环境快照（OS、DSH 版本、Node 版本、插件版本、安装来源/资产 SHA-256、时间）、命令输出摘要、未验证项；清理演练用的临时凭据与隔离目录（或按备份恢复），不要把临时凭据留在 profile 里。

**证据模板（留空由执行人填写）**

| 项 | 填写内容 |
| --- | --- |
| 执行人 / 日期 | |
| 环境快照（OS / DSH / Node / 插件版本） | |
| 安装来源（双资产或本地 `.tgz`）与大小 / SHA-256 | |
| 是否使用隔离 profile / 临时 `$DSH_HOME`（只写 `~/…`） | |
| 安装命令与结果摘要（脱敏） | |
| `gh_status` 摘要（version / compat / bridge.admission / tools / asksFor） | |
| 页面刷新后入口与 `[github-console] client applied` | |
| 只读冒烟结果（读操作与返回摘要，不含令牌/真实仓库内容） | |
| 清理动作（临时凭据 / 隔离目录 / 恢复备份） | |
| 未验证项与失败记录 | |

**13.8 发布节奏与数字守护（F4-4）**

- **一轮修复一版**：合批发版，一轮修复只发一个版本；不为一处文案或 UI 连发小版本；一个版本只升一次号。
- **版本四处一致**：`package.json`、`lib/http.mjs` 的 `PLUGIN_VERSION`、`CHANGELOG.md`、`market/index.json`（发布后由生成器写入）必须一致；`node scripts/check-release.mjs` 输出 `versions consistent: <版本>` 才算过。发布前不要把 market 索引的 `source.commit` / `publishTimestamp` 手写成新值。
- **同版本幂等**：同版本重跑不产出第二个 Release（已存在则跳过），资产同名覆盖；`plugin_release#asset` 双资产命名 `<包名>-<版本>.tgz` + `<包名>.tgz`（后者供 `releases/latest/download/` 使用）。
- **npm 回读轮询 1–5 分钟**：`npm publish` 成功 ≠ registry 立刻可见；以 `dist-tags.latest` 变成本次版本且 `versions[<版本>].dist.attestations` 存在（provenance 可回读）为准，单次 200/404 不能下结论。
- **市场索引发布后重新生成**：先提交代码，再运行 `plugin_market action=index` 重新生成并提交索引（`source.commit` pin 到目标提交、`version` 与 `engines.dsh` 正确），随后 `attach` 并回读条目；不伪造 `source.commit` / `publishTimestamp`，不手改旧索引冒充新发布。
- **不重写已发布 tag**：已发布的 tag/Release（如 `v0.13.0` / `v0.13.1`）保持不动；发现问题用新 patch 版本修复。
- **`NPM_TOKEN` 到期提醒**：当前 GitHub Actions Secret `NPM_TOKEN` 为短期 granular token，**2026-12-22 到期**；到期前由维护者在 npm 轮换并更新 Secret，或在 npmjs.com 配置 npm Trusted Publisher（repo `artbnjk/dsh-github-console`、workflow `publish.yml`、允许 npm publish）后切回无 token OIDC。插件本身不保存/不使用 npm 令牌。
- **数字可复现**：README / CHANGELOG / 维护手册里的工具数（21）、A 级动作数（23）、测试文件/用例数、gates 数（22）、A01–A15 等数字必须能在本地重跑输出中复现，并随同一次发布同步更新；未实跑的数字不预写，历史条目保留不改。
- **CI 证据边界**：0.13.1 已有 Linux/Node 22 `check` 成功运行记录（run 49535702604 等）；0.14.0 的 Linux CI 以本次发布提交在 GitHub Actions 的 `check` 运行结果为准（不要在未核对运行记录前宣称通过）。
- **客户端源码构建**：0.14.0 起 `client.js` 由 `client-src/*.js` 确定性拼接；改动客户端后运行 `node scripts/build-client.mjs`，并用 `node scripts/build-client.mjs --check` / `node scripts/check.mjs` 确认生成文件与源一致。
- 发布前还必须跑全量门禁与真实只读验收（见第 1、2、3、4 步）；发布前备份当前安装目录到 `_backup/dsh-github-console-<版本>-<时间戳>`（不在插件根内）。

## 附：一次完整自测的顺序

第 1 → 2 步（不需要凭据，纯本地）→ 第 3 → 4 → 5 步（需要一个真实连接）→ 第 6 → 7 步（需要第二个安装与一个测试仓库）
→ 第 8 → 9 步（需要发布权限）→ 第 10 → 11 步（截图与证据）→ 第 12 → 13 步（已知限制、面板自省读数确认；13.7 / 13.8 为冷安装演练模板与发布纪律）。
把每步的「命令 + 期望行」原样贴进 issue，就是外部使用证据。
