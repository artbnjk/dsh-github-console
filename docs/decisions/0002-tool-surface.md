# 0002 · 工具面 41 → 18 的映射契约

> **F1（0.14.0）增量见 §9**：write-capable 工具 schema 新增 `preview`、`dryRun`（别名，`plugin_release#npm_publish` 除外）与 `confirmName`；工具数仍 21，动作枚举不变。契约细节以 `docs/decisions/0010-destructive-preview-and-undo.md` 为准。

> 状态：待编码（契约线产出；编码线以本文件为准，不得自行发明 `action` / `kind` 取值）
> 记录原因：41 个工具合并成 18 个，一旦三条线各自命名 `action`，`test/fixtures/tools.snapshot.json`
> 会以「逐字比对」的方式把分歧变成红叉，而那时已经在写实现了。
> 依据：`lib/tools.mjs`（41 个 `register({...})`）、`ref/tools.snapshot.18.json`（参考快照，已按本文修订）、
> `scripts/gates.mjs`、`scripts/check.mjs`、`scripts/tools-snapshot.mjs`。

本文只定契约，不改代码。所有行号指向 v0.10.2 基线（commit `f58f236`）。

---

## 0 三条硬约束（先于任何映射）

### 0.1 注册形态不变，仍是原始 JSON Schema 工具

`lib/tools.mjs:56-71` 的 `register()` 收集定义、把 `execute` 包进 `approval.run(...)`，并按 `prepare` 先解析调用点缺省（F-02a，见 `:50-55`）；未包装的 body 另存进 `raw`（`:49`、`:69`）供 `gh_approvals#approve` 重放。
`lib/tools.mjs:18-26` 的 import 里**没有** `defineTool`，`package.json` 也没有任何 `dependencies` /
`peerDependencies`（`package.json:35-66` 只有 `files` / `dsh` / `engines`）。

因此 18 个新工具继续用 `register({ name, description, parameters, output, execute })`，
**不引入 `defineTool`**。代价由 `references/tool-dsl.md` §2.1 第 1 条写明：直接注册原始 JSON Schema
的工具**自行负责输入校验**，`defineTool` 那层校验对它们不生效。18 个工具的 `action` 枚举校验、
跨字段规则（如「`action=merge` 必须带 `confirm`」）必须写在 `execute` 里。

### 0.2 工具名必须同时通过两条正则

| 检查 | 正则 | 位置 | 后果 |
|---|---|---|---|
| 门禁计数 | `/name: '((?:gh\|plugin)_[a-z_]+)'/g` | `scripts/gates.mjs:73` | 名字里出现数字或连字符 → 不计入 `tools` 集合 → `tools.size === 18` 断言失败 |
| README/locale 计数 | `/^\s{4}name: '((?:gh\|plugin)_[a-z_]+)'/gm` | `scripts/check.mjs:41` | `name:` 必须**恰好 4 空格缩进**（现在 `register({` 内就是 4 空格，`lib/tools.mjs:99`）；缩进改成 2 或 6 空格 → `unique.length` 变 0 → `check.mjs:43` 报 `no tool registrations found` |

两条正则的字符集都是 `[a-z_]`，**不允许数字、连字符、大写**。18 个新名字全部满足
（F-12 追加的 `gh_discussions` / `gh_gists` 见 §8.1，同样满足这两条正则）：

```
gh_status  gh_auth  gh_audit  gh_repos  gh_files  gh_issues  gh_pulls  gh_actions
gh_notifications  gh_code_search  gh_releases  gh_commits  gh_batch  gh_ui  gh_approvals
plugin_publish  plugin_release  plugin_market
```

### 0.3 `gates.mjs` 的集合会扫到测试文件，旧名字必须一起清掉

`scripts/gates.mjs:32-46` 的 `walk(root)` 只跳过 `node_modules` 与点开头目录，**包含 `test/` 与 `scripts/`**，
`scripts/gates.mjs:73` 的正则无锚点。实测当前命中分布：

```
41 处  lib/tools.mjs
 3 处  scripts/acceptance.mjs   （:708 gh_pull_merge、:712 gh_issue_update、:716 gh_pull_merge）
12 处  test/approval.test.mjs   （:102 :110 :111 :113 :114 :115 :117 :118 :121 :125 :145 :184 :204）
```

现在这些名字与 `lib/tools.mjs` 重名，`Set` 去重后仍是 41。**改名后它们会变成「只存在于测试里的工具名」**，
`tools.size` 会是 18 + 残留旧名数，`gates.mjs:75` 断言失败。所以 `test/approval.test.mjs` 与
`scripts/acceptance.mjs:708-716` 的旧工具名必须与 `lib/tools.mjs` 同一批改掉（`0003` 会给出新断言写法）。

---

## 1 十八个新工具与 `action` 枚举

> **本节是 41 → 18 的历史映射，保持不变。** 工具面的现状是 **21 个**：
> 第 19/20 个（`gh_discussions` / `gh_gists`）的枚举与参数在 **§8.1**，判定档在 `0003` §1.13；
> 第 21 个（`gh_projects`）的枚举与参数在 **§8.10**，判定档在 `0003` §1.14。
> 三处合起来才是工具面 SSOT；§2 的 41→18 全量映射不因 §8 改写。

`action` 枚举是**契约**：写在 `parameters.properties.action.enum`，`execute` 首行按它分派，
未知值抛错（沿用 `lib/tools.mjs:209` 的 `未知 action：${args.action}` 形态；`gh_audit` 在 `:247`、`gh_approvals` 在 `:327`）。

| # | 新工具 | `action` 枚举（完整） | 无 `action` 时 |
|---|---|---|---|
| 1 | `gh_status` | — | 无参数（`parameters.properties` 为空对象） |
| 2 | `gh_auth` | `start` `installations` `select` `use` `pat-set` `pat-clear` `oauth-start` `oauth-clear` `device-start` `device-poll` `capabilities`（11 个） | — |
| 3 | `gh_audit` | `list` `export` | — |
| 4 | `gh_repos` | `list` `tree` `compare` `branches` `tags` `protection` `branch-create` `branch-delete` `tag-create` `tag-delete` `default-branch` `update` `create` `delete` `secrets` `secret-set` `secret-delete` `variables` `variable-set` `variable-delete` | 新参数 `secret`（密钥名）、`secretValue`（`secret-set` 的值，**封装后才发送、从不返回、不进审计、不回显**，答案只报字节数）、`overwrite`（`secret-set` 覆盖已存在名字时必须显式为 `true`，因为旧值谁都读不回来，进审批卡）、`variable`（变量名）、`value`（`variable-set` 的明文值）。`variables` 返回明文值，需保密的值必须用 secret；`secretValue` 与 `value` 分成两个名字，误传即报错 |
| 5 | `gh_files` | `read` `write` `delete` `commit` | `required` 只有 `['action']`：`commit` 没有单一 `path`，`read`/`write`/`delete` 各自在工具体里检查；新参数 `files[].{path,text}`、`deletes[].{path,sha}`、`renames[].{from,to,sha}` |
| 6 | `gh_issues` | `list` `board` `detail` `create` `comment` `update` `label-create` `label-update` `label-delete` `milestones` `milestone-create` `milestone-update` `milestone-delete` | `detail` = `GET /issues/{n}` + timeline（评论即 timeline 的 `commented` 事件）；`milestones` 带进度；新参数 `label` `color` `description` `rename` `dueOn` |
| 7 | `gh_pulls` | `list` `detail` `create` `comment` `review` `thread-reply` `thread-resolve` `merge` `gate` `update-branch` `draft` `revert` | `detail` 含 `reviewThreads[]`（`PRRT_` 线程 id + REST 整数评论 id）；`gate` 把 checks 三态 / `mergeable` / draft 合成一个判定；新参数 `threadId` `commentId` `inReplyTo` `resolve` `draft` `expectedHeadSha` `message`；`thread-resolve` 与 `draft` 走 GraphQL |
| 8 | `gh_actions` | `runs` `workflows` `log` `rerun` `dispatch` | — |
| 9 | `gh_notifications` | `list` `mark_read` | — |
| 10 | `gh_code_search` | — | 无 `action`（`q` 必填） |
| 11 | `gh_releases` | `list` `create` `asset` | — |
| 12 | `gh_commits` | `list` `diff` | — |
| 13 | `gh_batch` | — | 无 `action`；用 `op` 枚举 `label` `close` `reopen` `comment` `rerun`（沿用 `lib/gh.mjs:1012` 的 `BATCH_OPS`） |
| 14 | `gh_ui` | — | 无 `action`；用 `view` + `sub` |
| 15 | `gh_approvals` | `list` `approve` `reject` | — |
| 16 | `plugin_publish` | `discover` `preflight` `publish` `status` `resume` | — |
| 17 | `plugin_release` | `asset` `npm_status` `npm_publish` | — |
| 18 | `plugin_market` | `index` `attach` `probe` `readiness` | — |

`gh_batch` 与 `gh_ui` 刻意**不加** `action`：前者的分派维度已经是 `op`（`lib/gh.mjs:1076-1077`
按 `op` 校验并分派），后者的分派维度是 `view` / `sub`。给它们再套一层 `action` 会出现两个正交枚举，
`destructiveIntent()` 无法用单一字符串定位（见 `0003` §4）。

---

## 2 41 → 18 全量映射（41 个旧工具，一个不漏）

关系列：**多对一** = 旧工具并入新工具的某个 `action`；**一对一** = 名字与语义都保留；
**净新增** = 新工具的该 `action` 没有任何旧工具对应。

