# Changelog

Format: one entry per released version, produced by changesets
(`.changeset/config.json`). This machine has no git, so `changeset version` is
not run locally; `scripts/check-release.mjs` is what keeps the four copies of the
version string in step until it is.

> 历史说明：`0.12.0` 及更早条目保留当时的历史描述（旧围栏、`0.2.x` 引擎区间、41 工具、12 步等），
> 当前状态以 `0.14.0` 及之后条目为准。

## 0.14.0

F1–F4 统一为 0.14.0 一个版本发布（基于 0.13.1：DSH 0.3 适配已发布基线）。本版把破坏性动作防护、面板写一次性 nonce、复杂度拆分与 git 边界 fixtures、成熟度文档/CI 合并交付；不修改已发布的 0.13.0/0.13.1 tag。

### F1：预览 / 确认名 / 撤销边界

- 新增 `docs/decisions/0010-destructive-preview-and-undo.md`，更新 `0002` §9、`0003` §2.1。
- write-capable 工具 schema 增加 `preview` / `dryRun` / `confirmName`；`preview: true`（`dryRun` 为别名，`plugin_release#npm_publish` 保留 workflow dry-run 语义）返回只读预览（目标/影响面/撤销能力/确认名），不发 GitHub 请求、不触发审批、不写审计。
- 23 条 A 级动作执行必须 `confirm: true` + 精确 `confirmName`（仓库 `owner/name`、gist id、batch 目标仓库列表），缺失/错误在请求与审计前抛 `CONFIRM_NAME_REQUIRED` / `CONFIRM_NAME_MISMATCH`；审批门未匹配不弹卡、审批卡文案带确认名；提案回放自动补确认名。
- 拆除守上限：`lib/destructive-fields.mjs`、`lib/destructive-query.mjs`、`lib/tool-confirm.mjs`、`lib/refs-revert.mjs`（`destructive.mjs` 355/550，旧上限未抬）。
- 撤销边界：`branch-delete`/`tag-delete` 返回 `sha` + `undo` 重建记录，`branch-create`/`tag-create` 支持 40 位 sha 重建；不可撤销动作在预览/工具描述/README/0003 明确标注。
- 面板新增只读 `POST /github-console/api/preview`；破坏性按钮先展示影响面/是否可撤销，再输入确认名；服务端校验 `confirm: true + confirmName`，桥令牌模型不变。

### F2：面板破坏性写一次性 nonce

- 新增 `docs/decisions/0011-panel-write-nonce.md`，更新 `0004` §6.4、`0008` §7 补充。
- 新增 `lib/panel-nonce.mjs`（215/240）与 `lib/panel-confirm.mjs`（26/50）；`lib/panel-routes.mjs` 620/640。
- 11 条面板破坏性 POST 写路由（`repo/delete`、`repo/update`、`git/branch/delete`、`git/tag/delete`、`git/default-branch`、`pull/merge`、`issue/update` 仅 state=closed、`workflows/dispatch`、`publish/run`、`npm/dispatch`、`release/asset`）要求 `POST /github-console/api/write-nonce` 签发的一次性 nonce；服务端内存只存 sha256、5 分钟 TTL、单次消费、失败 5 次作废，绑定 method+route+规范化 body 哈希（排除 nonce）+连接快照+桥身份哈希。
- **顺序不变量**：桥令牌校验在 nonce/确认名/审批标记之前；未认证 401 不消耗失败次数；缺失 `NONCE_REQUIRED`、错误/重放/错绑定 `NONCE_INVALID`、过期 `NONCE_EXPIRED`、非白名单 `NONCE_ROUTE_NOT_ALLOWED`；拒绝零 GitHub 请求、零写审计行。`approval: 'panel-nonce'` 旧通道标记与 `panel.nonce-*` 真实 nonce 审计行区分。
- 客户端 `confirmedWrite` 每次确认重新取 nonce 绑定最终 payload；`NONCE_EXPIRED` 等显示清晰提示且不自动静默重取/重放；cookie/bearer 不变。

### F3：复杂度拆分与 git 解析边界

