# 0008 · 控制台自省与结果预算：V-01 / F-13 / F-14 / F-15 / F-16 的契约

> 状态：**已编码**（0.11.0）。本文是这一批的契约，代码与本文冲突时以本文为准；
> 改行为先改本文。
> 记录原因：前两轮的 V 组与 F-P2 一直没有契约，只有施工计划里的一句话；本轮把它们落成可判定的规则，
> 因为其中三条（`unknown` 与 `ok` 的区别、`total: null`、重放命令里不得有令牌）都是
> **代码写得对、但下一版很容易改错**的地方。
> 依据：`lib/health.mjs`、`lib/budget.mjs`、`lib/replay.mjs`、`lib/gh.mjs`（`call()` / `writeAudit`）、
> `lib/tools.mjs`（`register` 包装）、`lib/panel-routes.mjs`（status / audit 两个 arm）、
> `client.js`、`scripts/check.mjs`（`LINE_LIMITS`）、`test/health.test.mjs`、
> `test/output-budget.test.mjs`、`test/audit-replay.test.mjs`。

---

## 0 这一批解决了什么

前两轮的插件已经能读能写，但**它不知道自己现在有多虚弱**，也不知道一次调用会把多少字节塞回给 Agent。
这一批补的是「自省」与「自限」：

| 条目 | 问题 | 答法 |
|---|---|---|
| V-01 | 配额、令牌过期、审计体积、宿主兼容四项散在各处，用户要自己拼 | 面板顶部常驻一条，Host 算级别、Client 出文字 |
| F-13 | 审计只记 `METHOD path`，能知道发生了什么，不能复现 | 每行带 `requestId` / `ms` / 等价 curl |
| F-14 | 每次刷新都全量重读；限流只在下一次失败时才知道 | 条件请求（ETag）+ 请求统计 |
| F-15 | 一次 `tree` 或 `log` 就是几百 KB，宿主不设上限 | 24 KB 二分截断 + `truncated` 说明 |
| F-16 | 只有 ⌘K 一个键 | `:` / `/` / `?` / `j`·`k` / `Enter`，共用一份命令注册表 |

---

## 1 健康的四个级与一条排序

**级别只有四个**：`ok` / `warn` / `bad` / `unknown`，排序即 `bad > warn > unknown > ok`
（`lib/health.mjs` 的 `LEVEL_ORDER`）。任一 `bad` 压过全部 `ok`：一项配额耗尽不会被三项正常平均掉。

**`unknown` 不是 `ok`。**「我没问到」与「我问到了，是好的」是两种承诺，健康条必须分开说。
这条与 `lib/git-status.mjs` 的 `checked: false` 是同一规则，理由同源：把「不知道」涂成「没问题」
是这一整类 bug 的根。

| 项 | 数据源 | `bad` | `warn` | `unknown` |
|---|---|---|---|---|
| `quota` | `status.limits.core`（`gh.mjs` 缓存 `/rate_limit` 60 秒） | `remaining === 0` | `remaining/limit < 10%` | 无 `limits` 或读失败 |
| `token` | `status.installationToken` / `status.connections[kind]` | 无连接、`valid === false`、OAuth 过期且不可刷新 | 剩余 < 10 分钟、OAuth 过期但可刷新 | 有安装但尚未换取令牌 |
| `audit` | `audit.ndjson` 的 `stat` | ——（超限不是故障） | > `AUDIT_ROTATE_BYTES` 的 75% | 读不到文件信息 |
| `host` | `status.compat` + `status.bridge` | `compat.supported === false` | 缺服务 / 降级 / 面板没挂上 | 没有 `compat.version` |

**审计超限为什么不是 `bad`**：超过 2 MB 会在下一次写入时轮转（`rotateAuditIfNeeded`），
那是机制在工作。把它标红会让用户去找一个坏掉的安装，而实际上什么都没坏。

**健康条不花配额。** 四项全部来自 `gh.status()` 已经取回的数据加一次本地 `stat`。
一个靠花掉被报告的资源来完成报告的功能是自相矛盾的。

---

## 2 结果预算：24 KB，且说明自己算在预算里