| # | 旧工具（`lib/tools.mjs` 行号） | 新工具 · `action` | 关系 | 备注 |
|---|---|---|---|---|
| 1 | `gh_status`（:51-62） | `gh_status` | 一对一 | 返回体新增 `proposals` 计数（`0004` §6） |
| 2 | `gh_auth`（:64-147 @ v0.10.2） | `gh_auth` | 一对一 | `action` 仍是 11 个（`lib/tools.mjs:137`），`mode` 从 4 扩到 6（见 §4） |
| 3 | `gh_audit`（:149-168） | `gh_audit` · `list` | 一对一 | `action` 旧参数原样保留；`export` 是净新增 |
| 4 | `gh_repos`（:170-183） | `gh_repos` · `list` | 一对一 | 新增 `limit`（净新增代码，见 §5） |
| 5 | `gh_tree`（:185-202） | `gh_repos` · `tree` | 多对一 | `owner`/`name`/`ref` 不变 |
| 6 | `gh_file_read`（:204-230） | `gh_files` · `read` | 多对一 | `path` 变为必填（`gh_files` 的 `required` 含 `path`） |
| 7 | `gh_file_write`（:232-254） | `gh_files` · `write` | 多对一 | `text`/`message`/`sha`/`ref` 不变 |
| 8 | `gh_issues`（:256-273） | `gh_issues` · `list` | 多对一 | `state` 枚举**恢复** `all`（见 §3.1） |
| 9 | `gh_issue_create`（:275-295） | `gh_issues` · `create` | 多对一 | `idempotencyKey` 保留 |
| 10 | `gh_issue_comment`（:297-317） | `gh_issues` · `comment` | 多对一 | `idempotencyKey` 保留 |
| 11 | `gh_pulls`（:319-336 @ v0.10.2） | `gh_pulls` · `list` | 多对一 | `state` 枚举 `open`/`closed`/`all` 不变（`lib/tools.mjs:327` @ v0.10.2；现 `lib/tools-repo.mjs:190-255`） |
| 12 | `gh_pull_create`（:338-360） | `gh_pulls` · `create` | 多对一 | `idempotencyKey` 保留 |
| 13 | `gh_pull_merge`（:362-383） | `gh_pulls` · `merge` | 多对一 | `confirm` 保留 |
| 14 | `gh_actions`（:385-398） | `gh_actions` · `runs` | 多对一 | 新增 `limit`（净新增代码） |
| 15 | `gh_actions_rerun`（:400-420） | `gh_actions` · `rerun` | 多对一 | `confirm` 保留 |
| 16 | `plugin_discover`（:422-437） | `plugin_publish` · `discover` | 多对一 | `root` 参数保留 |
| 17 | `plugin_preflight`（:439-453） | `plugin_publish` · `preflight` | 多对一 | `dir` 保留 |
| 18 | `plugin_publish`（:455-499） | `plugin_publish` · `publish` | 多对一 | `confirm` 保留 |
| 19 | `plugin_npm_publish`（:501-556） | `plugin_release` · `npm_publish` | 多对一 | `dir` 保留；`dryRun` 保留 |
| 20 | `plugin_market_index`（:558-626） | `plugin_market` · `index` | 多对一 | `dir`/`owner`/`repo`/`branch`/`title`/`description` 保留 |
| 21 | `plugin_market_attach`（:628-646） | `plugin_market` · `attach` | 多对一 | `url` 保留 |
| 22 | `plugin_release_asset`（:648-711） | `plugin_release` · `asset` | 多对一 | **语义变更**，见 §3.2 |
| 23 | `plugin_market_readiness`（:713-731） | `plugin_market` · `readiness` | 多对一 | `dir`/`owner`/`repo` 保留 |
| 24 | `gh_ui`（:733-763） | `gh_ui` | 一对一 | `tab` 枚举换成 `view` + `sub`，见 §3.3 |
| 25 | `gh_board`（:765-779） | `gh_issues` · `board` | 多对一 | `owner`/`name` 不变 |
| 26 | `gh_batch`（:781-821） | `gh_batch` | 一对一 | `op`/`targets`/`params`/`delayMs`/`confirm` 全部保留 |
| 27 | `gh_pull_detail`（:823-841） | `gh_pulls` · `detail` | 多对一 | — |
| 28 | `gh_pull_comment`（:843-870） | `gh_pulls` · `comment` | 多对一 | `path`/`line`/`idempotencyKey` 保留 |
| 29 | `gh_pull_review`（:872-895） | `gh_pulls` · `review` | 多对一 | `event` 枚举 `APPROVE`/`REQUEST_CHANGES`/`COMMENT` 保留 |
| 30 | `gh_issue_update`（:897-935） | `gh_issues` · `update` | 多对一 | `confirm` 保留；`milestone` 清除值改为 `null`，见 §3.4 |
| 31 | `gh_workflows`（:937-950） | `gh_actions` · `workflows` | 多对一 | — |
| 32 | `gh_workflow_dispatch`（:952-980） | `gh_actions` · `dispatch` | 多对一 | `workflow`/`ref`/`inputs`/`confirm`/`idempotencyKey` 保留 |
| 33 | `gh_actions_log`（:982-1001） | `gh_actions` · `log` | 多对一 | `runId`/`tailLines` 保留 |
| 34 | `gh_notifications`（:1003-1020） | `gh_notifications` · `list` | 多对一 | `all`/`participating`/`limit` 保留 |
| 35 | `gh_notifications_read`（:1022-1037） | `gh_notifications` · `mark_read` | 多对一 | **`ids` 数组降为单个 `threadId`**，见 §3.5 |
| 36 | `gh_code_search`（:1039-1058） | `gh_code_search` | 一对一 | `owner`+`name` 合并为 `repo`，见 §3.6 |
| 37 | `gh_releases`（:1060-1073） | `gh_releases` · `list` | 多对一 | 新增 `limit`（净新增代码） |
| 38 | `gh_commits`（:1075-1093） | `gh_commits` · `list` | 多对一 | 新增 `path`（净新增代码） |
| 39 | `gh_compare`（:1095-1113） | `gh_repos` · `compare` | 多对一 | `base`/`head` 不变 |
| 40 | `plugin_publish_status`（:1115-1130） | `plugin_publish` · `status` | 多对一 | `jobId` 保留 |
| 41 | `plugin_market_probe`（:1132-1151） | `plugin_market` · `probe` | 多对一 | `name`/`owner`/`repo`/`version` 保留 |

合计：41 个旧工具 → 15 个「多对一」目标工具 + 3 个一对一（`gh_status`、`gh_auth`、`gh_batch`、
`gh_ui`、`gh_code_search` 共 5 个一对一）+ 0 个废弃。**没有任何一个旧工具被彻底删除**，
被删的只是参数与枚举取值（§3）。

---

## 3 被移除 / 被改写的能力（逐条给理由）

### 3.1 `gh_issues` · `list` 的 `state` 必须恢复 `all`

参考快照 `ref/tools.snapshot.18.json` 把 `gh_issues` 的 `state` 枚举写成 `["open","closed"]`，
丢掉了旧工具的 `all`（`lib/tools.mjs:264` @ v0.10.2）。`lib/gh.mjs:919` 的 `listIssues(owner, name, state)`
把 `state` 原样拼进 `?state=`，`all` 是 GitHub 的合法取值，丢掉它等于砍掉「看已关闭 issue」的能力，
而 `gh_issues` · `board`（`lib/gh.mjs:1022` 的 `board()`）本来就要读已关闭项。

**决定**：`state` 枚举 = `["open","closed","all"]`，与 `gh_pulls` · `list`（`lib/tools.mjs:327` @ v0.10.2）一致。

### 3.2 `plugin_release` · `asset` 与 `gh_releases` · `asset` 的语义冲突

参考快照里两个工具都带 `action=asset` + `file`（本地文件路径）：

- `plugin_release` · `asset`：`file` / `assetName` / `version` / `owner` / `repo` / `confirm`
- `gh_releases` · `asset`：`file` / `assetName` / `version` / `owner` / `name` / `confirm`

而旧 `plugin_release_asset`（`lib/tools.mjs:648-711` @ v0.10.2）的语义是**从 `dir` 打包 `.tgz` 再上传**：
`collectFiles()`（:672-675）→ `buildTarball()`（:687）→ `attachReleaseAsset(gh, owner, repo, version, fileName, buffer)`
（`lib/assets.mjs:79`，第 6 个参数是 **Buffer**，不是路径）。

**决定**（两条，按职责切分，不留两个同义 action）：

1. `plugin_release` · `asset` **保留旧的打包语义**：参数是 `dir` + `version` + `fileName` + `confirm`，
   内部仍走 `collectFiles` → `buildTarball` → `attachReleaseAsset`。参考快照的 `file` 参数**不采纳**——
   它会把「打一个插件包」变成「传一个任意本地文件」，那是 `gh_releases` 的职责。
2. `gh_releases` · `asset` 是**净新增**的通用上传：参数 `file`（本地路径）+ `assetName` + `version` + `confirm`，
   需要新增「读本地文件成 Buffer」的一步（`lib/assets.mjs:79` 只收 Buffer），并复用同一个
   `attachReleaseAsset`。这是本轮唯一一处需要读本地任意路径的写操作，`0003` 会把它列为破坏性动作。

### 3.3 `gh_ui` 的 `tab` 枚举整体换名（破坏性，无别名）

旧：`tab` 枚举 `['status','repos','inbox','publish','market','board','audit']`（拆分前的 `lib/tools.mjs`；
该文件现已拆成 `tools.mjs` / `tools-repo.mjs` / `tools-plugin.mjs`，旧行号不再可核），
面板侧同一个数组写死在 `lib/panel.mjs`（同样已移出，**现无对应行号**）。
新：`view` 枚举 `['overview','inbox','repos','activity','settings']` + `sub` 枚举
`['conn','approve','publish','audit']`（`sub` 仅在 `view=settings` 时有效）。

对应关系：`status`→`overview`；`repos`→`repos`；`inbox`→`inbox`；`board`→`activity`；
`publish` / `market` / `audit` → `settings` + `sub=publish` / `sub=publish`（市场并入发布页） / `sub=audit`；
`sub=conn` 与 `sub=approve` 是净新增页（连接方式、审批队列）。

**已完成**：三处同步点都已落地，旧 `tab` 参数**未做别名**（breaking 如期生效）。
- 面板侧数组已从 `lib/panel.mjs` 移出，改为 import `lib/context.mjs:38` 的 `UI_VIEWS` 与 `:39` 的 `UI_SUBS`
  （`lib/panel.mjs:18`）；`lib/panel.mjs` 里已无 `tabs` 数组，也无 `args.tab` 读取。
- 面板读的是 `args.view` / `args.sub`（`lib/panel.mjs:206`、`:211`），并回 `{ ...app.ui, views: UI_VIEWS, subs: UI_SUBS }`（`:219`）。
- 工具侧 `lib/tools.mjs:258` 的 `view` 枚举直接展开 `UI_VIEWS`，`:270`（`view`）与 `:277`（`sub`）校验，`:287` 回传。
- `client.js` 的 tab 渲染分支已随 `72aa15f` 一并改完。

**F-12 追加的 `tab` 参数**（`0002` §8.6 第 6 步）：`tab` 枚举 = 仓库子页签
`['files', 'git', 'board', 'discussions', 'local']`（`lib/context.mjs` 的 `UI_REPO_TABS`），传 `tab` 隐含
`view=repos`。它存在的理由就是截图：**宿主窗口拒收一切合成输入**（键、鼠标、UIA 全 `HOST_INPUT_DENIED`），
所以「让面板停在某个页签」只能由 Host 发起——这与 `view`/`sub` 当初为截图而生是同一条理由。
`test/client-render.test.mjs` 与真机截图（`assets/screenshots/04-discussions.png`）各自证明一次。

### 3.4 `gh_issues` · `update` 的 `milestone` 清除值是 `null`，不是 `0`

参考快照写 `milestone: { type: 'integer', minimum: 0, description: 'Milestone number, or 0 to clear' }`。
`lib/gh.mjs:1347-1353` 的 `updateIssue` 只把 `patch[key] !== undefined` 的键放进 body，
所以 `0` 会被原样发给 GitHub（`milestone: 0` 会被拒或被忽略），而 `null` 才是「清除」的写法——
旧工具的 description 就是这么写的（`lib/tools.mjs:912` @ v0.10.2：`Milestone number, or null to clear`；现 `lib/tools-repo.mjs:145`）。

**决定**：`milestone` 的 schema 保持 `type: 'integer'`（JSON Schema 的 `integer` 不接受 `null`），
但 description 写明「传 `null` 清除」，并在 `execute` 里允许 `null` 透传；
**禁止**把 `0` 当清除值。若要严格过 schema，`milestone` 改为
`{ type: ['integer','null'] }`——这属于原始 JSON Schema 工具的自校验范围（§0.1），
`defineTool` 不参与，所以 `type` 数组在这里是安全的。

### 3.5 `gh_notifications` · `mark_read` 丢掉「一次标记多个指定会话」

旧 `gh_notifications_read`（`lib/tools.mjs:1022-1037` @ v0.10.2）收 `ids: string[]`，
`lib/gh.mjs:1173-1184` 的 `markNotificationsRead` 对 `ids` 逐个 `PATCH /notifications/threads/<id>`，
`all: true` 时 `PUT /notifications`。