- F3-1 逐字拆分并同名 re-export（旧上限未抬）：`lib/gh.mjs` 1603/1680 + `lib/gh-audit.mjs` 78/130；`lib/publish.mjs` 743/850 + `lib/publish-release.mjs` 76/120；`lib/proposals.mjs` 541/700 + `lib/proposals-core.mjs` 133/200；`lib/` 共 70 模块。
- F3-2 新增 `docs/decisions/0012-client-module-split.md`；核对 DSH 0.3 单入口 bundle 加载能力后，采用零依赖确定性源码拼接：`client-src/*.js` 9 片段（60–675 行，登记上限）→ `scripts/build-client.mjs` → `client.js` 3768/3900，`check.mjs` 强制逐字一致；保持防御式 apply/逐槽 try、`client applied` 标记、无 `useSyncExternalStore`、隐私模式与 TDZ。
- F3-3 新增 `test/git-edge-fixtures.test.mjs`（9 例）与 `writePack(..., { idxVersion: 1 })`：覆盖 pack idx v1/v2 + OFS/REF delta、截断 idx v1 `GIT_UNREADABLE`、linked worktree、submodule gitlink、`core.symlinks=false`、CRLF/仅换行、浅克隆、缺失对象、单边 >2000 提交大历史；零 `child_process`，保持 `{dirty,checked}` / `WORKSPACE_DIRTY` / `WORKSPACE_UNREADABLE` / 未检查四态。修正 `git-untracked` gitlink 目录误报与 `git-status` CRLF size 分支（size 不同仍走 `blobMatches`）；`0007` 增补 §7。

### F4：成熟度建设

- 更新 `.github/ISSUE_TEMPLATE/{bug,feature,config}.yml` 与 `pull_request_template.md`：当前版本占位、脱敏提醒、门禁/无凭据/无新依赖/契约更新/不重写 tag 清单。
- `SECURITY.md`：支持 `0.14.x`、GitHub Security Advisory 私密渠道、尽力响应不承诺 SLA、不宣称第三方审计；npm 现状如实写明当前 `NPM_TOKEN` 短期 granular secret（2026-12-22 到期，计划切 Trusted Publisher/OIDC；插件不保存/不使用 npm 令牌）。
- `.github/workflows/ci.yml` 补 `node scripts/gates.mjs` 步骤并把 Acceptance 名称改为 A01..A15。
- `docs/SELF-TEST.md` 保持 13 步：补 F1/F2 自测、13.7 干净 profile 冷安装演练步骤与证据模板、13.8 发布节奏与数字守护。

### 版本与文档同步

- 版本四处统一 `0.14.0`：`package.json`、`lib/http.mjs`（`PLUGIN_VERSION`）、`CHANGELOG.md`、`market/index.json`；`market/index.json` 的 `source.commit` / `publishTimestamp` 在发布后由 `plugin_market#index` 重生成（发布前不手工伪造）。
- 工具数仍 21、快照 21/21、`asksFor` 23；`engines.dsh` 保持 `>=0.3.0-rc.1 <0.4.0-0`（0.2.x 不支持；0.4.x 拒绝）；单一 `gh.call()` 写闸门、审批/凭据/审计、零第三方运行时依赖与无 `child_process` 不变。
- README / README.en / SECURITY / SELF-TEST / 决策 0002/0003/0004/0007/0008/0010/0011/0012 统一为 0.14.0 口径；历史 0.13.1 及更早条目保留。

### 本地验证（发布前）

- 六条门禁：`check.mjs` check passed（21 工具 / 快照 21/21 / 70 lib 模块 / `index.js 234/300` / `client.js` 与 9 个 `client-src` 片段一致）；`check-i18n.mjs` 497/497；`check-release.mjs` versions consistent: 0.14.0；`gates.mjs` 22/22；`acceptance.mjs` A01–A15（A10 `SKIP(no-git)`，A07/A12 人工说明，A02 `tests=482 fail=0 skipped=1 files=51`，A03 `tools=21/21 index.js=234 lib=70`，A15 `capability=23/23`）；全量测试 51 文件 / 482 例（481 pass / 1 skipped / 0 fail）；`build-client.mjs --check` identical（9 files, 3768 lines, sha256=d4bc2b970a65）。
- 真机（DSH 0.3.0-rc.2）：重载 applied；gh_status version 0.14.0、compat.supported=true、asksFor 23；匿名市场索引 200；私密路由无登录态全 401（含 write-nonce/preview POST）；刷新页面后侧栏/面板可用，隐私模式截图留证。
- 未验证项：Linux CI 以本次提交在 GitHub Actions 的运行结果为准；干净 profile 冷安装未执行；真实 GitHub 写/OAuth/审批卡/A07/A12、真实浏览器逐一弹窗点击、真实 git 仓库上的浅克隆/worktree 未执行；0.2.x 不支持、0.4.x 未验证且拒绝。

### 发布注意

- npm 发布走 GitHub Actions `publish.yml`（`NPM_TOKEN` secret，短期 granular token；2026-12-22 到期，发布前需确认有效或轮换/切 Trusted Publisher/OIDC）；发布后回读 npm `dist-tags.latest` 与 `dist.attestations` 1–5 分钟。
- Release 双资产：`dsh-github-console-0.14.0.tgz` 与 `dsh-github-console.tgz`；市场索引提交后用 `plugin_market#index` 重生成并回读。

