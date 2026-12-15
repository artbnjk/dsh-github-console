# 0004 · 提案闸门：账本结构、状态机与失败模式

> 状态：待编码（契约线产出；`gh_approvals` 三个 `action` 与面板 nonce 校验以此为准）
> 记录原因：`gh_approvals` 是 18 个新工具里唯一**完全没有既有实现**的（`0002` §5），
> 而它同时是「破坏性动作不再直发」的落点。账本字段、状态机、失败行为若不先定死，
> 编码线与面板线会各自发明一套 id / nonce / 状态名。
> 依据：`lib/idempotency.mjs`、`lib/approval.mjs`、`lib/gh.mjs`、`lib/panel.mjs`、`lib/jobs.mjs`、`lib/secure.mjs`。

---

## 0 提案闸门是什么、不是什么

**是**：一个**本机持久化的待批队列**。A 级动作（`0003` §1）不再直接发往 GitHub，
而是先落成一条提案；人（面板点击 / 宿主审批卡）批准后，才由 `gh_approvals` · `approve` 执行。

**不是**：宿主审批服务的替代品。`lib/approval.mjs:90-156` 的 `tools/pre-execute` 闸门**保持原样**，
两条通道并存：

| 通道 | 谁批准 | 落点 |
|---|---|---|
| 宿主审批卡 | 宿主 ApprovalService（`lib/approval.mjs:94` 的 `ctx.get('approval')`） | `decide()` 返回 `{ kind: 'ask' }`；`allowed-once` 才进工具体 |
| 提案队列 | 人，在面板里点 | 提案转 `approved`，再由 `gh_approvals` · `approve` 执行 |

**一条不可越界的红线**：**Agent 不能自批**。`gh_approvals` · `approve` 只能执行
**已经处于 `approved` 状态**的提案；状态是 `pending` 时它抛 `PROPOSAL_NOT_APPROVED`，
既不执行也不 ask（`0003` §1.7 已定它不进 `asksFor`）。

---

## 1 账本：两份文件，不是一份

### 1.1 结论

**账本与审计是两份独立文件**，职责、写入语义、失败行为都不同：

| | 审计 | 提案账本 |
|---|---|---|
| 路径 | `$DSH_HOME/storages/dsh-github-console/audit.ndjson`（`lib/gh.mjs:28-31`） | `$DSH_HOME/storages/dsh-github-console/proposals.ndjson`（新增） |
| 形态 | append-only，**永不改写** | append-only **事件流**，状态 = 按 `id` 折叠最后一条事件 |
| 行含义 | 一次写尝试（`lib/gh.mjs:175-185`：`action` = `` `${method} ${pathname}` ``、`ok`、`detail`、`account`、`approval`） | 一次状态转移 |
| 写失败 | **吞掉**，`auditing never breaks an action`（`lib/gh.mjs:51-53`） | **阻塞**：转移回滚 + 抛 `LEDGER_WRITE_FAILED`（§4.5） |
| 轮转 | 2 MB，留一份 `.1`（`lib/gh.mjs:33-43`） | 2 MB，留一份 `.1`（同策略，自己实现，见 §1.4） |
| 读 | `readAudit`（`lib/gh.mjs:56-82`，容忍撕裂行）、`auditSummary`（:85-95） | 折叠后进内存 Map |

**为什么不能合成一份**：

- 审计的语义是「已经发生过什么」，提案的语义是「被允许做什么」。前者不可变，后者必须可变。
- 审计写失败**不能**阻塞动作（`lib/gh.mjs:51-53` 是明确决定）；提案账本写失败**必须**阻塞——
  账本丢了就等于许可丢了，放行会让「批准」变成一句空话。两个相反的失败策略无法共存于一份文件。
- 审计行由 `call()`（`lib/gh.mjs:187-307`）在**每一次** GitHub 请求时写，提案事件只在状态转移时写，
  频率差几个数量级；混在一份文件里，轮转会把未决提案挤掉。

### 1.2 提案事件行的确切字段

一行一个 JSON 对象，append-only：

| 字段 | 类型 | 说明 |
|---|---|---|
| `at` | string | ISO 时间戳，`new Date().toISOString()`（与 `lib/gh.mjs:50`、`lib/idempotency.mjs:241` 同款） |
| `id` | string | 提案 id，`crypto.randomBytes(6).toString('hex')`（与 `lib/jobs.mjs:26` 同款） |
| `v` | integer | 记录格式版本，当前 `1` |
| `ev` | string | 事件名，枚举见 §2.1：`created` `approved` `rejected` `expired` `voided` `executing` `done` `failed`；另有 5 个**不改状态**的事件：`nonce-failed`（§4.4）与 `undo-authorized` `undone` `undo-failed` `undo-blocked` `undo-nonce-failed`（§7.3） |
| `delta` | object | 本次事件改动的字段（只写变了的键） |

**只有 `created` 事件带完整字段**；后续事件的 `delta` 只含变化键。折叠规则：按 `id` 分组，
按文件顺序依次 `Object.assign`，最后一条事件胜出。

### 1.3 `created` 事件的完整字段（提案记录的确切形状）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | string | ✅ | 见上 |
| `idempotencyKey` | string | ✅ | `dedupeKey('proposal', [tool, action, canonical(args)])`（`lib/idempotency.mjs:86-91`） |
| `tool` | string | ✅ | 新工具名，18 个之一（`0002` §1） |
| `action` | string | ✅ | 该工具的 `action` 枚举值；工具无 `action` 维度时写 `''`（`gh_batch` / `gh_ui`） |
| `op` | string | ✅ | 仅 `gh_batch` 填 `op` 枚举值，其他工具 `''` |
| `args` | object | ✅ | **冻结后的参数快照**，已剔除 `confirm` / `nonce` / `idempotencyKey` / `action` / `op` |
| `intent` | object | ✅ | `{ reason, displayReason }`，取自 `0003` §1 的 A 级行（与 `decide()` 返回的同源） |
| `connection` | object | ✅ | `{ kind, fingerprint, account }`，**创建时的连接快照**（§4.2） |
| `state` | string | ✅ | 初始 `pending` |
| `createdAt` | string | ✅ | ISO |
| `expiresAt` | string | ✅ | ISO = `createdAt + PROPOSAL_TTL_MS` |
| `nonceHash` | string | ✅ | `sha256(nonce)` 的 hex；**账本里永不存明文 nonce**（§6.3） |
| `nonceFailures` | integer | ✅ | 初始 `0` |
| `decidedAt` | string \| null | ✅ | 初始 `null` |
| `decidedBy` | string | ✅ | 初始 `''`；取值 `panel` / `host-approval` / `agent` |
| `decisionReason` | string | ✅ | 初始 `''`；≤200 字符（与 `lib/idempotency.mjs:243` 的 `summary` 截断同款） |
| `executeBy` | string \| null | ✅ | 初始 `null`；转 `approved` 时写 `now + EXECUTE_WINDOW_MS` |
| `startedAt` | string \| null | ✅ | 初始 `null` |
| `finishedAt` | string \| null | ✅ | 初始 `null` |
| `result` | any \| null | ✅ | 初始 `null`；`done` 时写远端结果，经 `plain()`（`lib/idempotency.mjs:174-180`）做 JSON round-trip |
| `error` | string \| null | ✅ | 初始 `null`；`failed` 时写 `errorMessage(error)`（`lib/http.mjs`） |

### 1.4 账本不能复用 `createLedger`

`lib/idempotency.mjs:196-274` 的 `createLedger` 有三处与本账本的要求冲突，**必须另写**：

1. **记录形状写死**为 `{ key, at, action, summary, result }`（`lib/idempotency.mjs:239-245`），
   装不下状态机字段。
2. **append 失败被静默吞掉**：`await fs.appendFile(...).catch(() => {})`（`lib/idempotency.mjs:250`）
   之后仍然 `return record`——内存说存了、磁盘可能没存。提案账本必须**检查 append 结果**。
