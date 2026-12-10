# 0006 · GraphQL 接入：架构决定（F-12）

> 状态：待编码（契约线产出；`lib/gh.mjs` 的 `call()`、`lib/pure.mjs` 的 `capabilityFor()`、
> `lib/destructive.mjs` 的判定表都以此为准）
> 记录原因：改动清单把 F-12 标为「**这是架构决定，不是补个端点**」，并写明「定错会破坏单一写闸门」。
> Projects v2 只有 GraphQL 一条路，而现有闸门的三条机制（`isWrite` 判定、`capabilityFor()`、
> `repoScope()`）**全部按 REST 路径式写死**，GraphQL 会让它们同时失效。
> 依据：`lib/gh.mjs`、`lib/pure.mjs`、`lib/destructive.mjs`、`lib/http.mjs`、`lib/approval.mjs`、
> `lib/idempotency.mjs`、`scripts/gates.mjs`、`scripts/check.mjs`。

本文只定契约，不改代码。行号指向当前工作树（HEAD `805b99a`，`lib/gh.mjs` 1497 行）。

---

## 0 一句话裁定

**GraphQL 走 `call()` 的扩展，不开独立出口；且工具面只暴露枚举化的 `operation`，绝不暴露
GraphQL 查询文本。**

---

## 1 裁定一：走 `call()` 扩展，不开独立出口

### 1.1 结论与三条理由

| # | 理由 | 证据 |
|---|---|---|
| 1 | `call()` **已经导出**，是既有的唯一出口 | `lib/gh.mjs:1405-1406` 的 `return { call, ... }`；`lib/gh.mjs:1-9` 的模块注释写明「Every outbound request goes through `call()`: the readOnly check, capabilityFor() and the audit append live there, so neither a tool nor a panel route can bypass them」 |
| 2 | `call()` **已经支持 body**，`POST /graphql` + JSON body 在传输层完全可行，**不需要改 `lib/http.mjs`** | `lib/gh.mjs:188` 的 `options` 解构含 `body` / `rawBody`；`:240-248` 写 `Content-Type: application/json` + `JSON.stringify(body)`；`lib/http.mjs:279` 由 `options.body` 算 `Content-Length`、`:292` / `:314` 把它交给 `rawRequest`、`:233` `request.write(body)` |
| 3 | **审计只能由 `call()` 写**，绕过它审计会静默失效 | `lib/gh.mjs:1407-1411` 的 `audited` 是**空壳**（`void action; void target; return run()`），其上方 `:1521-1523` 的注释写明「audit records are written by gh.call(), the single exit for GitHub requests, so an entry point no longer decides whether to log」 |

### 1.2 为什么「新开一个出口」在本仓代价更高

- `scripts/gates.mjs:69-74` 的门禁只允许 `index.js` / `lib/gh.mjs` / `lib/http.mjs` /
  `lib/oauth.mjs` 出现 `transport.request(`。新出口若直接调 `transport.request`，
  **`gates.mjs` 立刻变红**；若为了过门禁把新模块加进 `allowedFiles`，
  就等于把 GraphQL 提升成「被门禁承认的既有例外」——
  而 `0003` §0 对 OAuth 例外的定性是「**这是被门禁承认的既有例外，不是新漏洞**」，
  那句话成立的前提是 OAuth 走的是 `github.com/login/*` 这类**非 GitHub API 端点**。
  GraphQL 是 GitHub API 端点，拿不到这个定性。
- 独立出口必须**重新实现** `readOnly` 拒绝、能力检查、审计 append、错误码映射
  （`lib/gh.mjs:187-307` 约 120 行），并且要**逐条证明**与 `call()` 语义一致。
  这是把「单一写闸门」从一条不变式降级成「两处实现要保持同步」。

### 1.3 传输层支持 body —— 已核实，不是未核实项

改动清单把「传输层是否支持 body」列为待核。**已核实为支持**（证据见 §1.1 第 2 行）。
因此 0006 不把它留在未核实项里，避免下一轮重复核查。

---

## 2 核心难点：动作藏在 query body 里，`exec.arguments` 判不到

**这是本决定的核心难点，正面回答。** 现状三条机制全部按 REST 路径式写死，
`POST /graphql` 会让它们**同时**失效：

