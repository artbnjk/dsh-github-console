# Changelog

Format: one entry per released version, produced by changesets
(`.changeset/config.json`). This machine has no git, so `changeset version` is
not run locally; `scripts/check-release.mjs` is what keeps the four copies of the
version string in step until it is.

## 0.10.2

一个**静默失败**的 bug（D-16），影响「市场索引」的本地副本。无新配置项，无破坏性变更。

### D-16 本地市场索引副本不再静默失步

0.10.0/0.10.1 里 `persistLocalIndex` 被拆成了「空的外层函数 + 内层函数」：外层接收 `cfg` 却什么都不做，
内层用到 `cfg` 却没收到它。结果每次调用都抛 `cfg is not defined`，而两个调用点都写成
`.catch(() => {})` —— **异常被吞掉**。

症状很安静：`plugin_market_index` 的**仓库副本**正常推进（pin 到当前提交），**本地副本**一直停在上一版
的 pin。于是下一次 `plugin_publish` 会从磁盘收集这份旧文件、把仓库里新鲜的索引覆盖回去，同时
「本机可读的市场索引」也一直指向旧提交。两次发布（0.10.0、0.10.1）都是这个状态，是我手工把本地文件
对齐回来才发现的。

修复：

- `lib/market.mjs` 的 `persistLocalIndex(cfg, dir, doc)` 改回单个函数（写文件、返回路径）；
- 两个调用点（工具 `plugin_market_index` 与面板同名路由）不再吞异常，改为 `console.warn` 打印，
  提交已经发生所以仍不让调用失败——但**它不再安静**；
- 新增 `test/market-index.test.mjs`（3 例）：写入路径与内容回读一致、自动创建嵌套目录、
  以及「必须返回路径、缺 `cfg` 必须 reject」——正是那次坏形态的回归守卫。

### 已知偏差

不变：`lib/gh.mjs` 1680、`lib/tools.mjs` 1170、`lib/idempotency.mjs` 370（均已在 `scripts/check.mjs` 登记理由）。

## 0.10.1

0.10.0 发布后暴露的两个缺陷（D-14、D-15）。都是**安全/可用性修复**，没有新的配置项，也没有破坏性变更。

### D-14 HTTP 路由接入宿主的连接准入

上一版 `/github-console/*` 是直接挂在宿主 `webServer` 上的，**没有**调用宿主的信任围栏，因此
被 dshmarket 目录（awesome-dsh-plugin#21476）在条目描述里标注了「HTTP 路由未做 DSH 权限校验」。
现在：

- 除市场索引外，**每个路由先问** `ctx.connection.requestRejection(request)`：宿主的 Host/Origin
  白名单挡 DNS rebinding 与跨站调用，未认证的调用者得到 401；被拒时按 403（`HOST_UNTRUSTED`）或
  401（`UNAUTHORIZED`）直接回绝，不进入任何业务分支。`/setup`、`/callback`、`/oauth/callback`、
  `/device*` 这四个此前**完全无鉴权**的页面由此补上。
- `/github-console/market/index.json` **保持匿名**：本机市场源由宿主侧的市场读取器抓取，不带浏览器
  会话；加围栏会把「本地市场源」这个功能打坏。索引本身不含任何秘密。
- `gh_status.bridge.admission` 报告围栏状态（`connection` / `none`）；宿主未挂载该服务时降级为
  原来的桥令牌校验，并在状态里如实标注。
- 对应测试：`test/connection.test.mjs`（伪造 403/401、匿名索引、无服务降级）。

### D-15 过期的 OAuth 令牌不再被当作可用连接

发布 0.10.0 时第一次失败在 `Bad credentials`：面板把连接切到了一条**14 小时前就过期**的 OAuth，
之后所有调用都是 GitHub 的不透明 401。现在：

- `resolveAuth()` 遇到过期且刷新失败的 OAuth 令牌**跳过**它，不再把过期令牌交给 `call()`；
- 记住的连接（`github-console/active`）改为「优先尝试 + 其余兜底」，不再是排他锁——只有配置里的
  `authMode` 才是显式钉死的选择；
- `gh_status.connections.oauth` 增加 `expired` / `refreshable` / `reason`；
- `gh_auth action=use mode=oauth` 在过期时直接给出「重新授权一次」的提示，而不是等到下一次调用才 401。

### 已知偏差