3. **`load()` 只读一次**：`if (cache) return cache`（`lib/idempotency.mjs:204`），
   之后永不重读文件；`lookup` 命中过期只从缓存删（:232）、不落盘。提案账本要在写失败时回滚，
   需要「磁盘是权威」的语义。

**可以复用的**：`dedupeKey`（:86-91）、`plain` 的 JSON round-trip 思路（:174-180）、
`IDEMPOTENCY_ROTATE_BYTES` 的 2 MB 阈值（:34）。
**不要改 `lib/idempotency.mjs` 的导出面**去凑提案账本——那份账本有 5 个测试
（`test/idempotency.test.mjs`）和一个 7 天 TTL 语义（:31），动它会牵连 `oncePerKey`（:283-297）。

**常量定稿**：

| 常量 | 值 | 依据 |
|---|---|---|
| `PROPOSAL_TTL_MS` | `30 * 60 * 1000` | 与 `lib/oauth.mjs:208` 的 OAuth 30 分钟超时同量级 |
| `EXECUTE_WINDOW_MS` | `15 * 60 * 1000` | 批准后不立刻执行就过期，避免「批准了一个明天才跑的提案」 |
| `MAX_NONCE_FAILURES` | `5` | 连续 nonce 错误即作废（§4.4） |
| `MAX_PROPOSALS` | `200` | 内存与账本保留上限，超出时**先淘汰终态最老的**，未决提案不淘汰（参照 `lib/jobs.mjs:48-51` 的淘汰思路） |
| `PROPOSAL_ROTATE_BYTES` | `2 * 1024 * 1024` | 与 `lib/idempotency.mjs:34`、`lib/gh.mjs:33` 一致 |

---

## 2 状态机

### 2.1 全部状态（8 个）

| 状态 | 含义 | 终态 |
|---|---|---|
| `pending` | 已创建，等人批 | — |
| `approved` | 已批，**未执行**；`nonceHash` 已置 `''`，`executeBy` 已写 | — |
| `executing` | 执行中（防重入） | — |
| `done` | 远端执行成功，`result` 已写 | ✅ |
| `failed` | 远端执行抛错；**远端可能已部分生效** | ✅ |
| `rejected` | 人拒绝 | ✅ |
| `expired` | 超时（`pending` 超过 `expiresAt`，或 `approved` 超过 `executeBy`） | ✅ |
| `voided` | 作废：nonce 连续失败 / 连接已变 / 非法转移后被强制作废 | ✅ |

### 2.2 合法转移（9 条）

| 从 | 到 | 触发 | 前置检查 |
|---|---|---|---|
| （无） | `pending` | 创建提案 | `idempotencyKey` 在 `pending`/`approved` 下已存在 → **复用**（§4.3） |
| `pending` | `approved` | 面板 `POST /api/proposals/<id>/approve`（带 nonce）；或宿主审批卡授予 | nonce 校验通过（§6）；`now < expiresAt`；连接未变（§4.2） |
| `pending` | `rejected` | 面板拒绝；或 `gh_approvals` · `reject` | `now < expiresAt` |
| `pending` | `expired` | 惰性判定，或批准路径发现已超时 | `now >= expiresAt` |
| `pending` | `voided` | nonce 失败 ≥5 次；或连接已变 | — |
| `approved` | `executing` | `gh_approvals` · `approve` | `now < executeBy`；连接未变；**当前无同 id 的 `executing`** |
| `approved` | `expired` | 惰性判定 | `now >= executeBy` |
| `executing` | `done` | 执行返回 | — |
| `executing` | `failed` | 执行抛错 | — |

**这 9 条是全部合法转移，撤销不在其中。** 撤销不是一次状态转移：`state` 保持 `done`，
撤销进度记在正交子对象 `undo` 里，合法性由独立的 `assertUndo()` 判定，**不经过
`assertTransition()`**。状态集与转移表的计数因此**都不改**。完整理由与不变式见 §7.3。

### 2.3 非法转移的确切处理

**统一原则：非法转移不改账本、不改内存、不发任何 GitHub 请求。**

| 情形 | 错误码 | 行为 |
|---|---|---|
| 从任一终态（`done`/`failed`/`rejected`/`expired`/`voided`）出发的任何转移 | `PROPOSAL_TERMINAL` | 抛错，账本不动 |
| `pending` → `executing`（跳过 `approved`） | `PROPOSAL_NOT_APPROVED` | 抛错。**这就是「Agent 不能自批」的执行点** |
| `executing` → `executing`（同 id 重入） | `PROPOSAL_BUSY` | 抛错。内存 Map 里的 `state === 'executing'` 就是锁 |
| `approved` → `approved`（重复批准） | `PROPOSAL_TERMINAL` | `nonceHash` 已置 `''`，第二次必然 nonce 失败；直接按终态处理更省一次哈希 |
| `id` 不存在 | `PROPOSAL_NOT_FOUND` | 抛错 |
| `now >= expiresAt` 时批准 | `PROPOSAL_EXPIRED` | **先写一条 `expired` 事件**（让审计查得到为什么失败），再抛错 |
| `now >= executeBy` 时执行 | `PROPOSAL_EXPIRED` | 同上 |
| 连接快照与当前不符 | `CONNECTION_CHANGED` | 写 `voided` 事件 + 抛错（§4.2） |

### 2.4 转移的写入顺序（崩溃安全）

**先 append 账本，成功后才改内存。** append 失败 → 内存不动 → 抛 `LEDGER_WRITE_FAILED`。
理由与 §4.5：账本是执行许可，许可没落盘就等于没有许可。
唯一例外：`executing` → `done`/`failed` 的**结果**事件允许 best-effort——
远端动作已经发生，此时因为账本写不进而报「执行失败」是撒谎；此时必须
**返回远端结果**，并在返回值里带 `ledgerWarning: 'result-not-persisted'`。

---

## 3 `gh_approvals` 三个 `action` 的确切行为

| `action` | 参数 | 行为 | 返回 |
|---|---|---|---|
| `list` | `limit`（1-200，默认 50） | 折叠账本，按 `createdAt` 倒序；**惰性**把超时的 `pending`/`approved` 显示为 `expired`（不落盘） | `{ path, returned, items: [{ id, tool, action, op, args, intent, state, createdAt, expiresAt, executeBy, decidedBy, decisionReason, nonceFailures }] }` |
| `approve` | `id`（必填）、`reason`（可选） | 按 §2.2 执行 `approved` → `executing` → `done`/`failed` | 成功：`{ id, state: 'done', result }`；失败：`{ id, state: 'failed', error }`（**不抛**，见下） |
| `reject` | `id`（必填）、`reason`（可选） | `pending` → `rejected`，`decidedBy: 'agent'` | `{ id, state: 'rejected' }` |

**三条硬规定**：

1. **`list` 的返回体必须剥掉 `nonceHash` 与 `nonce`**。Agent 拿到 nonce 就能自批（§6.3）。
2. **`approve` 执行失败不抛异常**，返回 `{ state: 'failed', error }`。
   理由：`failed` 是提案的**正常终态**（远端可能已部分生效），抛异常会让调用方以为
   「什么都没发生」而重试，重试会造出第二个提案。
3. **`reject` 允许 `decidedBy: 'agent'`**。拒绝是安全的（不放行任何东西），
   让人不必为「否决」再点一次面板。

---

## 4 失败模式（逐条给确切行为）

### 4.1 提案超时

- **判定是惰性的**：`list` 与面板读时若 `state === 'pending' && now >= expiresAt`，
  按 `expired` 展示，**不写盘**。理由：没人看的提案不该产生磁盘写入，也不该因进程重启而改变历史。
- **批准/执行路径必须落盘**：发现超时时先 append 一条 `expired` 事件，再抛 `PROPOSAL_EXPIRED`。
  理由：否则用户点批准得到一个错误，审计里却查不到「它当时已经过期」。