| 机制 | 位置 | 对 `POST /graphql` 的实际行为 | 后果 |
|---|---|---|---|
| `isWrite` 判定 | `lib/gh.mjs:192`：`method !== 'GET' && method !== 'HEAD'` | **恒为 true** | ① `readOnly: true` 下所有 GraphQL **读**被 `READ_ONLY` 拒（`:195-198`）；② 每次读都写一条审计行（`:303-305`）；③ 每次读都被要求写能力 |
| `capabilityFor(pathname, method)` | `lib/pure.mjs:66-74` | 逐条正则都不匹配 `/graphql` → 落到默认 `return 'repoWrite'`（`:73`） | ① **读**被要求 `repoWrite`（假阳性）；② Projects v2 **写**被当成 `repoWrite`（假阴性，本该要独立的 project 权限） |
| `repoScope(pathname)` | `lib/pure.mjs:43-63` | 正则 `^\/repos\/([^/]+)\/([^/]+)` 不匹配 → **返回 `{}`** | `lib/gh.mjs:222` / `:229` 的 `install.token(repoScope(pathname))` → `resolveInstallation('', '')`（`lib/install.mjs:55`）→ **回落到 pinned / last / single 安装**。App 连接下，指向 `owner/repo` 的 GraphQL 调用会**用错安装的令牌**。这是**正确性问题**，不只是权限问题 |
| 破坏性判定 | `lib/destructive.mjs:329-337` 的 `matches` / `:340-346` 的 `rowFor`：只看 `name` + `args[cond.key]` | GraphQL 的动作在 body 里，`args` 里没有可判定的键 → `rowFor` 返回 `null` | `intentFor`（`:364-369`）只对 `row.level === 'A'` 返回 intent → **GraphQL 变更静默免审**，`asksFor`（`:421-442`）与 `decide()`（`lib/approval.mjs:104-112`）同时失效。**这是最危险的一条** |

### 2.1 裁定：声明式 `operation`，禁止自由 query 文本

**工具面不得暴露 `query` / `variables` 自由文本参数。** 新工具（或既有工具的新 `action`）
的参数是**枚举化的 `operation`**，工具体内部维护一张
`operation → { document, kind, capability, scope }` 的**常量表**，`document` 是**代码里的字符串常量**。

理由（四条）：

1. **这是唯一能让判定表继续工作的形状。** `lib/destructive.mjs:329-337` 的 `matches` 按
   `args[row.cond.key]` 匹配。只要动作是**声明在 schema 里的枚举值**，
   `cond: { key: 'operation', values: [...] }` 就判得到——与 `0002` §1 的既有纪律一致
   （`action` 枚举是契约，`execute` 首行按它分派，未知值抛错）。
2. **自由 query 文本会让 `exec.arguments` 里永远没有可判定的动作**，`asksFor` 与 `decide()`
   同时失效。`0003` §1.2 已经因为「闸门只拿得到 `exec.arguments`」把「受保护分支」这一条
   挪到了工具体；自由 query 会把这个例外从 **1 条变成全部**。
3. **GraphQL 文本无法做安全审计**：`document` 是常量时，审计行里的 `operation` 是可枚举的；
   自由文本会把审计变成「一坨不可比对的字符串」，且 `readAudit`（`lib/gh.mjs:56-82`）的
   `action` 过滤是**子串匹配**（`:71`），对自由文本毫无意义。
4. **Agent 传 query = 传任意 mutation。** 那等于把「破坏性判定」的责任交给模型自觉，
   与 `0004` §0 的红线「Agent 不能自批」同类的越界。

**推论**：F-12 若要做 Projects v2，必须先在 `0002` §1 的工具表里加一个工具（或一个 `action`），
并把它的 `operation` 枚举逐个写进 `0003` §1 的判定表。**这两步是 F-12 的前置，不是 F-12 的一部分。**

### 2.2 `call()` 的 GraphQL 模式：`kind` 必须由调用方显式声明

**裁定**：新增 `call('/graphql', { method: 'POST', body, graphql: { operation, kind, scope } })`。

- `kind: 'query' | 'mutation'` **必须由调用方显式给**，**不许 `call()` 从 body 里解析 query 文本猜**。
  理由：GraphQL 允许省略 `query` 关键字（`{ viewer { login } }` 是合法 query），
  「有没有 `mutation` 关键字」不是可靠判据；而 `isWrite` 判定（`lib/gh.mjs:192`）一旦猜错，
  `readOnly` 拒绝与审计行的方向就全反了。