**上限 24 KB**（`DEFAULT_BUDGET_BYTES = 24 * 1024`），应用点在 `lib/tools.mjs` 的 `register` 包装里——
十八个工具的唯一共同出口。不在每个工具里加，是十八次忘记的机会。

规则：

1. **先缩最大的槽**：数组砍尾、长字符串砍尾，二分找到仍能放下的最大保留量；
   每轮重排一次，因为砍掉最大的以后第二大的才最大。
2. **说明本身预算内**：每一轮测量的都是「成品答案 + `truncated`」，
   用比真实值更宽的占位符测。否则说明会把答案顶出上限——这正是第一版实测到的失败。
3. **每个槽只记一条**：`dropped` 以 `路径+类型` 为键在 Map 里更新。
   每轮追加一条会让说明在测量中生长，形成永不收敛的反馈环（第一版在一条 100 KB 字符串上
   自己砍了 60 次，最后落到兜底信封）。`had` 记第一次看到的长度，即「这一页来了多少」。
4. **`total` 恒为 `null`**。`had` 是这一页的条数，不是服务端总数；把它当总数就是编数字。
   面板措辞相应写「总数未知」。
5. **JSON 不可表达的值原样返回**（循环引用、BigInt）。为了字节数把用户本来拿得到的东西毁掉更糟。
6. **兜底也要说话**：连空壳都放不进上限时，返回 `{ truncated: … }` 而不是超大且无标注的原文。

---

## 3 重放命令的三条红线

1. **命令里不得出现令牌**：只有 `$GITHUB_TOKEN` 占位。复制一条命令不能成为凭据落盘的方式。
2. **不编造请求体**：审计按设计不记 `body`（密文、评论正文都在里面），
   写请求的命令用 `-d @body.json`，并用 `bodyRequired: true` 告诉面板去提示，而不是让用户以为拿到的是完整命令。
3. **旧行照旧可读**：`requestId` / `ms` 缺失时 `replayOf` 返回 `requestId: ''`、`ms: null`，
   不补零、不猜。`action` 解析不出来时整个 `replay` 为 `null`，不产出半条错命令。

**审计行的新字段**（`writeAudit`，写在单一出口 `call()` 里，调用方无法绕过）：

| 字段 | 何时有 | 说明 |
|---|---|---|
| `requestId` | 请求到达 GitHub 并有响应 | `x-github-request-id`，GitHub 支持要的就是这个 |
| `ms` | 同上 | 往返耗时；被拒的写没有响应，所以没有 |
| `replay` | 读取时计算（不落盘） | 面板与 `gh_audit` 同源，来自 `withReplay()` |

`replay` **不落盘**：它由 `action` + `baseUrl` 派生，存进文件只会在 `baseUrl` 变了以后变成假命令。

---

## 4 条件读：只有读，只有 GET

- `If-None-Match` 只加在 `GET` 上，且调用方可以 `etag: false` 关掉；
  **写请求一律不走**条件请求——缓存答案不能替写操作判断状态。
- 缓存键是 `方法 + 绝对 URL`，上限 120 条，超了删最早的（FIFO，不按热度）。
- `304` 在任何 JSON 解析之前处理：它没有响应体，走正常分支会解析成空。
- 统计四个计数：`requests` / `notModified` / `rateLimited` / `cached`。
  只报计数，不报「省了多少 token」这种算不出来的数。

---

## 5 键盘：三个入口，一份注册表

`?` 帮助、`:` 命令、`/` 搜索三个入口共用 F-01 的 `lib/commands.mjs` 目录，
**不新写一份命令表**（这是施工计划里 F-16 的硬约束）。`j` / `k` 只作用于当前真的有列表的收件箱 PR 列表；
`Enter` 打开光标项。输入框（`input` / `textarea` / `select`）里按这些键一律放过。

**按键处理只注册一次**（`[]` 依赖），因此它读的是 `ref` 而不是 `const`：
面板曾经因为 effect 依赖数组里引用了一个还在 TDZ 的 `const` 而每次渲染必崩，
而那种崩法在语法检查和单测下完全看不见。

---

## 6 边界（本轮不做）