- **超时提案不自动重发**。用户要重试就重新发起（产生新 `id`，`0003` 的 A 级动作重新走闸门）。

### 4.2 审批中连接失效

- 创建提案时快照 `connection = { kind, fingerprint, account }`：`kind` 来自 `resolveAuth()`
  （`lib/gh.mjs:476-531`），`fingerprint` 来自 `fingerprint(token)`（`lib/gh.mjs:387`）。
  `kind` 为 `app` 时没有 token，`fingerprint` 写 `installationId`（`lib/gh.mjs:502-507`）。
- **每次** `pending → approved` 与 `approved → executing` 之前重新 `resolveAuth()` 比对。
- 不一致 → append `voided` 事件（`delta: { state: 'voided', error: 'CONNECTION_CHANGED' }`）→ 抛 `CONNECTION_CHANGED`。
- **不做静默迁移**：换了连接还执行旧提案，等于用另一把钥匙开旧锁。
- 依据：`useConnection`（`lib/gh.mjs:1326-1329`）、`setPat`（`:1336-1339`）、`clearPat`（`:1345`）、
  `clearOAuth`（lib/oauth.mjs:435）都会清 `authCache`；B 方案下 `oauth-clear` 只清 callback 槽（`0005` §7），
  若当前连接是 device 槽则 `kind` 不变、`fingerprint` 变——**照样作废**，这是有意的。

### 4.3 并发提案

- **幂等键**：`dedupeKey('proposal', [tool, action, canonical(args)])`（`lib/idempotency.mjs:86-91`）。
  `canonical(args)` 必须**键序稳定**（参照 `scripts/tools-snapshot.mjs:37-46` 的 `canonical` 思路：对象键排序）。
  键序不稳会让同一意图算出两个 key，去重失效。
- **命中 `pending` / `approved`** → 复用同一提案，返回 `{ deduped: true, id, state }`，**不新建**。
- **命中终态** → **新建**提案。理由与 `oncePerKey`（`lib/idempotency.mjs:283-297`）不同：
  那里的终态是「已成功，别再做」；这里的终态可能是 `failed` / `expired` / `rejected`，
  重试是新的意图，必须重新过闸门。
- **同进程并发**：内存 Map（`new Map()`，参照 `lib/jobs.mjs:23`）+ `state === 'executing'` 作锁。
  两个 `gh_approvals` · `approve` 同时进来，第二个拿 `PROPOSAL_BUSY`。
- **跨进程不保证**：与 `lib/idempotency.mjs:11-12` 的诚实边界一致——本机账本不承诺跨机器去重，
  也不承诺多进程互斥。**跨进程并发提案可能各自落一条**，这一点必须写进 README 的限制段。

### 4.4 nonce 不匹配

- 校验失败 → HTTP 401 `{ error: 'nonce mismatch', code: 'NONCE_MISMATCH' }`；
  Agent 侧工具路径 → 抛 `NONCE_MISMATCH`。
- **提案保持 `pending`，不消费、不作废**（第一次失败可能只是面板拿错了 id）。
- `nonceFailures += 1` 并**写一条事件**（`ev: 'created'` 之外的 `delta` 更新；
  实现上用一个 `ev: 'nonce-failed'` 事件——它不在 §2.1 的状态枚举里，因为它**不改状态**）。
- `nonceFailures >= MAX_NONCE_FAILURES`（5）→ 转 `voided`，抛 `PROPOSAL_VOIDED`。
- 比较必须常数时间：`safeEqual`（`lib/secure.mjs`，`lib/panel.mjs:314` 已在用）。

### 4.5 账本写失败

- **append 失败 → 转移回滚 → 抛 `LEDGER_WRITE_FAILED`，不发任何 GitHub 请求。**
- 这与 `appendAudit` 的 `auditing never breaks an action`（`lib/gh.mjs:51-53`）**刻意相反**，
  理由见 §1.1：审计是事后记录，账本是执行许可。
- 唯一例外见 §2.4：`done` / `failed` 的结果事件允许 best-effort，但必须带 `ledgerWarning`。
- **读路径永不因账本损坏而失败**：加载时容忍撕裂行（与 `lib/idempotency.mjs:213`
  「a torn line never invalidates the ledger」、`lib/gh.mjs:65-69` 同策略），
  丢掉那一行、保留其余。**但被丢掉的那一行如果是 `created`，该提案整体消失**——
  这是可接受的：消失等于「没批过」，fail-closed。
- 目录创建失败（`fs.mkdir`）按写失败处理。

---

## 5 与 `lib/approval.mjs` 审计的关系

### 5.1 提案事件也要进审计

提案生命周期必须可从 `gh_audit` 查到。除了 `call()` 自己写的行（`lib/gh.mjs:175-185`），
提案状态转移**额外**调 `appendAudit`：

| 事件 | 审计行 |
|---|---|
| `created` | `{ action: 'proposal.created', detail: `${tool}#${action}${op ? `:op=${op}` : ''}`, proposal: id, ok: true }` |
| `approved` | `{ action: 'proposal.approved', detail: decidedBy, proposal: id, ok: true }` |
| `rejected` | `{ action: 'proposal.rejected', detail: decidedBy, proposal: id, ok: true }` |
| `expired` / `voided` | `{ action: 'proposal.expired' / 'proposal.voided', detail: reason, proposal: id, ok: false }` |
| `done` / `failed` | `{ action: 'proposal.done' / 'proposal.failed', detail: error, proposal: id, ok: state === 'done' }` |

**审计行新增 `proposal` 字段**（`lib/gh.mjs:178-184` 的 `appendAudit({...})` 是展开式，加一个键即可；
`readAudit` 容忍未知键）。**该字段与 §5.3 的过滤都已落地**，见 §5.3。

### 5.2 执行时的 `approval` 标记

`lib/approval.mjs:54-62` 的 `approvalMarker()` / `usingApproval()` 机制**复用**，
但取值域扩一个：

| 值 | 含义 | 现状 |
|---|---|---|
| `''` | 非破坏性执行 | `lib/approval.mjs:131` |
| `allowed-once` | 宿主审批卡放行 | `lib/approval.mjs:132` |
| `unavailable` | 无审批服务，降级 | `lib/approval.mjs:132` |
| `panel-nonce` | 面板点击 | `lib/panel.mjs:340` |
| **`proposal:<id>`** | **经提案队列批准** | 新增 |

`auditDetail(detail, approval)`（`lib/approval.mjs:68-72`）只在 `approval === 'panel-nonce'`
时合并 `via=panel`；`proposal:<id>` **不走这条路**（`proposal` 已有独立字段，不塞进 `detail`）。

### 5.3 按提案查审计需要新增过滤参数

**已完成**：`readAudit`（`lib/gh.mjs:56-82`）已支持第四个过滤 `proposal`——
`lib/gh.mjs:58` 的解构是 `const { ok, action, since, proposal } = …`，`:73-75` 是
`if (proposal && entry.proposal !== proposal) continue`，其上方 `:73-74` 的注释直接写着
「0004 §5.3: `action` only carries `proposal.created`-style text, never the id, so "show me
everything this proposal did" needs its own filter」。**契约与代码已对齐，本节无剩余工作。**
`gh_audit` · `list` 的 `filter` 参数（子串匹配 `action`）**不能**替代它，
因为 `action` 里只有 `proposal.created` 这类文本，不含 id。

---

## 6 面板 nonce：从「标记式」做实为「服务端校验」

### 6.1 现状（已核实）

- `lib/panel.mjs:340`：`await usingApproval('panel-nonce', () => dispatchApi(request, response, url, body))`
  —— `'panel-nonce'` 是一个**字面量字符串**，只用来给审计行打标记，**没有任何校验**。