- `kind === 'query'` 时，`isWrite` 必须为 **false**：不做 `readOnly` 拒绝、不做能力检查、
  **不写审计行**。理由：现状只对 `isWrite` 写审计行（`lib/gh.mjs:303-305`），读请求不写；
  GraphQL 读必须与 REST 读同待遇，否则审计文件被读请求灌爆，且 `auditSummary`
  （`lib/gh.mjs:85-95`）的 `refused` 语义会漂移。
- `kind === 'mutation'` 时，`isWrite` 为 **true**：readOnly 拒绝 + capability 检查 + 审计行
  **全部复用现有代码路径**，不新写一套。

### 2.3 capability：必须新增一档，且不能靠路径正则

`capabilityFor()`（`lib/pure.mjs:66-74`）靠路径正则，对 `/graphql` 什么都判不出。
**裁定**：GraphQL 模式下 capability 由 `operation` 查常量表得出（如 `projects.*` → `projectWrite`），
**不经过 `capabilityFor()`**；同时 `capabilitiesOf()`（`lib/gh.mjs:538-595`）必须新增 `projectWrite` 键。

现状 10 个能力键（`lib/gh.mjs:539-550`）：`repoRead` `repoWrite` `pullWrite` `issueWrite`
`actionsWrite` `workflowsWrite` `adminWrite` `notifications` `codeSearch` `userLevel`。
App 分支（`:551-562`）按 `auth.permissions` 的 `contents` / `pull_requests` / `issues` /
`actions` / `workflows` / `administration` 是否为 `'write'` 映射。
**`projectWrite` 该读 `auth.permissions` 的哪个键，属未核实项**（§6）。

### 2.4 `repoScope` 缺口：必须显式传 `scope`

**裁定**：GraphQL 模式下 `call()` 必须接收 `scope: { owner, repo }`（由 `operation` 的变量
或工具参数取），并用它调 `install.token(scope)`；**不许走 `repoScope(pathname)`**——
它对 `/graphql` 恒返回 `{}`，会让 App 连接回落到 pinned 安装（`lib/install.mjs:55`）。
**缺失 `scope` 的 mutation 必须抛错，不许猜。**

### 2.5 审计行形状：`pathname` 传 `/graphql#<operation>`

`writeAudit(method, pathname, ok, detail, auth)`（`lib/gh.mjs:175-185`）写
`action: \`${method} ${pathname}\``。若 GraphQL 传纯 `/graphql`，
**所有 GraphQL 行都会是 `POST /graphql`，审计就查不出做了什么。**

**裁定**：GraphQL 模式把 `pathname` 传成 `` `/graphql#${operation}` ``，让 `action` 变成
`POST /graphql#projects.item.create`。

**为什么这是最小侵入且可机械验证的方案**：

- `readAudit`（`lib/gh.mjs:56-82`）的 `action` 过滤是**子串匹配**（`:71` `includes`），
  `#` 不影响它；
- `auditSummary`（`lib/gh.mjs:90`）按 `action.split(' ')[0]` 分组 → method 仍是 `POST`，
  `byMethod` 不受影响；
- `gh_audit` · `list` 的 `filter` 参数（`lib/tools.mjs:223`）是 `action` 子串匹配，
  `/graphql#` 前缀让用户能按 `operation` 过滤——**这是净收益，不是代价**。

### 2.6 幂等：`operation` 必须进 key

`dedupeKey`（`lib/idempotency.mjs:86-91`）+ `createWriteOnce`（`lib/tools.mjs:41`）按
`tool` / `action` / `args` 工作。**裁定**：GraphQL 变更的 key 必须是
`dedupeKey('graphql', [operation, canonical(variables)])`，且 `canonical` 键序稳定
（同 `0004` §4.3）。否则两个不同 `operation` 会算出同一个 key，去重会**吞掉一次真实写入**。

### 2.7 一个必须写进本决定的缺口：GraphQL 的「HTTP 200 + errors」

`call()` 的错误处理（`lib/gh.mjs:270-302`）按 `data.message` 读错误，HTTP 2xx 一律
`return data`（`:306`）。**GraphQL 返回 HTTP 200 且 `errors: [...]` 是常见情形**，
于是「mutation 失败」会被当成「mutation 成功」。