## 0.13.1

0.13.0 发布验收中暴露的 Linux/Node 22 稳定性修复与 npm 发布鉴权调整。

### 修复

- **Salsa20 nonce 越界读取**：`lib/nacl-sealed.mjs` 的 `wordsOf()` 改为按 `count` 读取并校验视图片长度；`salsa20()` 只从 8 字节 nonce 读取 2 个 little-endian 32 位 word（8 字节），不再按 16 字节读取 `Buffer.from(nonce)`。修复 Linux/Node 22 缓冲池边界处 `ERR_BUFFER_OUT_OF_BOUNDS`（CI `test/nacl-sealed.test.mjs` 的 `seal handles the empty message and a 1-byte message`，`wordsOf` → `salsa20`）。
- **回归测试**：`test/nacl-sealed.test.mjs` 新增 `salsa20 reads an 8-byte nonce without over-reading its backing buffer`，覆盖 8 字节 nonce 位于 backing buffer 尾部视图的情况；测试总数 454 → 455（pass 454 / skip 1 / fail 0）。

### 发布工作流

- `.github/workflows/publish.yml` 与 `lib/npm.mjs` 的 `publishWorkflowYaml()` 采用 GitHub Actions Secret `NPM_TOKEN` 作为 npm 鉴权回退：短期 granular token（仅 `dsh-github-console`、Read and write、Bypass 2FA、7 天有效，2026-12-22 到期；后续发布前需轮换或切回 Trusted Publisher），保留 `actions/setup-node` 的 `registry-url` 与 `permissions.id-token: write` 用于 provenance 签名；发布步骤注入 `NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}`；`test/npm.test.mjs` 断言该注入、`id-token: write` 与 registry-url；本地 workflow 与生成模板逐字一致。npm Trusted Publisher 因 npmjs 侧旧 token 过期、OIDC 交换返回 package-not-found 且 2FA 确认未完成，后续可切回无 token 的 OIDC。
- 发布回读：GitHub tag/Release `v0.13.1` 与双资产（`dsh-github-console-0.13.1.tgz` / `dsh-github-console.tgz`）；npm `latest=0.13.1` 且 `dist.attestations.provenance` 存在；`market/index.json` 发布后由 `plugin_market#index` 重新生成并提交，匿名路由返回 0.13.1 + 新 engines；Linux CI `check` success（run 49535702604）；npm publish 工作流 success（run 49535702128）。

### 同步

- 版本四处统一 `0.13.1`：`package.json`、`lib/http.mjs`（`PLUGIN_VERSION`）、`CHANGELOG.md`、`market/index.json`；README / README.en 当前版本与测试数（455 例，454 pass / 1 skipped）同步；`docs/SELF-TEST.md` 环境参考与示例版本同步 `0.13.1`。
- `engines.dsh` 保持 `>=0.3.0-rc.1 <0.4.0-0`；21 工具、审批判定表、`gh.call()` 单一写闸门、凭据、审计、网络传输、客户端业务、零依赖与无 `child_process` 均未变。
- `market/index.json` 的 `source.commit` / `publishTimestamp` 由发布后的 `plugin_market#index` 重新生成；此前不得手工伪造。

### 本地验证（待发布回读同步到 Release/交付报告）

- `node scripts/check-release.mjs`、`check.mjs`、`check-i18n.mjs`、`gates.mjs`、`acceptance.mjs`、全量测试（48 文件 / 455 例）与 `tools-snapshot` 全绿；`check` 保持 21 工具 / 21/21 快照 / 61 lib 模块 / `index.js 234/300`；i18n 478/478；gates 22/22；acceptance A01–A09、A11–A15 PASS，A10 `SKIP(no-git)`；测试 `pass 454 / fail 0 / skipped 1`。
- 已知限制/未验证：0.2.x 不支持；0.4.x 未验证且被拒；0.3.0-rc.1 以外 0.3.x 未真机；真实 GitHub 写、OAuth、审批卡、A07/A12 人工项未执行。

## 0.13.0

> 注：0.13.0 已发布 GitHub tag/Release（`5c1696a`）并附双资产，但 CI 在 Linux/Node 22 暴露 NaCl 越界读取且 npm 发布因旧鉴权返回 E404；npm 0.13.0 未发布，由 0.13.1 修复并完成 npm/市场索引发布。以上 0.13.0 回读条目保留当时历史。

适配 DSH 0.3.0-rc.1（方案 B：面向 0.3.x，放弃 0.2.x）。

