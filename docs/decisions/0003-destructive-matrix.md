# 0003 · 破坏性判定矩阵（工具 × 动作 × 条件）

> 状态：**已落地**（契约线产出；`lib/approval.mjs` 的 `DESTRUCTIVE_TOOLS` 名单已由本表取代）
> 记录原因：基线按**工具名**判定（`lib/approval.mjs:40-49` @ v0.10.2），工具一合并，名单就会同时出现
> 「已不存在的工具名」和「该问却没问的新动作」两 类错误，而 `gh_status.approval.asksFor`
> 会把前者原样报给 Agent（`lib/tools.mjs:60` → `lib/approval.mjs:199-206` @ v0.10.2）。
> **落地位置**：判定表 `lib/destructive.mjs:48-291`（`JUDGEMENT_TABLE` 导出在 `:469`）；`asksFor`
> 由 `asksForEntries()`（`lib/destructive.mjs:429-450`）生成、格式常量 `ASKS_FOR_FORMAT`（`:380`）；
> `gh_status` 在 `lib/tools.mjs:118` 调 `approval.status(definitions)`；`status()` 本体在 `lib/approval.mjs:143-155`。
> `DESTRUCTIVE_TOOLS` 仍从 `lib/approval.mjs:44` re-export，但定义已搬到 `lib/destructive.mjs:457-466` 且标了 `@deprecated`。
> 依据：`lib/approval.mjs`、`lib/tools.mjs`、`lib/gh.mjs`、`lib/publish.mjs`、`lib/assets.mjs`。

---

## 0 判定机制（现状，先说清不变的部分）

三层控制，**互不替代**：

| 层 | 位置 | 作用 |
|---|---|---|
| ① 宿主审批卡（`ask`） | `lib/approval.mjs:104-112` 的 `decide()` → `{ kind: 'ask', reason, displayReason }` | 交给宿主 `tools/pre-execute` 瀑布；`allowed-once` 才进工具体 |
| ② `confirm: true` | 各工具 `execute` 首行（基线 `lib/tools.mjs:380`、:417、:476、:818、:922、:972、:520、:667 @ v0.10.2；现收敛为 `needConfirm()`：`lib/tools-repo.mjs:114`、:171、:240、:248、:290、:295、:383、:390、:471 与 `lib/tools-plugin.mjs:73`、:127、:177） | 没有审批服务时的唯一控制 |
| ③ 写闸门 | `lib/gh.mjs:187-307` 的 `call()`：`readOnly` + `capabilityFor()`（`lib/pure.mjs:66-74`）+ `writeAudit()`（`lib/gh.mjs:175-185`） | 每一笔 GitHub 请求都过这里，工具与面板共用 |

**两条不可动的语义**（`lib/approval.mjs:16-28` 的三条决定，逐条有测试）：

1. **没有审批服务 ⇒ 不回答 `ask`**。`decide()` 在 `!available()` 时返回 `{ kind: 'allow' }`
   （`lib/approval.mjs:110`），降级为「工具自己的 `confirm: true`」+ 审计记 `approval: 'unavailable'`
   （`lib/approval.mjs:130-133` 的 `markerFor`）。理由：宿主对无法路由的 `ask` 是 fail-closed 拒绝，
   在没挂 ApprovalService 的组合里回答 `ask` 会把功能整个锁死。
2. **审批标记记录「哪个通道决定的」**：`allowed-once` / `unavailable` / `panel-nonce`
   （面板点击，`lib/panel.mjs:340`）/ `''`（非破坏性执行，`lib/approval.mjs:131`）。
   标记经 `AsyncLocalStorage` 传递（`lib/approval.mjs:47`、:55-57），并发工具调用不会互相覆盖审计行。
3. **闸门只看参数**。`readOnly`、能力矩阵、审计 append 刻意**不**在这里重复（`lib/approval.mjs:26-28`）。

**一条必须新增的不变式**（现状成立，改表时最容易破）：

> **ask 行 ⊆ confirm 行**。`decide()` 在降级时放行（`lib/approval.mjs:110`），此时工具体的
> `confirm` 检查是**唯一**控制。基线 8 个 `DESTRUCTIVE_TOOLS` 条目全部在工具体里自己 throw
> （`lib/tools.mjs:380`、:417、:476、:520、:667、:818、:922、:972 @ v0.10.2），本表必须保持这一条。
> 反向不要求：`confirm` 行可以比 `ask` 行多（可撤销的写只要 `confirm`）。

**一条已知的绕过（不在本表范围，但必须写进 README 的限制）**：
OAuth / 设备码的令牌交换走 `transport.request()` **直连** `github.com/login/*`
（`lib/oauth.mjs:215`、:256、:345、:381），**不过 `call()`**，因此不受 `readOnly`、能力矩阵与
`writeAudit()` 覆盖。`scripts/gates.mjs:72` 只允许 `index.js` / `lib/gh.mjs` / `lib/http.mjs` / `lib/oauth.mjs`
出现 `transport.request(`，所以这是被门禁承认的既有例外，不是新漏洞。

---

## 1 判定表（21 个工具 × 全部 `action` × 条件）

> 前 18 个工具的行是 `0002` §1（41→18）的历史映射；第 19/20 个（`gh_discussions` / `gh_gists`）
> 的行是 F-12 那一批新增，判据、档位理由与行预算在 **§1.13**，参数与 GraphQL 细则在 `0002` §8。
> **本轮**再加第 21 个工具（`gh_projects`）与 `gh_discussions` 的 `create` / `delete`：判据在 **§1.14**，
> 参数与 GraphQL 细则在 `0002` §8.10。**这 4 行已落地**（`gh_projects` 已注册，本机回读
> 测试 454、gates 22/22、`asksFor` 23 条），本节末尾的计数与代码一致，不再是目标值。

等级三档：

- **A（ask）** —— 宿主审批卡 + `confirm: true` 双重。
- **C（confirm）** —— 只要 `confirm: true`，**不问**。用于「可撤销且撤销非破坏性」的写。
- **—（免审）** —— 不问也不要 `confirm`。读，以及本地状态变更。