- 面板真正的鉴权是 `/api/*` 的**凭据校验**，自 `72aa15f`（N-01）起是**双通道**：
  `lib/panel.mjs:313-314` 的
  `safeEqual(bearerToken(request), expected) || safeEqual(bridgeCookie(request), expected)`
  —— **bearer header 或 HttpOnly cookie，任一成立即放行**，两侧都常数时间比较。
  `expected` 来自 `withToken()`（`lib/panel.mjs:51-63`，32 字节随机，存 `BRIDGE_CRED`，短于 32 拒绝）。
  cookie 由 `bridgeCookieHeader()`（`lib/panel.mjs:111-113`）在 `GET /bridge`（`lib/panel.mjs:283-302`）
  签发，属性是 `HttpOnly; SameSite=Strict`（会话 cookie，不落盘）；读取侧是
  `bridgeCookie()`（`lib/panel.mjs:93-106`）。**cookie 通道不替代 bearer 通道，两者并存。**
- `app.ui.nonce` 是**另一个东西**：`lib/panel.mjs:206-218` 的 `app.ui.nonce = Date.now()`，
  只用来让面板切 tab（`lib/panel.mjs:202` 的注释写明「The panel polls this」），**与安全无关**。
  `lib/tools.mjs:274`、`:281`、`:285` 也写它。

**双通道的四条契约含义**（G-06 编码前必须按此理解，不许简化成「cookie 取代 bearer」）：

1. **鉴权是双通道，不是单一 bearer。** 浏览器走 cookie，非浏览器调用方走 bearer header。
   两条通道比较的是**同一个** `expected`，任一成立即通过；`expected` 本身为空（`!expected`）
   仍 401。
2. **「nonce 校验在凭据校验之后」这个次序不变，且不可互换。** 凭据校验在
   `lib/panel.mjs:313-319`（401 早退），`usingApproval('panel-nonce', …)` 在
   `lib/panel.mjs:340`——**在其之后**。两者回答的是不同问题：
   凭据证明「**你是面板**」，per-proposal nonce 证明「**这次点击绑哪条提案**」。
   交换次序等于让一个未鉴权的请求先消耗 nonce 计数（把 §4.4 的 5 次失败上限变成
   任何人都能触发的拒绝服务），也等于让 nonce 承担它不该承担的鉴权职责。
3. **围栏是加宽，不是收窄。** 无凭据（既无 bearer 也无 cookie）仍 401
   （`lib/panel.mjs:315-319`）；A08 探针断言仍绿。**没有任何一条既有拒绝路径被放宽**——
   新增的只是「已持有 token 的浏览器多了一条不必把 token 读进页面的通路」。
4. **bearer 通道必须保留**，理由有二：
   - `0004` §6.1 的不变式依赖它——本节全部 nonce 语义建立在「调用方已通过 `/api/*` 凭据校验」
     之上，而 §6.3 第 3 步明文规定 nonce 的两条返回通道「都要求已通过 `/api/*` 的 bearer 校验」；
   - **非浏览器调用方**（A08 探针、任何脚本化调用）没有 cookie jar，砍掉 bearer 等于把它们全部锁在门外。

### 6.2 目标语义

nonce 的作用**不是**替代凭据校验（面板已经通过它），而是**把一次点击绑定到一条具体提案**：
防止「点的是 A，执行的是 B」、防止重放、防止页面里残留的旧提案被误批。

### 6.3 确切方案

**签发**（`POST /api/proposals` 创建提案时）：

1. `nonce = crypto.randomBytes(16).toString('hex')`（与 `lib/gh.mjs:313` 的 state 生成同款）。
2. `nonceHash = sha256(nonce)` 的 hex。**账本与内存都只存 `nonceHash`，永不存明文**。
3. 明文 nonce **只**通过两条通道返回：创建提案的 HTTP 响应体，或 `GET /api/proposals` 的
   `nonce` 字段——两者都要求已通过 `/api/*` 的**凭据校验**（`lib/panel.mjs:313-319`，
   bearer header 或 HttpOnly cookie 任一成立；见 §6.1 第 1 条）。
4. **`gh_approvals` · `list` 的返回体不含 nonce**（§3 第 1 条）。

**校验**（`POST /api/proposals/<id>/approve`，body `{ nonce, reason? }`）：

1. `id` 不存在 → 404 `PROPOSAL_NOT_FOUND`。
2. 状态不是 `pending` → 409 `PROPOSAL_TERMINAL`。
3. `now >= expiresAt` → 写 `expired` 事件 + 410 `PROPOSAL_EXPIRED`。
4. `record.nonceHash === ''` → 409 `PROPOSAL_TERMINAL`。
5. `safeEqual(sha256(body.nonce), record.nonceHash)` 为假 → 401 `NONCE_MISMATCH`，
   `nonceFailures += 1` 并落一条 `nonce-failed` 事件；≥5 → `voided`（§4.4）。
6. 连接快照比对（§4.2）→ 不符则 `voided` + 409 `CONNECTION_CHANGED`。
7. 通过 → append `approved` 事件，`delta: { state: 'approved', nonceHash: '', decidedAt, decidedBy: 'panel', decisionReason, executeBy }`。

**单次有效**：`approved` 之后 `nonceHash` 置 `''`，任何重放必然走第 4 步。

**`app.ui.nonce` 保持原样**（tab 切换用），**不要**把它改造成安全 nonce——
两个同名概念已经混淆过一次（`lib/panel.mjs:209` vs `:313`），本方案只把 `panel-nonce`
这个**审计标记**做实，不动 `ui.nonce`。

**降级**：宿主没有 webServer（`lib/compat.mjs:28` 的 `webServer` 缺失）时没有面板，
提案队列**不可用**——`gh_approvals` · `list` 返回空 + `reason: 'panel unavailable'`，
`approve` 抛 `PANEL_UNAVAILABLE`。此时 A 级动作退回宿主审批卡（`lib/approval.mjs:104-112`），
再退到 `confirm: true`（`lib/approval.mjs:110`）。三层降级链不能断。

#### 6.3.1 晚挂载的宿主：**已修**（账本改为首次使用时创建）

上面这段的**前提**是「没有 webServer 就没有面板，所以没人能批」。**这个前提在一种情况下不成立**：

`index.js:97` 在挂载**之前**求值 `compat().features.panelRoutes`，据此决定是否创建账本（一次性）。
而 `index.js:128` 的 `attachWeb` 承诺「宿主晚挂载也拿到路由」——`ctx.inject(['webServer'], …)`
回调里会把面板挂上去。两者合起来的后果：

| 宿主形态 | 面板路由 | 提案账本 | 一致性 |
|---|---|---|---|
| apply 时就有 `webServer` | 挂上 | 创建 | ✅ |
| 事后 `ctx.inject` 提供（晚挂载） | **挂上** | **恒 `null`** | ❌ 面板在、队列死 |

晚挂载宿主上 `GET /api/proposals` 曾恒返 `503 PANEL_UNAVAILABLE`，而面板其实就挂在旁边——
**「没人能批」这个理由不成立**：有人能批，只是账本没建。

**已修**：`index.js` 的 `proposalsOf()` 把「是否建账本」从「apply 时求值一次」改成「首次使用时求值」，
实例在闭包里 memo，之后每次复用同一份。

**可达性判据只用 `app.bridge.attached`，不用 `compat().features.panelRoutes`。** 这一点是刻意的：
探针答的是「**能不能**挂」（`webServer` 有 `getOrigin` 就为真），`attached` 答的是「**真的挂上了**」
（只在 `webServer.register` 真正调用之后才置真，见 `index.js` 的 `attachWeb`）。
用探针会把本要消除的「排了队却没人能放」请回来——一个能通过探针、却永远挂不上的宿主
会让 agent 以为有审批者。两种宿主形态都由 `attached` 正确覆盖：
apply 时已有 `webServer` 的，`attachWeb` 在 apply 内同步跑完；晚挂载的，`inject` 回调里置真。