### 变更

- **引擎门槛**：`engines.dsh` 改为 `>=0.3.0-rc.1 <0.4.0-0`；`lib/compat.mjs` 的 `hostCompatible()` 接受 `0.3.0-rc.1` 及 0.3.x，拒绝 0.2.x、0.4.x 与低于 `0.3.0-rc.1` 的 0.3.0 预发布。
- **WebServer 路由 `auth` 选择器**：`lib/panel.mjs` 导出唯一来源 `PUBLIC_ROUTES`（仅 `/github-console/market/index.json`）；`index.js` 注册 `/github-console` 路由时只有该精确路径为 `anonymous`，其余全部 `required`。匿名索引仍受宿主 Connection 的 Host/Origin 来源检查。
- **移除旧围栏兼容分支**：删除依赖 `connection.requestRejection` 的 `connectionService()` / `rejectionOf()` / 旧 admission 分支，不再声称支持 0.2.1/0.2.2，不调用 `connection.admit`。
- **`bridge.admission` 两态**：`gh_status.bridge.admission` 只见 `webServer`（已挂载 WebServer）或 `none`（未挂载）。
- **测试与门禁同步**：`test/compat.test.mjs`、`test/connection.test.mjs`、`test/panel-attach.test.mjs`、`test/health.test.mjs` 与 `scripts/check.mjs`、`scripts/acceptance.mjs`（A01）、`scripts/gates.mjs`（第 9 组 route auth + market public，仍 22 条）按方案 B 更新。

### 文档同步

- 新增 `docs/decisions/0009-host-route-admission.md`（已采纳，0.13.0）；`docs/decisions/0008` §7 的旧 `rejectionOf()` 围栏描述改为 WebServer route auth（`required`）+ 同源，保留 cookie/bearer 顺序与诊断行规则，不改 N-01 历史证据叙述。
- `README.md` / `README.en.md` 同步 0.13.0、新引擎区间、WebServer route auth、`bridge.admission` 两态、`gh_approvals#approve` 执行入口与实测数字；`SECURITY.md` 支持版本表改为 `0.13.x`；`docs/SELF-TEST.md` 同步 13 步、环境参考 0.3.0-rc.1 / 0.13.0、A01 示例输出与当前 4 张截图清单。
- `market/index.json` 只同步 `version: 0.13.0` 与 `engines.dsh`；`source.commit` / `publishTimestamp` 保留旧发布值，未伪造新 SHA。
- `test/client-render.test.mjs` 仅同步示例宿主版本号 `0.2.2-rc.5` → `0.3.0-rc.1`，不改断言逻辑。

### 回读（本地门禁，WP3 实跑 + WP4 最终复核）

| 命令 | 结果 |
|---|---|
| `node scripts/check-release.mjs` | `versions consistent: 0.13.0 (package/index/changelog/market)` |
| `node scripts/check.mjs` | `check passed`；`tools registered: 21`；`tools snapshot: 21/21 identical`；`lib modules: 61`；`index.js 234/300` |
| `node scripts/check-i18n.mjs` | `i18n coverage ok`（478/478） |
| `node scripts/gates.mjs` | `22/22 gates passed`（route auth wired + market index stays public） |
| `node scripts/acceptance.mjs` | A01–A09 / A11–A15 PASS，A10 `SKIP(no-git)`；`A02 tests=454 fail=0 skipped=1 flows=4/4 files=48`；`A03 tools=21/21 index.js=234 lines lib=61 modules` |
| `node --test --experimental-test-isolation=none ...`（48 个文件） | `tests 454`、`pass 453`、`fail 0`、`skipped 1` |
| `node scripts/tools-snapshot.mjs` | `tools snapshot: 21/21 identical` |

### WP4 真机验收（DSH 0.3.0-rc.1）

