# 0011 · 面板破坏性写一次性 nonce（F2）

> 状态：已采纳（0.14.0）
> 记录原因：0010/0004 §6.1 已说明 `approval: 'panel-nonce'` 对普通面板写只是通道标记，面板写安全依赖宿主 WebServer route auth（`required`）+ 同源 + 桥令牌。F2 为面板破坏性 POST 写路由增加真正的一次性确认 nonce，保持桥令牌校验在 nonce 校验之前（0004 §6.1 顺序不变量），拒绝时零 GitHub 请求、零审计写行。
> 依据：`docs/decisions/0003`、`0004-proposal-ledger.md`、`0010-destructive-preview-and-undo.md`、`lib/panel.mjs`、`lib/panel-routes.mjs`、`lib/gh.mjs`。

## 1 范围：需要真实 nonce 的面板破坏性 POST 写路由

以下 11 条路由在 `lib/panel-nonce.mjs` 的 `NONCE_REQUIRED_ROUTES` 中登记；`POST /github-console/api/write-nonce` 只为这些路由签发 nonce（其它路由拒绝签发）：

1. `POST /github-console/api/repo/delete`
2. `POST /github-console/api/repo/update`
3. `POST /github-console/api/git/branch/delete`
4. `POST /github-console/api/git/tag/delete`
5. `POST /github-console/api/git/default-branch`
6. `POST /github-console/api/pull/merge`
7. `POST /github-console/api/issue/update`（仅 `state === 'closed'`；重开等非关闭更新不要求 nonce）
8. `POST /github-console/api/workflows/dispatch`
9. `POST /github-console/api/publish/run`
10. `POST /github-console/api/npm/dispatch`
11. `POST /github-console/api/release/asset`

**不纳入 nonce 的面板路由**：读路由、普通 UI 状态（`readonly/workspace/ui/etc`）、追加式写（`branch/create`、`tag/create`、`repo/create`、`auth/*` 等）；这些继续走宿主 route auth + 桥令牌 + `requireWrite`/`gh.call()`。F2 不改变提案批准/撤销路径的既有 nonce（0004 §6/§7），两者独立但同属“服务端只存 sha256、单次、失败 5 次作废”的纪律。

## 2 签发与服务端存储

- 签发接口：`POST /github-console/api/write-nonce`（属于 `/api/*`，因此先过宿主 route auth `required`，再过桥令牌恒定时间校验；未认证返回 401，不进入签发）。
- 请求体：`{ route, body }`（`method` 固定 `POST`；`route` 接受完整 `/github-console/api/...` 或短名如 `repo/delete`，服务端规范化为完整路径）。`body` 必须是最终将提交的请求体（可不含 `nonce`；见 §3 规范化哈希）。
- 返回：`{ nonce, method: 'POST', route, expiresAt, ttlMs }`。明文 nonce **只在此响应返回一次**，不写日志、不落盘、不进审计详情。
- nonce 生成：`crypto.randomBytes(16).toString('hex')`（32 位 hex）。
- **服务端只存 sha256**：内存 `Map` 以 `sha256(nonce)` 为键，保存 `{ bindingHash, expiresAt, failures, route }`；不存明文 nonce，不落盘。进程重启后全部失效（fail-closed，需重新确认取新 nonce）。
- **绑定材料**（签发与校验使用同一算法）：
  `bindingHash = sha256(canonical({ method, route, bodyHash, connection, bridgeHash }))`
  其中：
  - `method`：`POST`；
  - `route`：规范化后的完整 pathname；
  - `bodyHash = sha256(canonicalJson(bodyWithoutNonce))`（键排序的稳定 JSON；`nonce` 字段不参与哈希）；`confirm` / `confirmName` 等最终字段参与哈希；
  - `connection`：`connectionSnapshot(await gh.resolveAuth())` 的 `{kind, fingerprint, account}`（App 用 installationId，其它用 fingerprint，与 0004 一致）；
  - `bridgeHash = sha256('bridge:' + bridgeToken)`（桥身份；只存哈希，不存 token）。
- **TTL**：`WRITE_NONCE_TTL_MS = 5 * 60 * 1000`（5 分钟）。
- **单次消费**：校验成功即从记录表删除，并把 `sha256(nonce)` 放入已消费集合（保留至原过期时间用于识别重放）；重放一律拒绝。
- **失败 5 次作废**：`MAX_WRITE_NONCE_FAILURES = 5`。缺 nonce/错 nonce/错绑定都会给匹配的活动记录累计失败次数；达到 5 次即删除该记录并关闭（签发新 nonce 必须重新走确认流程）。未认证请求在桥令牌检查处已 401，**不会进入 nonce 校验、不会消耗失败次数**。
- **审计**（`appendAudit`，不含 nonce 明文）：`panel.nonce-issued`（ok:true，detail 记方法/路由）、`panel.nonce-consumed`（ok:true，detail 记方法/路由）、`panel.nonce-reject`（ok:false，detail 记方法/路由/原因/失败计数，例如 reason=missing/invalid/expired/replay/binding-mismatch/bridge-voided）。

