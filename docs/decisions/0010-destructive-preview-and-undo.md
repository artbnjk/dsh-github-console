# 0010 · 破坏性动作预览、确认名与撤销边界（F1）

> 状态：已采纳（0.14.0）
> 记录原因：0003 §2 显示 23 个 A 级动作里只有 2 个能在工具内撤销；而工具执行前只有 `confirm: true` 与宿主审批卡，没有只读预览，也没有让调用方输入仓库/资源名确认。F1 在不放宽任何既有安全不变量的前提下补上只读预览与确认名，并如实标注每个动作的撤销能力。
> 依据：`docs/decisions/0003-destructive-matrix.md`、`0004-proposal-ledger.md`、`lib/destructive.mjs`、`lib/approval.mjs`、`lib/tools-register.mjs`、`lib/panel-routes.mjs`、`lib/refs.mjs`。
> 适用纪律：`~/.dsh/AGENTS.md`、`~/.dsh/rules/project-plugins.md`、维护手册 §15。

## 1 契约字段（唯一事实来源：`lib/destructive.mjs` 的行数据）

判定表每一行在原有 `tool / action / cond / level / gate / legacy / confirm / intent` 之外，新增四个能力字段，并由 0003 §2.1 逐行登记：

| 字段 | 类型 | 含义 |
|---|---|---|
| `preview` | string | 该动作的只读预览说明（来自行的 display 文案，不含网络结果）；未命中的调用预览时返回“未登记破坏性动作”。 |
| `confirmPhrase` | string | `confirmName` 必须逐字等于的模板，取值来自 `values()`：仓库类动作为 `{where}`（`owner/name`），`gh_gists#delete` 为 `{gist}`（gist id），`gh_batch` 为 `{confirmTargets}`（去重后的 `owner/name` 列表，逗号分隔）。 |
| `undo` | `'full' \| 'partial' \| 'manual' \| 'none'` | 该动作在 GitHub API / 本插件内可撤销的真实边界；`manual` 表示只能按提示手工补偿，`none` 表示不可撤销。 |
| `undoHint` | string | 撤销/备份建议；`none` 行必须写出为什么撤不回、删前该备份什么。 |

**不变式**：

1. **`ask` 行 ⊆ `confirm` 行**：所有 A 级行都要求 `confirm: true`；`lib/tools-register.mjs` 的统一入口在调用体执行前再次强制，不能只靠某个工具体自觉。
2. **所有 A 级行（`asksFor` 23 条）必须要求 `confirmName`**：缺失/不匹配在发任何 GitHub 请求、写任何审计之前拒绝，错误码 `CONFIRM_NAME_REQUIRED` / `CONFIRM_NAME_MISMATCH`。
3. **表仍是唯一事实来源**：`previewForCall()`、`confirmNameFor()`、`asksForEntries()`、`intentFor()` 同源；测试断言 23 条 A 行都有非空 `preview / confirmPhrase / undo / undoHint`，且 `UNDOABLE` 仍是判定表 A 行的子集。

## 2 工具层只读预览（F1-2）

### 2.1 参数

write-capable 工具 schema 增加（快照同步更新）：

- `preview: boolean` — 只读预览开关；
- `dryRun: boolean` — 与 `preview` 同义的别名（**例外**：`plugin_release#npm_publish` 早已有 `dryRun`，语义是让 GitHub Actions 跑 `npm publish --dry-run`，该动作的只读预览只用 `preview: true`）；
- `confirmName: string` — 危险动作确认名；A 级执行必填。

### 2.2 语义

`preview: true`（或可用别名 `dryRun: true`）时，返回：

```json
{
  "dryRun": true,
  "preview": true,
  "tool": "gh_repos",
  "action": "delete",
  "destructive": true,
  "level": "A",
  "target": "owner/name",
  "impact": "删除仓库 owner/name——不可恢复，本插件也没有能重建它的工具",
  "undo": { "capability": "none", "hint": "..." },
  "confirm": { "required": true, "nameRequired": true, "confirmName": "owner/name" },
  "wouldSend": false,
  "audited": false,
  "approvalAsked": false,
  "notes": "preview 只读：没有向 GitHub 发请求，没有触发审批，没有写审计"
}
```

- 不调用工具 `execute`、不调用 `gh.call()`、不触发审批卡、不写审计。
- 未命中判定表的调用返回 `destructive: false`、`wouldSend: false`、`approvalAsked: false` 的同类对象，同样不发请求。
- 审批门 `lib/approval.mjs` 对预览参数一律返回 `allow`（不产生 `ask`）。
- 真实的 `execute` 仍走原有路径：`prepare` → 审批 → 工具体 → `gh.call()` 单一写闸门 → 审计。

## 3 确认名（F1-2）