- **G1–G7 自动门禁**：`check passed`（工具 21、快照 21/21、lib 模块 61、`index.js` 234/300）；i18n 478/478；`check-release` 0.13.0；`gates` 22/22；`acceptance` A01–A09/A11–A15 PASS、A10 `SKIP(no-git)`；tests 454（pass 453 / skip 1 / fail 0）；`tools-snapshot` 21/21 identical。
- **M1 重载与清单**：`set_bundle` disabled→enabled 后 `application=applied`；`list_bundles` 中 `dsh-github-console 0.13.0` `enabled=true`、无 `incompatible-version`、`rows` 含 `github-console`；`list_plugins` 中 `include:github-console` `enabled=true`、`fiberPhase=active`。
- **M2 真实 `gh_status`**：`version: 0.13.0`；`compat.version: 0.3.0-rc.1`、`supported: true`、`missing`/`degraded` 为空；`bridge.webAttached: true`、`admission: webServer`；工具 21；`approval.asksFor` 23；`errors` 空。
- **M3 匿名市场索引**：无 Cookie/Token `GET /github-console/market/index.json` 返回 HTTP 200、`application/json`、`format: 1`，匿名路由准入通过。**注意**：返回内容是本机凭据存储中旧的 `github-console/index` 缓存（`version: 0.12.0`、`engines: >=0.2.1-0 <0.3.0-0`），不是 0.13.0；WP4 保持只读且本轮未发布/未重新生成索引，未改凭据存储。这是本地缓存时效限制，不是 route auth 失败；发布时必须先提交代码，再用 `plugin_market#index` 重新生成索引并回读。
- **M4 私密路由拒绝**：无登录态 `GET /github-console/api/status`、`/bridge`、`/bridge/token`、`/setup` 全部 HTTP 401；无登录态 `POST /api/status` 也 401；无匿名 200。
- **M5 面板刷新**：刷新页面后侧栏「GitHub 控制台」、设置内同名分区与 `main` 面板均在；`gh_ui` 切换 5 视图（overview/inbox/repos/activity/settings）、repos discussions 页签、4 设置子页（conn/approve/publish/audit）均正常；DevTools 控制台刷新后输出 `[github-console] client applied`（`client.js:3469`），无 slot 注入失败；隐私模式截图 10 张本地留证（不上传插件包）。
- **M6 市场挂载**：`plugin_market action=attach` 返回 `attached: true`、`added: true`、`verification.ok: true`、`total: 1`、`entries` 含 `dsh-github-console`，但 `defaultVersion: null`、`status: "different-version"`——原因是 M3 同一旧缓存（0.12.0），未达到 0.3.0-rc.1 兼容展示；测试后已移除 profile 的临时市场源，profile `cordis.patch.yml` SHA-256 与 WP0 基线逐字节一致。
- **M7 来源检查**：伪造 `Host: evil.example` 与非法 `Origin`（`http://evil.example`、`null`）请求匿名市场索引均返回 HTTP 403。
- **M8 只读 GitHub 冒烟**：`gh_repos list` 返回 `total=2/matched=2/returned=2`；`gh_issues list`（`artbnjk/dsh-github-console` limit 3）`returned=0`；无错误、无写操作。
- **M9 恢复与不变量**：`readOnly=false` 与基线一致；profile 已还原为基线哈希；无测试残留；S1–S7 通过（`gh.mjs`/approval/destructive/tools*/creds/context/`client.js`/`cordis.patch.yml` 哈希未变；无新依赖/子进程；截图为隐私模式）。

### 未验证 / 限制

- 不再支持 DSH 0.2.x，不提供旧宿主回归承诺；`0.3.0-rc.1` 以外的 0.3.x 未真机验证；0.4.x 未验证且被引擎范围拒绝。
- **仍未验证/未执行**：真实 GitHub 写、OAuth 授权流、审批卡、A07 / A12 人工项未执行；M3/M6 的市场索引来自本机旧的 `github-console/index` 本地缓存（0.12.0），发布时必须用 `plugin_market#index` 重新生成索引并回读。
- **本轮未发布**：未提交、未推送、未打 tag、未执行 npm/Release/市场索引发布。当前 `market/index.json` 的 `source.commit` / `publishTimestamp` 仍是 0.12.0 的旧发布值，不能把当前仓库文件当作可直接发布的索引；发布时必须先提交代码，再用 `plugin_market#index` 重新生成索引并回读，确认新的 commit pin 与 `version/engines`。

### 未改

- 21 个工具名与 schema（快照 21/21 一致）、审批判定表、`gh.call()` 单一写闸门、凭据键与存储路径、审计路径/轮转、网络传输逻辑、客户端业务逻辑、`cordis.patch.yml` 配置键；运行时零第三方依赖，未引入 `child_process`。

## 0.12.0

一版把工作树里积压的两轮收口一次交付的版本。

**先说清一件事：`0.11.0` 从未发布。** 「控制台化收口」那一批（命令面板、健康条、输出预算、审计重放、
条件读、键盘流、顶栏账号切换、隐私模式、面板 401 兜底）与讨论 / Gist 那一批只存在于工作树里——
npm 上的 `latest` 与 GitHub Release 都还停在 `0.10.2`。0.12.0 把这两批连同本轮新增的
**Projects v2** 与**讨论的开贴 / 删帖**一起发出，所以下面写的是整包内容，不是一天的 diff。

### 并入的 0.11.0 内容（那一版未发布，条目在下方原样保留）