三条性质由 `test/panel-attach.test.mjs` 钉住：永无面板 → 一次都不建（计数 `built === 0`）；
晚挂载后可 `GET /api/proposals` 得 200；多个使用点共享同一实例（`built === 1`）；
挂不上的 `webServer` 不算审批者。

---

### 6.4 F2 落地（0.14.0）：破坏性面板写的一次性 nonce

`docs/decisions/0011-panel-write-nonce.md` 把本节 §6.1 的“标记式 panel-nonce”与真实一次性 nonce 的边界落地：

- 11 条面板破坏性 POST 写路由（`repo/delete`、`repo/update`、`git/branch/delete`、`git/tag/delete`、`git/default-branch`、`pull/merge`、`issue/update` 仅 state=closed、`workflows/dispatch`、`publish/run`、`npm/dispatch`、`release/asset`）要求 `POST /github-console/api/write-nonce` 签发的一次性 nonce；
- 服务端只存 sha256 哈希（内存，5 分钟 TTL，单次消费，失败 5 次作废），绑定 method + route + 规范化 body 哈希（排除 nonce 字段）+ `connectionSnapshot(await gh.resolveAuth())` + 桥身份哈希；
- **顺序不变量保持**：`lib/panel.mjs` 的 `/api/*` 桥令牌校验（401 早退）在前，`lib/panel-routes.mjs` 的 nonce 校验在后，未认证请求不消耗 nonce 尝试次数；
- `approval: 'panel-nonce'` 仍是 `usingApproval('panel-nonce', …)` 写审计行的通道标记（`via=panel`），与真实 nonce 的 `panel.nonce-issued` / `panel.nonce-consumed` / `panel.nonce-reject` 审计行区分开；
- 拒绝（`NONCE_REQUIRED` / `NONCE_INVALID` / `NONCE_EXPIRED`）发生在 `gh.call()` 之前：零 GitHub 请求、零写审计行；低风险读/追加写不要求 nonce。提案批准/撤销的 §6.3 / §7 nonce 不变。

---

## 7 撤销语义（G-06）

> 本节只定**撤销**这一件事。「某个动作能不能撤销」的唯一判据是 `0003` §2 的撤销能力矩阵，
> 本节**引用**它、不重抄。「撤销动作本身是哪一档」同样取自 `0003` §2 的「撤销是否破坏性」列。

### 7.1 撤销是什么、不是什么

**是**：对一条**已经 `done`** 的提案，在**限定时间窗**内、由**人**在面板上发起的一次
**远端补偿写**。它自己是一笔 GitHub 写请求，因此**必须过 `call()` 的写闸门**
（`lib/gh.mjs:187-307`：`readOnly` 拒绝、`capabilityFor()`、`writeAudit()`）。

**不是**：

| 不是 | 理由 |
|---|---|
| 本地回滚 / 账本改写 | 账本是 append-only 事件流（§1.1），撤销**追加**事件，永不改写历史 |
| 状态机的新转移 | 见 §7.3：撤销是 `done` 记录上的**正交子状态**，`state` 字段不变 |
| 工具面能力 | `gh_approvals` 的 `action` 枚举锁死 3 个（`0002` §1 第 15 行），且 `test/fixtures/tools.snapshot.json` 逐字锁 schema（`scripts/check.mjs:54-64`）。**撤销只走面板路由**，Agent 不能撤销 |
| 「所有 A 级动作都有」 | 13 条 A 级里只有 2 条落在窗口内，见 §7.2 |

### 7.2 「仅限可撤销动作」如何判定

**判定规则**（生成式，不是手写清单）：一条 `done` 提案可撤销，当且仅当**同时**满足

1. 提案的 `(tool, action, op)` 在 `0003` §1 判定表里是 **A 级**（因此它真的进过提案队列）；
2. `0003` §2 的「能否撤销」列是 **「是」或「部分」**（不是「否」、不是「否（工具内）」、不是「工具外」）；
3. `0003` §2 的「撤销是否破坏性」列**不是 A 级**——撤销等于再跑一次 A 级动作的不算撤销。

**按此规则推导，当前落在撤销窗口内的提案只有 2 条**：

| `0003` §2 行 | 提案 | 撤销动作 | 完整性 |
|---|---|---|---|
| **#4** | `gh_issues#update:state=closed` | `gh_issues#update` 带 `state=open` | **部分**：`state_reason` 不恢复。`updateIssue` 的键白名单含 `state_reason`（`lib/gh.mjs:1321`），但 `PATCH state=open` 不会带回原值 |
| **#5** | `gh_batch:op=close` | `gh_batch` 带 `op=reopen` | **完整无损**。只重开 `results` 里 `ok: false` 的项 |

**`0003` §2 的 #7（`gh_files#write`）被规则第 1 条排除，必须显式写明**：
`0003` §1.2 的定稿把 `gh_files#write` 定为 **C（无条件）**、`gate: false`，
`lib/destructive.mjs:221-230` 的行也确实是 `level: 'C'`。
而提案只能由 A 级动作创建：`lib/panel-routes.mjs:485-495` 用 `intentFor(args.tool, call)` 判定，
非 A 级返回 `400 NOT_PROPOSABLE`；`lib/destructive.mjs:346-351` 的 `intentFor` 只对
`row.level === 'A'` 返回 intent。**因此 #7 永远不会成为一条提案，撤销窗口对它无意义。**
`0003` §2 的收尾句曾被写成「12 个 A 级动作里只有 3 个（#4、#5、#7）能在工具内撤销」，与该表的
行集不自洽（#7 不在 A 级里，12 也不是当时的真实条数），`README.md` 照抄了同一口径。
**该口径已修正**：A 级现为 **13 条**（F-03 新增 `gh_repos#delete`），能在工具内撤销的是 **2 条**；
`0003` §2 第 15 行已登记删仓是「零撤销路径」的 A 级动作。本节保留这段历史，是为了让
「为什么这里不照抄 §2 的计数」可追溯——**计数以 `asksForEntries()` 的运行时输出为准**。

**`0003` §2 的 #11 / #12 / #13 被规则第 3 条排除**：它们的「撤销」是「再发一次 `publish` /
`resume` / 写回 workflow 文件」，其中前两者本身是 A 级动作，必须**重新走闸门**（新提案、新 nonce、
新 30 分钟 TTL），不是撤销窗口能覆盖的。#13 的 workflow 文件部分可由 `gh_files#write` 写回，
但那是对**另一笔动作**的补偿，与 `npm_publish` 这条提案无关。

**代码投影**：`lib/proposals.mjs` 必须新增一张 2 行的 `UNDOABLE` 常量表
（`{ id: 'gh_issues#update:state=closed', undo: {...} }` / `{ id: 'gh_batch:op=close', undo: {...} }`），
注释写明「SSOT 是 `0003` §2，此处是它的代码投影，改动必须两边同时」。
**刻意的不对称**：判定表在代码里（`lib/destructive.mjs` 的 `TABLE`），撤销能力矩阵只在文档里——
因为 `0003` §2 有一半的行是「工具外」，代码无法表达「工具外」。
为防投影漂移，`scripts/acceptance.mjs` **新增一条断言**：`UNDOABLE` 的每一条都在
`JUDGEMENT_TABLE`（`lib/destructive.mjs:443`）里且 `level === 'A'`。
这与 `0003` §3.4 已有的「`asksFor` 的每个 `<tool>` 都在快照里」同类，是可机械校验的。

### 7.3 撤销与状态机：**不扩状态集、不扩转移表**

**裁定：撤销不是一次状态转移。** `state` 字段保持 `done`（远端原动作确实发生过，这是事实），
撤销进度记在记录上的**正交子对象** `undo` 里。