- `lib/gh.mjs` 行数上限 1640 → 1680（D-14/D-15 的改动）。这是登记过的例外，不是惯例：下一次要往
  这个文件加东西时，应先把 OAuth 那一簇（token / refresh / status / device flow）拆成
  `lib/oauth.mjs`，让文件回到旧上限之内。

## 0.10.0

本轮评审 13 条缺陷（D-01…D-13）的一次性整改。版本号只升这一次：`package.json`、
宿主侧 `PLUGIN_VERSION`、`market/index.json` 与本文件顶部标题四处同步，因此本标题也是
`scripts/check-release.mjs` 比对的那一行。逐条判定见 `scripts/acceptance.mjs`（A01…A13）。

### 破坏性 / 行为变更

- **`bypassHosts` 默认改为 `false`**：默认尊重本机 hosts 与 VPN。只有证实 hosts 把域名指向
  回环地址**且**出现证书或连接失败时，才自动改用公共 DNS 直连，并把原因记进
  `network.bypassReason`（面板与 `gh_status` 都看得到）。显式写 `true` 的老配置行为不变。
- **`publishBranch` 默认改为空**：空值 = 用仓库自己的 `default_branch`。上一版默认 `main`
  会把从没改过分支名的仓库推到不存在的分支。显式写 `main` 仍然有效。
- **`npmUser` 默认改为空**：运行时取当前登录账号；取不到（未连接 / 匿名）时回退到通用
  npm 设置页 `https://www.npmjs.com/settings/`，不再把作者的账号写进默认值。
- **`engines.dsh` 收紧为 `>=0.2.1-0 <0.3.0-0`**：宿主按 `includePrerelease` 语义判定，
  0.3 发布后本插件会**拒绝加载**——这是有意的取舍（装不上好过装坏），届时 48 小时内出兼容版。
- **破坏性操作改走宿主审批**：`gh_pull_merge`、`gh_actions_rerun`、`gh_batch`、
  `gh_workflow_dispatch`、`gh_issue_update(state=closed)`、`plugin_publish`、
  `plugin_npm_publish`、`plugin_release_asset` 经 `tools/pre-execute` 的 `ask` 由人裁决；
  被拒返回宿主自己的 `APPROVAL_REJECTED` / `APPROVAL_CANCELLED` / `APPROVAL_UNAVAILABLE`，
  且**一个 GitHub 请求都不发**。宿主没有审批服务时降级为「必须 `confirm: true`」，
  审计行记 `approval: 'unavailable'`。
- **推送改为分批**：按目录聚合，每批 ≤250 个文件 / ≤6 MiB，提交信息带 `(n/m)`，发布步骤实时
  显示 `push n/m`；中途失败不是「成功」，而是带 `completedCommits` 与 `resumeFrom` 的结果。
- **`maxPushBytes` 语义变为「单批字节预算」**（默认 6 MiB）：老配置里的 8 MiB 值仍被接受，
  只是现在读作每批预算，不再是整次发布的总量。

### 逐条

- **D-01 兼容闸门与启动能力探测** — `engines.dsh` 加上界，`lib/compat.mjs` 提供
  `hostCompatible()`（三数字白名单，不复用带预发布语义的比较）与 `probeHost()`（逐服务探测）；
  状态页多一行「宿主兼容」和缺失的宿主服务。验证：`A01`。
- **D-02 传输层注入面与关键路径测试** — 假传输层 + 假 ctx，四条关键路径（oauth / manifest /
  push / protected branch）各有独立测试文件。验证：`A02`（读 TAP：91 例、`fail=0`、flows=4/4）。
- **D-03 按职责拆分** — `index.js` 只做装配（167 行），业务在 `lib/` 的 20 个模块里；工具快照
  逐字锁住 41 个工具名与 schema，拆分不能改名、丢项或悄悄改参数。验证：`A03`。
- **D-04 默认值去掉作者习惯** — `npmUser` / `publishBranch` 默认空；空 publishBranch 解析为
  仓库 `default_branch`；npm 令牌页跟随当前登录，取不到时回退通用页。验证：`A04`。
- **D-05 默认尊重系统 DNS** — `bypassHosts` 默认 `false`，仅在被证实的 hosts 劫持下绕行，
  并记录 `bypassReason`；公共 DNS 线路排在系统 DNS 之后。验证：`A05`（7 个判定用例 + 路由顺序
  + 非幂等请求的重放闸门）。
- **D-06 分批推送、丢弃可见** — `lib/chunk.mjs` 分区（1200 文件 → 5 批，path 无丢失），
  `> maxRepoFileBytes`（默认 20 MiB）的单文件走 Release 资产（**只按体积，不看扩展名**），
  `droppedByBudget` 让任何丢弃在预检就 block。验证：`A06`（含 420 文件 / 12 MB 夹具）。