参考快照只留 `threadId`（单个）。**决定：采纳**（`ids` → `threadId` 单值，`all` 保留）。
理由：多 id 批量标记的失败模式是「部分成功」，而 `markNotificationsRead` 没有逐项结果返回
（`lib/gh.mjs:1183` 只返回 `{ ok: true, scope: 'ids', count }`），模型无法知道哪几条没标上。
单值 + `all` 两个入口的语义是完整的。**这是能力缩减，不是 bug**，写进 README 的「限制」段。

### 3.6 `gh_code_search` 的 `owner` + `name` 合并为 `repo`

旧工具收 `owner` + `name`（`lib/tools.mjs:1046-1048` @ v0.10.2），`lib/gh.mjs:1186-1198` 的 `searchCode`
只在 `options.owner && options.name` **同时存在**时才拼 ` repo:owner/name`。

**决定**：新参数 `repo: 'owner/name'`，`execute` 里拆成 `owner`/`name` 再调 `searchCode`；
`repo` 格式非法（不含 `/`）时抛错，**不要**退化成全站搜索——那会让「限定仓库」的意图静默失效。
另：`searchCode` 的 `per_page` 写死 `Math.min(50, options.limit || 20)`（`lib/gh.mjs:1190`），
参考快照的 `limit` 上限写的是 100。**决定：`limit` 的 `maximum` 改为 50**，否则 schema 承诺的
100 会被静默截到 50。

### 3.7 无旧工具对应、但参考快照里存在的 `limit` / `path` 参数

这些不是「移除」，是「新增」，统一在 §5 列出，避免编码线以为已有实现。

### 3.8 面板私有读路由 `POST /github-console/api/events`（不在工具面内）

`db84713`（V-05）新增了一条**面板私有**读路由 `POST /github-console/api/events`（`lib/panel-routes.mjs:190-195`），
它调 `gh.listEvents()`（`lib/gh.mjs:1217-1243`）。**它不是工具**：`test/fixtures/tools.snapshot.json` 的
`count` 仍是 **18**，`lib/tools*.mjs` 里没有 `gh_events`，Agent 无法调用它。

**它与 `gh_audit` 的数据源不同，两者不可互相替代**（`lib/panel-routes.mjs:191-193` 的注释已写明）：
- `gh_audit` 读 `audit.ndjson`（`lib/gh.mjs:28-31`），记的是**本插件写出去**的动作——写错了查这里。
- `/api/events` 读 GitHub 的 `GET /repos/{owner}/{repo}/events`，答的是「**这个仓库发生了什么**」，
  不管是谁做的。GitHub 只保留最多 300 条 / 90 天，所以安静的仓库**合法地**会返回比请求更少的行。

两条都过 `call()`，因此同样受 `readOnly` 与能力矩阵约束；`listEvents` 是纯读，不写审计行。

---

## 4 `gh_auth`：5 种连接方式 / 11 个 `action` / 6 个 `mode`

参考快照的 `gh_auth` 只有 9 个 `action`、`mode` 只有 `['app','pat','env']`，
**不符合「保留全部 5 种连接方式」**。本节是修订后的定稿。

### 4.1 11 个 `action`（与 `lib/tools.mjs:137` 的现状完全一致，不增不减）

```
start  installations  select  use  pat-set  pat-clear
oauth-start  oauth-clear  device-start  device-poll  capabilities
```

即：**参考快照砍掉的 `oauth-start` 与 `oauth-clear` 必须加回来**，
`lib/tools.mjs:178-189` 的两个分支原样保留。`oauth-clear` 在 B 方案下的语义由 `0005` §7 定死
（只清 callback 槽，不再连带清设备码）。

### 4.2 6 个 `mode`（`action=use` 的参数）

三处枚举**已全部统一为 6 个**（`1083620` 实测；原文「现状互不一致」已消除）：

| 位置 | 实测值 | 状态 |
|---|---|---|
| `lib/tools.mjs:140`（工具 `mode` 参数） | `['auto','app','pat','env','oauth-callback','device']` | **已完成**（6 个） |
| `lib/gh.mjs:1299`（`useConnection` 白名单） | 同上 6 个 | **已完成**（6 个） |
| `lib/context.mjs:111`（配置 `authMode`） | 同上 6 个 | **已完成**（6 个） |

三处取值域**逐字相同**。注意 `lib/context.mjs:111` 是「非法值降级为 `'auto'`」的白名单，
`lib/gh.mjs:1299` 是「非法值抛错」的白名单——语义不同但取值域必须一致。

`auto` 进入工具 `mode` 枚举的依据：`lib/gh.mjs:489` 的 `resolveAuth` 已经显式处理
`storedKind !== 'auto'`——写进 `AUTH_CRED` 的 `auto` 是合法值，语义是「回到默认顺序」。
`lib/gh.mjs:485` 的 `DEFAULT_ORDER` 从 `['app','oauth','pat','env']` 改为
`['app','oauth-callback','device','pat','env']`（`oauth` 一分为二，设备码排在回调之后：
设备码不需要回调 URL，是更可靠的兜底）。

`resolveAuth` 的 `kind === 'oauth'` 分支（`lib/gh.mjs:510-515`）拆成两个，
`capabilitiesOf` 的 `auth.kind === 'oauth'` 分支（`lib/gh.mjs:564-579`）同样拆成两个且**取值相同**
（两个槽都是 App user token：能 code search、不能读 notifications）。

### 4.3 `gh_auth` · `capabilities` 的返回体

`lib/tools.mjs:205-208` 现在返回 `{ auth, connections, authMode }`。
B 方案下 `connections` 变成两个 oauth 条目（`0005` §8），`authMode` 的取值域同步变成 6 个。

---

## 5 净新增动作与「需要新写代码」的清单

「净新增」= 参考快照里有、但 `lib/` 里**找不到对应实现**。编码线必须知道这些不是纯改名。
**F-12 的两个工具是整块净新增（`gh_discussions` / `gh_gists`，`lib/` 里 0 命中），清单在 §8.4。**

| 新工具 · `action` / 参数 | `lib/` 现状 | 结论 |
|---|---|---|
| `gh_approvals`（`list` / `approve` / `reject`） | 无任何提案队列代码；`lib/approval.mjs` 只有 `tools/pre-execute` 的 `ask` 决策 | **净新增**，账本结构见 `0004` |
| `gh_audit` · `export` | 只有 `readAudit`（`lib/gh.mjs:56-82`）、`auditSummary`（:85-95）、`auditPath`（:28-31） | **净新增**（写一个 CSV 到本地） |
| `gh_repos` · `branches` | `lib/gh.mjs` 的返回 API（:1405-1515）里没有分支列表函数 | **净新增**（`GET /repos/{o}/{n}/branches`） |
| `gh_commits` · `diff` | 无单提交 patch 的读取函数 | **净新增**（`GET /repos/{o}/{n}/commits/{sha}`，取 `files[].patch`） |
| `gh_commits` · `list` 的 `path` | `listCommits` **已认** `options.path`：`lib/gh.mjs:1223` 是 `if (options.path) query.set('path', options.path)`（服务端按路径过滤，不是客户端猜） | **已完成** |
| `gh_releases` · `create` | 有 `createRelease(gh, owner, name, version, branch, notes)`（`lib/publish.mjs:788`），但没挂在 `gh` 的返回 API 上 | **复用现有函数**，需在工具里 `import` |
| `gh_releases` · `asset` | `attachReleaseAsset(gh, owner, repo, version, fileName, buffer)`（`lib/assets.mjs:79`）收 Buffer | **净新增**「本地路径 → Buffer」一步 |
| `plugin_publish` · `resume` | `pushFiles`（`lib/publish.mjs:452`）**没有 `resumeFrom` 入参**，永远从读 ref 开始；`runPublish`（`lib/jobs.mjs:65`）也没有续传入口 | **净新增**，且要改 `pushFiles` 与 `runPublish`；`resumeFrom` / `completedCommits` 目前只在失败返回里出现（`lib/publish.mjs:426`，`lib/jobs.mjs:159-168`） |
| `plugin_release` · `npm_status` | 有 `npmPublishState(gh, cfg, {...}, transport)`（`lib/tools.mjs:535` @ v0.10.2 已在用；现 `lib/tools-plugin.mjs:173`、`:192`） | **复用现有函数** |
| `gh_repos` · `list` 的 `limit` | `listRepositories` **已实现** `limit`：`lib/gh.mjs:829` 是 `Number.isFinite(limit) && limit > 0 ? filtered.slice(0, limit) : filtered`；`per_page` 仍写死 100（一次请求、不翻页），`limit` 是叠加在名称过滤之上的客户端截断，`matched` 说明被截掉了多少 | **已完成** |
| `gh_repos` · `tree` 的 `limit` | `readTree` **已实现**：`lib/gh.mjs:845` 是 `Math.min(1000, limit)`——1000 仍是硬上限，`limit` 只能更小不能更大；`truncated` 同时看 `tree.truncated` 与 `all.length > cap` | **已完成** |
| `gh_actions` · `runs` 的 `limit` | `listRuns` **已实现**：`lib/gh.mjs:989` 是 `per_page=${Math.min(100, options.limit \|\| 15)}`（默认仍 15） | **已完成** |
| `gh_releases` · `list` 的 `limit` | `listReleases` **已实现**：`lib/gh.mjs:1173` 是 `per_page=${Math.min(100, options.limit \|\| 30)}`（默认仍 30） | **已完成** |
| `gh_issues` · `list` 的 `limit` / `assignee` / `labels` | `listIssues` **三个都已实现**：`lib/gh.mjs:923` `per_page: String(Math.min(100, options.limit \|\| 30))`、`:925` `query.set('assignee', …)`、`:926` `query.set('labels', …)` | **已完成** |
| `gh_pulls` · `list` 的 `limit` | `listPulls` **已实现**：`lib/gh.mjs:956` 是 `per_page=${Math.min(100, options.limit \|\| 30)}`（默认仍 30） | **已完成** |
| `gh_notifications` · `mark_read` 的 `threadId` | `markNotificationsRead`（`lib/gh.mjs:1173-1184`）只认 `ids` 数组或 `all` | **适配层**：`threadId` → `ids: [threadId]` |

---

## 6 「41」的同步点清单（13 处，比背景清单多 4 处）

背景给的是「5 个活跃文件 9 处」。实测**还有 4 处**硬编码 41：

| 文件 : 行 | 内容 | 改成 18 的动作 |
|---|---|---|
| `locale/zh.json:4` | `meta.description` 里的「41 个 gh_* 与 plugin_* 工具」 | 改数字 + 重写整句（工具面从「发布为主」变成「控制台为主」） |
| `locale/en.json:4` | 同上（英文） | 同上 |
| `README.md:12` | 「Agent 工具（**41 个**，由代码生成核对）」+ 41 个名字的完整列表 | 改成 18 个名字的列表 |
| `README.md:219` | 「41 个工具的名字与 schema 由 `test/fixtures/tools.snapshot.json` 逐字锁住」 | 改数字 |
| `README.md:243` | 表格行「`lib/tools.mjs` \| 41 个工具定义与执行」 | 改数字 |
| `README.en.md:12` | 同 `README.md:12` | 同上 |
| `README.en.md:219` | 同 `README.md:219` | 同上 |
| `README.en.md:243` | 同 `README.md:243` | 同上 |
| `docs/SELF-TEST.md:73` | 期望输出 `A03 PASS tools=41/41 ...` | 改 `18/18` |
| `scripts/acceptance.mjs:300` | `tools=${snapshot.count}/41` 的**分母硬编码** | 改为 `/18`，或改成从 `test/fixtures/tools.snapshot.json` 的 `count` 读（推荐后者，见下） |
| `scripts/gates.mjs:70` | 注释「The tool surface stays at 41」 | 改注释 |
| `scripts/gates.mjs:75` | `check('tool count 41', tools.size === 41, ...)` | 改断言值 |
| `test/fixtures/tools.snapshot.json:2` | `"count": 41` | **必须重新生成**：`node scripts/tools-snapshot.mjs --write`（`scripts/tools-snapshot.mjs:130-141`） |