## 3 校验顺序与拒绝语义

面板请求顺序（**不可重排**）：

```text
宿主 WebServer route auth（仅市场索引 anonymous，其余 required）
  → 桥令牌校验（HttpOnly cookie 或 Bearer，恒定时间；缺失/错误 401）
  → POST /api/write-nonce 签发 或 破坏性路由 nonce 校验
  → usingApproval('panel-nonce', …) 通道标记 + dispatchApi
  → requireWrite / panelConfirmRejected(confirm:true + confirmName) / gh.call() 单写闸门
```

- 桥令牌校验在 `lib/panel.mjs` 的 `/api/*` 分支先于 `dispatchApi`；nonce 校验在 `lib/panel-routes.mjs` 的 dispatch 开头（`nonceRequiredFor(...)`），因此天然在桥令牌之后。**未认证请求不得消耗 nonce 尝试次数**（0004 §6.1）。
- `nonce.consume()` 失败抛带 `status/code` 的错误，`handlePanelHttp` 统一返回 JSON：
  - 缺失：400 `NONCE_REQUIRED`；
  - 错值/错 payload/错连接/错桥身份/重放：400 `NONCE_INVALID`；
  - 过期：409 `NONCE_EXPIRED`；
  - 签发路由不在白名单 / 参数非法：400 `NONCE_ROUTE_NOT_ALLOWED` / `INVALID`。
- 所有拒绝都发生在 `gh.call()` 之前：**零 GitHub 请求、零写审计行**（只写 `panel.nonce-reject` 拒绝审计）。
- `approval: 'panel-nonce'` 通道标记保留（`usingApproval('panel-nonce', …)` 给 `gh.call()` 的写审计行标 `approval: 'panel-nonce'` + `via=panel`）；真实 nonce 的校验证据是独立的 `panel.nonce-consumed` / `panel.nonce-reject` 审计行与 `args.nonce` 校验，两者不互相替代、不混为一个字段。客户端不把 nonce 存到页面全局/localStorage。

## 4 客户端确认流

- F1 的 `DestructiveConfirmDialog` 确认后：先构造最终 payload（含 `confirm: true`、`confirmName`），调用 `POST /github-console/api/write-nonce`（经现有 `api('write-nonce', { route, body: finalPayload })`，cookie/bearer 逻辑不变）获取 nonce；再把 `{ ...finalPayload, nonce }` 提交到原写路由。
- nonce 绑定最终 payload：弹窗重开/修改确认名即重新取 nonce；**不自动静默重取**。
- 服务端返回 `NONCE_EXPIRED` 时提示“确认已过期，请重新点击并输入确认名”；返回 `NONCE_INVALID`/`NONCE_REQUIRED` 提示重新确认，保留弹窗或显示清晰错误由用户重试。
- 普通低风险读写（`/api/status`、列表读、branch-create 等）不需求 nonce，客户端行为不回归；cookie/bearer 的 401 重试链路保持原逻辑。

## 5 测试与验收

- 新增 `test/f2-panel-nonce.test.mjs` 并登记 `scripts.test`：
  - 无 nonce → 400 `NONCE_REQUIRED`；错 nonce/错 payload/错连接/错桥身份/重放 → 400 `NONCE_INVALID`；过期 → 409 `NONCE_EXPIRED`；失败 5 次后正确 nonce 也失效；全部零 GitHub 写请求；
  - 未带桥令牌 + 无 nonce → 401（桥令牌在前），且不消耗已签发 nonce 的失败次数；
  - 正常签发→提交成功路径只发一次写请求，审计含 `panel.nonce-issued`/`panel.nonce-consumed` 与写行 `approval: 'panel-nonce'`；
  - 低风险读/追加写无需 nonce 不回归；
  - 面板 11 条破坏性路由的 nonce 覆盖矩阵测试。
- 全量门禁：check / check-i18n / check-release / gates 22/22 / acceptance A01–A15 / 全量测试；新模块登记 `LINE_LIMITS`、依赖无环、零第三方依赖、无 `child_process`；工具数 21/快照 21/21 不变。
- 真机验收：重载 0.14.0、刷新页面、私密路由无匿名 200、匿名市场索引 200、面板可用/隐私模式；用面板路由在测试 fixture 中验证 nonce 拒绝零请求；真实破坏性写不在生产仓执行。
- 未验证项：Linux CI 以发布提交在 GitHub Actions 的运行结果为准；真实浏览器里逐一点击所有破坏性按钮的 nonce 交互（fake-React/单元测试覆盖，真机只验证面板加载与只读）；npm 仍用短期 `NPM_TOKEN`（2026-12-22 到期）。