- **命令面板**（F-01）：`Ctrl/⌘ + K` 打开。条目由工具定义**生成**——每个工具一条、每个 `action` 一条，
  所以工具面一变它就跟着变，不会悄悄提供一个工具执行不了的命令（`lib/commands.mjs`）。
  面板不是 agent：点一条只会打开显示该工具数据的页面，并打印它会发出的那个调用。
- **健康条**（V-01，`lib/health.mjs`）：面板顶部常驻配额 / 令牌续签 / 审计体积 / 宿主兼容四项，
  数据来自 `gh.status()` 已有字段加一次本地 `stat`，**不额外花配额**。级别只有 `ok / warn / bad / unknown`
  四词，取最差项；`unknown` 不等于 `ok`。
- **输出预算**（F-15，`lib/budget.mjs`）：工具结果上限 24 KB，超出时数组砍尾、长字符串砍尾，
  并附 `truncated`（`limitBytes / bytes / originalBytes / dropped`）。`total` 恒为 `null`——
  `had` 是这一页的条数，不是服务端总数。0.11.0 台账里记的实测（`gh_audit{limit:500}` 从 272,731 字节
  收到 24,130 字节）本批**没有重跑**，这里只作记录。
- **审计重放**（F-13，`lib/replay.mjs`）：每行多一个等价 `curl` 命令，令牌用 `$GITHUB_TOKEN` 占位；
  写请求是 `-d @body.json` + `bodyRequired: true`，因为审计按设计不记录请求体。
- **条件读**（F-14）：读请求带 `If-None-Match`，304 复用上次答案（上限 120 条）；**写请求一律不走条件请求**。
  `gh_status.stats` 报 `requests / notModified / rateLimited / cached`。
- **键盘流**（F-16）：`?` 快捷键表、`:` 命令、`/` 搜索共用 F-01 的命令注册表；`j` / `k` 走收件箱 PR 列表，
  `Enter` 打开光标条目，`Esc` 关闭。`input / textarea / select` 里这些键一律放过。
- **顶栏账号切换**（F-10）：安装不止一个时顶栏直接给 `<select>`；只有一个安装时不显示，因为那不是选择。
- **隐私模式**：面板顶部「隐私：开 / 关」。开启后本机绝对路径显示成 `~/…`、本地插件名显示成 `@local/•••`、
  installation id 打码。截图前先开（`client.js` 的 `maskPath` / `maskName`，用法见 `docs/SELF-TEST.md` §10）。
- **面板 401 兜底**（N-01 补正）：cookie 被宿主表面的不透明源丢弃时，客户端按
  「cookie → 重取 cookie → 围栏 bearer → 清掉重取一次」四级取令牌，令牌只存在内存里。
  两条通道都留审计行（`bridge.token` / `bridge.token-bearer`），被拒记 `bridge.reject` 且只记存在性与长度。

### 本轮的四个代码改动

1. **`gh_projects`：第 21 个工具**（`lib/projects.mjs`、`lib/tools-projects.mjs`）——仓库级 Projects v2，
   四个 `action`：`list` / `add` / `set-field` / `remove`。`project` 是看板 URL 里的数字（不是 `PVT_…` id）；
   `add` 收 `content { type, number }` 并支持 `idempotencyKey`；`set-field` 的 `value` 是
   `{ text } | { number } | { date } | { singleSelectOptionId } | { iterationId }` 五选一，回 `previous`；
   `remove` 是 **A 级**——条目上的字段值随条目一起消失，issue / PR 本体还在。
   能力键**复用 `repoWrite`**，不新增 `projectWrite`：App 没授 Projects 权限时表现为 GitHub 的 GraphQL 错误
   （`INVALID`），不是 `NO_CAPABILITY`。
2. **讨论的开贴与删帖**：`gh_discussions` 的 `action` 从 5 个变 **7 个**（+`create`、+`delete`）。
   `create` 要 `title` 与**分类**，分类给名字（大小写不敏感匹配）或 `DC_…` / `DIC_…` id；
   `categoryId` 是同一个参数的 GraphQL 拼法，两个同给即拒，**分类必填、不猜第一个**。`body` 可省略。
   `create` 免审（追加式写，可带 `idempotencyKey`）；`delete` 只收 `number`，是 **A 级**——
   整条讨论连同全部回复一起消失，GitHub 没有恢复端点。
3. **D6：判定表的 A 行数据化**（`lib/destructive.mjs` **549 → 476** 行，上限仍是 550）。
   以前每个 A 行带一个 `intent` 闭包，现在行的措辞是数据（`says: { reason, display }` 模板，
   值由 `values()` 推出来），一个循环生成闭包——所以新增一行只花它自己那句文案。
   这一改是 Projects / 删讨论那 4 行的前置条件：不先做 D6，那批行加不进 550。