### 6.1 两处「计数」不是手写数字，而是从代码推出来的

- `scripts/check.mjs:41-44` 从 `hostSource(root)` 里正则抓 `unique`，
  `scripts/check.mjs:128-129` 要求 `README.md` 含 `${unique.length} 个`，
  `scripts/check.mjs:132-138` 要求两个 locale 的 `meta.description` 里
  `(\d+)\s*(?:个\s*)?gh_\*` 等于 `unique.length`。
  **所以 README 与 locale 的数字不是随便写，必须与实际注册数一致**，否则 `check.mjs` 变红。
- `scripts/check.mjs:55-63` 调 `checkSnapshot()`，`scripts/tools-snapshot.mjs:113` 比 `fixture.count` 与
  `document.count`。18 个工具全部改名/改 schema，**必须跑一次 `--write` 重生成 fixture**，
  且 `tools-snapshot.mjs:146-161` 会回读校验能否 JSON round-trip。

### 6.2 建议：`acceptance.mjs:300` 的分母不要写死

`scripts/acceptance.mjs:300` 的 `/41` 与 `scripts/gates.mjs:75` 的 `=== 41` 是两处独立硬编码，
历史上已经各改过一次。**决定**：两处都改成读 `test/fixtures/tools.snapshot.json` 的 `count`
（`gates.mjs` 已经 `read('package.json')`，加一行 `JSON.parse(read('test/fixtures/tools.snapshot.json')).count` 即可），
这样下一次工具面变动只需改 fixture 一处。**但这条改动本身属于编码线**，本文只定方向。

---

## 7 未核实项（依赖 4 页拉取超时的官方文档，或宿主侧行为）

| 结论 | 状态 | 核实方法 |
|---|---|---|
| 原始 JSON Schema 工具「自行负责输入校验」 | **已核对**：`references/tool-dsl.md` §2.1 第 1 条（源自 `reference/cookbook/adding-a-tool.md`，`checked_at 2026-12-09`）；且 `lib/tools.mjs:18-26` 确实没 import `defineTool` | — |
| 抛 `HarnessError` 子类才能保留 `error.name` / `error.code` | **未核实 + 当前不可用**：`references/tool-dsl.md` §2.5 这么写，但 `package.json` 无任何依赖，仓库里 import 不到 `@deepseek-ai/dsh-tools`；基线 41 个工具抛的是裸 `Error`（如 `lib/tools.mjs:380`、:417、:476、:104 @ v0.10.2）；当前 18 个工具仍抛裸 `Error`，只是收敛到两个 `needConfirm()` 工厂（`lib/tools-repo.mjs:20`、`lib/tools-plugin.mjs:25`） | 先确认宿主是否把 `HarnessError` 作为全局或经 `ctx` 暴露；确认前 18 个工具继续抛裸 `Error`，**不要**为此新增依赖（会改 `files` 与冷装面） |
| `tools/pre-execute` 钩子的 `exec.arguments` 是冻结快照 | **未核实（宿主侧）**：`lib/approval.mjs:30-31` 注明来自 `dsh-tools/lib/pipeline.js:327-332`，该文件不在本仓库 | 装一个带 `dsh-tools` 的宿主，`node -e` 打印 `Object.isFrozen(exec.arguments)` |
| 宿主把 `{ kind: 'ask' }` 变成审批卡、`rejected`/`cancelled`/`unavailable` 映射成 `APPROVAL_*` | **未核实（宿主侧）**：`lib/approval.mjs:6-9` 注明 `pipeline.js:386-397`、`:618-639`；`test/approval.test.mjs:14-20` 明说这是「显式标注的复制品」而非真宿主 | `docs/SELF-TEST.md` 第 4 步的人工验收 |
| `ctx.tools.register()` 的注册与注销语义 | **未核实（宿主侧）**：`index.js:167` 只用了 `ctx.effect(() => ctx.tools.register(definition))`；「dispose fiber 即注销」见 `references/tool-dsl.md` §1，但该页属 `develop/basic/tool.md`（`checked_at 2026-12-09`，已核对） | — |
| 插件配置项（`normalizeConfig` / `cordis.patch.yml`）在宿主侧的 schema 校验 | **未核对**：`develop/basic/config.md` 已核对（`checked_at 2026-12-09`），但 `develop/basic/publish.md` 拉取超时 → **打包与安装面未核对** | 补跑 `check_docs.py`；本文不涉及打包改动 |

`develop/basic/index.md`、`develop/basic/publish.md`、`develop/framework/index.md`、
`develop/framework/service.md` 四页为「未核对」（`references/_sources.json` 标了
`unchecked_since: 2026-12-09`）。本文的结论**不依赖**这四页中的任何一条：
生命周期与注入靠 `index.js:70`（`inject = ['tools']`）与 `index.js:148-167` 的实际代码，
服务依赖靠 `lib/compat.mjs:26-32` 的 `SURFACES` 实测清单。

---

## 8 F-12 增量：18 → 20 → 21（讨论 + Gist；Projects 见 §8.10，工具面现在 21 个）

> **状态：表与代码已同批落地。** 本节写于代码之前，落地后按实测回填了数字（§8.4）。
> 现在 `tools registered: 20`、`21` 条 `asksFor`、`test/fixtures/tools.snapshot.json` 的 `count` 是 20、
> `418 tests（417 pass / 1 skipped）`。落地时新增的一件事不在本表预测里：**`call()` 的 `label` 语义**
> ——它只写操作名，方法由 `call()` 自己加，所以 `lib/threads.mjs` 的 `label: 'POST graphql x'` 改成了
> `'graphql x'`（此前审计行会写成 `POST POST graphql x`）。
> 落地前的基线（改这批代码之前跑 `scripts/check.mjs`）：`tools registered: 18`、
> `lib modules: 54`、`lib/panel-routes.mjs 635/640`、`lib/tools-repo.mjs 431/500`、
> `lib/destructive.mjs 536/550`、`lib/gh.mjs 1650/1680`。

### 8.1 两个新工具与 `action` 枚举

| # | 新工具 | `action` 枚举（完整） | 无 `action` 时 / 参数 |
|---|---|---|---|
| 19 | `gh_discussions` | `list` `detail` `comment` `answer` `close` `create` `delete`（7 个） | — |
| 20 | `gh_gists` | `list` `detail` `create` `update` `delete`（5 个） | — |

**`create` / `delete` 是第 21 个工具那一批加的（与 §8.10 同批；判定档在 `0003` §1.13）：**

- `create`：`title` 与**分类**必填，`body` 可省略。分类的参数名是 **`category`**：给分类**名字**
  （大小写不敏感地匹配仓库的分类列表，一个都匹配不上就把可用名字列在错误里）或直接给
  `DC_…` / `DIC_…` 节点 id；`categoryId` 是同一个参数的 GraphQL 拼法，**两个同给即拒**。
  分类**没有默认值、不猜第一个**——它决定这条讨论出现在谁的视野里，是调用方的问题。
  **免审**（追加式写，与 `gh_pulls` · `comment` 同档），
  可带 `idempotencyKey`，语义同 `comment`（`0006` §2.6）。
- `delete`：只收 `number`。**A 级**（`deleteDiscussion` 把整条讨论连同全部回复一起删掉，
  GitHub 没有恢复端点；`close` 至少还能在网页 reopen，删除连 reopen 的对象都没了）。
- `reopen` **仍然不暴露**——它若加进来，`close` 必须**同一批**降到 C 并同时改 §8.3、`0003` §1.13 / §3.2
  与 `scripts/acceptance.mjs` 的 `expected`（`0003` §1.13 已把这条耦合写死）。
- 两条 mutation 的 `operation` / `kind` / `capability` / 审计 `label` 见 §8.3 的操作表；
  `deleteDiscussion` 的**输入字段是 `id`**（不是 `discussionId`），**返回形状仍标「未核实」**，见 §8.8。

**`gh_discussions`（仓库级；套 `createScoped`，`owner`/`name` 可一起省略由工作区补）**

`required` 只有 `['action']`。参数（除 `action` 外都在工具体里按 action 检查）：

| 参数 | 用途 | 说明 |
|---|---|---|
| `owner` / `name` | 仓库 | F-02a：可一起省略，半个不给就拒（`lib/tool-kit.mjs:33-39`）；答案回 `resolved` 说明默认到了哪个仓库 |
| `number` | 讨论编号（`Int`） | `detail` / `comment` / `answer` / `close` 必填 |
| `cursor` | 翻页游标 | `list` 用；取上一次答案的 `pageInfo.endCursor`。**GraphQL 是游标分页，不是页码**——不接受 `page`，也不做「一直翻到底」的静默全量扫描 |
| `limit` | 每页条数 | `list` 用，`first` 参数；上限 **50**（GraphQL 的硬上限是 100，但 24 KB 预算下 100 条标题+元数据有被截断的风险，取 50 留余量），默认 20 |
| `categoryId` | 分类过滤 | `list` 用，GraphQL `categoryId` |
| `answered` | 已回答过滤 | `list` 用，`true` / `false`；省略 = 两种都要（GraphQL `answered: null`） |
| `body` | 评论正文 | `comment` 必填 |
| `replyToId` | 回复哪条评论 | `comment` 用；**GraphQL 节点 id**（`DC_…`），整数 `databaseId` 由工具体先查后换 |
| `commentId` | 把哪条评论标为答案 | `answer` 必填；接受 `DC_…` 或整数 `databaseId`，整数在**讨论首 100 条评论**里查，查不到抛 `NOT_FOUND`，**不猜** |
| `reason` | 关闭原因 | `close` 用；枚举 `RESOLVED` `OUTDATED` `DUPLICATE`，默认 `RESOLVED`（GraphQL `DiscussionCloseReason`） |
| `idempotencyKey` | 去重 | `comment` 用，语义同 `gh_issues` · `comment` |

**`gh_gists`（用户级；`owner`/`name` 一个都没有）**

`required` 只有 `['action']`。参数：

| 参数 | 用途 | 说明 |
|---|---|---|
| `gistId` | gist 标识 | `detail` / `update` / `delete` 必填。用**列表返回的 `id`**，不由 URL 反推 |
| `description` | 描述 | `create` / `update` |
| `files` | 文件表 | `create` / `update`；`{ [文件名]: { content?: string, filename?: string } \| null }`。`update` 里传 `null` = **删掉那个文件**（REST 语义），必须被 `previous` 覆盖 |
| `public` | 公开与否 | `create`，默认 `false`。**`false` 只是「不列出」，不是私密**——拿到链接的人都能看（§8.2 第 4 条） |
| `limit` | 列表条数 | `list`，默认 30，上限 100 |
| `idempotencyKey` | 去重 | `create` 用 |