因此 **§2.1 仍是 8 个状态、§2.2 仍是 9 条合法转移，两处计数都不改**，
`lib/proposals.mjs:50-59` 的 `PROPOSAL_STATES` 与 `:65-75` 的 `LEGAL_TRANSITIONS` 也都不改。
这不是「只在正文提一句」，而是一条**显式不变式**：

> **撤销路径完全不经过 `assertTransition()`（`lib/proposals.mjs:363-384`）。**
> 它的合法性由一个**独立的 `assertUndo()`** 判定，且必须同样 fail-closed：
> 任何不确定一律拒绝，不发远端请求、不写账本。

**为什么不开第 9 个状态 `undone`**（三条，都可对齐代码）：

1. `assertTransition` 的第一道守卫是 `if (TERMINAL.has(from)) throw PROPOSAL_TERMINAL`
   （`lib/proposals.mjs:366-368`），`done` 在 `TERMINAL` 里（`:144`）。
   要让 `done → undone` 合法，必须在**这道守卫上开特例**；而紧挨着它的第二道守卫就是
   「Agent 不能自批」的执行点（`:369-374`）。**为了撤销在安全守卫上开口子，代价与收益不成比例。**
   同理 `undone` 若要能被 `evict()`（`:227-234`）淘汰又得进 `TERMINAL`，会与第 1 条自相矛盾，
   于是需要**两个**特例。
2. `state` 回答的是「远端动作的生命周期」，`undo.state` 回答的是「补偿动作进行到哪」。
   这是**两个不同的问题**，不是同一问题的两个答案——与 `0005` §1.3 拒绝「槽名与 `via` 字段
   两套来源标记并存」不冲突：那一条拒绝的是同一问题的两个可矛盾答案。
3. `gh_status.proposals.pending` 按 `state === 'pending'` 计数（`lib/tools.mjs:101`），
   `view()` 的惰性过期判定（`lib/proposals.mjs:303-325`）也只看 `state`。
   扩状态集会让这些既有读路径全部需要复核。

**`undo` 子对象的确切字段**：

| 字段 | 类型 | 说明 |
|---|---|---|
| `undo.state` | string | `''`（未发起）/ `authorized`（已授权，未发远端）/ `undone` / `failed` / `blocked` |
| `undo.nonceHash` | string | 撤销 nonce 的 `sha256` hex；授权后置 `''`（单次有效，同 §6.3） |
| `undo.nonceFailures` | integer | 撤销 nonce 连续失败计数，**独立于 `nonceFailures`** |
| `undo.authorizedAt` | string \| null | ISO |
| `undo.authorizedBy` | string | 恒为 `'panel'`（Agent 不能撤销，见 §7.1） |
| `undo.finishedAt` | string \| null | ISO |
| `undo.result` | any \| null | 撤销动作的远端结果，经 `plain()` |
| `undo.error` | string \| null | `errorMessage(error)` |

**新增事件名**（§1.2 的 `ev` 枚举扩 4 个，**都不改 `state`**）：
`undo-authorized` `undone` `undo-failed` `undo-blocked`，另加 `undo-nonce-failed`（同 §4.4 的
`nonce-failed` 惯例：不改状态，只记计数）。§1.2 的 `ev` 说明行需同步补这 5 个名字。

**`evict()` 必须开一个例外**：`lib/proposals.mjs:227-234` 按 `TERMINAL` 淘汰最老的终态提案。
**撤销窗口未关闭、或 `undo.state` 处于 `authorized` 的记录不得被淘汰**——淘汰掉等于撤销通道消失，
而用户刚点过它。`MAX_PROPOSALS`（200）的淘汰循环必须跳过这些记录；若因此无法降到上限，
**宁可超上限也不淘汰可撤销记录**（与 §1.4「未决提案不淘汰」同一纪律）。

### 7.4 撤销窗口：5 分钟，起点是 `done` 事件的 `finishedAt`

| 常量 | 值 | 登记位置 |
|---|---|---|
| `UNDO_WINDOW_MS` | `5 * 60 * 1000` | `lib/proposals.mjs:31-47` 的常量区，与 `PROPOSAL_TTL_MS` / `EXECUTE_WINDOW_MS` 并列 |

**计时起点 = 该提案 `done` 事件的 `finishedAt`**（`lib/proposals.mjs:512` 的
`settle('done', { state: 'done', finishedAt: ... })`）。

**不许用其他时间戳**，逐条给理由：

| 候选 | 为什么不行 |
|---|---|
| `createdAt` | 提案最多可等 `PROPOSAL_TTL_MS`（30 分钟）才被批，起点前移会让窗口在批准前就流逝 |
| `decidedAt` | 批准后还有 `EXECUTE_WINDOW_MS`（15 分钟）执行窗口，起点前移同理 |
| `startedAt` | 执行本身可能跑很久（`gh_batch` 逐项 + 1/s 节流，`lib/idempotency.mjs:56`），远端生效时刻晚于开始时刻 |

**`finishedAt` 可能没落盘——此时必须 fail-closed。** `settle()` 的 append 是 **best-effort**
（`lib/proposals.mjs:496-508`，失败只带 `ledgerWarning: 'result-not-persisted'`）。
折叠后若记录停在 `executing` 或缺 `finishedAt`，**撤销通道必须关闭**，
**不许**退化成「从 `startedAt` 算」或「从现在算」。理由：读不到权威的生效时刻，就无法证明
窗口是否还开着；而 §2.4 已经承认 `done` 事件可能丢——那时**内存与磁盘都停在 `executing`**，
提案根本没到 `done`，撤销天然不可用，方向一致。

**惰性判定 + 落盘纪律**（与 §4.1 同款）：

- `list` / 面板读时若 `state === 'done' && undoable && now >= finishedAt + UNDO_WINDOW_MS`，
  按「撤销窗口已关闭」展示，**不写盘**。
- 撤销路径发现已超时 → **先 append 一条 `undo-blocked` 事件**（`undo.state: 'blocked'`、
  `undo.error: 'UNDO_WINDOW_CLOSED'`），再抛 `UNDO_WINDOW_CLOSED`。
  理由同 §4.1：否则用户点了撤销只得到一个错误，审计里查不到「它当时已经过窗」。
- 窗口关闭**不自动撤销、不自动重发**。要补救就重新发起（新提案、新闸门）。

### 7.5 撤销与 nonce：必须签发**新** nonce

**批准用的 nonce 不能复用，两条独立的理由**：

1. **已被消费**：批准成功时 `delta` 写 `nonceHash: ''`（`lib/proposals.mjs:430-437`），
   且 `commit()` 在 `next.state !== 'pending'` 时把明文从内存删掉（`:222`）。
   一条 `done` 提案的批准 nonce 在磁盘和内存里**都已经不存在**。
2. **绑定的对象不同**：批准 nonce 把「一次点击」绑到「一条 `pending` 提案」；
   撤销 nonce 必须把「一次点击」绑到「**一条 `done` 提案 + 一个具体的撤销动作**」。
   复用同一个 nonce 无法表达后者。

**确切方案**：

- **签发**：撤销授权时 `nonce = crypto.randomBytes(16).toString('hex')`（与 §6.3 第 1 步同款），
  `undo.nonceHash = sha256(nonce)`；**账本与内存都只存 hash**。
  明文只走 `POST /api/proposals/<id>/undo` 的响应体与 `GET /api/proposals` 的 `undo.nonce` 字段
  （都在 `/api/*` 的**凭据校验**之后，`lib/panel.mjs:313-319`；bearer header 或 HttpOnly cookie
  任一成立，见 §6.1 第 1 条）。
- **内存里必须用独立的 map**：`plaintextNonces`（`lib/proposals.mjs:163`）在
  `commit()` 里按 `state !== 'pending'` 清空，撤销 nonce 放进去会被立刻删掉。
  **新增 `undoNonces` map，只在 `undo.state` 离开 `authorized` 时清除。**