| 新工具 · `action` | 条件 | 等级 | 判定理由（可溯源） |
|---|---|---|---|
| `gh_status` | — | — | 纯读（`lib/tools.mjs:104-125`；基线 `lib/tools.mjs:57-61` @ v0.10.2） |
| `gh_auth` · `start` | — | — | 只写进程内 `pendingManifests`（`lib/gh.mjs:314` 的 `pendingManifests.set(state, Date.now())`） |
| `gh_auth` · `installations` | — | — | 读（`lib/gh.mjs:1285` → `install.list`） |
| `gh_auth` · `select` | — | — | 只写本地 `INSTALL_CRED`（`lib/gh.mjs:1348` 的 `selectInstallation`） |
| `gh_auth` · `use` | — | — | 只写本地 `AUTH_CRED` + 一行审计（`lib/tools.mjs:162-166`；基线 `lib/tools.mjs:98-102` @ v0.10.2） |
| `gh_auth` · `pat-set` | — | — | 写本地 `PAT_CRED`；远端只 `GET /user`（`lib/gh.mjs:1331-1339` 的 `setPat`，`whoAmI` 在 `:1334`） |
| `gh_auth` · `pat-clear` | — | — | 删本地 `PAT_CRED`（`lib/gh.mjs:1341-1347` 的 `clearPat`） |
| `gh_auth` · `oauth-start` | — | — | **刻意不问**，见 §1.1 |
| `gh_auth` · `oauth-clear` | — | — | 删本地凭据槽（`0005` §7），远端无写 |
| `gh_auth` · `device-start` | — | — | `transport.request` 直连（`lib/oauth.mjs:345`），不经 `call()` |
| `gh_auth` · `device-poll` | — | — | 同上（`lib/oauth.mjs:381`）；成功时写本地凭据槽 |
| `gh_auth` · `capabilities` | — | — | 读（`lib/tools.mjs:205-208`；基线 `lib/tools.mjs:141-144` @ v0.10.2） |
| `gh_audit` · `list` | — | — | 读本地文件（`lib/gh.mjs:56-82`） |
| `gh_audit` · `export` | — | — | 只写本机 CSV；不进 `call()`，无远端副作用 |
| `gh_repos` · `list` / `tree` / `compare` / `branches` | — | — | 全读（`lib/gh.mjs:811`、:838、:1274） |
| `gh_repos` · `tags` / `protection` | — | — | 读（`lib/refs.mjs`；`GET /tags`、`GET /branches/{b}/protection`） |
| `gh_repos` · `branch-create` / `tag-create` | — | — | 追加式写；与 `gh_issues` · `create` / `gh_pulls` · `create` 同档，判定表**无对应行**（免审）。撤销落在 `branch-delete` / `tag-delete` 上，不是落在创建上 |
| `gh_repos` · `delete` | — | **A** | 见 §1.5；`lib/destructive.mjs:162-169` |
| `gh_repos` · `create` | — | **C** | 见 §1.5；`lib/destructive.mjs` 的 `gh_repos#create` 行 |
| `gh_repos` · `update` | — | **C** | 见 §1.5；改名 / 描述 / 可见性 / 归档，写回旧值即撤销 |
| `gh_repos` · `default-branch` | — | **C** | 见 §1.5；回传 `previous`，切回即撤销 |
| `gh_repos` · `branch-delete` | — | **C** | 见 §1.5；提交仍在（按 sha / reflog 可取），重建 ref 即撤销 |
| `gh_repos` · `tag-delete` | — | **C** | 见 §1.5；同上 |
| `gh_repos` · `secrets` | — | — | 读（`lib/gh.mjs` 的 `listSecrets`）；GitHub **结构上不回传值**，只回 `name` / `created_at` / `updated_at` |
| `gh_repos` · `variables` | — | — | 读（`lib/gh.mjs` 的 `listVariables`）；值是**明文设计**，网页对任何可编辑者都可见 |
| `gh_repos` · `secret-delete` | — | **A** | 见 §1.12；值封在仓库公钥里永不可读 + 无 `secret-set`，**撤销不存在** |
| `gh_repos` · `variable-set` | — | **C** | 见 §1.12；`GET` 单值先读，`previous` 随结果回传，写回即撤销 |
| `gh_repos` · `variable-delete` | — | **C** | 见 §1.12；删前读值并作为 `previous` 回传，`variable-set` 写回即撤销 |
| `gh_repos` · `secret-set` | `overwrite: true` | **A** | 见 §1.12；覆盖一个已存在的 secret = 销毁一个**谁都读不回来的值**（与 `secret-delete` 同一危害） |
| `gh_repos` · `secret-set` | 无 `overwrite` | **C** | 见 §1.12；名字已存在时工具体抛 `SECRET_EXISTS` 且**零写入**，所以这条路不销毁任何东西 |
| `gh_files` · `read` | — | — | 读（`lib/gh.mjs:890`） |
| `gh_files` · `write` | 目标分支**受保护** | **C** | 见 §1.2；**闸门层无条件 C**，受保护分支的拦截在工具体里（先查 `branchProtection`，再抛 `BRANCH_PROTECTED`），**不进 `asksFor`** |
| `gh_files` · `write` | 目标分支不受保护 | **C** | `PUT /contents/{path}`（`lib/gh.mjs:908-931`），可用旧 `sha` + 旧文本写回 |
| `gh_files` · `delete` | — | **C** | 见 §1.8；`DELETE /contents/{path}`（`lib/gh.mjs:932-956`），**必须带 `sha`**，旧 sha + 旧文本写回即撤销 |
| `gh_files` · `commit` | — | **C** | 见 §1.8；一次 tree 提交（`lib/gh.mjs:957-1015`），删除项同样可由旧 sha/文本写回 |
| `gh_issues` · `list` / `board` / `detail` | — | — | 读（`lib/gh.mjs:1016`、`:1119`；`detail` 见 §1.9 的 timeline） |
| `gh_issues` · `create` | — | — | 追加式写；基线 `gh_issue_create`（`lib/tools.mjs:275-295` @ v0.10.2）免审、无 `confirm`；现并入 `lib/tools-repo.mjs:128-188` 的 `gh_issues` · `create`，判定表**无对应行**（免审） |
| `gh_issues` · `comment` | — | — | 追加式写；基线 `gh_issue_comment`（`lib/tools.mjs:297-317` @ v0.10.2）免审；现并入 `lib/tools-repo.mjs:128-188` 的 `gh_issues` · `comment`，判定表**无对应行**（免审） |
| `gh_issues` · `update` | `state=closed` | **A** | 沿用基线 `lib/approval.mjs:91-96` @ v0.10.2 的判定；现为 `lib/destructive.mjs:100-120` 的 `gh_issues#update:state=closed` 行 |
| `gh_issues` · `update` | `state=open` 或只改 title/body/labels/assignees/milestone | **C** | 沿用基线 `lib/approval.mjs:92` @ v0.10.2（`state !== 'closed'` → `null`）；现为 `lib/destructive.mjs:241-252` 的 `gh_issues#update` 行（`when: (args) => text(args.state) !== 'closed'`）；但基线连 `confirm` 也不要，本表**收紧为 C**，见 §1.3 |
| `gh_issues` · `milestones` | — | — | 读，带进度（`open_issues` / `closed_issues`）；`lib/labels.mjs` |
| `gh_issues` · `label-create` | — | **C** | 见 §1.10；`POST /labels`，`DELETE /labels/{name}` 即撤销 |
| `gh_issues` · `label-update` | — | **C** | 见 §1.10；名称 / 颜色 / 描述一个 `PATCH`，写回旧值即撤销 |
| `gh_issues` · `label-delete` | — | **A** | 见 §1.10；重建同名同色只恢复标签本身，**已打它的 issue 全部失去关联** |
| `gh_issues` · `milestone-create` | — | **C** | 见 §1.10；`POST /milestones`，`DELETE` 即撤销 |
| `gh_issues` · `milestone-update` | — | **C** | 见 §1.10；改标题 / 描述 / 截止日，写回旧值即撤销 |
| `gh_issues` · `milestone-delete` | — | **A** | 见 §1.10；GitHub 把它从所有 issue 上摘掉且不留成员记录，编号不复用 |
| `gh_pulls` · `list` / `detail` | — | — | 读（`lib/gh.mjs:1051`、`:1387`）；`detail` 现含 review threads（`lib/threads.mjs`） |
| `gh_pulls` · `create` | — | — | 追加式写；基线 `gh_pull_create`（`lib/tools.mjs:338-360` @ v0.10.2）免审；现并入 `lib/tools-repo.mjs:190-255` 的 `gh_pulls` · `create`，判定表**无对应行**（免审） |
| `gh_pulls` · `comment` | — | — | 追加式写；基线 `gh_pull_comment`（`lib/tools.mjs:843-870` @ v0.10.2）免审；现并入 `lib/tools-repo.mjs:190-255` 的 `gh_pulls` · `comment`，判定表**无对应行**（免审） |
| `gh_pulls` · `review` | `event=APPROVE` 或 `REQUEST_CHANGES` | **C** | 见 §1.4 |
| `gh_pulls` · `review` | `event=COMMENT` | — | 等价于一条评论 |
| `gh_pulls` · `merge` | — | **A** | 远端不可撤销（基线 `lib/approval.mjs:105-110` @ v0.10.2；现 `lib/destructive.mjs:49-66` 的 `gh_pulls#merge` 行） |
| `gh_pulls` · `thread-resolve` | — | **C** | 见 §1.9；GraphQL `resolveReviewThread`，GitHub 自带 `unresolveReviewThread` 可撤销；resolve 不删任何评论 |
| `gh_pulls` · `thread-reply` | — | — | 追加式写，与 `gh_pulls` · `comment` 同档，判定表**无对应行**（免审）；REST `POST /pulls/{n}/comments/{id}/replies` |
| `gh_pulls` · `gate` | — | — | 读：checks 三态汇总 + `mergeable` + draft 合成一个判定（`canMerge` / `blockers` / `advice`），见 §1.11 |
| `gh_pulls` · `draft` | — | **C** | 见 §1.11；GraphQL `convertPullRequestToDraft` / `markPullRequestReadyForReview` 互为撤销 |
| `gh_pulls` · `update-branch` | — | **A** | 见 §1.11；把 base 合进 head，是**真合并写入**，撤销要把 ref 指回旧 sha——本插件无此能力 |
| `gh_pulls` · `revert` | — | **A** | 见 §1.11；产生新 commit，再 revert 一次是「撤销的撤销」，不是恢复原状 |
| `gh_actions` · `runs` / `workflows` / `log` | — | — | 读（`lib/gh.mjs:987`、:1367、:1391） |
| `gh_actions` · `rerun` | — | **A** | 沿用基线 `lib/approval.mjs:111-116` @ v0.10.2；现 `lib/destructive.mjs:67-81` 的 `gh_actions#rerun` 行 |
| `gh_actions` · `dispatch` | — | **A** | 沿用基线 `lib/approval.mjs:117-122` @ v0.10.2；现 `lib/destructive.mjs:82-99` 的 `gh_actions#dispatch` 行 |
| `gh_notifications` · `list` | — | — | 读（`lib/gh.mjs:1154`） |
| `gh_notifications` · `mark_read` | — | — | 现状免审（`lib/tools-repo.mjs` 的 `gh_notifications`）；只影响本账号的已读位 |
| `gh_code_search` | — | — | 读（`lib/gh.mjs:1186`） |
| `gh_releases` · `list` | — | — | 读（`lib/gh.mjs:1200`） |
| `gh_releases` · `create` | — | **A** | 净新增动作；撤销需 `DELETE /releases/{id}`，本插件无此工具 |
| `gh_releases` · `asset` | — | **A** | 净新增动作；撤销需 `DELETE /releases/assets/{id}`，本插件无此工具 |
| `gh_commits` · `list` / `diff` | — | — | 读（`lib/gh.mjs:1217` 的 `listCommits`；`diff` 为净新增读 `lib/gh.mjs:866` 的 `commitDiff`） |
| `gh_discussions` · `list` / `detail` | — | — | 读：GraphQL `query`（`DiscussionList` / `DiscussionDetail`），`kind: 'query'` 因此既不写审计行也不受 `readOnly` 拒绝（`0006` §2.2、`0002` §8.3） |
| `gh_discussions` · `comment` | — | — | 追加式写（`addDiscussionComment`），与 `gh_pulls` · `comment` 同档，判定表**无对应行**（免审）；作者可删 |
| `gh_discussions` · `answer` | — | **C** | 见 §1.13；`markDiscussionCommentAsAnswer`，再 `answer` 另一条即换答案（`unmarkDiscussionCommentAsAnswer` 存在但未暴露） |
| `gh_discussions` · `close` | — | **A** | 见 §1.13；`closeDiscussion`，讨论从 open 列表消失，而 `reopenDiscussion` **未暴露** ⇒ 撤销在工具外 |
| `gh_discussions` · `create` | — | — | 追加式写（`createDiscussion`），与 `gh_pulls` · `comment` / `gh_issues` · `comment` / `gh_discussions` · `comment` 同档，判定表**无对应行**（免审）；新建的讨论是一个新条目，撤销 = 删掉它，而删除本身是 A（下一行）——对创建问「要不要撤销」是问错对象（§1.14、§1.5 对 `branch-create` / `tag-create` 的同一条判据） |
| `gh_discussions` · `delete` | — | **A** | 见 §1.14；`deleteDiscussion` 把**整条讨论连同全部回复一起删掉**，GitHub 没有恢复端点——`close` 至少还能在网页 reopen，删除连 reopen 的对象都没了 |
| `gh_gists` · `list` / `detail` | — | — | 读（`GET /gists`、`GET /gists/{id}`）；App 连接下先抛 `PAT_REQUIRED`（§1.13） |
| `gh_gists` · `create` | — | **C** | 见 §1.13；`POST /gists` 追加式，撤销 = `delete`（A 级，但工具内存在） |
| `gh_gists` · `update` | — | **C** | 见 §1.13；先读旧内容再 `PATCH`，回 `previous`；`files: null` 删单个文件同样由 `previous` 覆盖 |
| `gh_gists` · `delete` | — | **A** | 见 §1.13；`DELETE /gists/{id}` 无恢复端点，历史版本随 gist 一起消失（fork 不受影响） |
| `gh_projects` · `list` | — | — | 读：GraphQL `query`（`ProjectItems`），`kind: 'query'` 因此既不写审计行也不受 `readOnly` 拒绝（`0006` §2.2、`0002` §8.10.3） |
| `gh_projects` · `add` | — | **C** | 见 §1.14；`addProjectV2ItemById` 追加式，撤销 = `remove` 那个 item（工具内存在，虽然它是 A 级），与 `gh_repos#create` / `gh_gists#create` 同档 |
| `gh_projects` · `set-field` | — | **C** | 见 §1.14；`updateProjectV2ItemFieldValue` 写前读旧值并把 `previous` 回给调用方，写回即撤销——**旧值可读回是它能落 C 的唯一理由**（与 `gh_repos#variable-set`、`gh_repos#default-branch` 同一做法） |
| `gh_projects` · `remove` | — | **A** | 见 §1.14；`deleteProjectV2Item` 删掉 item 后**它承载的字段值（状态 / 迭代 / 自定义字段）随它消失且删后不可读回**——issue/PR 本体还在，但看板位置与字段值回不来，撤销只能「重新 `add` + 逐个 `set-field`」 |
| `gh_batch` | `op=close` | **A** | 见 §1.6 |
| `gh_batch` | `op=rerun` | **A** | 重跑不可撤销 |
| `gh_batch` | `op=label` / `op=comment` / `op=reopen` | **C** | **从 ask 摘掉**，见 §1.6 |
| `gh_ui` | — | — | 只写进程内 `app.ui`（`lib/tools.mjs:268-288`；基线 `lib/tools.mjs:752-761` @ v0.10.2 写的是 `app.ui.tab`） |
| `gh_approvals` · `list` | — | — | 读账本（`0004`） |
| `gh_approvals` · `approve` | — | **继承** | **绝不重复 ask**，见 §1.7 |
| `gh_approvals` · `reject` | — | — | 只改账本状态，无远端写 |
| `plugin_publish` · `discover` / `preflight` / `status` | — | — | 本地读（基线 `plugin_discover` `lib/tools.mjs:422-453`、`plugin_publish_status` `:1115-1130` @ v0.10.2；现 `lib/tools-plugin.mjs:60`、`:61-64`、`:65-70`） |
| `plugin_publish` · `publish` | — | **A** | 沿用 `lib/approval.mjs:123-129` |
| `plugin_publish` · `resume` | — | **A** | 净新增动作，与 `publish` 同级 |
| `plugin_release` · `asset` | — | **A** | 沿用 `lib/approval.mjs:130-135` |
| `plugin_release` · `npm_status` | — | — | 读（`lib/npm.mjs` 的 `npmPublishState`） |
| `plugin_release` · `npm_publish` | — | **A** | 沿用 `lib/approval.mjs:123-129`；npm 侧不可撤销 |
| `plugin_market` · `index` | — | — | 写一个仓库文件；免审（基线 `plugin_market_index` `lib/tools.mjs:558-626` @ v0.10.2 无 `confirm`；现 `lib/tools-plugin.mjs:218-302` 同样无 `confirm`） |
| `plugin_market` · `attach` | — | — | 只写本机 `pluginMarket.setIndexes`（`lib/compat.mjs:31`） |
| `plugin_market` · `probe` / `readiness` | — | — | 读（基线 `plugin_market_readiness` `lib/tools.mjs:713-731`、`plugin_market_probe` `:1132-1151` @ v0.10.2；现 `lib/tools-plugin.mjs:292-295`、`:296-299`） |