**这与 `0004` 的撤销语义直接耦合**：`lib/proposals.mjs:512` 的
`settle('done', { state: 'done', finishedAt, result })` 会把一个**没生效**的动作记成 `done`，
而 `0004` §7.4 的撤销窗口以 `done` 的 `finishedAt` 起算——
**撤销窗口会在一个从未生效的动作上开启。**

**裁定**：GraphQL 模式必须新增分支——HTTP 2xx 但 `data.errors` 非空 → 抛
`GhError(200, 'GRAPHQL_ERRORS', ...)`，并把它归入「远端执行抛错」，
让 `lib/proposals.mjs:514-518` 走 `failed` 而不是 `done`。
**这一条是 F-12 的验收前置，不是可选优化。**

---

## 3 破坏性判定表（`0003`）必须为 GraphQL 增行

**必须增行。** 理由：`0003` §1 的表是 `tool × action × 条件` 的 SSOT；
GraphQL 的 `operation` 就是新的 `action` 维度。若不增行，`rowFor`（`lib/destructive.mjs:322-328`）
返回 `null` = **免审**，Projects v2 的写会静默绕过整个 A/C 判定与 `asksFor`。

**SSOT 纪律**：判定行必须**同时**写进 `0003` §1 与 `lib/destructive.mjs` 的 `TABLE`。
**本文（0006）只放指针，不重抄判定行。**

**行数预算（阻塞项）**：`lib/destructive.mjs` **443 行 / 上限 450（`scripts/check.mjs:214`），
只剩 7 行**。每条 GraphQL 判定行按现有形状（`id` / `tool` / `action` / `cond` / `level` /
`gate` / `legacy` / `confirm` / `intent`）约 **14-18 行**。

| 方案 | 判据 | 结论 |
|---|---|---|
| 抬 `LINE_LIMITS['lib/destructive.mjs']` | `scripts/check.mjs:209-214` 的注释**明确说**「The ceiling keeps a margin for the rows the tool-surface batch will add, not for logic」——余量本来就是给新增行准备的 | **仅当新增行数 ≤ 7 时可行**。超过就必须拆 |
| 拆 `lib/destructive-graphql.mjs` | `scripts/check.mjs:153-165` 的纪律：「上限是绊线不是目标；超了就把代码移到新模块（D-03 保持图无环）」 | **新增行数 > 7 时必须走这条**。新模块必须**零 import**（与 `lib/destructive.mjs:3-5` 同款），并加进 `PURE_MODULES`（`scripts/check.mjs:296`）；`lib/destructive.mjs` 从它 import 进来——**注意这会让 `destructive.mjs` 失去「imports nothing」的纯度**（`lib/destructive.mjs:3-5` 的注释与 `test/destructive.test.mjs` 依赖它），**因此更稳的做法是反过来**：`lib/destructive.mjs` 保持零 import，把 GraphQL 行放进新模块，由 `lib/approval.mjs` 与 `lib/proposals.mjs` 各自查两张表——**但这会破坏 `0003` §3.3 的「`asksFor` 与 `decide()` 永远同源」**。**故本节不给唯一解，只把三个约束（行数、纯度、同源）摆出来，交契约线在 F-12 编码前定死** |

---

## 4 提案队列与 GraphQL

若 GraphQL mutation 是 A 级，它必须能进提案队列（`0004`）。三条约束：

1. `lib/panel-routes.mjs:485-495` 的 `POST /api/proposals` 用 `intentFor(args.tool, call)` 判定，
   `call` 是 `{ ...args.args, action, op }`。**GraphQL 的 `operation` 必须能被 `args.args` 带进来**，
   否则 `intentFor` 拿不到它 → `400 NOT_PROPOSABLE`。
2. `lib/proposals.mjs:116-124` 的 `freezeArgs` 剔除 `['confirm','nonce','idempotencyKey','action','op']`。
   **`operation` 不许进这个剔除列表**——它是要冻结的动作本体。
3. `lib/tools.mjs:312-326` 的 `gh_approvals` · `approve` 用 `raw.get(record.tool)` 重建调用：
   `call.action = record.action` / `call.op = record.op` / `call.confirm = true`。
   **GraphQL 的 `operation` 必须同样从 `record` 恢复**，否则重建出来的调用缺 `operation`。

---

## 5 与宿主/门禁的关系