- **校验**：`safeEqual(sha256(presented), record.undo.nonceHash)`，常数时间（同 §4.4）。
- **失败计数独立**：`undo.nonceFailures += 1`，**不写 `nonceFailures`**。
- **≥5 次失败的处置与 §4.4 刻意不同**：§4.4 是转 `voided`（`lib/proposals.mjs:414-417`），
  但 `done` 已是终态，**不能再转 `voided`**。
  **裁定：`undo.state = 'blocked'`、`undo.error = 'UNDO_NONCE_VOIDED'`，提案 `state` 保持 `done`，
  撤销通道对本提案永久关闭。** 这是本节与 §4.4 唯一的处置差异，必须在实现注释里写明原因。
- **`gh_approvals` · `list` 的返回体必须剥掉 `undo.nonceHash` 与 `undo.nonce`**
  （与 §3 第 1 条同一理由：Agent 拿到 nonce 就能自己撤销别人批过的动作——
  这是「Agent 不能自批」的镜像风险）。

**面板路由**：`lib/panel-routes.mjs:495` 的正则是
`/^\/github-console\/api\/proposals\/([0-9a-f]+)\/(approve|reject)$/`。
撤销路由要扩成 `(approve|reject|undo)`，且 `undo` 分支**必须**先过 `assertUndo()`。

### 7.6 崩溃安全：写入顺序与失败模式

**三段式，顺序与 §2.4 一致：先 append 账本，成功后才改内存、才发远端请求。**

| 段 | 事件 | append 失败时 | 理由 |
|---|---|---|---|
| ① 授权 | `undo-authorized` | 抛 `LEDGER_WRITE_FAILED`，**不发任何 GitHub 请求**、内存不动 | 与 §4.5 同：账本是执行许可，许可没落盘就等于没有许可 |
| ② 远端撤销 | — | 远端已发生，无法回滚 | — |
| ③ 结果 | `undone` / `undo-failed` | **best-effort**：返回远端结果 + `ledgerWarning: 'undo-result-not-persisted'` | 与 §2.4 的唯一例外同款：远端动作已经发生，此时因账本写不进而报「撤销失败」是撒谎 |

**逐条失败模式**：

| 情形 | 错误码 / 状态 | 行为 |
|---|---|---|
| `state !== 'done'` | `UNDO_NOT_DONE` | 抛错，账本不动。执行前的撤销是 `gh_approvals` · `reject`（`0003` §2 第 14 行） |
| 提案不在 `UNDOABLE` 里 | `UNDO_NOT_SUPPORTED` | 抛错，账本不动。**面板不渲染撤销按钮**（§7.7），所以这条只在路由被直接调用时出现 |
| `finishedAt` 缺失 / 不可解析 | `UNDO_WINDOW_UNKNOWN` | 抛错，账本不动。**fail-closed**（§7.4） |
| 窗口已过 | `UNDO_WINDOW_CLOSED` | 先 append `undo-blocked` 再抛（§7.4） |
| `undo.state` 已是 `undone` / `failed` / `blocked` | `UNDO_TERMINAL` | 抛错，账本不动。**不许二次撤销** |
| `undo.state === 'authorized'` 且已过 `AUTHORIZE_WINDOW_MS` | `UNDO_EXPIRED` | 先 append `undo-blocked` 再抛。授权后不立刻执行就作废，避免「授权了一个明天才跑的撤销」——与 `EXECUTE_WINDOW_MS` 同一纪律，`AUTHORIZE_WINDOW_MS = 60 * 1000` |
| nonce 不匹配 | `NONCE_MISMATCH`（401） | `undo.nonceFailures += 1` + append `undo-nonce-failed`；≥5 → `blocked`（§7.5） |
| 连接快照与当前不符 | `CONNECTION_CHANGED` | append `undo-blocked`（`undo.error: 'CONNECTION_CHANGED'`）+ 抛错。理由同 §4.2：撤销是对同一连接下已生效动作的补偿，换连接后撤销等于用另一把钥匙开旧锁 |
| 远端撤销抛错 | `undo.state = 'failed'` | **不抛**，返回 `{ id, state: 'done', undo: { state: 'failed', error } }`。理由同 §3 第 2 条：抛异常会让调用方以为「什么都没发生」而重试，重试会造出第二次撤销 |
| `readOnly: true` | `READ_ONLY` | `call()` 拒绝（`lib/gh.mjs:195-198`）并写审计行。面板必须把这一条呈现为「只读模式已开启，无法撤销」，**不许**当成通用错误 |
| 账本撕裂行 | — | 读路径容忍（§4.5）。丢掉 `undo-authorized` → 撤销等于「没授权过」，fail-closed，正确 |

**一条必须写死的危险情形**：若被丢掉的撕裂行是 `undone` 事件，折叠后记录停在
`undo.state === 'authorized'`，而**远端其实已经撤销**。此时**绝不许自动重发撤销请求**
（重发会二次撤销）。读路径遇到 `undo.state === 'authorized'` 且无后续事件时，
必须展示为**「撤销结果未知，需人工确认」**，并**禁止**任何自动重试。
**这是本节最重要的一条崩溃安全条款。**

**撤销动作的幂等**：`dedupeKey('undo', [proposalId, undoActionId])`（`lib/idempotency.mjs:86-91`），
`canonical` 键序稳定（§4.3）。命中 `authorized` → 复用；命中 `undone` / `failed` → **不重发**，
返回既有结果并标记 `deduped: true`。

### 7.7 不可撤销动作的 UI 纪律

**规则：不可撤销的提案卡上不渲染撤销按钮，改为一行静态文本。**

| 提案 | 面板呈现 |
|---|---|
| 在 `UNDOABLE` 里且窗口未关且 `undo.state === ''` | 渲染可点的「撤销」按钮 + 倒计时 |
| 在 `UNDOABLE` 里但窗口已关 | **不渲染按钮**；静态文本「撤销窗口已关闭（远端动作发生在 HH:MM）」 |
| 不在 `UNDOABLE` 里 | **不渲染按钮**；静态文本「**远端不可逆**」+ `0003` §2 该行「怎么撤销」列的说明 |
| `undo.state === 'failed'` | **不渲染按钮**；静态文本「撤销失败：<error>」+ 指向重新发起 |
| `undo.state === 'authorized'` 且无后续事件 | **不渲染按钮**；静态文本「撤销结果未知，需人工确认」（§7.6） |

**明确禁止**（G-06 原文：不用灰掉的撤销按钮制造虚假安全感）：

- `disabled` / `aria-disabled` 的撤销按钮；
- 灰掉的按钮 + 「撤销不可用」tooltip；
- 任何暗示「本来能撤销、只是现在不行」的文案。

**理由**：`lib/destructive.mjs:63` 的 `displayReason` 已经写「合并 PR …——远端不可撤销」、
`:146` 写「撤销需要手工删除（本插件没有删除工具）」——**intent 文案里已经在说这件事**。
UI 若渲染一个灰按钮，就与审批卡上刚读过的那句话互相矛盾，并训练用户
「这里本来有个撤销」。**不可撤销是永久事实，不是临时状态**，必须用静态文本表达。

**`view()`（`lib/proposals.mjs:303-325`）必须新增 3 个字段**供面板判定，不许面板自己算：

| 字段 | 类型 | 说明 |
|---|---|---|
| `undoable` | boolean | §7.2 规则的推导结果（`UNDOABLE` 查表） |
| `undoBy` | string \| null | 窗口截止 ISO = `finishedAt + UNDO_WINDOW_MS`；`finishedAt` 缺失时为 `null` |
| `undo` | object \| null | §7.3 的子对象（**不含 `undo.nonceHash`**） |

### 7.8 落地前的两个阻塞项