4. **行数上限 340 → 380**（`lib/discussions.mjs`，实测 **378**）：`0002` §8.4 当时预告
   「+2 个常量文档会把 314 顶到 340 附近」，兑现了，还多出 `create` 要的那次分类查询；
   按「先登记再抬」的纪律在 `scripts/check.mjs` 登记后抬到 380。

### 门禁修复

`scripts/check.mjs` 的 README 工具数断言此前是子串匹配（`readme.includes('N 个')`），
它同时命中了正文里那句「21 个 A 级动作里只有 2 个能在工具内撤销」——于是 README 写着 20 个工具、
代码注册 21 个，门禁照样是绿的。现在只认**工具清单那一句**（中文 `Agent 工具（**N 个**`、
英文 `Agent tools (**N**`），失败信息会点名文件、数字与代码里的真实注册数。

### 判定表与 `asksFor`（数字以代码为准）

- A 行 **23** 条 / C 行 **27** 条 / 继承型 **1** 条（`gh_approvals#approve`）。
- `gh_status.approval.asksFor` **23** 条，顺序就是 `docs/decisions/0003` §3.2 的字面值
  （`test/approval.test.mjs` 逐条断言）。本批新增的两条：`gh_discussions#delete`、`gh_projects#remove`。

### 本轮回读（跑过的才算）

| 命令 | 结果 |
|---|---|
| `node scripts/check-release.mjs` | `versions consistent: 0.12.0`（package / `PLUGIN_VERSION` / CHANGELOG / market 索引四处一致） |
| `node scripts/check.mjs` | `tools registered: 21`、工具快照一致、行数上限全绿、lib 依赖图无环 |
| `node scripts/check-i18n.mjs` | `478/478`（键与词典双向一致） |
| `node scripts/gates.mjs` | `22/22 gates passed` |
| `node scripts/acceptance.mjs` | A01–A15 全 PASS（A02 `tests=454 fail=0 skipped=1 files=48`、A03 `tools=21/21`、A10 `SKIP(no-git)`） |

### 已知限制（本轮新增/重申）

- **Projects v2 只有工具面**：面板没有项目页签，「讨论」页签也只读列表；开贴 / 删帖、加条目 / 改字段 /
  移条目都只在工具面。
- **App 安装令牌写 discussions / projects 要对应权限**：缺权限时报的是 GitHub 的原始 GraphQL 错误，
  不是本插件的 `NO_CAPABILITY`——因为这两个面复用了已有能力键（`repoWrite` 等）。
- **GitHub 侧仍有多处未核实**：`createDiscussion` / `deleteDiscussion` 的返回形状、`ProjectV2Item` 的字段值
  联合类型、`updateProjectV2ItemFieldValue` 各类型的 `value` 形状、`deleteProjectV2Item` 的边界等，
  仍按 `0002` §8.8 / §8.10.6 标注为「未核实」。本轮只在**本机**跑了工具注册、单元测试与门禁，
  没有对真实仓库跑过这些 mutation。

## 0.11.0

> 未发布（内容已并入 0.12.0）

第 3 轮「控制台化收口」：**V 组收尾 3 条 + F-P2 4 条**，并第一次在真实 DSH 宿主里加载、刷新、
被真实请求过（前两轮只有静态门禁证据）。无新配置项，工具数仍为 18。

### 台账（开工基线回读）

- 前两轮成果（`e453481`）原样接过来：49 lib 模块 · 382 例测试 · 22/22 gates · A01–A15 · 18 工具。
- 修正交接文档 v2.0 的三处**反向偏差**（文档写「未做」但代码里已有）：G-06 撤销窗口、
  N-01 HttpOnly cookie、V-03/V-05/V-07。
- 测试里 `/tmp` 硬编码改为 `os.tmpdir()`：Windows 上原本有 2 个测试文件跑不起来（交接文档第 12 条坑的根治）。

### V-01 健康条（`lib/health.mjs` 新增）

面板顶部常驻一条四项：配额、令牌续签、审计体积、宿主兼容。数据来自 `gh.status()` 已有字段
加一次 `audit.ndjson` 的 `stat`，**不额外调 GitHub**。级别只用四个词
（`ok / warn / bad / unknown`），取最差项，所以一项红不会被三项绿平均掉。
`unknown` 不等于 `ok`：没探到和探到是好的，是两种承诺。