### 8.2 `gh_gists` 的四个例外（写进工具 description，不靠注释）

1. **user-scoped，不是 repo-scoped。** 不套 `createScoped`（`lib/tool-kit.mjs:33`）：gist 不挂在仓库下，
   套上会让工作区的 `owner`/`name` 默认值漏进一个用不到的字段，答案里还会多一个**假的** `resolved`。
2. **App 安装令牌在结构上读写不了 gist。** gist 属于用户账号：`POST /gists` 需要带 `gist` scope 的
   **用户令牌**，安装令牌不是一个用户（与 `POST /user/repos` 不可用于 App 安装令牌同一条结构限制，
   `0003` §1.5 已为 `gh_repos` · `create` 定过同款做法）。**五个 action 一律在发请求前判连接类型**，
   App 连接直接抛 `PAT_REQUIRED` 并在文案里写明补救路径（状态 → 连接方式 → PAT / 设备码），
   **不渲染灰按钮、不发一个注定失败的请求**。
3. **capability 必须显式传 `userLevel`。** `capabilityFor('/gists')`（`lib/pure.mjs:66-74`）落到默认
   `repoWrite`（`:73`），那会让「有仓库写权限」的 App 令牌过闸门——而这次调用根本不该由它发出。
   所以 `create` / `update` / `delete` 在 `call()` 里显式给 `capability: 'userLevel'`
   （`lib/gh.mjs:203` 已支持该选项，`lib/threads.mjs:43` 是同一用法的先例）。
4. **`public: false` 不是私密。** secret gist 只是不进列表、不被搜索；任何拿到链接的人都能看。
   `create` 的 description 必须原话写这一点——这是最容易让人把密钥贴上去的一处。

### 8.3 GraphQL 边界（0006 的落地细则，含两处与 0006 原文的偏差）

**Discussions 没有 REST 端点。** 列表、详情、评论、标答案、关闭、新建、删除全部只有 GraphQL
（`Repository.discussions` / `Repository.discussion(number:)`、`addDiscussionComment`、
`markDiscussionCommentAsAnswer` / `unmarkDiscussionCommentAsAnswer`、`closeDiscussion` /
`reopenDiscussion`、`createDiscussion` / `deleteDiscussion`）。这与 `0006` 的前提一致：
**出口仍然是 `call()`，不新开一条**。

**操作表是常量，工具面只暴露 `action`。** `lib/discussions.mjs` 内部维护下表，`document` 是字符串常量；
`0006` §2.1 的红线照旧：**绝不暴露 `query` / `variables` 自由文本**。

| `action` | GraphQL `operation` | `kind` | `capability` | 审计行（`label`） |
|---|---|---|---|---|
| `list` | `DiscussionList` | `query` | 无（读） | 不写审计行 |
| `detail` | `DiscussionDetail` | `query` | 无（读） | 不写审计行 |
| `comment` | `addDiscussionComment` | `mutation` | `repoWrite` | `POST graphql addDiscussionComment` |
| `answer` | `markDiscussionCommentAsAnswer` | `mutation` | `repoWrite` | `POST graphql markDiscussionCommentAsAnswer` |
| `close` | `closeDiscussion` | `mutation` | `repoWrite` | `POST graphql closeDiscussion` |
| `create` | `createDiscussion` | `mutation` | `repoWrite` | `POST graphql createDiscussion` |
| `delete` | `deleteDiscussion` | `mutation` | `repoWrite` | `POST graphql deleteDiscussion` |

**两处与 0006 原文的偏差，以已经跑了一整轮的实现为准（0006 的修订留到编码批）：**

| 0006 原文 | 已实现 / 本契约 | 为什么 |
|---|---|---|
| §2.2 `call('/graphql', { method:'POST', body, graphql: { operation, kind, scope } })` | 平铺选项：`capability` 与 `label`（`lib/gh.mjs:203-208`，`lib/threads.mjs:43`）**已经用了一整轮**，F-12 只**新增** `kind` 与 `scope` 两个平铺选项 | 同一个东西不要两种写法：嵌一个 `graphql: {…}` 对象等于在 `call()` 里开第二套参数解析，而 `capability`/`label` 已经在跑 |
| §2.5 审计 `pathname` 传 `` `/graphql#${operation}` `` | 审计行是 `POST graphql <operation>`（`label: 'POST graphql resolveReviewThread'`） | 两种都能被 `readAudit` 的子串过滤命中（`lib/gh.mjs:71`），`auditSummary` 也都按 `split(' ')[0]` 得到 `POST`；选已发布的那一种，历史审计行才不会一半带 `#` 一半不带 |

**四条硬约束（缺一条 F-12 就会破功）：**

1. **`kind: 'query'` 必须是「读」。** 现状 `isWrite` 是 `method !== 'GET' && method !== 'HEAD'`
   （`lib/gh.mjs:211`），于是 `POST /graphql` 的**查询**也被当成写：`readOnly: true` 下 `gh_discussions#list`
   会被 `READ_ONLY` 拒、每次读都写一条审计行、每次读都要能力位。`kind: 'query'` 因此必须绕开这三件
   （`0006` §2.2）。**这是 F-12 的第一前置，不做则 `gh_discussions` 的两条读在只读模式下直接不可用。**
2. **`scope` 必须显式传 `{ owner, repo }`。** `repoScope('/graphql')` 恒返回 `{}`（`lib/pure.mjs:43-63`），
   `call()` 会走 `install.token({})` → `resolveInstallation('', '')` → **回落到 pinned / last / single 安装**
   （`lib/install.mjs:55`）。App 下多安装时这是**用错令牌**，不是权限不足。缺 `scope` 的 mutation 抛错，不猜。
3. **`capability` 由操作表给，不经 `capabilityFor()`。** 本轮两个工具都用已有键
   （discussions → `repoWrite`，gists → `userLevel`），**不新增能力键**：`discussionWrite` 与 `0006` §2.3 的
   `projectWrite` 一样，要先核实 App 的权限键名（§8.8），加错会让所有 App 连接的写被 `NO_CAPABILITY` 拒掉。
   代价写在 `0003` §1.13：App 缺 discussions 写权限时，报错是 GitHub 的 GraphQL 错误（`INVALID`），
   而不是更清楚的 `NO_CAPABILITY`。
4. **HTTP 200 + `errors[]` 是失败。** `call()` 已经把这种情况写成 `ok: false` 并抛 `INVALID`
   （`lib/gh.mjs:350-354`），所以一次被拒的 `closeDiscussion` 不会留下 `ok: true` 的审计行，
   也不会让提案账本把它记成 `done`（`0004` 的撤销窗口以 `done` 起算）。

**幂等键**：`gh_discussions` · `comment` 的 `idempotencyKey` 走 `0006` §2.6 的形状——
`dedupeKey('graphql', [operation, canonical(variables)])`，`canonical` 键序稳定；两个不同 `operation`
**不许**算出同一个 key（否则去重会吞掉一次真实写入）。

**分页**：`list` 与 `detail` 都只答应一页（`first: limit`），答案回 `pageInfo.endCursor` / `hasNextPage`
与 `totalCount`。不写「自动翻完」——那会绕过 24 KB 预算并且把一次调用变成 N 次。

**答案要带「上一版」**：`answer` 先读当前 `answer`，答案里回 `previousAnswerId`（`null` 表示原本没有答案），
`close` 回 `previousState`（`open` / `closed`）。这是 `gh_repos` · `default-branch` 回 `previous` 的同一条做法：
撤销路径的起点必须由写动作自己留下。

### 8.4 需要新写的代码与模块上限