| 检查 | 是否受影响 | 说明 |
|---|---|---|
| `scripts/gates.mjs:58-60` 的 marker 断言（`READ_ONLY` / `NO_CAPABILITY` / `appendAudit` / `isDeniedFile` / `isProtectedRemotePath`） | 否 | GraphQL 复用 `call()`，marker 都在 |
| `scripts/gates.mjs:69-74` 的 `transport.request(` 白名单 | 否 | 不新增调用点 |
| `scripts/gates.mjs:121` 的 `audit path` 断言 | 否 | 审计路径不变 |
| `scripts/check.mjs:144-146` 的 marker 断言 | 否 | 同上 |
| `scripts/check.mjs:173-261` 的 `LINE_LIMITS` | **是** | `lib/destructive.mjs`（450）与 `lib/pure.mjs`（400，实测 255）都可能要动；见 §3 与 §6 |
| `scripts/check.mjs:282-330` 的导入方向 | **是** | 若拆 `lib/destructive-graphql.mjs`，必须无环且只 import `node:`（若进 `PURE_MODULES`） |
| `scripts/check.mjs:54-64` 的工具快照 | **是** | 新增 `operation` 枚举 → 必须 `node scripts/tools-snapshot.mjs --write`（`scripts/tools-snapshot.mjs:130-141`） |

---

## 6 未核实项

| 结论 | 状态 | 核实方法 |
|---|---|---|
| 传输层支持 body | **已核实**：`lib/gh.mjs:240-248`；`lib/http.mjs:279` / `:292` / `:314` / `:233` | — |
| `POST /graphql` 在 `cfg.baseUrl` 下可达 | **未核实**：`lib/context.mjs:53-56` 默认 `https://api.github.com`，拼 `/graphql` 路径正确；但 `README.md:281` 已声明 **GHES 未实测** | 拿一个 GHES 实例跑一次 |
| `X-GitHub-Api-Version: 2022-11-28` 头对 GraphQL 的语义 | **未核实**：`lib/gh.mjs:216` 对每个请求都加这个头。GraphQL API 不做版本协商，该头是被忽略还是报错未知 | 对 `api.github.com` 与 GHES 各发一次 |
| GitHub App 的 Projects v2 权限键名 | **未核实**：App 分支（`lib/gh.mjs:551-562`）按 `auth.permissions` 的 `contents` / `pull_requests` / `issues` / `actions` / `workflows` / `administration` 映射。Projects v2 需要 `organization_projects` 或 `repository_projects`，**映射到 `projectWrite` 的确切键名与取值未知** | 查 GitHub App permissions 文档；或建一个带该权限的 App 看 `auth.permissions` 的实际形状 |
| GraphQL 速率限制语义 | **未核实**：`call()` 的 `RATE_LIMITED` 判定（`lib/gh.mjs:285-289`）读 `x-ratelimit-remaining === '0'` 且 HTTP 403。GraphQL 是 cost-based 预算，耗尽时的 HTTP 状态与该头取值未知 | 实测耗尽一次 |
| GraphQL 错误响应形状 | **未核实**：`errors[].message` / `errors[].type` / `errors[].path` 的确切形状（§2.7 只定了「非空即抛」，未定怎么呈现） | 实测一个失败 mutation |
| 出站 body 大小上限 | **未核实**：`lib/http.mjs:559` 的 `readBody(request, limit = 512 * 1024)` 是**入站**面板请求上限；出站未见上限，但未逐行核 `rawRequest`（`lib/http.mjs:207-265`） | 读 `lib/http.mjs:207-265` |
| 宿主是否允许插件发 GraphQL | **未核实（宿主侧）**：仓库内只能证明 `transport.request` 是既有 seam（`lib/http.mjs:321`）。宿主是否对 GraphQL 端点有额外策略未知 | 读已安装宿主的 `dsh-tools` 源码 |
| `gh_batch` 是否需要 GraphQL 变体 | **未核实**：`lib/tools-repo.mjs:390-404` 的 `targets[]` 形状已核（`required: ['owner','name']`），但批量 GraphQL 变更是否要支持未定 | 产品决定 |

本决定的结论**不依赖**任何未核对页：闸门的三条机制、`call()` 的 body 支持、`audited` 的空壳性质、
判定表的匹配逻辑、`repoScope` 的返回值全部在仓库内可查。**未核实项集中在 GitHub 侧与宿主侧的
外部事实，不影响 §0 的裁定方向。**