- **不做**「健康条自动修复」：它只跳到该处理的页面，动手指的是人。
- **不做**预算的可配置项：24 KB 是常量；要调就改常量并在这里写理由，不走 `cordis.patch.yml`。
- **不做**审计行的自动清理：轮转（2 MB → `.1`）是既有机制，压缩与保留策略另立项。
- **不做**把 `replay` 写进审计文件：见 §3。

---

## 7 桥令牌的两种传输（对 N-01 的修正，有实测证据）

**事实**：本机真实宿主里，`/github-console/bridge` 回 200 并下发 `Set-Cookie`
（审计行 `bridge.token ok=true len=64 path=/github-console`），紧接着的每一次 `/api/*`
都是 `bridge.reject … cookie=absent cookieLen=0`。也就是说 **cookie 根本没有被浏览器保存**。

**原因**：面板跑在宿主表面里，其文档是**不透明源**（opaque origin）。此时
`SameSite=Strict` 的 cookie 既不写入也不回传，N-01 的「只用 cookie」在本宿主等于**面板全 401**：
没有状态、没有健康条、版本回落成 `v—`、每个按钮都报 `unauthorized`。

**裁定**（cookie 优先，bearer 兜底）：

| 通道 | 何时用 | 保护 | 审计 |
|---|---|---|---|
| HttpOnly cookie（N-01 原方案） | 默认 | 页面读不到值；`Path=/github-console`、`SameSite=Strict` | `bridge.token` |
| 宿主认证 bearer（新增） | **只有在 cookie 路径已经失败之后** | WebServer route auth（`required`）+ 同源：请求先经宿主对浏览器会话的认证与 Host/Origin 来源检查；值只存在模块变量里，不进 `localStorage`、不进 DOM、不进全局 | `bridge.token-bearer` |

**为什么可以给**：`/bridge/token` 仍要求宿主认证（WebServer route auth `required`）+ 同源，
与 N-01 前的 window global 处于**同一条信任边界**——请求先过宿主认证与 Host/Origin 来源检查，
才可能拿到令牌；审计只记存在性与长度，不记值。N-01 的收益（页面脚本读不到令牌）在 cookie 可用的宿主里仍然完整保留；
在 cookie 不可用的宿主里，原方案的"收益"是零，而代价是产品不可用。

> 0.13.0 起宿主侧准入统一由 WebServer route auth 执行：仅 `/github-console/market/index.json`
> 为 `anonymous`（仍受 Host/Origin 来源检查），其余全部 `required`；旧 `connection.requestRejection`
> 兼容分支已随 0.2.x 支持一起移除，见 `docs/decisions/0009`。

**客户端顺序**（`client.js` 的 `makeApi`）：`/api/*` → 401 → 重取 `/bridge` 再试 →
仍 401 → 取 `/bridge/token` 存进 `bridgeAuth.token` → 带 `Authorization: Bearer` 重试 →
仍 401 → 清掉重取一次 → 仍失败则抛出可操作的提示（`BRIDGE_UNAUTHORIZED`），不再显示光秃秃的 `unauthorized`。

**诊断行**（只记存在性与长度，绝不记值）：
`route=… cookie=absent|present header=absent|present expectedLen=64 cookieLen=0 host=…`，
用 `gh_audit { filter: "bridge" }` 读。**漏洞就是靠它定位的**，不要删。

**回归网**：`test/client-render.test.mjs` 的 “N-01 fallback” 用例把"cookie 被拒"的宿主复现出来，
断言面板仍能渲染出状态与健康条；`test/connection.test.mjs` 断言 bearer 只能来自
`/bridge/token` 且不得读 `localStorage` / `document.cookie`。

> **F2（0.14.0）补充**：`POST /github-console/api/write-nonce` 与 11 条破坏性面板写的 nonce 校验
> 都在宿主 WebServer route auth（`required`）+ 桥令牌校验**之后**执行（见 `docs/decisions/0011`）。
> 桥令牌的 cookie/bearer 两种传输、401 早退与恒定时间比较顺序不变；未认证请求不会进入 nonce 服务、
> 不会消耗 5 次失败上限。实时写审计行里的 `approval: 'panel-nonce'` 仍是通道标记，真实 nonce 证据是
> 独立的 `panel.nonce-issued` / `panel.nonce-consumed` / `panel.nonce-reject` 行（服务端只存 sha256，
> 审计不记 nonce 明文）。