**A 行合计 23 条**（19 条历史行 + F-12 的 `gh_discussions#close` 与 `gh_gists#delete`
+ 本轮的 `gh_discussions#delete` 与 `gh_projects#remove`）；**C 行合计 27 条**
（25 条既有行 + 本轮的 `gh_projects#add` 与 `gh_projects#set-field`）。
「继承」型的 `gh_approvals` · `approve` 不计入 `asksFor`，见 §3。

**这两个数字按 `lib/destructive.mjs` 的行计**（与 `test/destructive.test.mjs:83-85` 的断言同源），
不是本表可见的行数：本表把同一工具的若干同档 `action` 合并成一行（如 `gh_repos` · `list` / `tree` /
`compare` / `branches`），`gh_files` · `write` 又按「目标分支是否受保护」拆成两行（**两行都是 C**），
所以表里的单元格个数与代码里的行数不相等：

- `gh_files` · `write` 在两张表里都是 **C**：受保护分支的拦截写在工具体里（`BRANCH_PROTECTED`，
  §1.2、§4.3），**不进 `asksFor`**，因此它在 `lib/destructive.mjs` 里只有一条**无条件** C 行，
  这条 C 行**算在 27 里**，不会因为受保护分支再多出一条；
- 反向的一条：合并行让本表的部分单元格比代码里的行少。**计数器以代码为准**，本表只负责说清每档为什么。

### 1.1 `gh_auth` · `oauth-start` 刻意不问

`beginOAuth` → `ensureOAuthCallback` 可能发 `PATCH /app`（`lib/oauth.mjs:175`）改 App 的
`callback_urls`。它**是**一笔远端写，但：

- 它不改仓库数据，只改本 App 自己的回调地址；
- 「这次要不要注册回调」在 `tools/pre-execute` 阶段**不可判定**（`registered` 是执行结果，
  `lib/oauth.mjs:170-181`），恒问会训练用户盲批——这正是 `lib/approval.mjs:36-38` 拒绝「重开也问」的理由；
- 它经 `call()`，所以 `readOnly: true` 会拦它（`lib/gh.mjs:195-198`），且一定留审计行
  （`lib/gh.mjs:175-185`）。

现状 `gh_auth` 也不在 `DESTRUCTIVE_TOOLS` 里，本表**不收紧**。

### 1.2 `gh_files` · `write` 的「受保护分支」条件是净新增行为

参考快照的 description 写「Writing to a protected branch enters the write queue」，
但 `lib/gh.mjs:900-917` 的 `writeFile` **没有任何分支保护检查**：
`isProtectedRemotePath` / `isDeniedFile`（`lib/pure.mjs:23-36`）只在发布路径用
（`lib/publish.mjs:533`、:664、`lib/collect.mjs:98`），`writeFile` 一个都没调。

**决定**：`gh_files` · `write` 在 `execute` 里先调 `branchProtection(gh, owner, repo, branch)`
（`lib/publish.mjs:541`，返回 `{ protected }`），`protected === true` 时走审批。
问题：`tools/pre-execute` 的闸门**只拿得到 `exec.arguments`**（`lib/approval.mjs:105-107`），
拿不到「分支是否受保护」——那要一次 GitHub 请求。

**因此条件的判定位置必须一分为二**：

- **闸门层（`decide`）**：不能发请求。`gh_files#write` 在闸门层按**无条件 A** 处理？
  不行——那会让「写普通分支」也弹审批卡。
- **工具层**：`execute` 里先查保护，受保护时**自己 throw 一个 `APPROVAL_REQUIRED` 类的错误**，
  提示「该分支受保护：请用 `gh_approvals` 提案或改走 PR」。
  这样「受保护」这一条**不进 `asksFor`**（因为它不是闸门能判定的），但行为仍然是 fail-closed。

**定稿**：`gh_files#write` 在判定表里是 **C（无条件）**；受保护分支的拦截写在工具体里，
错误码 `BRANCH_PROTECTED`，**不进 `asksFor`**。`asksFor` 只列闸门层能判定的条目（§3）。

### 1.3 `gh_issues` · `update` 非关闭态从「完全免审」收紧为 C

基线 `lib/tools.mjs:919-934` @ v0.10.2：只有 `state === 'closed'` 才要求 `confirm`（:922），
改 title/labels/assignees/milestone **既不问也不要 confirm**。基线 `lib/approval.mjs:92` @ v0.10.2
也只对 `state === 'closed'` 返回 intent。

**已按本节要求落地**：`lib/tools-repo.mjs:168-171` 现在**任何 `update` 都要 `confirm`**
（`if (args.confirm !== true) throw needConfirm('修改 issue')`），该处注释明写
「0003 §1.3: every update needs confirm, not only a close」。判定表侧对应 `lib/destructive.mjs:241-252`
的 `gh_issues#update` 行（level `C`、`gate: false`）。**契约的现状段到此为基线描述，代码已收紧。**

**决定**：非关闭态的 `update` 提为 **C**（要 `confirm: true`，不问）。
理由：改 labels / assignees / milestone 会改变别人的工作队列（取消指派等于把 issue 从别人手里拿走），
现状完全无控制与「所有写都过闸门」的设计意图不符；而它可撤销（再 update 一次），
所以**不问**，只加 `confirm`。这一条是本表相对现状**唯一的功能收紧**。

### 1.4 `gh_pulls` · `review` 的 `APPROVE` / `REQUEST_CHANGES` 定为 C

基线 `gh_pull_review`（`lib/tools.mjs:872-895` @ v0.10.2）不在 `DESTRUCTIVE_TOOLS`，只有 description 里
一句软提示（:875）。`APPROVE` 会放行一个 PR 的合并，`REQUEST_CHANGES` 会挡住它。

**已落地**：`gh_pulls#review:event=APPROVE|REQUEST_CHANGES` 现为 `lib/destructive.mjs:253-262`
的一行（level `C`、`gate: false`），因此**不进 `asksFor`**（`asksForEntries` 只收 `level === 'A' && gate === true`），
但已进判定表；工具侧 `confirm` 检查在 `lib/tools-repo.mjs:238-241`。

**决定**：这两个 event 定为 **C**（`confirm: true`，不问）。理由：
可撤销——再提一条相反 event 的 review 即可（GitHub 允许对同一 PR 多次提交 review），
且撤销动作本身不是破坏性动作。恒问会训练盲批。`event=COMMENT` 保持免审。

### 1.5 `gh_repos` 的六个写入：一个 A（删仓）+ 五个 C（都可一条命令撤回）

F-03 / F-04 给 `gh_repos` 加了 10 个 `action`（`0002` §1 第 4 行共 14 个）。判定只分成两类：

**`gh_repos` · `delete` → A**（`lib/destructive.mjs:162-169`）。删仓库**不可恢复**，而本插件没有任何能重建它的工具——这与 §2 第 8/9 行的判据一致（「GitHub 有端点但本插件没工具」时，撤销只能在工具外手工做）。

**其余五个写入 → C**（`lib/destructive.mjs:274-283`，一个 `.map()` 展开成五行，因为 `matches()` 按 `tool` + `action` 定位）：

| action | 为什么是 C 而不是 A |
|---|---|
| `create` | 追加式；只能建在自己账号下，撤回就是 `delete` |
| `update` | 改名 / 描述 / 可见性 / 归档，写入时回传旧值，写回即撤销 |
| `default-branch` | 回传 `previous`，切回即撤销 |
| `branch-delete` | 提交仍在（按 sha / reflog 可取），重建 ref 即撤销 |
| `tag-delete` | 同上 |

**它们都 `gate: false`**，因此不进 `asksFor`；C 级的意义是「进表但不问」，让 `levelOf()` 有记录，
而 `confirm: true` 由工具体自己要求。**恒问会训练盲批**——这五条都有一条命令的撤回路径，
与 §1.4（`gh_pulls` · `review`）同一条推理。

**两个刻意免审的读/追加动作**（判定表**无对应行**）：
- `tags` / `protection` —— 读
- `branch-create` / `tag-create` —— 追加式写，与 `gh_issues` · `create`、`gh_pulls` · `create` 同档。
  **它们的撤销落在 `branch-delete` / `tag-delete` 上，不是落在创建上**；对创建动作问「要不要撤销」
  是问错对象——§1.6 对 `gh_batch` · `op=reopen` 用过同一条判据。

**一条必须先判连接类型的缺口**：`gh_repos` · `create` 调的是 `POST /user/repos`，GitHub **不对
App 安装令牌开放该端点**（结构上不可用，不是权限不足）。所以工具体在发请求**之前**判连接类型，
App 令牌下直接抛 `PAT_REQUIRED` 并写明补救路径；面板在 App 连接下渲染**静态说明 + 两个真实入口**
（去连接方式设置 / 去 GitHub 网站新建），**不渲染灰按钮、不用 tooltip 假装「缺一个权限」**——
按 §7 的 UI 纪律，把「做不到」画成一个点不动的按钮，比明说做不到更糟。

---

### 1.6 `gh_batch` 从「整工具 ask」拆成按 `op`

现状 `lib/approval.mjs:97-104`：只要 `confirm === true`，**任何 `op`** 都返回 intent
（reason 里才带上 `op` 文本）。于是 `op=reopen`（把 issue 重新打开）、`op=label`、`op=comment`
都会被弹审批卡——这是**误判**：

- `op=reopen` 本身就是 `op=close` 的撤销动作（§2 第 5 行），问它等于问「要不要撤销」；
- `op=label` 可撤销（再跑一次 `op=label` 覆盖，`lib/gh.mjs:1101` 的 `POST /issues/{n}/labels`）；
- `op=comment` 是追加式写。

规模风险由三处既有机制兜住，不需要靠审批卡：`targets` 上限 50 且超限**抛错**
（`lib/gh.mjs:1078-1082`）、写节流 1/s（`lib/idempotency.mjs:56`）、
逐项结果进 `results`（`lib/gh.mjs:1116-1119`，`ok: false` 不中断其余项）。