| 阻塞 | 现状 | 必须先定 |
|---|---|---|
| **行数预算** | **已解除，但估算失准 2.5 倍**：`68a1278` 把 `LINE_LIMITS['lib/proposals.mjs']` 从 545 抬到 610，`lib/proposals.mjs` 当时实测 533 行，本节**估「约 65 行」**、余量 77 行「装得下」。**实际落地 +162 行（533 → 695）**，超出 610，`ee3535d` 再抬到 **700**（`scripts/check.mjs:246`）才通过。功能面无一条可砍——两阶段 nonce、8 种失败模式、三段式崩溃安全、unknown 守卫、evict 例外、`view()` 三字段、面板明文 nonce、`UNDOABLE` 投影都是本节写死的。**教训：契约里的行数估算在实现前不可信，一律以实测为准**；下次按契约估行数做计划前，先按实测上界预留 | **已由 `ee3535d` 抬到 700 解决**（不拆模块）。抬上限时按 `scripts/check.mjs:167-171` 的先例（0.10.1 为 D-14 把 `lib/gh.mjs` 1640 → 1680）注明「这是已登记的例外，不是习惯」。**不拆模块**：`proposals.mjs` 已是单一职责（账本 + 状态机 + nonce），`check.mjs:153-165` 的拆分纪律针对的是「一个文件里长出第二个职责」，这里不是 |
| **验收断言** | `scripts/acceptance.mjs` 现有 A01…A13（`README.md:236`） | 新增：`UNDOABLE` 每条都在 `JUDGEMENT_TABLE` 且 `level === 'A'`（§7.2）；`undo.state === 'authorized'` 且无后续事件时 `view().undo` 不带任何可重试信号（§7.6）；不可撤销提案的 `view().undoable === false`（§7.7）。**已落地**：A01–A15 全绿（新增的 A15 即这 3 条断言） |

---

## 8 未核实项

| 结论 | 状态 | 核实方法 |
|---|---|---|
| `appendAudit` 展开式加 `proposal` 键不破坏既有读路径 | **已核对**：`lib/gh.mjs:178-184` 是 `appendAudit({ action, ok, ...(merged?{detail}:{}), account, ...(approval?{approval}:{}) })`；`readAudit`（:56-82）按 `ok`/`action`/`since`/`proposal` 过滤（`:70-75`），未知键被忽略 | — |
| `safeEqual` 的签名与常数时间保证 | **未核对**：`lib/secure.mjs` 只有 43 行，`lib/panel.mjs:314` 的调用是 `safeEqual(bearerToken(request), expected) || safeEqual(bridgeCookie(request), expected)`；本方案要传两个 hex 字符串 | 读 `lib/secure.mjs` 确认是否要求等长输入；若要求，需先比较长度再抛 `NONCE_MISMATCH`（长度本身不是秘密） |
| 宿主 ApprovalService 的 `request()` 能否在提案批准时被动调用 | **未核实（宿主侧）**：`lib/approval.mjs:10-12` 明确说本模块**从不**自己调 `ctx.approval.request()`（会问两次，且 seam 需要一个 open turn，而工具调用可能被后台化）。提案队列因此**不**回调宿主审批服务 | 读已安装宿主的 `dsh-tools`；若可回调，提案应能复用宿主审批卡而不是自己发明一套 |
| `crypto.randomBytes` / `sha256` 在宿主运行时的可用性 | **已核对**：`lib/gh.mjs:10` `import crypto from 'node:crypto'`，:313 用 `randomBytes(16).toString('hex')`；`lib/idempotency.mjs:25`、:89 用 `createHash('sha256')` | — |
| 面板侧 `POST /api/proposals` 的路由注册方式 | **未核对**：`lib/panel.mjs:197` 的 `dispatchApi` 把非 `/api/ui` 的请求整体转给 `routes.dispatch`（`lib/panel-routes.mjs:78`），`lib/panel.mjs:235` 的 `PUBLIC_ROUTES` 只放行 `market/index.json`；新增路由属编码线 | 实现时确认 `dispatch` 的分派是 `pathname` 精确匹配还是前缀匹配 |
| 跨进程并发提案的互斥 | **不承诺**（§4.3），与 `lib/idempotency.mjs:11-12` 的既有诚实边界一致 | — |

本表的结论**不依赖** 4 页未核对的官方文档：账本读写、`appendAudit`、`safeEqual` 的调用点、
`/api/*` 的鉴权都在仓库内可查。

---

## 9 已知缺口

> 本节登记**已确认存在、尚未修复**的契约违反。**登记不等于承认该性质成立**——
> 恰恰相反，写在这里是为了让中途接手的人不会误以为它成立。

### 9.1 `readOnly` 的「单向收紧」不变式被绕过（**修复中，commit 待补**）

**不变式**（V-07 的意图）：`readOnly` 只能由配置单向下压，面板**不得**把配置设的围栏关掉。
`readOnlySource` 有三个取值——`config`（配置设的）/ `panel`（面板开的）/ `''`（未开）。
**以下行号一律钉在修复前的 `b773b8e^`**（`lib/panel.mjs` 947 行）：
守卫在 `lib/panel.mjs:300`：`if (args.enabled === false && cfg.readOnlySource === 'config')`
→ 409 `READ_ONLY_CONFIGURED`。

**缺口**：`lib/panel.mjs:307`（`b773b8e^`）是
`cfg.readOnlySource = args.enabled ? 'panel' : ''`——**无条件覆写**，
它把 `readOnlySource` 当成「最后一次点击的记录」，而守卫把它当成「谁设的围栏」。
两者语义不一致，于是：

**复现步骤**（无需真实账号，配置 `readOnly: true` 即可）：

1. 配置里设 `readOnly: true`（`lib/context.mjs` 归一后 `cfg.readOnly = true`、
   `cfg.readOnlySource = 'config'`）。
2. 面板 `POST /github-console/api/readonly`，body `{ "enabled": true }`
   ——**这是一次无实际效果的操作**（本来就已是只读），但 `lib/panel.mjs:307`（`b773b8e^`）
   把 `readOnlySource` 从 `'config'` **覆写成 `'panel'`**。
3. 面板再发 `{ "enabled": false }`：此时 `lib/panel.mjs:300`（`b773b8e^`）的守卫**不再命中**
   （`readOnlySource` 已是 `'panel'`），请求被放行，`cfg.readOnly = false`。
4. **结果：配置设的只读围栏被面板关掉了**，不变式被违反。

**影响面**：配置侧 `readOnly: true` 的部署（把本插件当只读看板用）失去保护；
第 2 步的「无效果点击」是**纯装饰性**的，用户甚至不需要有恶意。

**测试覆盖：零。** `grep -rn "READ_ONLY_CONFIGURED\|readOnlySource" test/` 在
`1083620` 上**无任何命中**——这条性质从未被断言过，所以它坏了也没人发现。
`client.js:1230` 反而**依赖** `readOnlySource === 'config'` 来画锁图标
（`gateLocked`），即前端会**显示**一把锁，而围栏实际已可被关掉。

**状态**：**已修复 —— `b773b8e`**（`fix(panel): a configured readOnly fence can no longer be turned off in two requests`）。
修复方式：`lib/panel.mjs:304-307` 改为**先判 `readOnlySource === 'config'` 就早退**——
配置设的围栏直接应答（`enabled:false` → 409；否则原样回 200），**完全不碰 `readOnlySource`**，
因此第 2 步那个无效果的 `{enabled:true}` 不再把 `config` 改写成 `panel`，绕过路径闭合。
配套 `test/readonly.test.mjs`（130 行）断言 `READ_ONLY_CONFIGURED` 与 `readOnlySource` 保持 `'config'`。
**门禁已绿**（174 tests · 22/22 gates · A01–A15 PASS）。

**本节保留不删**，作为「契约性质曾被违反、且当时零测试覆盖」的记录——
`client.js:1230` 依赖 `readOnlySource === 'config'` 画锁图标这件事说明：
**前端会显示一把锁，而围栏当时实际已可被关掉**。这类「显示与实际不一致」只能靠契约登记发现。