- 阈值：配额低于 10% 警告、0 为 bad；App 安装令牌剩余不足 10 分钟警告；
  审计超过 2 MB 上限的 75% 警告（超限只是下一次写入轮转，不是故障）；宿主版本不支持为 bad、
  缺服务为 warn。
- 每条带「去处理」跳转，点配额/令牌去「设置 → 连接方式」，点审计去「设置 → 审计」。

### V-10 首次引导 + F-10 顶栏账号切换

- 第一次进「设置」显示一张一次性说明卡（不再是主页面：发布已降级为设置里的一页），
  「知道了」写 `localStorage` 后不再出现；存储被禁只会让卡片再来一次，不会让面板挂掉。
- installation 不只有一个时，顶栏直接给 `<select>` 切换（原来藏在总览页）。只有一个安装时不显示，
  因为那不是选择。

### F-15 输出预算（`lib/budget.mjs` 新增）

每个工具结果上限 **24 KB**：超出时按「最大的那个槽先缩」二分截断（数组砍尾、长字符串砍尾），
并在结果里加 `truncated`（`limitBytes / bytes / originalBytes / total / dropped[{path,kind,kept,had}]`）。
`total` 恒为 `null`——`had` 是这一页拿到的条数，不是服务端总数，不编数字。
JSON 不可表达的值（循环引用、BigInt）原样返回，不为了字节数毁掉答案。

真机实测：`gh_audit { limit: 500 }` 原始 272,731 字节 → 24,130 字节，保留 45/500 条并带说明。

### F-13 审计可重放（`lib/replay.mjs` 新增）

审计行新增 `requestId`（GitHub 的 `x-github-request-id`）与 `ms`；面板与 `gh_audit` 每行多一个
`replay`：等价 `curl` 命令（`$GITHUB_TOKEN` 占位，**永不写入真实令牌**）。
写请求的命令用 `-d @body.json`，因为审计按设计不记录请求体（可能含密文或评论正文），
`bodyRequired: true` 明确告知，而不是假装命令完整。

### F-14 ETag 与请求统计

读请求带 `If-None-Match`，304 直接返回上次的答案（缓存按 `方法+URL` 存，上限 120 条）；
`gh_status.stats` 新增 `{ requests, notModified, rateLimited, cached }`，审计页显式展示
「请求 N 次 · 304 命中 M 次 · 缓存 K 个端点 · 限流 L 次」。写请求一律不走条件请求。

### F-16 键盘流

`?` 快捷键表、`:` 只打命令、`/` 只搜索（三个入口共用 F-01 的命令注册表），
`j` / `k` 在收件箱的 PR 列表里移动、`Enter` 打开光标所在条目、`Esc` 关闭。
在输入框里按这些键不会被吞（`input/textarea/select` 一律放过）。

### 面板 401 的真实根因与修正（N-01 补正，实测发现）

真机上刷新面板后**整页 401**：`/github-console/bridge` 回 200 并下发 cookie（审计行
`bridge.token ok=true len=64`），紧接着每一次 `/api/*` 都是 `bridge.reject … cookie=absent cookieLen=0`
——浏览器**没有保存**这个 cookie（面板所在的宿主表面是不透明源，`SameSite=Strict` 既不写也不回传）。

- 新增 `GET /github-console/bridge/token`：browser 拿不到 cookie 时，从**同一条宿主围栏**背后取令牌，
  审计记号 `bridge.token-bearer`。cookie 仍是首选与默认；页面脚本读不到令牌这一点在支持 cookie 的宿主里不变。
- 客户端改为「cookie → 重取 cookie → 围栏 bearer → 清掉重取一次」四级，失败时给可操作提示
  （`BRIDGE_UNAUTHORIZED`），不再显示光秃秃的 `unauthorized`。
- `bridge.reject` / `bridge.token` 诊断行只记**存在性与长度**（`cookie=absent`、`expectedLen=64`），
  绝不记值——这次根因就是靠它定位的。
- 顺带修：状态没读到版本时顶栏显示 `v—`，不再假装 `v0.1.0`。

### 已知限制

- 健康条的「配额」依赖 `/rate_limit` 读取成功；读不到时显示「配额未知」而不是猜。
- 审计页一次列很多行时，`replay` 字段会占用预算，500 行请求实际只回来约 45 行（带说明）；
  要更多行请按 `filter` 缩小范围。
- 重放命令不含请求体，写请求必须自己补 `body.json`。
- 前两轮遗留的**未验证项仍然未验证**：sealed box 端到端、多安装下的 `/graphql`、真 symlink 仓库、
  真稀疏检出、Linux CI。本机 `dsh` 可以加载与刷新，但没有真实 GitHub 仓库凭据的那几条依旧没有证据。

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