- **D-07 多 installation 自动匹配** — 按仓库所有者解析（`GET /repos/{o}/{r}/installation`
  优先，404/403 退回按 `account.login` 匹配，再退回硬指定），令牌按 installation id 缓存；
  面板显示匹配来源。验证：`A07`（四条分支 + 令牌缓存 + 双账号人工项）。
- **D-08 恒定时间比较** — 面板桥令牌改用 `crypto.timingSafeEqual`，先 sha256 摘要再比较
  （长度不泄露）。验证：`A08`（真跑 `/github-console/api/*`：错令牌 401、无令牌 401、
  存下来的令牌 200）。
- **D-09 版本纪律** — `.changeset/config.json`、本文件与 `scripts/check-release.mjs` 把
  package / `PLUGIN_VERSION` / changelog / market 索引四处对齐。验证：`A09`
  （PASS 行即 `versions consistent: <version> (package/index/changelog/market)`）。
- **D-10 提交信息规范** — `commitlint.config.mjs`（CI 侧）+ `scripts/commit-check.mjs`
  （本地，无 git 时打印 `SKIP(no-git)` 并以 0 退出）；PR 模板要求写动机 / 取舍与影响面 /
  验证方式；设计取舍进 `docs/decisions/0001-remediation.md`。验证：`A10`
  （跑 `--range origin/main..HEAD` 读汇总行；本机无 git → `SKIP(no-git)`，CI 才是真门禁）。
- **D-11 外部使用证据** — issue 模板（bug / feature / config）、`SECURITY.md`、
  `docs/SELF-TEST.md`（12 步，每步「命令 / 期望 / 失败时怎么办」）。验证：`A11`
  （5 个文件存在 + 编号步骤 ≥10；三位外部用户仍为人工里程碑）。
- **D-12 破坏性操作接入宿主审批** — 见上「破坏性 / 行为变更」；审计行新增 `approval`
  字段（`allowed-once` / `unavailable` / `panel-nonce`），reopen 这类非破坏动作不再打扰用户。
  验证：`A12`（拒绝零请求、allowed-once 恰好一次、无审批服务时降级标记）。
- **D-13 幂等键与写节流** — 5 个创建类工具支持可选 `idempotencyKey`（本机账本
  `$DSH_HOME/storages/dsh-github-console/idempotency.ndjson`，7 天 TTL），写节流双桶
  （重复敏感写 1/s、Git Data 写 5/s）。验证：`A13`。

### 已知偏差

- 三处行数上限相对《修改方案》§3.1 的表格上浮：`lib/gh.mjs` 1640、`lib/tools.mjs` 1170、
  `lib/idempotency.mjs` 370。数字是「逐字迁移后的真实体量 + 余量」，不是新目标；上限只写在
  `scripts/check.mjs` 的 `LINE_LIMITS` 里，调高必须连带说明理由。待办：把仍然是 1.6k 行的
  `createGithub()` 继续按请求族拆开（本轮只保证它不搬家）。
- D-09 在本机只落配置与校验脚本：没有 git，不跑 `changeset version`，版本推进靠
  `check-release.mjs` 与人工步骤。
- D-10 的本地门禁是「安全空转」：`SKIP(no-git)` 不算通过，真正的门禁在 CI。
- **面板写路径没有一次性 nonce**：`approval: 'panel-nonce'` 目前只是通道标记（审计 `detail` 带
  `via=panel`），没有「服务端下发、单次有效」的 nonce 校验；面板写仍由同源路由 + 桥令牌
  （恒定时间比较）保护。方案 §4.12 第 6 条的那层校验列为待办。

### 未验证

- **GHES**：`baseUrl` 指向 GHES 未实测，只按 REST 路径实现。
- **分支名里的 `%2F`**：`feature/x` 这类含斜杠的分支名在路径里如何编码未实测。
- **真实 GitHub 端到端**：本轮全部判定都在假传输层与本机文件上完成；真实发布、审批卡片、
  双账号切换是 `docs/SELF-TEST.md` 的人工项，不参与自动判定。
- **跨机器 / 跨会话幂等**：账本在本机，GitHub 没有服务端幂等键，去重不跨机器保证。

## 0.9.7

历史版本，条目从略（historical version; entries omitted — they live in the
GitHub release notes for `v0.9.7`).