| 内容 | 位置 | 上限 | 说明 |
|---|---|---|---|
| GraphQL 出口 #2 + 查询/变更的整形 | **新** `lib/discussions.mjs` | **380**（实测 378；原定 340） | **全仓第二处说 GraphQL 的文件**，与 `lib/threads.mjs` 同一例外口径（`scripts/gates.mjs:69-74` 的 `transport.request(` 白名单**不加**它：它只经 `gh.call()`）。上限从估计的 230 提到 340：五个 GraphQL 常量文档本身约 70 行，是逐字要寄给 GitHub 的字符串，不是散文。**本节预言的「314 会顶到 340 附近」兑现了**：`createDiscussion` / `deleteDiscussion` 两个文档加 `create` 要的分类查询把它推到 378，`scripts/check.mjs` 的上限因此**先登记再抬**到 380（340 → 380）；**全仓第三处**说 GraphQL 的文件是 §8.10.5 的 `lib/projects.mjs`，例外口径不变 |
| gist 的 REST 整形 | **新** `lib/gists.mjs` | 200（实测 162） | 纯路径构造 + 投影 + `PAT_REQUIRED` 缺口，全部经 `gh.call()` |
| 两个工具定义 | **新** `lib/tools-social.mjs` | 200（实测 139） | `lib/tools-repo.mjs` 431/500 装不下两个带段落的工具；照 `tools-git` / `tools-pulls` 的先例**拆文件而不是抬上限**。它从 `lib/tools.mjs` 拿到同一个 `register` 与同一个 `createScoped`，因此审批包装与 F-02a 默认值不可能分叉 |
| `call()` 的 `kind` / `scope` | `lib/gh.mjs` | **1667**/**1680** | 新增 17 行：`kind` 校验、`scope` 校验、`isWrite` 多加一项、两处 `install.token(scope || repoScope(pathname))` |
| 判定表 5 行 | `lib/destructive.mjs` | **549**/**550** → 实测 **476**/**550** | 2 A + 3 C 写成一个数组 + 一个 `map`（13 行）。**当时没有抬上限，但也就此到达边界**：本节写的「下一批（Projects）必须先做 D6」已经做了——A 行的措辞改成 `says` 数据 + 一个循环生成 intent，Projects / 删讨论那批 4 行接在 D6 之后，落定在 476/550 |

**落地实测（本轮回读，只回读跑过的东西）**：`scripts/check.mjs` 报 `tools registered: 21`
（`gh_projects` 已注册，快照 `count` 21）；`test/destructive.test.mjs` 的
`A 23 / inherit 1 / C 27` 与 `test/approval.test.mjs` 的 23 条 `asksFor` 都通过；
测试总数 **454**（453 pass / 1 skipped，48 个文件）；`scripts/gates.mjs` **22/22**。
**GitHub 侧的事实仍是 §8.8 / §8.10.6 里标注的「未核实」，本轮没有新增实测**——
工具注册、测试与门禁是「本机跑过」，不等于某个 GraphQL 输入/返回形状被验证过。

`scripts/check.mjs` 的 `LINE_LIMITS` 里，三个新模块的上限**先登记再写代码**（`lib/workspace.mjs` 的先例，
`scripts/check.mjs:421-429`），新模块必须进 `PURE_MODULES` 与否按是否只 import `node:` 判：
`lib/discussions.mjs` 与 `lib/gists.mjs` 都 import `./http.mjs`，**不进** `PURE_MODULES`。

### 8.5 把「20」同步到位的清单（一处都不能漏）

| 位置 | 现在 | 改成 |
|---|---|---|
| `README.md:12` | 「**18 个**」+ 18 个名字 | 「**20 个**」+ 两个新名字（`gh_discussions`、`gh_gists`） |
| `README.en.md:12` | 同上（英文） | 同上 |
| `locale/zh.json:4`、`locale/en.json:4` | `meta.description` 里的「18 个 gh_* 与 plugin_* 工具」 | 20 + 一句话说清新增的两块能力（`scripts/check.mjs:136-138` 会按代码注册数比对） |
| `test/fixtures/tools.snapshot.json` | `"count": 18` | `node scripts/tools-snapshot.mjs --write` 重生成并回读（`scripts/check.mjs:55-63`、`scripts/tools-snapshot.mjs:113`） |
| `scripts/gates.mjs:95` | 读 fixture 的 `count`（已是动态） | **不用改**——这正是 `0002` §6.2 建议的形态 |
| `scripts/acceptance.mjs:304`（A03） | `tools=${snapshot.count}/${fixtureCount}`（已是动态） | **不用改** |
| `scripts/acceptance.mjs:759-782` | `expected` 19 条 | 21 条（插入 `gh_discussions#close`、`gh_gists#delete`，位置见 `0003` §3.2） |
| `test/destructive.test.mjs:44-66` | `TARGET` 18 条 | 20 条（两个新工具 + 各自 action 枚举） |
| `test/destructive.test.mjs:83-85` | `A 19 / inherit 1 / C 22` | `A 21 / inherit 1 / C 25` |
| `test/approval.test.mjs` 的 `asksFor` 断言 | 19 条逐条 | 21 条逐条（同一份生成器，改法同 `0003` §4.4） |
| `docs/SELF-TEST.md:73` | `A03 PASS tools=18/18` | `tools=20/20` |
| `README.md:289`、`README.en.md:298` | 「**19 个** A 级动作里只有 2 个能在工具内撤销」 | **21 个**，并各补一句：关讨论（`gh_discussions#close`）与删 Gist（`gh_gists#delete`）也没有工具内撤销路径 |
| `0003` §1 / §3.2 / §2 / §4.4 | 19 条 A、19 条 `asksFor` | 21 条（本批已改） |

**不做的事**：不因为工具数变了去动 `scripts/gates.mjs` 的 `=== N` 断言、不去动 `LINE_LIMITS` 之外的数字、
不给旧工具名加别名（`0002` §0.2 的两条正则本来就只认 `[a-z_]`）。

### 8.6 实施顺序（对应交接 v3.0 §7.1 的六步，只增不减）

1. ✅ **表**：本节 + `0003` §1.13（先落表，代码未动时门禁全绿）。
2. ✅ **`call()` 的 `kind` / `scope`**（§8.3 第 1、2 条），并顺手把 `lib/threads.mjs` 的
   `label` 从 `'POST graphql x'` 改成 `'graphql x'`——方法由 `call()` 加，否则审计行是 `POST POST graphql x`。
   新测试 `test/graphql-call.test.mjs`（6 例）钉住这条语义。
3. ✅ **`lib/discussions.mjs` + `lib/gists.mjs`**，`LINE_LIMITS` 同批登记；新测试
   `test/discussions-gists.test.mjs`（7 例）钉住只读读、`previousAnswerId`、整数 id 查不到就拒、
   `PAT_REQUIRED` 零请求、`update` 回 `previous`。
4. ✅ **`lib/tools-social.mjs`** 注册两个工具（`gh_discussions` 套 `createScoped`，`gh_gists` **不套**）。
   一个坑：`scripts/check.mjs:41` 的计数正则要求 `name:` 恰好 4 空格缩进，所以定义写成
   `const discussions = {…}` 再 `scoped(discussions, …)`，不能直接写成 `scoped({\n      name: …})`。
5. ✅ **判定表 5 行**（数据行形状）+ §8.5 的全部同步点（README 中英、locale、快照重生成并回读、
   `acceptance` 的 `expected`、`destructive.test` / `approval.test` 的清单与计数、`SELF-TEST`）。
6. ✅ **面板**：`POST /api/discussions` 一个 arm（`what: 'list' | 'detail'`，只读，因此在 `readOnly`
   开着时也照常回答，与 `/api/events` 同一条规则）+ 仓库页第五个页签「讨论」（只渲染读到的内容，
   **不提供任何写入口**——发帖 / 标答案 / 关闭都在工具面，那里才有审批闸门）。
   为了腾出行数，先按 §7.0 的 D2 把 `market/probe` 与 `market/index` 两个 arm 的身体搬进
   **新** `lib/panel-routes-publish.mjs`（`lib/panel-routes.mjs` 635 → 587/640，新模块 80/150）。
   证据：`test/panel-write-routes.test.mjs` 的「discussions route is a read」与
   `test/client-render.test.mjs` 的两个渲染用例（页签可点、两种状态、cursor 提示）。
7. ✅ **门禁 → `tools-snapshot --write` 回读（20/20 identical）→ 全量 `node --test`（418/417 通过/1 跳过）
   → 真机 reload → `gh_status` 回读 20 个工具与 21 条 `asksFor`**。

### 8.7 项目（Projects v2）为什么留到下一轮

Projects v2 **只有 GraphQL 一条路**（`0006` §0 的前提），而它要动的东西比讨论多得多：

1. **要新增能力键 `projectWrite`**，映射到 App 的 `organization_projects` / `repository_projects` 权限名——
   键名**未核实**（`0006` §2.3、§6）。加错一个键，所有 App 连接的写会在闸门层被拒，症状是「突然全不能写」。
2. **三条 mutation 要各自定档**：`addProjectV2ItemById`（追加式，撤销 = 删 item）、
   `updateProjectV2ItemFieldValue`（改字段值，撤销要把旧值读回来）、`deleteProjectV2Item`（item 消失，
   但 issue/PR 本体还在——**与「删仓库」不是同一档**）。这三条至少两条要落在 A/C 的边界上，
   需要一轮专门的判定讨论。
3. **判定表的行预算不够**：本轮 5 行用掉约 10 行，`lib/destructive.mjs` 到 546/550；
   Projects 的 3–5 行没有余量，**必须先做 D6**（把 `intent` 的文案与字段数据化、用循环构造闭包，
   注释写在 `scripts/check.mjs:362-370`）。
4. **`projectWrite` 与 `discussionWrite` 是同一批**：两个键都要先核实 App 权限形状，一起加、一起验。

因此 0002 本轮只到 20。下一轮做项目时，工具面 20 → 21，判定表先做 D6 再增行。

**本轮补记（Projects 那一轮已开工；结论以 §8.10 与 `0003` §1.14 为准）：** D6（`lib/destructive.mjs` 的
`intent` 数据化）**已在本轮完成**，行数从 **549** 降到 **≤500**（上限仍是 **550**，`scripts/check.mjs` 的
`LINE_LIMITS` 不动），因此 Projects 的判定行**不再受 550 行上限限制**（具体行数以编码线落地后的实测回读为准）。
本节上面第 1 条「要新增能力键 `projectWrite`」**已被 §8.10.4 推翻**——三条 mutation 改用已有的 `repoWrite`，
代价（App 缺权限时只报 GraphQL 原文）写明在那里；第 2 条要「一轮专门的判定讨论」的三个档位，已由
`0003` §1.14 定死：`add` = C、`set-field` = C（必须回 `previous`）、`remove` = A。

### 8.8 未核实项（GitHub 侧与宿主侧的外部事实）

| 结论 | 状态 | 核实方法 |
|---|---|---|
| Discussions 只有 GraphQL、没有 REST 端点 | **已核实**：`docs.github.com/en/graphql/guides/using-the-graphql-api-for-discussions`（`Repository.discussions` / `discussion(number:)` + 本批用到的 `addDiscussionComment` / `markDiscussionCommentAsAnswer` / `closeDiscussion`）；同一轮里 REST 侧只有「Discussions 功能文档」，没有任何端点页 | 已核 |
| `closeDiscussion` / `reopenDiscussion` / `markDiscussionCommentAsAnswer` 的输入形状 | **已核实**：`docs.github.com/en/graphql/reference/discussions`（`CloseDiscussionInput{discussionId, reason}`、`ReopenDiscussionInput{discussionId}`、`MarkDiscussionCommentAsAnswerInput{id}`），以及 `AddDiscussionCommentInput{discussionId, body, replyToId}` | 已核 |
| `createDiscussion` 的输入形状（`CreateDiscussionInput`：`repositoryId` / `categoryId` / `title` / `body`） | **未核实**：按 GraphQL reference 的命名推断，本批没有核过。`categoryId` 是否真的必填也在此列 | 在测试仓库跑一次 `gh_discussions` · `create`，先漏 `categoryId` 看报错文案，再补齐 |
| `deleteDiscussion` 的输入与返回 | **输入字段是 `id`，不是 `discussionId`**（`DeleteDiscussionInput{id}`；只有 `closeDiscussion` 用 `discussionId`）——本批按 `id` 实现（`lib/discussions.mjs` 的 `DELETE_MUTATION`）。**返回体仍是未核实**：是 `discussion { id }` 还是空对象，且**「连同全部回复一起删掉」也只有文档语义作依据** | 删一条测试讨论（带 2 条回复），把整个 `data` 打出来，再回读 `discussion(number:)` 是否 `null` |
| Gist 的五个 REST 端点与 204/201 语义 | **已核实**：`docs.github.com/en/rest/gists/gists`（`GET /gists`、`GET/PATCH/DELETE /gists/{id}`、`POST /gists`；`DELETE` 回 204 无 body；`files: null` 删单个文件） | 已核 |
| App 安装令牌能否读写 gist | **未核实（按结构推断为不能）**：gist 属于用户账号，需要 `gist` scope 的用户令牌；同款结构限制已在 `POST /user/repos` 上实证（`0003` §1.5），但 gist 未实测 | 用 App 连接跑一次 `gh_gists#list`，看是 403/404 还是空列表 |
| App 的 discussions 权限键是否叫 `discussions` | **未核实**：`lib/gh.mjs:551-562` 只映射 `contents` / `pull_requests` / `issues` / `actions` / `workflows` / `administration` | 建一个带 discussions 写权限的 App，打印 `auth.permissions` |
| 讨论的 `answered` 参数在 GraphQL 里对 Votable/Connection 的实际行为 | **已核实字段存在**（`Repository.discussions(answered:)`）；**未核实**它对 `totalCount` 的影响 | 一个有已答/未答混合的仓库跑两次 `list` |
| 多安装下的 `/graphql`（传 `scope` 是否就修好了） | **未核实**：`lib/install.mjs:55` 的回落在仓库内可读，但「显式 `scope` 覆盖它」要两个安装才测得出 | 装第二个账号后跑 `gh_discussions#list` |
| GraphQL 的 cost-based 限流 | **未核实**：`call()` 的 `RATE_LIMITED` 判定读 `x-ratelimit-remaining === '0'` 且 403（`lib/gh.mjs:285-289`） | 实测耗尽一次 |
| GraphQL 查询在 `X-GitHub-Api-Version` 头下的行为 | **未核实**：`lib/gh.mjs:216` 对每个请求都加该头，GraphQL 不做版本协商 | 对 `api.github.com` 发一次带该头的查询 |

### 8.9 截图这一批踩到的两个坑（写下来，下一批直接用）

1. **宿主窗口拒收一切合成输入。** 对 `DeepSeek Harness` 的窗口发键盘、鼠标、UIA `invoke` 全部返回
   `HOST_INPUT_DENIED`（本轮实测三次，含无害的隐私开关）。所以「让面板停在某个页签再截图」只能由
   **Host 发起**——这就是 `gh_ui.tab` 存在的理由（§3.3）。反过来，浏览器通道对宿主地址是
   `WCU_POLICY_DENIED`，外开一个浏览器也进不去。
2. **本机 GitHub 加速工具（Watt Toolkit，管理员权限）会把 GitHub 域名写进 hosts 指向 127.0.0.1，
   由本地中间人证书应答；Node 不信任那张证书**，于是插件所有请求报
   `UNABLE_TO_VERIFY_LEAF_SIGNATURE`，面板整页「所有线路都失败」，而浏览器照常能开 GitHub。
   **当时的诊断是错的**：`bypassRetried` 并不是「每进程一次」——它在 `request()` 里，是**每请求**的。
   真正没能解释的是：`describeDns` 已经看到 `localRedirect: true`、证书错误也确实是 CERT_FAILURES，
   而 `state.bypassReason` 始终为空。两个候选原因现在都修掉或变成可观测的（见 §8.9.1）：
   - hosts 文件当时是从 **60 秒缓存**里读的，加速器可能在那之后才写入条目 → 现在**在读的那一刻重新读盘**；
   - 「跳过」与「试过但失败」在状态页上长得一样 → 现在失败会写 `network.bypassFailed`。

   ### 8.9.1 这一条的实际改动（四处，各有测试）

   | 改动 | 位置 | 覆盖 |
   |---|---|---|
   | 判定抽成一个函数 `bypassDecision({hostsHit, errorCodes, idempotent, cfgBypass, bypassed})` | `lib/http.mjs` | `test/network.test.mjs` 的「the bypass decision is the replay gate…」（4 个输入各一条断言），另有 `scripts/acceptance.mjs` A05 断言 `idempotent` 仍是输入 |
   | hosts 文件在判定处**重新读盘**，不再用 60 秒缓存 | `lib/http.mjs` | 同上（缓存路径已不在该分支） |
   | **证书失败的「文字」也映射回代码**：`codeFromMessage()`（`lib/pure.mjs`）+ `describeFetchFailure()` 先看错误自身再看 `cause` | `lib/pure.mjs`、`lib/http.mjs` | `test/network.test.mjs` 的「a certificate failure reported as text only…」 |
   | 绕过失败也留痕：`state.bypassFailed` → `gh_status.network.bypassFailed` | `lib/http.mjs`、`lib/gh.mjs` | 状态页可读 |

   **真正的根因**（本轮定案，不是猜）：宿主进程里的取回报错**没有 `code`**，只有文字
   `unable to verify the first certificate; …`；而 `describeFetchFailure()` 只在 `cause.code` 上找代码，
   于是 `CERT_FAILURES` / `PRE_SEND_FAILURES` 全都匹配不上，bypass 永远不会触发。
   修好之后在真机上验到了：

   ```text
   加速器开启（hosts 把 api.github.com 指向 127.0.0.1）
   gh_status → network.route = direct:public-dns, bypass: true,
               bypassReason = "hosts→回环 + 证书不受信", limits 正常，无 errors
   ```

   随后加速器自己的线路又开始 `ETIMEDOUT`（`direct:public-dns=ETIMEDOUT`），插件如实报错并写明
   「证书不被 Node 信任……」。**这不是插件的问题**：两条线路都断时它只能报错，但它现在会把两条线路的
   失败原因一起说出来，而不是只报一条文字。

   **仍未验证**：加速器线路恢复了以后，插件是否立刻回到 `direct:public-dns`（本轮没等到它恢复）。

### 8.10 Projects v2（仓库级）：工具面 21 的第 21 个工具（F-12 后半）

> **状态：待编码。** 表先落，代码由编码线按本节实现；落地后按实测回填工具数、A/C 行数、`asksFor` 条数与
> `lib/destructive.mjs` 行数，并把本行改成「已落地」。**本节不写「已验证」。**
> 依据：`0006` §0 / §2.1 / §2.3 / §2.4（GraphQL 只有一条路、`operation` 必须枚举化、capability 由表给、
> `scope` 必须显式传）、§8.3（`call()` 的 `kind` / `scope` 已经建好）、`lib/destructive.mjs:358-370`
> （F-12 的数据行形状，Projects 的 4 行照抄这个形状）。

**为什么是仓库级，不是用户级 / 组织级。** 本轮只做 `Repository.projectV2(number:)` 这一条：
项目挂在仓库下，所以 `owner`/`name` **可以一起省略**、由工作区绑定补（`createScoped`，`lib/tool-kit.mjs:33-39`，
与 §8.1 的 `gh_discussions` 同款），答案回 `resolved` 说明默认到了哪个仓库。
`user.projectV2` 与 `organization.projectV2` **不暴露**：它们要另一套 id（`U_…` / `O_…`），
而工具面的仓库维度契约只有 `owner`/`name` 一个形状，加进来就会出现第二个形状。

**`scope` 仍必须显式传 `{ owner, repo }`**（§8.3 第 2 条）：`repoScope('/graphql')` 恒返回 `{}`
（`lib/pure.mjs:43-63`），漏传会让 App 连接**回落到 pinned / last / single 安装**（`lib/install.mjs:55`）——
那是**用错令牌**，不是权限不足。缺 `scope` 的 mutation 抛错，不猜。

#### 8.10.1 工具与 `action` 枚举

| # | 新工具 | `action` 枚举（完整） | 无 `action` 时 |
|---|---|---|---|
| 21 | `gh_projects` | `list` `add` `set-field` `remove`（4 个） | — |

`required` 只有 `['action']`（其余字段按 action 在工具体里检查，§8.1 同款）。
名字 `gh_projects` 满足 §0.2 的两条正则（全 `[a-z_]`）；`register(` 里 `name:` 仍必须**恰好 4 空格缩进**，
否则 `scripts/check.mjs:41` 抓不到它、`unique.length` 会少一个（§8.6 第 4 步踩过同一个坑）。

#### 8.10.2 参数

| 参数 | 用途 | 说明 |
|---|---|---|
| `owner` / `name` | 仓库 | F-02a：可一起省略，半个不给就拒（`lib/tool-kit.mjs:33-39`） |
| `project` | 项目编号（`Int`） | 四个 action 都必填。`Repository.projectV2(number:)` 要的是**项目编号**（面板 URL 里那个数字），不是 `PVT_…` node id；给错类型直接拒，**不做「猜一下是哪种 id」** |
| `itemId` | 条目 node id（`PVTI_…`） | `set-field` / `remove` 必填。**只接受 `list` 答案里 `items[].id` 的原值**，不由 content id 反推——同一个 issue 进两个项目就是两个 item id |
| `content` | 要加入的条目 | `add` 必填，形状 `{ type: 'issue' \| 'pull_request', number: Int }`。工具体自己把 `number` 换成 node id；**不接受自由 node id**——`addProjectV2ItemById` 的 `contentId` 是 `ID!`，放开它等于让调用方自己拼 GraphQL 的 id 空间（`0006` §2.1 的同一条红线） |
| `field` | 字段 | `set-field` 必填。字段名（如 `Status`）或 `PVTF_…` / `PVTSSF_…` 字段 id；按名字匹配到**多个**字段时拒（`INVALID`），**不第一个胜出** |
| `value` | 新值 | `set-field` 必填。形状随字段类型变（`ProjectV2ItemFieldValue` 联合类型，**未核实**，见 §8.10.6）；本轮只定**名字与必填**，schema 写 `string \| number`，由工具体按字段类型装箱 |
| `cursor` | 翻页游标 | `list` 用；取上一次答案的 `pageInfo.cursor`（GraphQL 游标分页，**不接受页码**，也不做静默全量翻页——§8.3 同款） |
| `limit` | 每页条数 | `list` 用，默认 **20**，上限 **50**（24 KB 答案预算留余量，取值与 §8.1 的 `limit` 一致） |
| `idempotencyKey` | 去重 | `add` 用，语义同 `gh_issues` · `comment`；key 形状 `dedupeKey('graphql', [operation, canonical(variables)])`（`0006` §2.6） |

**清空一个字段值不是这个工具的能力。** `value` 不给就拒，**不把「不给」当「设为空」**——
GraphQL 侧清空是另一条 mutation（`clearProjectV2ItemFieldValue`），本轮不暴露；它和
`updateProjectV2ItemFieldValue` 传 `null` 的差别**未核实**（§8.10.6），不靠猜。

#### 8.10.3 GraphQL 操作表

`lib/projects.mjs` 内部维护下表，`document` 是字符串常量；`0006` §2.1 的红线照旧：
**绝不暴露 `query` / `variables` 自由文本**。

| `action` | GraphQL `operation` | `kind` | `capability` | 审计行（`label`） |
|---|---|---|---|---|
| `list` | `ProjectItems` | `query` | 无（读） | 不写审计行 |
| `add` | `addProjectV2ItemById` | `mutation` | `repoWrite` | `POST graphql addProjectV2ItemById` |
| `set-field` | `updateProjectV2ItemFieldValue` | `mutation` | `repoWrite` | `POST graphql updateProjectV2ItemFieldValue` |
| `remove` | `deleteProjectV2Item` | `mutation` | `repoWrite` | `POST graphql deleteProjectV2Item` |

三条硬约束（与 §8.3 的四条同源，这里只列 Projects 用到的三条）：

1. **`label` 写 `graphql <operation>`，不写 `POST graphql <operation>`**——方法由 `call()` 加，
   否则审计行会变成 `POST POST graphql …`（§8.3 的偏差表第 2 行，`lib/threads.mjs` 已踩过）。
2. **`kind: 'query'` 必须是「读」**：不写审计行、不受 `readOnly` 拒、不查能力位。
   不做则 `readOnly: true` 下 `gh_projects` · `list` 直接不可用（§8.3 第 1 条）。
3. **`list` 只答应一页**：一次查「项目 + 一页 items + 每项的 `fieldValues`」，答案回 `pageInfo.cursor` /
   `hasNextPage` / `totalCount`。不写「自动翻完」——那会把一次调用变成 N 次，并绕过答案预算。
   `set-field` 的写前读复用同一个 `ProjectItems` 文档（不新增第二个查询常量）。

#### 8.10.4 能力键：**不新增 `projectWrite`**（与 `0006` §2.3 的偏差，按 §8.3 第 3 条同款处理）

| `0006` 原文 | 本轮契约 | 为什么 |
|---|---|---|
| §2.3「GraphQL 模式下 capability 由 `operation` 查常量表得出（如 `projects.*` → `projectWrite`），**不经过 `capabilityFor()`**；同时 `capabilitiesOf()`（`lib/gh.mjs:538-595`）必须新增 `projectWrite` 键」 | 三条 mutation 一律 `capability: 'repoWrite'`，**不新增键** | `projectWrite` 要把 App 的 `organization_projects` / `repository_projects` 映射进 `capabilitiesOf()`（`lib/gh.mjs:551-562` 现在的六个键：`contents` / `pull_requests` / `issues` / `actions` / `workflows` / `administration`），**键名与它在安装令牌上的取值都未核实**。加错一个键不是「少一个权限」而是**「所有 App 连接的写被闸门层 `NO_CAPABILITY` 拒掉」**——`capabilitiesOf` 的返回值是全量的，不是叠加的 |

**代价如实写**：App 缺 Projects 权限时，报错是 GitHub 的 GraphQL 错误（HTTP 200 + `errors[]` →
`call()` 判成 `ok: false` 并抛 `INVALID`，`lib/gh.mjs:350-354`），**不是**更清楚的 `NO_CAPABILITY`。
用户看到的是一句 GitHub 原文，要自己翻译成「这个 App 没有 Projects 权限」。这与 §8.3 第 3 条给
discussions 记的代价是同一笔，**必须同样写进 README 的限制段**（§8.10.7）。

`0006` §2.3 的 `projectWrite` 因此**本轮不实现**；`0006` 的修订（把 §2.3 改成「由操作表给，可复用已有键」）
与 §8.3 记的两处偏差**同一批做**，不在本轮。

#### 8.10.5 判定档位（`0003` §1.14 的摘要，出事以那里为准）

| `action` | 档 | 撤销路径 | 一句话理由 |
|---|---|---|---|
| `list` | 读，无行 | — | GraphQL `query`，不写审计行（§8.10.3 第 2 条） |
| `add` | **C** | `remove` 那个 item（工具内存在，虽然它是 A） | 追加式；item 是新加的，删掉它不销毁任何**原有**状态 |
| `set-field` | **C**，且**必须回 `previous`** | 把 `previous` 再 `set-field` 一次 | **旧值可读回**是它能落 C 的唯一理由（与 `gh_repos#default-branch`、`gh_gists#update` 同一条做法）；读不到就拒（`NOT_FOUND`，零写入） |
| `remove` | **A** | 只能「重新 `add` + 逐个 `set-field` 写回」 | 字段值（状态 / 迭代 / 自定义字段）**随 item 一起消失且删后不可读回**：issue/PR 本体还在，但看板位置与字段值回不来——按「能不能撤销取决于旧状态是否可获取」这条判据只能是 A |

**一条实现要求**：`remove` 必须在答案里回**被删 item 的 `fieldValues` 快照**（`previous`），
它是「重新 `add` + 逐个 `set-field`」唯一的起点（与 `0003` §1.10 的 `label-delete` 先读后删同一条做法：
**知道要救什么**比「能不能救」更早决定档位）。快照取不到就**不删**，抛 `NOT_FOUND`。

**行预算**：`lib/projects.mjs` 是**全仓第三处**说 GraphQL 的文件（前两处 `lib/threads.mjs`、
`lib/discussions.mjs`），例外口径不变——只经 `gh.call()`，`scripts/gates.mjs:69-74` 的 `transport.request(`
白名单**不扩大**；上限按 §8.4 的纪律**先登记再写代码**（`scripts/check.mjs:173` 的 `LINE_LIMITS`），
是否进 `PURE_MODULES` 按「是否只 import `node:`」判（它要 `./http.mjs`，因此**不进**）。
工具定义建议**新开** `lib/tools-projects.mjs`（`lib/tools-social.mjs` 139/200，装不下一个带 4 个 action
与两段前置说明的工具），照 §8.4「拆文件而不是抬上限」的先例；具体行数由编码线登记，本文不预设。

#### 8.10.6 未核实项（GitHub 侧；宿主侧的不变）

| 结论 | 状态 | 核实方法 |
|---|---|---|
| App 是否有 Projects 权限、键名是否为 `organization_projects` / `repository_projects`、以及它是否出现在**安装令牌**的 `auth.permissions` 上 | **未核实** | 建一个带 Projects（读写）权限的 App，装到一个仓库上，跑 `gh_auth` · `capabilities` 打印 `auth.permissions` 的键集合；再用同一个连接跑一次 `gh_projects` · `add`，看失败是 GraphQL 权限错误还是 200 |
| `ProjectV2Item` 的字段值形状（`ProjectV2ItemFieldValue` 联合类型：文本 / 单选 / 迭代 / 数字 / 日期各一个子类型） | **未核实** | 对一个同时有 Status、Iteration、自定义文本字段的项目跑 `gh_projects` · `list`，把 `fieldValues.nodes[].__typename` 逐个打出来 |
| `updateProjectV2ItemFieldValue` 各字段类型的 `value` 形状（单选的 option id、迭代的 iteration id、文本的 string、数字的 number…） | **未核实** | 每类字段各写一次，记录 `errors[]` 与回读结果 |
| `value: null` 是清空、还是必须 `clearProjectV2ItemFieldValue` | **未核实** | 对一个有值的字段传 `null`，回读看是 reject 还是清空 |
| `addProjectV2ItemById` 对同一 content 重复添加是否幂等 | **未核实** | 同一 issue 连加两次：第二次是 `already exists` 错误，还是返回**同一个** item id？这决定 `add` 的 `idempotencyKey` 是否够用 |
| `deleteProjectV2Item` 只删项目里的这一条、不动 issue/PR 本体 | **未核实（按 GraphQL 语义推断）**：`DeleteProjectV2ItemInput` 的入参是 `projectId` + `itemId`，删除范围是 item | 实测一条后回读：issue 本体是否还在、能否再 `add` 回来 |
| `Repository.projectV2(number:)` 的编号语义（等于面板 URL 里的数字） | **未核实** | 对同一项目分别用 URL 编号与 `PVT_…` id 查一次，看后者是不是报 `NOT_FOUND` |

#### 8.10.7 把「21」同步到位的清单（**已落地**；本机回读见下，GitHub 侧仍未验证）

**最终数字（全文一致）**：工具 **21** 个；A 行 **23** 条；C 行 **27** 条；`asksFor` **23** 条；
`gh_discussions` 的 `action` 枚举 **5 → 7**。

**回读（本轮实跑）**：`scripts/check.mjs` → `tools registered: 21`；
`test/fixtures/tools.snapshot.json` → `"count": 21`；测试 **454**（453 pass / 1 skipped）；
`scripts/gates.mjs` → **22/22**；`scripts/acceptance.mjs` → `A03 PASS tools=21/21`。
这里的「已实现」只表示本机这几条跑绿，**不表示** §8.8 / §8.10.6 的 GitHub 侧事实被核实过。

| 位置 | 现在 | 改成 | 状态 |
|---|---|---|---|
| `README.md:12`、`README.en.md:12` | 「**20 个**」+ 20 个名字 | 「**21 个**」+ `gh_projects`（`scripts/check.mjs:128-129` 按代码注册数比对） | 已实现（0.12.0 文档批；`check.mjs` 不再报 20≠21） |
| `locale/zh.json:4`、`locale/en.json:4` | `meta.description` 里的「20 个 gh_* 与 plugin_* 工具」 | 21 + 一句话说清 Projects 那块能力（`scripts/check.mjs:136-138`） | 已实现（0.12.0 文档批） |
| `test/fixtures/tools.snapshot.json` | `"count": 20` | `node scripts/tools-snapshot.mjs --write` 重生成并回读（`scripts/tools-snapshot.mjs:113`） | 已实现（回读 `"count": 21`） |
| `test/destructive.test.mjs:44-66` | `TARGET` 20 条 | 21 条（`gh_projects` + 4 个 action） | 已实现（测试通过） |
| `test/destructive.test.mjs:83-85` | `A 21 / inherit 1 / C 25` | `A 23 / inherit 1 / C 27` | 已实现（测试通过） |
| `test/approval.test.mjs:199-225` | `deepEqual` 21 条 | 23 条：`gh_discussions#delete` 插在 `gh_discussions#close` **之后**，`gh_projects#remove` 插在 `gh_issues#update:state=closed` **之后**（`gh_projects` 按字典序排在 `gh_issues` 与 `gh_pulls` 之间） | 已实现（测试通过，23 条逐条断言） |
| `scripts/acceptance.mjs:766-782` | `expected` 21 条 | 23 条，同一顺序（= `0003` §3.2 的字面值） | 已实现（`A15` 通过） |
| `docs/SELF-TEST.md:73` | `A03 PASS tools=20/20` | `tools=21/21` | 已实现（该行现在就是 `tools=21/21`） |
| `README.md:289`、`README.en.md:298` | 「**21 个** A 级动作里只有 2 个能在工具内撤销」 | **23 个**，并各补一句：删项目条目（`gh_projects#remove`）与删讨论（`gh_discussions#delete`）也没有工具内撤销路径 | 已实现（0.12.0 文档批） |
| `scripts/gates.mjs:95`、`scripts/acceptance.mjs` 的 A03 | 都从快照的 `count` 读 | **不用改**（§6.2 定下的形态） | 已成立（`22/22`、`tools=21/21`） |
| `0002` §1 注 / §8.1 / §8.3 / §8.4 / §8.7 / 本节、`0003` §1 / §1.13 / §1.14 / §2 / §3.2 / §4.4 | — | 同批已改（本文档） | 已改（文档） |

**不做的事**：不抬 `scripts/check.mjs` 的 `LINE_LIMITS` 数字（`lib/destructive.mjs` 仍是 550，
D6 之后有余量）；不给旧工具名加别名；不为 Projects 新增能力键（§8.10.4）；
不把 `createProjectV2` / `updateProjectV2`（**项目本身**的建与改）塞进这个工具——那是另一批，
本轮只有「项目里的条目」四件事。

---

## 9 F1 增量（0.14.0）：preview / dryRun / confirmName

工具名、工具数（21）与各工具 `action` 枚举均不变；只给带 `confirm` 的 write-capable 工具（`gh_repos`、`gh_files`、`gh_issues`、`gh_pulls`、`gh_actions`、`gh_releases`、`gh_batch`、`gh_projects`、`gh_discussions`、`gh_gists`、`plugin_publish`、`plugin_release`）的 schema 增加三个可选参数（无新增工具、无新增 action）：

| 参数 | 类型 | 语义 |
|---|---|---|
| `preview` | boolean | 只读预览：返回 `{dryRun:true, preview:true, tool, action, destructive, level, target, impact, undo:{capability,hint}, confirm:{required,nameRequired,confirmName}, wouldSend:false, audited:false, approvalAsked:false, notes}`；不调用工具体、不发 GitHub 请求、不触发审批、不写审计。 |
| `dryRun` | boolean | `preview` 的别名；**例外**：`plugin_release#npm_publish` 早已用 `dryRun` 表示让 workflow 跑 `npm publish --dry-run`，该动作只认 `preview: true`。 |
| `confirmName` | string | 危险 A 级动作（`asksFor` 23 条）执行时必须与预览给出的确认名逐字一致：仓库类为 `owner/name`，`gh_gists#delete` 为 `gistId`，`gh_batch` 为去重后的目标仓库列表（逗号分隔）。缺失/不匹配在发请求与写审计前抛 `CONFIRM_NAME_REQUIRED` / `CONFIRM_NAME_MISMATCH`。 |

- 同步点已落地：工具快照（`test/fixtures/tools.snapshot.json` 重写并回读 21/21）、`lib/tool-kit.mjs` 共享参数、`lib/tools-register.mjs` 统一入口、`lib/tool-confirm.mjs` 校验、`lib/destructive-fields.mjs` / `lib/destructive-query.mjs` 能力字段与查询、`README.md`/`README.en.md`、locale/commands（`commands.mjs` 从定义生成，自动带参数）、`docs/decisions/0003 §2.1` 与测试。
- 工具描述由 `tools-register.mjs` 统一追加 F1 说明（preview、confirmName、不可撤销提示），快照与 `gh_status` 看到的描述一致。
- 工具数仍 21、`asksFor` 仍 23；`gh.call()` 单一写闸门、审批判定语义（除 A 级需先有 confirmName 才弹卡）、凭据、审计、客户端防御式 apply 均不变。