**决定**：`op ∈ {close, rerun}` → **A**；`op ∈ {label, comment, reopen}` → **C**。
`reason` / `displayReason` 必须带上 `op` 与目标数（沿用 `lib/approval.mjs:99-103` 的句式）。

### 1.7 `gh_approvals` · `approve` 绝不重复 ask

`gh_approvals` · `approve` 执行的是**已经被批过的提案**。若它自己也进 `asksFor`，
用户会为同一件事点两次（`lib/approval.mjs:10-12` 明确说「自己调 `ctx.approval.request()`
会问两次」）。

**决定**：`gh_approvals` · `approve` 的等级 = **被批提案的等级**（只可能是 A），
但它在闸门层**返回 `{ kind: 'allow' }`**，且**不出现在 `asksFor`**。
审计行的 `approval` 字段写 `proposal:<id>`（见 `0004` §5），而不是 `allowed-once`。

---

### 1.8 `gh_files` · `delete` / `commit` 是 C：删除可由旧 sha 与旧文本写回

F-05 给 `gh_files` 加了两个写入：`delete`（`lib/gh.mjs:932-956`）与 `commit`（`:957-1015`，
一次 tree 提交，可同时含新增 / 删除 / 重命名）。

**两者都是 C，`gate: false`**，因此不进 `asksFor`。判据是 §2 的第 7 行：文件内容可由
`action=read` 取回旧 `sha` + 旧文本后写回，删除与重命名都不销毁内容——
`rename` 复用旧 blob 的 `sha` 与 `mode`，不重传字节；被删文件的 blob 仍在对象库里，
按 sha 可取，重建路径即撤销。

**一个比等级更重要的性质：删除与批量提交都强制带 `sha`。**
`deleteFile()` 在没有 `sha` 时抛 `INVALID`（`lib/gh.mjs:934`）；`commitFiles()` 在**创建任何
blob 之前**先校验 `deletes[]` 与 `renames[]` 的每一个 `sha`（`:982-983`，校验在 `:1001` 的
tree 提交之前），所以任一条 stale 时整批**零写**——不会出现「改了一半」。
这不是审批能替代的保护：`confirm: true` 只能证明调用方想写，`sha` 才能证明它要写的是
自己读到的那一版。`REF_CONFLICT` 因此比审批卡更常拦住真实事故。

**`commit` 为什么不实现成「复用 `pushFiles`」**：`pushFiles`（`lib/publish.mjs`）是**整目录同步**
语义——它会把远端「未列出的文件」全部删掉。对 2–3 个文件的定点提交，复用它会删掉仓库其余文件。
共享的低层原语在 `commitBatches` 里与 chunk / resume / diff / mode 校验缠在一起，
抽出来只会让只剩 37 行的 `publish.mjs` 变长，故这里按 4 条 Git Data API 直写。

---

### 1.9 `gh_pulls` · `thread-resolve` 是 C，且这是 `lib/threads.mjs` 里唯一的 GraphQL 写

> **F-12 之后不再是全仓唯一**：`lib/discussions.mjs` 是第二处说 GraphQL 的文件（`0002` §8.3、本文件 §1.13），
> 两处的例外口径完全相同——只经 `gh.call()`，`scripts/gates.mjs` 的 `transport.request(` 白名单不因它们扩大。

F-06 给 `gh_pulls` 加了 `thread-resolve` 与 `thread-reply`，给 `gh_issues` 加了 `detail`。

**`thread-resolve` 是 C**（`lib/destructive.mjs:285`，`gate: false`），不进 `asksFor`。
判据是**存在撤销动作**：GitHub 的 review thread 只有 GraphQL 一对 mutation——
`resolveReviewThread` 与 **`unresolveReviewThread`**（REST 没有对应端点）。
unresolve 存在 ⇒ 可撤销 ⇒ 按 §2 的判据是 C 而不是 A。另外 resolve 只是旗标，
**不删除任何评论**，讨论内容完整保留。

**`thread-reply` 免审**（判定表无对应行），与 `gh_pulls` · `comment` 同类：追加式写，作者可删。

**`detail` 是读**，不进表。`gh_issues#detail` 的「时间线与评论」是一个答案：
评论就是 timeline 里的 `commented` 事件，`commentCount` 用来判断是否被 100 条截断。
`gh_pulls#detail` **保持唯一名字**，review threads 并进同一答案（`reviewThreads[]`
同时带 `PRRT_` 线程 id 与 REST 整数评论 id，因为 resolve 要前者、reply 要后者）。

**GraphQL 写进判定表之后，审计行必须能分辨 mutation。** `/graphql` 的路径不携带动作，
`call()` 原样写 `POST /graphql` 会让 resolve 与任何其他 mutation 在审计里不可区分。
因此 `call()` 增了两个**默认值等于今天行为**的选项（没有放松任何检查）：
- `capability`：`/graphql` 无法由路径分类，由调用方指定（这里是 `pullWrite`）
- `label`：审计行的 `action` 写成 `POST graphql resolveReviewThread`

**一条必须记住的失败模式**：GitHub 对非法 mutation 回 **HTTP 200 + `errors[]`**。
按 HTTP 状态判成败会留下一条 `ok: true` 的审计行——一次被拒绝的 resolve 显示成成功。
`call()` 现已把「2xx 但 `data.errors` 非空」判为失败（写 `ok: false` + `detail: 'graphql errors'`，
抛 `INVALID`）。这与 `0006` §2.7 对 F-12 的要求是同一条，只是这里先用上了。

---

### 1.10 标签与里程碑：删除是 A，增改是 C

F-11 给 `gh_issues` 加了 7 个 `action`。分成两类，判据只有一条：**删掉之后，有没有一条命令能回到原状**。

**`label-delete` 是 A**（`lib/labels.mjs:113-128`）。重建同名同色只恢复**标签本身**，
不恢复**关联**：`DELETE /labels/{name}` 会把这个标签从所有打了它的 issue 上摘掉，
而它回 **204 无 body**——不告诉你哪些 issue 受影响。所以实现**先读后删**：
先 `GET /issues?labels={name}&state=all&per_page=100` 记下受影响的 issue 号，再发 DELETE。
那份清单是「重建标签 + 逐个重新打上」这条 undo **唯一能依据的起点**，
因此答案里回 `affectedIssues`，并如实标注 `affectedTruncated`（`/issues` 只有一页 100 条，
不许假装完整）。

这不是「能不能救」的问题，是「**知道要救什么**」的问题。一次 DELETE 可能静默改变
上百个 issue 的分类，而调用方连清单都拿不到——这正是 A 级该问的场景。

**`milestone-delete` 是 A**。GitHub 把它从所有 issue 上摘掉，**不留成员记录**，
而且编号**不复用**（重建得到的是新编号，任何引用了旧编号的地方全部失效）。
与 `label-delete` 同一条推理，且更差：连「同名重建」都不能还原引用。

**四个增改是 C**：`label-create`（`DELETE` 即撤销）、`label-update`
（名称 / 颜色 / 描述一个 `PATCH`，写回旧值即撤销）、`milestone-create`、
`milestone-update`（改标题 / 描述 / 截止日，写回旧值即撤销）。

**`milestones` 是读**，带进度（`open_issues` / `closed_issues`），不进表。

---

### 1.11 合并门禁：`gate` 是读，`draft` 是 C，`update-branch` 与 `revert` 是 A

F-08 给 `gh_pulls` 加了 4 个 `action`。

**`gate` 是读，不进表**。它把散在三处的信息合成一个判定：
- **checks 三态**：`success` / `failure` / `pending`。**没有任何 check 也是 pending**，
  不是 success——「没跑过」和「跑过了」不能同色。失败的 check 要**自己报名**
  （`blockers` 里带 check 名），否则调用方只知道「不能合」，不知道是谁挡的。
- **`mergeable` / `mergeable_state`**：`dirty` 即冲突。
- **draft 状态**。

输出是 `canMerge` / `blockers` / `advice` 三件，不是把 raw JSON 丢回去。

**`draft` 是 C**。GraphQL `convertPullRequestToDraft` 与 `markPullRequestReadyForReview`
**互为撤销**，`confirm` 是全部控制。审计行的 `label` 必须写各自的 mutation 名
（见 §1.9 的同一条要求），否则两条相反的动作用在审计里长得一样。

**`update-branch` 是 A**。`PUT /pulls/{n}/update-branch` 把 base 合进 head——
这是**一次真合并写入**，产生新提交历史。撤销需要把这个分支的 ref 指回旧 sha，
而**本插件没有任何写 ref 的能力**（`gh_repos#branch-create` 只能在旧 sha 上**新建** ref，
不能移动一个已存在的 ref）。对照 §1.5：`branch-delete` 判 C 恰恰因为 branch-create
能在旧 sha 上重建——**同一把尺子，两个不同答案**，差别就在「能不能把 ref 放回原位」。

**`revert` 是 A**。它产生一个新 commit，再 revert 一次是「撤销的撤销」——
得到的是第三个 commit，不是原状。按 §2 的判据，这不是撤销路径。

**一条实现约束（也是它判 A 的依据之一）**：`revert` 只在**被合并的 commit 仍是 base
顶端**时成立（`git revert -m 1` 的等价条件）。base 已经越过时**拒绝**，不静默丢掉后续提交；
拒绝时指路 `gh_commits#diff` + `gh_files#commit` 的手工路径。

---

### 1.12 `gh_repos` 的 secrets / variables：一个 A（删密钥）+ 两个 C（值可先读）

F-07 给 `gh_repos` 加了 5 个 `action`。判据仍是 §2 那一条：**删掉之后，有没有一条命令能回到原状**。

**`secret-delete` 是 A，而且比 §1.10 的 `label-delete` 更硬。**
GitHub **结构上从不回传 secret 的值**——`GET /actions/secrets` 只给 `name` / `created_at` / `updated_at`。
所以删掉之后：值**读不出来**（结构性），而**写只能写你不知道的新值**——旧值没有任何一方拿得到。
`label-delete` 至少还能按名字重建标签，只是丢关联；secret 是**连值都没了**。

**这条不是临时判定。** `secret-set` 现在已经有了，它**仍然是 A**——
因为**写入不需要知道旧值，恢复却需要**。「能不能撤销」取决于**旧状态是否可获取**，
而不是「新状态是否可写入」。这是两条独立的能力。

**`variable-set` 与 `variable-delete` 是 C**，因为值在删改之前读得出来：
- `variable-set` 实现成「先 `GET` 单值 → 再 `PATCH`」，把 `previous` 回给调用方
  （与 `gh_repos` · `default-branch` 回 `previous` 同一个做法）
- `variable-delete` 删前把值读出来，作为 `previous` 回传；`variable-set` 写回即恢复
- 变量不存在时**先拒**（`NOT_FOUND`，零 DELETE），所以打错名字不会在审计里留一条失败写

**`secrets` / `variables` 是读**，不进表。但要注意两者的**语义差别**，这在工具描述里必须写清：
**变量是明文设计**——GitHub 列表就回 `value`，网页对任何可编辑者都显示。
需要保密的值必须用 secret，而 secret 的写入本 build 不支持。用户最容易在这里放错东西。