- 计算：`confirmNameFor(name, args)` 取判定表行，用 `values(args)` 渲染该行 `confirmPhrase`。
  - 仓库类动作：`owner/name`（省略 owner/name 时由 workspace 默认值先补全，再计算）。
  - `gh_gists#delete`：`gistId`。
  - `gh_batch` 的 A 级 op：目标里去重后的 `owner/name` 列表（逗号连接）。
- 校验：
  - 工具入口：A 级动作 `confirm !== true` → 现有 `confirm: true` 错误；`confirmName` 缺失/与期望不逐字相等 → 抛出带 `code` 的错误（`CONFIRM_NAME_REQUIRED` / `CONFIRM_NAME_MISMATCH`），不进入工具体、不发请求、不写审计。
  - 审批门：A 级调用在 `confirmName` 未匹配时期望不被批准（返回 `allow`，由工具入口拒绝），审批卡文案追加 `确认名：<phrase>`。
  - 提案批准：`gh_approvals#approve` 回放已批准提案时由台账批准人承担确认，入口自动补上期望的 `confirmName`（不要求 Agent 重新输入）。
  - 面板路由：破坏性面板写路由（repo delete/update、branch/tag delete、default-branch、pull merge、issue close、workflow dispatch、publish run、npm dispatch、release asset）同样校验 `confirm: true` + `confirmName`（期望值与表一致）；不匹配返回 400 且不发请求。C 级面板写也采用同一确认名门槛（F1-3 面板 UX 要求“先预览再输入名称”）。

## 4 面板预览与确认（F1-3）

- 新增同源路由 `POST /github-console/api/preview`：位于 `/api/*` 桥令牌校验之后，调用 `previewForCall()`，不调用 `gh.call()`、不写审计。请求体 `{ tool, action?, op?, args? }`（也接受直接展开的字段）。
- 面板破坏性按钮改为两步：先 `POST /api/preview` 展示影响面、是否可撤销与备份建议；用户输入确认名（仓库 `owner/name` 或资源名）后才带着 `confirm: true` 与 `confirmName` 提交原写路由。
- **桥令牌安全模型不变**：宿主 route auth（仅市场索引匿名）、桥 cookie/bearer 恒定时间校验、`usingApproval('panel-nonce', …)` 通道标记的顺序与实现均不改动；本批不引入真正的一次性面板写 nonce（F2 才做）。

## 5 撤销边界（F1-4）

### 5.1 已有工具内撤销（提案队列，0004 §7）

仍只有 2 条 A 级动作落在面板撤销窗口内：

- `gh_issues#update:state=closed` — **部分**：可重开为 `state=open`，`state_reason` 不恢复。
- `gh_batch:op=close` — **完整**：只重开结果里 `ok: true` 的目标。

### 5.2 本批补的可逆记录（C 级 refs）

- `gh_repos#branch-delete` / `tag-delete`：删除前读取 ref 指向的 sha，结果返回 `sha` 与 `undo` 记录（`{ action: 'branch-create'|'tag-create', from/ref: sha, ... }`）。
- `branch-create` / `tag-create`：`from` / `ref` 除分支名外，接受 40 位十六进制 sha，用于按记录的 sha 重建 ref（仍走 `gh.call()`、`readOnly`、能力位与审计）。
- 这不是“自动撤销按钮”，而是**已记录 sha 的可执行重建路径**；结果中的 `undo` 字段就是记录载体。

### 5.3 明确不可撤销（UI/README/工具描述均须如实标注）

`gh_pulls#merge`、`gh_actions#rerun`、`gh_actions#dispatch`、`gh_batch:op=rerun`、`gh_repos#delete`、`gh_repos#secret-delete`、`gh_repos#secret-set:overwrite=true`、`gh_issues#label-delete`、`gh_issues#milestone-delete`、`gh_pulls#update-branch`、`gh_pulls#revert`、`gh_releases#create`、`gh_releases#asset`、`plugin_release#asset`、`plugin_release#npm_publish`（npm 侧）、`gh_discussions#close`、`gh_discussions#delete`、`gh_gists#delete`。

部分可恢复/手工路径：`plugin_publish#publish|resume`（文件可重发修正，Release/topic 需手工清理）、`gh_projects#remove`（可用返回的 `fieldValues` 手工重新 add + set-field）。

## 6 不变量与验证

- 工具数仍 21；`asksFor` 仍 23 条；`tools snapshot 21/21 identical`（schema 有意新增 preview/dryRun/confirmName 后重写快照并回读）。
- 预览零 GitHub 请求、零审计、零审批；确认名缺失/错误零请求（假传输层断言）。
- `readOnly`、能力位、`gh.call()` 单写闸门、审计路径/轮转、凭据键、零第三方依赖、无 `child_process` 均不变。
- 未验证项：不拿真实仓库执行删除/合并/覆盖密钥测试；A07/A12 人工项、真实写/OAuth/审批卡维持既有未验证状态；Linux CI 对新版本需推送后由维护者核对。
