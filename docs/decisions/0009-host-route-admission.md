# 0009 · 宿主路由准入与 DSH 0.3 适配（方案 B）

> 状态：已采纳（0.13.0）
> 记录原因：DSH 0.2.2-rc.2 起 WebServer 路由默认要求认证并移除
> `connection.requestRejection`；0.3.0-rc.1 还收紧了 `engines.dsh` 判定。
> 本插件 0.12.0 仍停留在旧围栏写法，并且当时只声明支持 0.2.x。
> 依据：DSH `docs/upgrade-guide/v0.2.2-rc.2/connection-page-peer`、
> `docs/subsystems/web-server.md`、`@deepseek-ai/dsh-host-webserver/src/index.ts`、
> `@deepseek-ai/dsh-plugin-market/src/index.ts`、`lib/panel.mjs`、`index.js`。

## 变更

1. 方案 B：不再支持 DSH 0.2.x；`engines.dsh = ">=0.3.0-rc.1 <0.4.0-0"`；
   `hostCompatible()` 接受 `0.3.0-rc.1` 及之后 0.3.x（含 `0.3.0`、`0.3.1` 等），拒绝 0.2.x、0.4.x 和
   低于 `0.3.0-rc.1` 的 0.3.0 预发布（如 `0.3.0-alpha.1`、`0.3.0-rc.0`）。
2. `/github-console/*` 由 `webServer.register` 的 `auth` 选择器准入：
   `PUBLIC_ROUTES`（仅精确路径 `/github-console/market/index.json`）为 `anonymous`，
   其余全部 `required`（包括 `/api/*`、`/bridge`、`/bridge/token`、`/setup`、`/callback`、`/oauth/callback`、
   `/device`、`/locale/*`、`/icon.svg` 等）。匿名索引仍受 Connection 的 Host/Origin 来源检查；
   匿名是「无需凭据」，不是「豁免来源策略」。
3. 删除依赖 `connection.requestRejection` 的旧围栏代码
   （`connectionService()` / `rejectionOf()` / 旧 admission 分支）；该分支随 0.2.x 支持一起移除。
   不调用 `connection.admit`（命名路由 auth 由 WebServer 处理，避免额外注入依赖与重复检查）。
4. `gh_status.bridge.admission` 只有两种值：`webServer`（已挂载 WebServer）
   与 `none`（未挂载 WebServer）。
5. 不变量：工具面 21 个、审批判定表、`gh.call()` 单一写闸门、凭据、审计、
   网络传输、客户端业务逻辑均不变；不新增依赖、不引入子进程。
6. `/bridge/token` 与 N-01 的应对保持不变：仍要求宿主认证（route auth `required`）+ 同源，
   客户端仍在 cookie 路径失败后才取用它，令牌只存在内存里；`/api/*` 仍先校验桥令牌
   （HttpOnly cookie 优先、Bearer 兜底、恒定时间比较），被拒时只记存在性与长度，不记值。

## 理由

- 只放宽 `engines.dsh` 会让市场索引落入 WebServer 默认 `required`；
  宿主 `pluginMarket` 读取索引使用无 Cookie 的 fetch，必须显式匿名。
- 保留 0.2.x 旧围栏分支会把已不可达的旧宿主路径永久带入维护面；
  方案 B 明确放弃 0.2.x，换取更小的安全与测试面。

## 不变量 / 验证

- 私有路由无登录态被宿主拒绝：WP4 M4 实测无登录态 `GET /github-console/api/status`、
  `/bridge`、`/bridge/token`、`/setup` 与 `POST /api/status` 全部 HTTP 401，无匿名 200。
- 匿名索引 200 JSON：WP4 M3 实测无 Cookie/Token `GET /github-console/market/index.json`
  返回 HTTP 200、`application/json`、`format: 1`，匿名路由准入通过；WP4 M7 实测伪造
  `Host: evil.example` 与非法 `Origin`（`http://evil.example`、`null`）均返回 HTTP 403。
  **注意**：M3 返回的内容是本机凭据存储中旧的 `github-console/index` 缓存
  （`version: 0.12.0`、`engines: >=0.2.1-0 <0.3.0-0`），不是 0.13.0；WP4 只读且本轮未发布/
  未重新生成索引，未改凭据存储。这是本地缓存时效限制，不是 route auth 失败；发布时必须先提交代码，
  再用 `plugin_market#index` 重新生成索引并回读。
- 工具 21/21；`check-i18n` 478/478、`gates` 22/22（route auth wired + market index stays public）、
  `acceptance` A01–A09/A11–A15 PASS、A10 `SKIP(no-git)`、tests 454（pass 453 / skip 1 / fail 0）、
  `tools-snapshot` 21/21 identical；`check passed`（lib 模块 61、`index.js` 234/300）、
  `check-release` 0.13.0（WP4 G1–G7 最终复核）。
- WP4 真机：M1 `set_bundle` disabled→enabled 后 `application=applied`，`list_bundles` 中
  0.13.0 `enabled=true` 且无 `incompatible-version`、`rows` 含 `github-console`，
  `list_plugins` 中 `fiberPhase=active`；
  M2 真实 `gh_status` 为 `version: 0.13.0`、`compat.version: 0.3.0-rc.1`/`supported: true`、
  `missing`/`degraded` 空、`bridge.webAttached: true`/`admission: webServer`、工具 21、
  `approval.asksFor` 23、`errors` 空；M5 刷新页面后侧栏入口、设置分区与 `main` 面板均在，
  5 视图 / discussions 页签 / 4 设置子页可切换，控制台输出 `[github-console] client applied`
  且无 slot 注入失败，隐私模式截图 10 张本地留证（不上传插件包）；
  M8 只读 GitHub 冒烟 `gh_repos list` 2/2/2、`gh_issues list` returned=0，
  无错误与写操作；M9 `readOnly=false` 与 profile 均还原基线、无测试残留，
  S1–S7 通过（哈希未变；无新依赖/子进程）。
- M6 `plugin_market action=attach` 返回 `attached: true`、`added: true`、`verification.ok: true`、
  `total: 1`、`entries` 含 `dsh-github-console`，但因 M3 同一旧缓存（0.12.0）为
  `defaultVersion: null`、`status: "different-version"`；测试后已移除 profile 的临时市场源，
  profile `cordis.patch.yml` SHA-256 与 WP0 基线逐字节一致。
- 路由选择器矩阵由 `test/panel-attach.test.mjs` 覆盖；直接调用 handler 时匿名索引可读、
  无桥凭据的 `/api/*` 返回 401 由 `test/connection.test.mjs` 覆盖。

## 未验证项与限制

- 0.2.x 已不支持，不提供旧宿主回归承诺；0.4.x 未验证且被引擎范围拒绝；
  `0.3.0-rc.1` 以外的 0.3.x 尚未真机验证。
- 真实 GitHub 写、OAuth 授权流、审批卡与 A07 / A12 人工项未执行，仍未验证。
- 本地市场索引缓存仍是旧 `github-console/index`（0.12.0）；发布时必须用
  `plugin_market#index` 重新生成索引并回读，不能把当前仓库文件或旧缓存当作可直接发布索引。
- 当前 `market/index.json` 只同步版本与 `engines.dsh`；本轮未发布/未提交/未推送/未打 tag，
  `source.commit` / `publishTimestamp` 保留旧发布值，发布时须先提交代码再用
  `plugin_market#index` 重新生成索引并回读。