**`secret-set` 现在有了，实现代价要先说清**：GitHub 只接受用仓库公钥加密的 `encrypted_value`，
即 libsodium **sealed box**（X25519 + XSalsa20-Poly1305）。**Node 的 `crypto` 没有 XSalsa20 / HSalsa20 / Poly1305**
（实测：X25519 有、`chacha20-poly1305` 有，但那不是 NaCl 的 `secretbox`），而本包零运行时依赖，
不能引 `libsodium-wrappers`。所以 `lib/nacl-sealed.mjs` **手写了**整套原语。

#### 这层加密的外部证据到哪里为止

诚实地分开两层，**不要混成一句「已验证」**：

| 层 | 证据 |
|---|---|
| secretbox（XSalsa20 + Poly1305 + tag 位置） | **libsodium 公开向量逐字节相等**（`test/default/secretbox.c` / `.exp`） |
| X25519 → HSalsa20 派生 + box | **公开向量**：`HSalsa20(X25519(alicesk,bobpk), 0) == firstkey` 精确成立 |
| BLAKE2b-512 | RFC 7693 附录 A 公开向量 |
| **BLAKE2b-24**（seal 的 nonce 派生） | **无公开向量**，只有跨实现证据（CPython `hashlib.blake2b(digest_size=24)`） |
| **sealed box 的拼装本身** | **无端到端公开向量**。构造取自 libsodium `crypto_box_seal.c` 源码：`nonce = BLAKE2b-24(epk‖pk)`、`ct = epk‖secretbox` |

**最后一行是这一层真正的边界。** `epk‖pk` 的**顺序**如果反了，roundtrip **抓不到**——
两边算法一致，会一起错成一样。所以「GitHub 服务端能解开」这件事**只有源码作依据，没有实测**。
要变成实测，需要一次带真实仓库的 `secret-set` + 一次读它的 workflow。

**`secret-set` 的两行判定**（`0003` §1）：`overwrite: true` 时 **A**，否则 **C**。
名字是否已存在要一次 `GET` 才知道，闸门看不到——所以这条条件住在工具体里（与 §1.2 的 `BRANCH_PROTECTED` 同款）：
工具体在名字已存在且没有 `overwrite` 时抛 `SECRET_EXISTS` 并**零写入**，
报错文案必须说清「覆盖会永久丢失当前值且无法恢复」。
`exec.arguments` 里一旦出现 `overwrite: true`，闸门就能判了——这就是它为什么能进表。

**值只进返回值，不进审计**。`writeAudit()` 记的是 `METHOD pathname`，**没有 body**；
所以 `PATCH .../actions/variables/REGION` 这条审计行带的是名字（名字本来公开），值一个字节都没有。
`secrets` 的投影是**逐字段写**（`name` / `createdAt` / `updatedAt`），不展开响应对象——
这样 GitHub 哪天多回一个字段也不会顺手漏出去。

---

### 1.13 F-12：讨论与 Gist 的八行判定（讨论关是 A、Gist 删是 A，其余 C 或免审）

F-12 给工具面加了第 19/20 个工具（`0002` §8）：`gh_discussions`（5 个 action，全走 GraphQL）与
`gh_gists`（5 个 action，全走 REST，且必须用户令牌）。**本轮把 `gh_discussions` 的枚举从 5 个扩到 7 个**
（`create` / `delete`），这两条的判定在本节末尾补上；`gh_projects` 的 4 行在 **§1.14**。判据仍是
§1.10 / §1.12 那一条：**删掉之后，有没有一条命令能回到原状**；这里多出来的一层是「动作能不能被闸门看到」——
GraphQL 的动作藏在 body 里，所以它必须是**声明在 schema 里的 `action`**，`cond` 才能判（`0006` §2.1）。

**`gh_discussions` · `close` → A**。`closeDiscussion` 把讨论从 open 列表里摘掉：对仓库的社区来说
它和「关 issue」是同一件事（§1.3），而**撤销动作 `reopenDiscussion` 存在却没暴露成 action**。
按 §2 的判据这不是撤销路径 ⇒ A，代价是 `asksFor` 里多一条 `gh_discussions#close`。
**若下一批把 `reopen` 加进来，这条必须同时降到 C，并且要在同一个 diff 里改 §1、§3.2 与
`scripts/acceptance.mjs` 的 `expected`**——否则 §3.3 的「`asksFor` 与 `decide()` 同源」会在
「表说 A、代码却能撤销」之间留下一道说不清的缝。

**`gh_discussions` · `answer` → C**。`markDiscussionCommentAsAnswer` 可以换：再 `answer` 另一条即可，
`unmarkDiscussionCommentAsAnswer` 也存在（未暴露）。标一条答案不删任何内容，所以只要 `confirm`。
**两条实现约束**：① `answer` 先读当前 `answer`，把 `previousAnswerId` 回给调用方——撤销路径的起点
由写动作自己留下，与 `gh_repos` · `default-branch` 回 `previous` 同一条做法；② 分类不可作答
（`category.isAnswerable === false`）时 GitHub 回的是 GraphQL 错误 ⇒ `call()` 判成 `ok: false` 并抛
`INVALID`（`lib/gh.mjs:350-354`），不会留一条成功的审计行。

**`gh_discussions` · `comment` 免审**（判定表无对应行）：`addDiscussionComment` 是追加式写，与
`gh_pulls` · `comment`、`gh_issues` · `comment` 同档，作者自己可删。它接受 `idempotencyKey`
（`0006` §2.6 的 `dedupeKey('graphql', [operation, canonical(variables)])`）。

**`gh_discussions` · `create` 免审**（判定表无对应行，本轮加的第 6 个 action）：`createDiscussion` 是
追加式写，与 `gh_pulls` · `comment` / `gh_issues` · `comment` / `gh_discussions` · `comment` 同档。
新建的讨论在任何列表里都是一个**新条目**，撤销是「删掉它」，而删除本身是 A 级（下一段）——
**对创建问「要不要撤销」是问错对象**，§1.5 对 `branch-create` / `tag-create` 用的是同一条判据。
它接受 `idempotencyKey`，语义与 `comment` 相同。

**`gh_discussions` · `delete` → A**（本轮加的第 7 个 action）：`deleteDiscussion` 把**整条讨论连同
全部回复一起删掉**，GitHub **没有恢复端点**。对照上一段的 `close`：关闭至少还能在网页上 reopen，
而删除之后**连 reopen 的对象都不存在了**。按 §2 的判据这不是撤销路径 ⇒ A，代价是 `asksFor` 里再多一条
`gh_discussions#delete`。`displayReason` 必须原话写出「连同该讨论的**全部回复**一起删除」，
别让人以为只是隐藏——这是本工具里唯一一条「删的东西比调用方看到的多」的动作。
**未核实**：`deleteDiscussion` 的输入与返回形状（`0002` §8.8 最后两行）。

**`gh_discussions` · `list` / `detail` 是读。** 它们走 GraphQL `query`，所以 `kind: 'query'` **必须**
被 `call()` 当成读（`0006` §2.2、`0002` §8.3 第 1 条）：不写审计行、不做 `readOnly` 拒绝、不查能力位。
这一条不是优化——现状 `isWrite` 是 `method !== 'GET' && method !== 'HEAD'`（`lib/gh.mjs:211`），
不做的话 `readOnly: true` 下这两条读会被 `READ_ONLY` 拒掉，功能直接不可用。

**`gh_gists` · `delete` → A**。`DELETE /gists/{id}` 回 204 无 body，GitHub **没有恢复端点**：gist 的
历史版本随它一起消失（被 fork 出去的不受影响，它们有自己的 id）。这与 §1.5 的 `gh_repos#delete` 同一条
推理，但**危害面小得多**（没有 issue / release / Actions 历史连带消失），所以审批卡的 `displayReason`
必须把这句话写清楚，别让人误以为「删的是整个账号的仓库」。

**`gh_gists` · `create` → C**。追加式写，撤销就是 `delete`（工具内存在，虽然是 A 级），与
`gh_repos#create`（§1.5）同档。**但 description 必须原话写「secret gist 不是私密」**：`public: false`
只是不进列表、不被搜索，拿到链接的人都能看——这是最容易把密钥贴上去的一处（`0002` §8.2 第 4 条）。

**`gh_gists` · `update` → C**。`PATCH /gists/{id}` 能改描述、改文件内容、**删文件**（`files: null`）。
所以实现成「先 `GET` 读旧内容 → 再 `PATCH`」，把 `previous` 回给调用方，与 `gh_repos` · `variable-set`
同一个做法：**能读回来 ⇒ C**。

**`gh_gists` 的五个 action 都先判连接类型**：gist 属于用户账号，App 安装令牌在结构上做不了
（`0002` §8.2 第 2 条）。App 连接下直接抛 `PAT_REQUIRED` 并写明补救路径，**不发一个注定失败的请求**。
这与 §1.5 给 `gh_repos` · `create` 定的做法一致；闸门管「连接能不能写」，这个检查管「这个令牌能不能写」。

#### 行预算：5 行怎么放进只剩 14 行的表

`lib/destructive.mjs` 实测 **536/550**（`scripts/check.mjs:371`），只剩 14 行；本批新增 **2 A + 3 C**。
按现有「每条 A 行自带 `intent` 闭包」的写法，两条 A 就要 16–20 行，**必然超**；而
`scripts/check.mjs:362-370` 的注释已经把出路写好了：**把文案与字段当数据，用循环构造闭包**。

**本批定稿**：新五行写成**数据行**（`[tool, action, level, display]` 数组 + 一个 `map`），
与 §1.5/§1.11 已有的 `.map()` 行同款，**实测 13 行**，文件落在 **549/550**（没有抬上限，也没有余量了）。

| 行 | 档 | `gate` | `confirm` | `intent` |
|---|---|---|---|---|
| `gh_discussions#close` | A | `true` | `true` | 数据行里的 `display(args)` |
| `gh_gists#delete` | A | `true` | `true` | 同上 |
| `gh_discussions#answer` | C | `false` | `false` | `() => null` |
| `gh_gists#create` | C | `false` | `false` | `() => null` |
| `gh_gists#update` | C | `false` | `false` | `() => null` |

**一条实现陷阱**：`gh_gists` 的两行没有 `owner`/`name` 可拼（gist 是用户级的），`displayReason` 必须用
`gistId`，**不要复用 `subject(args).label`**——它对 gist 返回空串，审批卡会变成「删除空的东西」。

**只把新行数据化，不动 19 条历史行的闭包**：D6 是一次独立重构（要逐条验证 19 条 `intent` 的文案），
与「加两个工具」混在一个 diff 里就是两个互不相干的风险。**若实测仍超 550**，同一批内抬到 570 并在
`scripts/check.mjs` 里登记理由；**D6 仍留在待办**，不因为这次抬过一次就算做完。

`test/destructive.test.mjs:83-85` 的计数同步改成 **`A 23 / inherit 1 / C 27`**（本轮：`gh_discussions#delete`
与 `gh_projects#remove` 两条 A，`gh_projects#add` 与 `gh_projects#set-field` 两条 C，判据见 §1.14）。

### 1.14 Projects v2 与「删讨论」：本轮四条新行（`remove` 与 `delete` 是 A，`add` 与 `set-field` 是 C）

> **状态：待编码。** 表先落，代码由编码线按本节实现：`lib/destructive.mjs` 的 4 行照 §1.13 已落地的
> **数据行形状**追加（`['tool','action','level', display]` 数组 + 一个 `map`，现状见 `lib/destructive.mjs:358-370`），
> `test/destructive.test.mjs:83-85` 的计数同批改成 `A 23 / inherit 1 / C 27`。**本节不写「已验证」。**

判据没有新增：仍是 §1.10 / §1.12 那一条「**删掉之后，有没有一条命令能回到原状**」，以及 §1.12 的补强版——
**「能不能撤销」取决于旧状态是否可获取，而不是新状态是否可写入**。Projects 的三条 mutation 正好各撞上一个边界。

**`gh_projects` · `remove` → A。** `deleteProjectV2Item` 删掉的是**项目里的这一条**，`issue` / `PR` 本体还在
（所以它与 §1.5 的 `gh_repos#delete` 危害面差得很远）。但**它承载的字段值（状态 / 迭代 / 自定义字段）
随 item 一起消失，且删后不可读回**：`list` 只能列出**仍然存在**的 item，删除之后没有任何端点能告诉你
「这一条原本在哪一列、属于哪个迭代」。撤销要「重新 `add` 同一条 content，再逐个 `set-field` 写回」，
而写回所需的旧值在删的那一刻**只有调用方手上那一份快照**。按 §1.12 定下的判据这不是撤销路径 ⇒ **A**：
`confirm: true` + 审批卡双控，`asksFor` 里多一条 `gh_projects#remove`。

**一条硬实现要求**：`remove` 必须在答案里回**被删 item 的 `fieldValues` 快照**（字段名 + 值，`previous`）。
这份快照是「重新 `add` + 逐个 `set-field`」这条 undo 唯一的起点——与 §1.10 的 `label-delete` 先读后删
同一条做法：**知道要救什么**比「能不能救」更早决定档位。快照取不到就**不删**（`NOT_FOUND`，零写入），
不许「先删了再说」。

**`gh_projects` · `set-field` → C，且必须回 `previous`。** 改字段值本身可逆：写前读旧值，答案回
`previous`（`{ field, value }`），把 `previous` 再 `set-field` 一次即撤销，而撤销动作本身不删除任何东西。
**旧值可读回是它能落 C 的唯一理由**——与 §1.12 的 `variable-set`、§1.13 的 `gh_gists#update`、
`gh_repos` · `default-branch` 同一条推理（`0002` §8.10.5 把这句话写进了工具契约）。读不到旧值就拒
（`NOT_FOUND`，零写入），**不做「读不到就当没有旧值」**：那会让 `previous` 变成一个看起来合法的 `null`。

**`gh_projects` · `add` → C。** 追加式写，撤销 = `remove` 那个 item（工具内存在，虽然是 A 级），
与 §1.5 的 `gh_repos#create`、§1.13 的 `gh_gists#create` 同档。**一条未核实的副作用**：同一 content
重复 `add` 是否得到第二个 item（`0002` §8.10.6），所以本轮**不做**「`add` 之前先 `list` 一次判存在」
那种实现——那会把一次写变成 N 次读，且 items 有分页；去重靠 `idempotencyKey`
（`dedupeKey('graphql', [operation, canonical(variables)])`，`0006` §2.6）。

**`gh_projects` · `list` 是读，无行。** 它走 GraphQL `query`，`kind: 'query'` 必须被 `call()` 当成读
（`0006` §2.2、`0002` §8.10.3）：不写审计行、不做 `readOnly` 拒绝、不查能力位。不做的话
`readOnly: true` 下这个工具唯一的读入口直接不可用——与 §1.13 对 `gh_discussions` · `list` 的要求同款。

**能力位不是本节的判据，但与本节的档位互相独立。** 三条 mutation 的 `capability` 都是已有的
`repoWrite`（`0002` §8.10.4，**不新增** `projectWrite`）：**档位说的是「要不要问人」，capability 说的是
「连接能不能写」**，两者都成立才算一次写成功。App 缺 Projects 权限时，A/C 的审批卡照弹，只是最后一步
会被 GitHub 的 GraphQL 错误挡住（`ok: false` + `INVALID`），**不会**留一条成功的审计行、也不会让提案账本
记成 `done`（`0006` §2.7）。

#### 行预算：4 行放进 D6 之后的余量

D6（把 19 条历史行的 `intent` 文案与字段数据化）**已在本轮完成**，`lib/destructive.mjs` 从 549 行降到
**≤500**（上限仍 550，`scripts/check.mjs` 的 `LINE_LIMITS` 不动）。本节 4 行 = **2 A + 2 C**，照 §1.13 的
数据行形状追加（A 行带 `display(args)`，C 行 `display` 为 `null`），约 6 行 + 一个 `map` 的构造，
**不抬上限**。

| 行 | 档 | `gate` | `confirm` | `intent` |
|---|---|---|---|---|
| `gh_discussions#delete` | A | `true` | `true` | 数据行里的 `display(args)` |
| `gh_projects#remove` | A | `true` | `true` | 同上（对象是 **item**，不是 issue，见下一条陷阱） |
| `gh_projects#add` | C | `false` | `false` | `() => null` |
| `gh_projects#set-field` | C | `false` | `false` | `() => null` |

**一条实现陷阱**：`gh_projects#remove` 的 `displayReason` **不能用 `subject(args).label`** 了事——
它给的是 `owner/name#number`，而 remove 的操作对象是 **item**，不是 issue，两者会错位。必须写
`项目 <project> 的条目 <itemId>`（`0002` §8.10.2 的 `itemId` 契约）。这与 §1.13 给 `gh_gists` 记的
是同一条坑（没有 `owner`/`name` 可拼）：**审批卡上写错对象，比不写更糟**。

**计数**：本节 2 A + 2 C，连同 §1.13 的两条（`close` / `delete` 的口径见 §1.13），合计
**A 23 / inherit 1 / C 27**；`asksFor` **23 条**（新增 `gh_discussions#delete` 与 `gh_projects#remove`，
位置见 §3.2）。`test/destructive.test.mjs:83-85` 与 `test/approval.test.mjs:199-225` 同批改。

---

## 2 撤销能力矩阵

「撤销是否破坏性」列回答的是：**撤销这个动作本身在 §1 表里是哪一档**。

| # | 破坏性动作 | 能否撤销 | 怎么撤销 | 撤销是否破坏性 |
|---|---|---|---|---|
| 1 | `gh_pulls#merge` | **否** | GitHub 没有 unmerge。只能 `git revert` 后开新 PR——需要 git，而**本插件不依赖本机 git 二进制**（`lib/gh.mjs` 与 `lib/oauth.mjs` 里没有任何 `child_process` 调用），撤销只能在工具外手工做 | 工具外；revert 提交改写默认分支，本身是破坏性 |
| 2 | `gh_actions#rerun` | **否** | 重跑已发生，产物已生成。无法「取消一次已完成的运行」 | — |
| 3 | `gh_actions#dispatch` | **否** | workflow 已入队。GitHub 支持 `POST /actions/runs/{id}/cancel`，但本插件无此工具（`lib/gh.mjs:1281-1431` 的返回 API 里没有；全文件 `cancel` 零命中） | 工具外 |
| 4 | `gh_issues#update:state=closed` | **部分** | `gh_issues#update` 带 `state=open` | **C**（非破坏性）。但 `state_reason` 不会被恢复：`updateIssue` 的键白名单含 `state_reason`（`lib/gh.mjs:1350`），而 `PATCH state=open` 不会带回原值——`completed` / `not_planned` 会丢 |
| 5 | `gh_batch:op=close` | **是** | `gh_batch` 带 `op=reopen`；**只重开 `results` 里 `ok: true` 的项** | **C**（非破坏性） |
| 6 | `gh_batch:op=rerun` | **否** | 同第 2 行 | — |
| 7 | `gh_files#write`（受保护分支） | **是**（**但不在撤销窗口内**，见下） | `gh_files#read` 取回旧 `sha` + 旧文本，再 `gh_files#write` 写回。**这是工具外的手工路径，撤销窗口不覆盖它** | **C**（同一工具；但若分支仍受保护，工具层会再抛 `BRANCH_PROTECTED`，§1.2） |
| 8 | `gh_releases#create` | **否（工具内）** | GitHub 有 `DELETE /repos/{o}/{n}/releases/{id}`，本插件**没有**对应工具 | 工具外 |
| 9 | `gh_releases#asset` | **否（工具内）** | `DELETE /repos/{o}/{n}/releases/assets/{id}`，本插件无此工具 | 工具外 |
| 10 | `plugin_release#asset` | **否（工具内）** | 同第 9 行 | 工具外 |
| 11 | `plugin_publish#publish` | **部分** | 文件部分：再发一次 `publish`，`pushFiles` 会删除远端过期文件（`lib/publish.mjs:395-397` 的 `stale` / `deleted = stale.length`，过滤谓词在 `:533`）；Release 与 topic 已创建，需手工删 | 撤销 = 再跑一次 A 级动作 |
| 12 | `plugin_publish#resume` | **部分** | 同第 11 行；`resume` 只补未完成的批次（`lib/publish.mjs:426` 的 `resumeFrom`） | 同上 |
| 13 | `plugin_release#npm_publish` | **npm 侧否** | npm unpublish 有 72 小时窗口且需 npm 账号；本插件不碰 npm、不存 npm token。workflow 文件的写入可撤销（`gh_files#write` 写回旧内容） | workflow 部分：**C**；npm 部分：不可撤销 |
| 14 | `gh_approvals#approve` | **否** | 执行已发生。**执行前**的撤销是 `gh_approvals#reject` | `reject` 是 **—**（免审） |
| 15 | `gh_repos#delete` | **否（工具内）** | GitHub 没有「恢复已删仓库」的端点——没有 undo，也没有 soft-delete 窗口。删除会连 issues、PR、releases、Actions 历史与所有 ref 一起消失 | 工具外；本插件无重建工具，也没有任何 A 级动作能撤回它 |
| 16 | `gh_issues#label-delete` | **否（完整）** | 重建同名同色只恢复标签本身。`DELETE /labels/{name}` 回 204 无 body，不返回受影响的 issue；实现先读后删并把清单回给调用方，但「逐个重新打上」要 N 次 `gh_issues#update`，且只覆盖那一页 100 条 | 工具外；手工重建 + 逐个重打 |
| 17 | `gh_issues#milestone-delete` | **否** | GitHub 把它从所有 issue 上摘掉且**不留成员记录**；编号**不复用**，重建得到新编号，引用了旧编号的地方全部失效 | 工具外 |
| 18 | `gh_pulls#update-branch` | **否（工具内）** | 撤销要把该分支的 ref 指回旧 sha，而本插件没有移动已有 ref 的能力（`branch-create` 只能新建 ref，不能移动）。见 §1.11 | 工具外（`git reset` + push --force，本身改写历史） |
| 19 | `gh_pulls#revert` | **否** | 产生新 commit；再 revert 一次是「撤销的撤销」，得到第三个 commit 而不是原状 | 工具外 |
| 20 | `gh_repos#secret-delete` | **否** | 值封在仓库公钥里、GitHub 从不回传。**`secret-set` 存在也不改变这一点**：它能写一个新值，但旧值谁都不知道——**写入不需要旧值，恢复需要**。只能用手上留的那份值重建 | 工具外；手工重设 |
| 21 | `gh_repos#variable-set` | **是（完整）** | 写前用 `variables` 或 `GET /actions/variables/{name}` 读旧值，`variable-set` 用 `previous` 写回 | `variable-set` 本身（**C**） |
| 22 | `gh_repos#variable-delete` | **是（完整）** | 删除时把值作为 `previous` 回传，`variable-set` 写回即恢复 | **C** |
| 23 | `gh_repos#secret-set:overwrite=true` | **否** | 覆盖销毁的是旧值——GitHub 从不回传，本插件也读不出旧密文，**没有任何一方能把它拿回来**。新建一个不存在的名字不在本行（那是 C） | 工具外；去网页用你手上留的那份值重设 |
| 24 | `gh_discussions#close` | **否（工具内）** | `reopenDiscussion` 在 GitHub 上存在，但**本插件没有暴露 `reopen` action**（§1.13）；工具外的路径是去网页重新打开，讨论内容与答案都不受影响 | 工具外（网页「Reopen discussion」） |
| 25 | `gh_gists#delete` | **否** | `DELETE /gists/{id}` 没有恢复端点。被 fork 出去的副本仍在（它们有自己的 id 与历史），但原 gist 的版本历史随它一起消失 | 工具外；只能用手上留的那份内容重建一个新 gist |
| 26 | `gh_projects#remove` | **否（工具内）** | `deleteProjectV2Item` 只删项目里的那一条，`issue` / `PR` 本体还在；但**字段值（状态 / 迭代 / 自定义字段）随 item 一起消失且删后不可读回**——`list` 只列仍然存在的 item。撤销 = 「重新 `add` 同一条 content + 逐个 `set-field` 写回」，起点只能是 `remove` 答案里那份 `fieldValues` 快照（§1.14） | 撤销由 `add`（**C**）+ 逐字段 `set-field`（**C**）组成，**每一步都不是 A**；但**没有这份快照就撤不回来** |
| 27 | `gh_discussions#delete` | **否** | `deleteDiscussion` 把整条讨论连同**全部回复**一起删掉，GitHub 没有恢复端点。对照第 24 行的 `close`：关闭还能去网页 reopen，删除之后连 reopen 的对象都不存在了 | 工具外；只能凭手上的内容重建（回复的作者与时间无法复原） |

**`ok` 的语义必须写死**（第 5 行）：`runBatch` 的 `results[].ok` 表示**该目标的操作是否成功**，
**不是**「是否需要撤销」。`ok: true` 在 `try` 末尾 push（`lib/gh.mjs:1116`），是**关闭成功**的项；
`ok: false` 在 `catch` 里 push，是**根本没关上**的项。因此撤销必须重开 `ok: true` 的项——
照 `ok: false` 实现会把**从未被关闭**的 issue 重新打开，那是一次 unintended 状态改动，
比「少撤销了几个」严重。实现侧按 `ok: true` 过滤，并用 `runBatch` 自己写出的 `target`
label 回连原 `targets[]`（`${owner}/${name}#${number}`），**不解析字符串**
（`lib/gh.mjs:1138-1151` 的 `undoProposal()`，函数注释写明了理由）。

**这张表要写进 README 的「限制」段**：**23 个** A 级动作里只有 **2 个**能在工具内撤销——
**#4** `gh_issues#update:state=closed` 与 **#5** `gh_batch:op=close`，其中只有 #5 的撤销是完整无损的。

**#26 / #27 也不计入这 2 个，但理由不同**：`gh_projects#remove` 的撤销**确实全在工具内**
（`add` + 逐字段 `set-field`，两条都是 C），但它依赖一份**只在 `remove` 答案里出现过一次**的
`fieldValues` 快照——快照没留存就撤不回来，所以它不是「无条件可撤销」；`gh_discussions#delete`
连可重建的对象都没有（讨论没了，回复的作者与时间也无法复原），是**根本没有**撤销路径。
README 那段必须把这两句分开写，别合并成「都撤不回来」（`0002` §8.10.7）。

**#7 `gh_files#write` 不计入**，尽管本表「能否撤销」列写的是「是」：它在 §1.2 的定稿里是
**C（无条件）**、`gate: false`（`lib/destructive.mjs:230-241` 实测 `level: 'C'`），
而提案只能由 A 级动作创建——`intentFor`（`lib/destructive.mjs:364-369`）只对 `row.level === 'A'`
返回 intent，`lib/panel-routes.mjs:485-495` 据此对非 A 级返回 `400 NOT_PROPOSABLE`。
**因此 #7 永远不会成为一条提案，撤销窗口对它无意义**；本表第 7 行保留的是**工具外的手工撤销路径**
（`gh_files#read` 取旧 `sha` + 旧文本再写回），它仍然有价值，但**与 §7 的撤销窗口无关**。

**「哪些动作落在撤销窗口内」的生成规则与完整推导见 `0004` §7.2**（本表只给结论，不重抄规则）。

---

### 2.1 F1 行能力字段（0.14.0，实现见 `lib/destructive.mjs` 与 `0010`）

每行在判定表记录中新增 `preview`（只读预览文案）、`confirmPhrase`（`confirmName` 必须逐字等于的模板）、`undo`（`full | partial | manual | none`）与 `undoHint`（撤销/备份建议）。**ask 行仍是 confirm 行子集**：23 条 A 行全部要求 `confirm: true` 与 `confirmName`，由 `lib/tools-register.mjs` 统一入口强制。`gh_status.approval.asksFor` 仍为下方 §3.2 的 23 条，不因 preview/confirmName 改名或增减。

| A 级行（`asksFor` 23 条） | confirmPhrase | undo | 说明摘要（`undoHint` 见代码与 0010） |
|---|---|---|---|
| `gh_actions#dispatch` | `owner/name` | `none` | workflow 已入队；本插件无 cancel 工具 |
| `gh_actions#rerun` | `owner/name` | `none` | 已完成运行无法取消 |
| `gh_batch:op=close` | 目标仓库列表 | `full` | 面板提案 5 分钟内可撤销，只重开 ok:true 项 |
| `gh_batch:op=rerun` | 目标仓库列表 | `none` | 批量重跑不可撤销 |
| `gh_discussions#close` | `owner/name` | `none` | 本插件无 reopen action，可到网页重开 |
| `gh_discussions#delete` | `owner/name` | `none` | 无恢复端点，回复/作者/时间无法复原 |
| `gh_gists#delete` | `gistId` | `none` | 无恢复端点，需留存内容手工重建 |
| `gh_issues#label-delete` | `owner/name` | `none` | 重建只恢复标签本身，issue 关联丢失 |
| `gh_issues#milestone-delete` | `owner/name` | `none` | 从所有 issue 摘除且编号不复用 |
| `gh_issues#update:state=closed` | `owner/name` | `partial` | 可重开为 open，原 `state_reason` 不恢复 |
| `gh_projects#remove` | `owner/name` | `partial` | 字段值随 item 消失，可用返回的 `fieldValues` 手工恢复 |
| `gh_pulls#merge` | `owner/name` | `none` | GitHub 无 unmerge，需手工 revert + 新 PR |
| `gh_pulls#revert` | `owner/name` | `none` | 产生新提交，再次 revert 非恢复原状 |
| `gh_pulls#update-branch` | `owner/name` | `none` | 合并提交，无移动 ref 回旧 sha 的工具 |
| `gh_releases#asset` | `owner/name` | `none` | 无删除 Release 资产工具 |
| `gh_releases#create` | `owner/name` | `none` | 无删除 Release 工具，需网页删除 |
| `gh_repos#delete` | `owner/name` | `none` | 无恢复端点，删除前先备份/镜像 |
| `gh_repos#secret-delete` | `owner/name` | `none` | 值不可回传，只能凭留存值重建 |
| `gh_repos#secret-set:overwrite=true` | `owner/name` | `none` | 覆盖销毁旧值且不可读回，先备份 |
| `plugin_publish#publish` | `owner/repo` | `partial` | 文件可重发修正，Release/topic 需手工清理 |
| `plugin_publish#resume` | `owner/repo` | `partial` | 只补未完成批次，Release/topic 需手工清理 |
| `plugin_release#asset` | `owner/repo` | `none` | 无删除资产工具 |
| `plugin_release#npm_publish` | `owner/repo` | `none` | npm 发布不可由本插件撤销；workflow 文件可写回 |

C 级行的撤销补充：`gh_repos#branch-delete` / `tag-delete` 的结果返回被删 ref 的 `sha` 与 `undo` 记录（`branch-create`/`tag-create` 接受 40 位 sha 重建）；`variable-set`/`variable-delete`/`default-branch` 返回 `previous`；`thread-resolve` 用 `resolve:false` 撤销。不可撤销动作在**预览弹窗、工具描述与 README/README.en** 均明确标注，不假装可撤销。

---

## 3 `gh_status.approval.asksFor` 的新展示形态

### 3.1 现状与问题

基线 `lib/tools.mjs:60` @ v0.10.2 把 `approval.status()` 原样放进 `gh_status` 的返回体。
基线 `lib/approval.mjs:199-206` @ v0.10.2 的 `status()` 返回：

```js
{ available, degraded, asksFor: DESTRUCTIVE_TOOLS.slice(), reason }
```

`asksFor` 是**工具名数组**。工具面从 41 变 18 之后，它会报出 8 个已不存在的名字
（`gh_pull_merge`、`gh_actions_rerun`、`gh_batch`、`gh_workflow_dispatch`、`gh_issue_update`、
`plugin_publish`、`plugin_npm_publish`、`plugin_release_asset`）——Agent 拿到的是一份
「按名字调用就会被宿主拒绝」的清单。

### 3.2 新格式（精确到字符串）

**语法**：`<tool>[#<action>][:<key>=<value>]`

- `<tool>`：新工具名（**21 个**之一）。
- `#<action>`：该工具的 `action` 枚举值。工具没有 `action` 维度时**省略整段**（`gh_batch`、`gh_ui`）。
- `:<key>=<value>`：判定条件。**无条件时省略整段**。
- 三段都省略不可能（`<tool>` 必填）。

**`asksFor` 的完整取值（23 条，闸门层可判定的全部 A 级条目）**：

```
gh_actions#dispatch
gh_actions#rerun
gh_batch:op=close
gh_batch:op=rerun
gh_discussions#close
gh_discussions#delete
gh_gists#delete
gh_issues#label-delete
gh_issues#milestone-delete
gh_issues#update:state=closed
gh_projects#remove
gh_pulls#merge
gh_pulls#revert
gh_pulls#update-branch
gh_releases#asset
gh_releases#create
gh_repos#delete
gh_repos#secret-delete
gh_repos#secret-set:overwrite=true
plugin_publish#publish
plugin_publish#resume
plugin_release#asset
plugin_release#npm_publish
```

**本轮新增的两条，位置是生成规则算出来的，不是随手插的**（§3.3 第 5 条：按工具名字典序、
同一工具内按 `action` 字典序）：

- `gh_discussions#delete` 紧跟 `gh_discussions#close`——同一工具内按 `action` 字典序，`close` < `delete`；
- `gh_projects#remove` 落在 `gh_issues#update:state=closed` 与 `gh_pulls#merge` **之间**——工具名
  `gh_issues` < `gh_projects` < `gh_pulls`（`r` < `u`）。

**`21 → 23` 新增的这两条**是 `gh_discussions#delete` 与 `gh_projects#remove`（判据在 §1.13 / §1.14）：
`gh_discussions` 的 `create` 与 `gh_projects` 的 `add` / `set-field` **不进** `asksFor`——它们是 C 级或免审。

**必须同时新增一个格式说明字段**，否则 Agent 无法可靠解析：

```js
asksForFormat: '<tool>[#<action>][:<key>=<value>]'
```

`status()` 的返回体因此变成
`{ available, degraded, asksFor, asksForFormat, reason }`——`available` / `degraded` / `reason`
三个字段的语义与取值**完全不变**（**已落地**：`lib/approval.mjs:143-155`；`asksFor` 走
`asksForEntries(registered)`（`:150`）、`asksForFormat` 走 `ASKS_FOR_FORMAT`（`:151`）；
`gh_status` 侧调用点 `lib/tools.mjs:118` 传的是 `definitions`）。

### 3.3 与判定表的对应关系（生成规则，不是手写清单）

`asksFor` **必须由 §1 的判定表生成**，不允许手写数组：

1. 遍历判定表的所有行；
2. 保留等级为 **A** 的行；
3. 剔除**闸门层不可判定**的行——目前只有 `gh_files#write` 的「受保护分支」条件（§1.2）；
4. 剔除**继承型**行——`gh_approvals#approve`（§1.7）；
5. 按 `<tool>[#<action>][:<key>=<value>]` 拼串，顺序按工具名字典序、同一工具内按 `action` 字典序。

这样 `asksFor` 与 `decide()` 永远同源，不会再出现「报出来的名字调不到」。

### 3.4 三个必须落到实现里的对应约束

- **名字必须真的注册**。`asksFor` 里的每个 `<tool>` 都要能在 `test/fixtures/tools.snapshot.json`
  里找到，`scripts/acceptance.mjs` 加一条断言：`asksFor` 的每个 `<tool>` 前缀都在快照的
  `tools[].name` 里（现状没有这条断言，这正是本次问题的成因）。
- **`decide()` 的分派键同步换掉**。基线 `lib/approval.mjs:86` @ v0.10.2 的
  `if (!DESTRUCTIVE_TOOLS.includes(name)) return null` 与 `:90` 的 `switch (name)`
  改为按 `(name, args.action, 条件)` 判定；`switch` 的 `case` 标签从工具名改成
  `gh_pulls#merge` 这类**与 `asksFor` 同格式的字符串**，两处共用一张表。
  **已落地**：`lib/destructive.mjs:329-337` 的 `matches()`（含 `era()` `:320-326`）、
  `:340-346` 的 `rowFor()`、`:364-369` 的 `intentFor()`；`lib/approval.mjs:81-83` 的
  `destructiveIntent()` 已变成 `intentFor` 的转发。
- **`markerFor` 同步**（基线 `lib/approval.mjs:186-189` @ v0.10.2；现 `lib/approval.mjs:130-133`）：
  非 A 级执行仍返回 `''`，避免一条普通 label 编辑声称自己用了审批通道。

---

## 4 与 `DESTRUCTIVE_TOOLS` 的迁移对应

### 4.1 八个旧条目 → 新表

| 旧条目（`lib/approval.mjs:40-49` @ v0.10.2） | 新表行（`lib/destructive.mjs` 行号） | 变化 |
|---|---|---|
| `gh_pull_merge` | `gh_pulls#merge` | 改名，判定不变（无条件 A） |
| `gh_actions_rerun` | `gh_actions#rerun` | 改名，判定不变 |
| `gh_batch` | `gh_batch:op=close` + `gh_batch:op=rerun` | **拆条**：另三个 `op` 从 ask 降为 C（§1.6） |
| `gh_workflow_dispatch` | `gh_actions#dispatch` | 改名，判定不变 |
| `gh_issue_update` | `gh_issues#update:state=closed`（`:100-120`） | **加条件**：基线 `destructiveIntent` 已经在函数体里判 `state`（`lib/approval.mjs:92` @ v0.10.2），但名单与 `asksFor` 仍按整工具报；新表把条件写进条目本身 |
| `plugin_publish` | `plugin_publish#publish` | 改名，判定不变 |
| `plugin_npm_publish` | `plugin_release#npm_publish` | 改名，判定不变 |
| `plugin_release_asset` | `plugin_release#asset` | 改名，判定不变（语义变更见 `0002` §3.2） |

### 4.2 判定为误判、必须摘掉的

| 摘掉的东西 | 依据 |
|---|---|
| `gh_batch` 对 `op=label` / `op=comment` / `op=reopen` 的 ask | §1.6；`lib/approval.mjs:97-104` 无条件按 `op` 之外的东西判定 |
| `gh_issue_update` 作为**无条件**条目出现在 `asksFor` | `lib/approval.mjs:92` 已经在函数里判 `state !== 'closed'`，名单层面却是整工具 |
| `gh_auth` 全家（本来就不在名单里，本表**显式确认不问**） | §1.1 |

### 4.3 现状漏判、本表新增的 A 级条目

| 新增 | 为什么现状漏了 |
|---|---|
| `gh_releases#create` | 净新增动作（`0002` §5），`DESTRUCTIVE_TOOLS` 自然没有 |
| `gh_releases#asset` | 同上；且它是本轮唯一读本地任意路径的写操作（`0002` §3.2） |
| `plugin_publish#resume` | 净新增动作；与 `publish` 同级（同样会写远端 ref） |
| （工具层，不进 `asksFor`）`gh_files#write` 受保护分支 | §1.2；现状 `writeFile` 连保护检查都没有 |

### 4.4 测试与验收的同步点

现有断言**全部按旧工具名写死**，必须与 `lib/tools.mjs` 同一批改（`0002` §0.3 已说明
`gates.mjs` 的正则会扫到它们）：

| 位置 | 现状 | 改成 |
|---|---|---|
| `test/approval.test.mjs:102`、:145、:184、:204 | `gate.decide({ name: 'gh_pull_merge', ... })` | `name: 'gh_pulls', arguments: { action: 'merge', ... }` |
| `test/approval.test.mjs:110-111` | `gh_batch` + `op: 'close'` | 保留为 A；**新增** `op: 'reopen'` / `'label'` / `'comment'` 断言 `kind === 'allow'` |
| `test/approval.test.mjs:113-115` | `gh_issue_update` + `state` | `gh_issues` + `action: 'update'` + `state` |
| `test/approval.test.mjs:117-118` | `plugin_publish` / `plugin_release_asset` | `plugin_publish` + `action: 'publish'` / `plugin_release` + `action: 'asset'` |
| `test/approval.test.mjs:121` | `for (const name of ...)` 的循环 | 改成对 `asksFor` 逐条断言 `kind === 'ask'`（这一批只需 13 条；**现在是 23 条**，见本节末三行） |
| `test/approval.test.mjs:125` | `gate.handler({ name: 'gh_issues', ... })` | 改成 `gh_issues` + `action: 'list'`（读，免审） |
| `test/approval.test.mjs:172-174` | `update.execute({ state: 'closed' })` 拒绝 / `state: 'open'` 通过 | 改成 `gh_issues` · `update`；`state: 'open'` 现在**也要** `confirm`（§1.3 收紧） |
| `scripts/acceptance.mjs:708`、:712、:716 | `seam.decide({ name: 'gh_pull_merge' / 'gh_issue_update' })` | 同上改法；A12 的 `rejected=no-request allowed-once=1` 判据不变 |
| `scripts/acceptance.mjs` | 无 | **新增**：`asksFor` 的每个 `<tool>` 都在快照里（§3.4） |
| `test/destructive.test.mjs:44-66`、`:83-85` | `TARGET` 18 条；`A 19 / inherit 1 / C 22` | **21 条**；**`A 23 / inherit 1 / C 27`**（F-12 → §1.13；本轮「删讨论 + Projects」→ §1.14） |
| `test/approval.test.mjs:199-225` | `deepEqual` 19 条 | **23 条**：`gh_discussions#close`、`gh_gists#delete` 插在 `gh_batch:op=rerun` 之后（F-12）；本轮再加 `gh_discussions#delete`（紧跟 `#close`）与 `gh_projects#remove`（`gh_issues#update:state=closed` 之后） |
| `scripts/acceptance.mjs:766-782` | `expected` 19 条 | **23 条**，同一顺序（§3.2 的清单就是 `expected` 的字面值） |
| `scripts/acceptance.mjs:304`（A03）、`scripts/gates.mjs:95` | 都已从快照的 `count` 读 | **不用改**——这正是 `0002` §6.2 定下的形态 |
| `README.md:289`、`README.en.md:298` | 「19 个 A 级动作」 | **23 个**（本轮措辞与要补的两句见 `0002` §8.10.7） |

---

## 5 未核实项

| 结论 | 状态 | 核实方法 |
|---|---|---|
| 宿主把 `{ kind: 'ask', reason, displayReason }` 变成审批卡 | **未核实（宿主侧）**：`lib/approval.mjs:6-9` 注明 `dsh-tools/lib/pipeline.js:386-397`、`:618-639`，不在本仓库；`test/approval.test.mjs:14-20` 明说 `hostPrepare()` 是「显式标注的复制品」 | `docs/SELF-TEST.md` 第 4 步人工验收 |
| `rejected` / `cancelled` / `unavailable` → `APPROVAL_REJECTED` / `APPROVAL_CANCELLED` / `APPROVAL_UNAVAILABLE` | **未核实（宿主侧）**，同上 | 同上 |
| 拒绝后「一个请求都没发出去」 | **未核实（宿主侧）**：`lib/approval.mjs:8-9` 声称错误在 `execute` 之前产生；`test/approval.test.mjs` 断言 `fakeTransport.calls` 为空，但那是复制品 | 同上 |
| `ctx.get('approval')` 的 `request()` 签名 | **未核实**：`lib/approval.mjs:149-152` 只检查 `typeof service.request === 'function'`，从不调用它（刻意：自己调会问两次，:10-12） | 读已安装宿主的 `dsh-tools` 源码 |
| `approval` 服务是否应进 `lib/compat.mjs` 的 `SURFACES` | **未核对**：`lib/compat.mjs:26-32` 的 `SURFACES` **不含** `approval`；`develop/framework/service.md` 拉取超时属「未核对」 | 若要进 `SURFACES`，先补跑 `check_docs.py` 核对 `develop/framework/service.md`；**本表不要求改 `SURFACES`**（`probeHost` 只做报告，`lib/compat.mjs:39-59`） |
| 面板侧 `panel-nonce` 的服务端校验 | **未核实**：见 `0004` §8 | — |

本表的判定**不依赖**任何未核对页：审批通道的形状来自 `lib/approval.mjs` 与
`index.js:143-149`（`306b1a6` 实测：`createApprovalGate(ctx)` 在 `:148`，其上方 `:143-147`
的 D-12 注释说明「只在有 approval 服务时才接管 `ask`」）的实际代码，`ctx.get` 的用法
（`index.js:133` 的 `ctx.get('webServer')`）在仓库内可查。
