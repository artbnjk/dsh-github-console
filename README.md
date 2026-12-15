# GitHub 控制台（dsh-github-console）

[English](README.en.md) | 中文

DSH 的 **GitHub 控制台**：左侧栏一个面板，把仓库、Issue / PR / Actions、讨论、本地改动和发布流程放在一起；面板之外，同一批能力也以 **21 个** Agent 工具的形式交给模型。第一次打开**不需要登录**——它只读本地文件，先扫描工作区、列出可发布的插件并做离线体检；要连 GitHub 时才在你自己的账号下注册一个私有 GitHub App，私钥只写入 DSH 凭据服务。

## 装在哪

面板：左侧栏「**GitHub 控制台**」页签；设置页里的同名分区打开的是同一个面板。

| 页 | 看什么 |
|---|---|
| **总览** | 版本 / 连接 / 只读闸门，顶部常驻健康条（配额 · 令牌续签 · 审计体积 · 宿主兼容） |
| **仓库** | 五个子页签：**文件** / **分支与标签** / **Issue·PR 看板** / **讨论** / **本地改动** |
| **收件箱** | 拉取式（本机没有公网入口，不接收 webhook）：等你处理的 issue / PR |
| **动态** | 最近的事件 |
| **设置** | 四页：**连接方式** / **审批队列** / **发布与市场** / **审计** |

- 仓库页可以打开文件、点「编辑」直接提交到默认分支（带 sha 冲突保护，不自动开 PR）。
- Agent 工具（**21 个**，由代码生成核对，`scripts/check.mjs` 按代码注册数比对）：gh_status, gh_auth, gh_audit, gh_ui, gh_approvals, gh_repos, gh_files, gh_issues, gh_pulls, gh_actions, gh_notifications, gh_code_search, gh_releases, gh_commits, gh_discussions, gh_projects, gh_gists, gh_batch, plugin_publish, plugin_release, plugin_market —— 读取与写入按 `action` 分在一个工具里，例如 `gh_pulls#merge` 要审批而 `gh_pulls#list` 是读。
- **连接方式 5 种**：GitHub App 安装、App 用户授权（OAuth 回调）、**设备码授权（Device Flow）**、个人访问令牌、环境变量。
- 面板与工具面是同一批能力：两边都从唯一出口 `gh.call()` 出去，所以只读开关、能力校验与审计留痕对谁发起都一致。

两份随包文档值得先看一眼：**`docs/SELF-TEST.md`** 是陌生人照着敲就能跑完的自测清单（13 步，每步「命令 / 期望 / 失败时怎么办」），**`CHANGELOG.md`** 的 0.14.0 条目逐条写了这一版改了什么、用哪条验收判定。

## 图标与截图

- 插件图标：`icon.svg`（本插件的 Manifest 用 SVG，DSH 接受）。
- 位图图标：`assets/icon-512.png`、`icon-180.png`、`icon-96.png`，供商店卡片类列表使用（它们只收 GitHub 托管的 PNG/JPEG/WebP，拒收 SVG 与第三方图床）。
- 面板截图（真机截取，`screenshots.json` 指定顺序，1–8 张，现在是四张）。截图前点一下面板里的「**隐私：开**」：本机路径会显示成 `~/…`、本地插件名显示成 `@local/•••`、installation id 打码，分享出去不泄露机器信息：

| 总览（含健康条四项） | 仓库（五个子页签） | 讨论 | 设置 → 发布与市场 |
|---|---|---|---|
| ![总览：版本/连接/只读闸门 + 配额·令牌·审计体积·宿主兼容](assets/screenshots/01-overview.png) | ![仓库：文件 / 分支与标签 / Issue·PR 看板 / 讨论 / 本地改动](assets/screenshots/02-repos.png) | ![讨论：列表读一页，开贴与删帖在工具面](assets/screenshots/04-discussions.png) | ![发布与市场是设置里的一页，含首次引导卡](assets/screenshots/03-settings-publish.png) |

> 审计页有意不对外发：它的每一行就是证据，`action` 里带真实 installation id，改写等于伪造证据（见 `docs/SELF-TEST.md` §13.6）。

## 第一次打开：不需要先登录

面板顶部会扫描你的工作区（`workspaceRegistry` 里登记的项目目录），列出所有声明了 `dsh.bundle.patch` 的插件，点「体检」直接出报告——**扫描与体检只读本地文件，不上传、不需要 GitHub 账号**。没扫到就在卡片里填一个父目录再扫。

体检通过后再点「发布」，向导只问三件事：**要发布的插件、发布到哪个账号、仓库名**（默认取 `package.json` 的名字）。分支、Release 说明、npm 发布都收在「高级设置」里。

## 首次连接（三步）

1. 侧栏 → 状态 → **注册 GitHub App**。插件会打开本地 `/github-console/setup`，该页把你的 manifest 表单提交到 GitHub。
2. GitHub 页面上点一次 **Create GitHub App**（可改名）。回跳到 `/github-console/callback`，插件用 `code` 换回 `id + pem` 并写入凭据服务。
3. 点回调页里的 **安装 App**，把 App 装到你的账号或组织；回到面板点 **刷新状态**。装了多处不用挑：发请求时会自动匹配（见下节）。

manifest 的三步必须在 **1 小时**内完成，`state` 一次性、5 分钟内有效（插件内按 1 小时兜底）。

## 多重安装：按仓库自动匹配

App 装在个人账号和一个组织下时，**不需要在面板里切来切去**：每个请求按仓库所有者解析安装——

1. `GET /repos/{owner}/{repo}/installation`（App JWT）命中即用，这是 GitHub 推荐的做法；
2. 404/403 表示这个 App 看不到该仓库，退回按厂商账号名匹配 `account.login`；
3. 再退到你在面板里手动选的 installation（硬指定，优先级最高的是显式选择）；
4. 都没有才报 `AUTH_INSTALLATION_UNMATCHED`，并把所有候选安装列出来（而不是一句 `AUTH_MISSING`）。

安装令牌按 installation id 缓存（GitHub 给的 1 小时有效期，提前 5 分钟续签），解析结果缓存 5 分钟。状态页的「installation 匹配来源」显示这次是怎么选的——`gh_status.installationMatch.source` 为 `auto` / `pinned` / `single`，面板上对应「自动匹配（仓库 owner/repo）」「手动指定」「唯一安装」；`installations[].resolvedFor` 说明这个安装最近给哪个仓库用过。

## 凭据

| 键 | 内容 | 写入方 |
|---|---|---|
| `github-console/app` | App ID、PEM 私钥、slug、client_id/secret | manifest 回调自动写入 |
| `github-console/install` | 选中的 installation（含 `pinned` / `byOwner`） | 面板/工具 |
| `github-console/bridge` | 面板 API 的 Bearer 令牌 | 插件自建并持久化 |
| `github-console/oauth-callback` | 回调式 App 用户授权（access / refresh token） | `action=oauth-start` 走完浏览器回调 |
| `github-console/oauth-device` | 设备码式 App 用户授权（access / refresh token） | `action=device-start` + `device-poll` |
| `github-console/oauth` | 0.10.2 及以前的**共用**槽，只读不写 | 升级后首次读槽时惰性迁移，**永不自动删除** |

- 安装令牌**不落盘**，只在内存缓存 1 小时，提前 5 分钟续签。
- 面板只拿状态（是否已配置、账号、到期时间），永远拿不到私钥或令牌。
- 仓库/包里没有任何硬编码密钥；每个用户注册的是自己的 App。
- 撤销：面板「清除本地 App 凭据」删本机记录；App 本身到 GitHub → Settings → Applications 删除。

## 连接方式（五选一，面板里切换）

| 方式 | 怎么连 | 能做什么 | 代价 |
|---|---|---|---|
| **GitHub App**（默认） | 注册 → 安装 → 选 installation | 仓库读写、PR、Issue、Actions、Workflows；**拿不到通知与代码搜索** | 1 小时安装令牌，最安全 |
| **设备码授权**（推荐补全） | App 设置里勾 Enable Device Flow → 面板点「设备码授权」→ 输 8 位码 | 在 App 权限之上再加用户级身份：**代码搜索可用**；通知不可用（见下） | 8 小时用户令牌，到期自动续 |
| **App 用户授权（OAuth 回调）** | App 设置里登记回调 URL `http://127.0.0.1:<端口>/github-console/oauth/callback` → 面板授权 | 同设备码 | 端口变了要重新登记，不如设备码省事 |
| **个人访问令牌（PAT）** | 面板粘贴，存进凭据服务，只显示末四位 | 用户级能力全开（含通知、代码搜索、个人仓建仓） | 长期令牌，建议 fine-grained + 有效期 |
| **环境变量** | 配置 `patEnvName`（默认 `GITHUB_TOKEN`），值不落盘 | 同 PAT | 你自己管理变量 |

- 选择存进 `github-console/active`，切换不会丢另一种连接的凭据；`authMode` 可固定成 `auto|app|pat|env|oauth-callback|device`。
- **记住的选择是偏好，不是锁**（0.10.1 起）：上次用的那种连接先试，失败时其余连接照常兜底；只有 `authMode` 是显式钉死。**过期且刷新失败的 OAuth 令牌会被跳过**，不再交给 GitHub（否则每个调用都回一句不透明的 `Bad credentials`），`gh_status.connections` 的 `oauth-callback` 与 `oauth-device` 两个条目各自报 `expired` / `refreshable` / `reason`（两个槽的到期时间与 refresh token 互不相干），面板提示会告诉你「重新授权一次」。
- **通知只有 PAT / 环境变量能读**：GitHub 不对 GitHub App 令牌（含 App 用户令牌）开放 `/notifications`，实测返回 `Resource not accessible by integration`。
- 面板「状态 → 连接方式」显示**能力矩阵**（代码读写 / PR / Issue / Actions / Workflow / 管理 / 通知 / 代码搜索），灰度即代表当前连接做不到。
- **只读降级**：`readOnly: true` 时，**任何**写请求（面板路由或 Agent 工具）都在唯一出口 `gh.call()` 被拒绝并留痕，不依赖各工具自觉。
- **审计留痕**：每个写请求（方法 + 路径 + 连接类型 + 结果 + 审批通道）追加到 `$DSH_HOME/storages/dsh-github-console/audit.ndjson`，被拒绝的写同样留痕，可用 `gh_audit` 或面板查看。

## 审批：破坏性操作由人裁决

合并 PR、重跑 CI、批量操作、触发 workflow、关闭 issue、发布插件 / npm / Release 资产这类不可撤销的动作，**不再靠模型自觉加 `confirm: true`**：

- 插件在 `tools/pre-execute` 上报 `ask`，由宿主把它们交给审批缝，人在审批卡上裁决；
- 被拒时返回的是宿主自己的错误码——`APPROVAL_REJECTED`（拒绝）/ `APPROVAL_CANCELLED`（撤回）/ `APPROVAL_UNAVAILABLE`（没有审批通道），**一个 GitHub 请求都不会发出去**，审计里也不会多出写行；
- 宿主没有挂载审批服务时**降级**：工具仍然要求 `confirm: true`，审计行记 `approval: 'unavailable'`（面板状态与 `gh_status` 都能看到这个降级）；
- 打开 issue、重开 issue、改标签这类非破坏动作**不弹审批卡**——否则你会被训练成不看就点「允许」；
- 面板里自己点的写操作**不走审批卡**（面板没有 agent，审批缝到不了它）：审计行记 `approval: 'panel-nonce'`，`detail` 里加 `via=panel`。
- **判定不再按工具名**：判定表（`docs/decisions/0003`）现在是 **23 条 A / 27 条 C / 1 条继承**，`gh_status.approval.asksFor` 由它生成 **23 条**，格式是 `<tool>[#<action>][:<key>=<value>]`（附 `asksForFormat`），只列**闸门层能判定**且**确实注册了**的条目。`gh_batch` 的 `reopen` / `label` / `comment` 不再弹审批卡（它们是 `close` 的撤销或追加式写）；关闭 issue 以 `gh_issues#update:state=closed` 这样的条件条目出现。
- **提案队列（面板）**：A 级动作可以先落成一条提案（`POST /github-console/api/proposals`），由人在面板里批准。提案账本 `proposals.ndjson` 与审计是两份文件：**账本写失败会阻塞**（`LEDGER_WRITE_FAILED`），审计写失败仍然只吞掉。nonce 只存 sha256、明文只在创建响应里返回一次；错 5 次提案作废；`GET /api/proposals` 与 `gh_approvals#list` 都**剥掉 nonce**。
- **面板的「审批队列」页只能查看与拒绝**：`gh_approvals#approve` 与面板批准走的是同一条账本路径，而执行一条已批准提案需要创建提案时返回的明文 nonce——它只出现一次、不落盘、`list` 又剥掉，所以**没有任何界面能重放它**。这是 nonce 存储规则（0004 §6.3 第 2 点）的直接后果，不是遗漏：批准通道目前只有宿主审批卡与 `confirm: true` 两条，面板页因此明示「只能查看与拒绝」。
- **Agent 不能自批**：`pending → executing` 一律抛 `PROPOSAL_NOT_APPROVED`。这是安全边界，不是可配置项。
- **F1：先预览、再输入确认名（0.14.0）**：带 `confirm` 的写工具支持 `preview: true`（`dryRun: true` 为别名；`plugin_release#npm_publish` 的 `dryRun` 仍是让 workflow 跑 `npm publish --dry-run`，预览只用 `preview: true`）。预览只返回目标、影响面、撤销能力/备份建议与 `confirmName`，**不发 GitHub 请求、不触发审批、不写审计**。23 条 A 级动作执行时必须给 `confirm: true` + 精确的 `confirmName`（仓库类 `owner/name`、gist id、batch 目标仓库列表），缺失/不匹配在发请求与写审计前抛 `CONFIRM_NAME_REQUIRED` / `CONFIRM_NAME_MISMATCH`；审批卡文案显示确认对象。面板里的破坏性按钮同样先弹预览，展示影响面/是否可撤销，再要求输入确认名后才提交。
- **F1 撤销边界（不夸大）**：工具内撤销仍只有 2 条提案动作（`gh_issues#update:state=closed` 部分、`gh_batch:op=close` 完整）；删除分支/标签是 C 级，结果会返回被删 ref 的 `sha` 与重建记录（`branch-create`/`tag-create` 接受 40 位 sha 重建）。删仓、删除/覆盖 Actions 密钥、合并 PR、删讨论/Gist、移项目条目、发布类等**不可撤销**的动作已在预览、工具描述和 `docs/decisions/0003 §2.1` 明确标注并给备份建议，不假装可撤销。
- **F3：复杂度拆分与 git 解析边界（0.14.0）**：`lib/gh.mjs`/`lib/publish.mjs`/`lib/proposals.mjs` 的大块功能逐字拆到 `lib/gh-audit.mjs`/`lib/publish-release.mjs`/`lib/proposals-core.mjs` 并同名 re-export；`client.js` 由 `client-src/*.js` 确定性拼接（`node scripts/build-client.mjs`，`check.mjs` 校验逐字一致；运行时仍单文件、零新依赖）；新增 `test/git-edge-fixtures.test.mjs` 覆盖浅克隆/缺对象/submodule/symlink/CRLF/仅换行/单边 >2000 提交/idx v1·v2/OFS·REF delta/worktree，仍不调用 git 子进程，保持 `WORKSPACE_UNREADABLE` 不降级。
- **F2：面板破坏性写一次性 nonce（0.14.0）**：11 条面板破坏性 POST 写路由（`repo/delete`、`repo/update`、`git/branch/delete`、`git/tag/delete`、`git/default-branch`、`pull/merge`、`issue/update` 的关闭、`workflows/dispatch`、`publish/run`、`npm/dispatch`、`release/asset`）在预览/确认名之后还要先调用 `POST /github-console/api/write-nonce` 取一次性 nonce（5 分钟 TTL、单次消费、失败 5 次作废；服务端只在内存存 sha256，绑定 method+route+最终 body 哈希+连接快照+桥身份；明文只返回一次）。校验顺序是「宿主 route auth → 桥令牌（401 在前，不消耗失败次数）→ nonce → confirmName → `gh.call()`」；缺失/错误/过期/重放/错 payload/错连接/错桥身份都零 GitHub 请求、零写审计行。`approval: 'panel-nonce'` 仍是旧通道标记，真实 nonce 证据是独立的 `panel.nonce-issued`/`panel.nonce-consumed`/`panel.nonce-reject` 审计行。普通低风险读写仍只靠同源 + 桥令牌，不要求 nonce。

审批策略是 `never` 时破坏性动作一律被拒；无人值守场景请改用面板路径或开 `readOnly`。

## 讨论与 Projects v2：这一版新增的两个面

### 讨论（`gh_discussions`，7 个 `action`）

`list` / `detail` / `comment` / `answer` / `close` / **`create`** / **`delete`**。Discussions 在 GitHub 上没有 REST 端点，**只有 GraphQL 一条路**，但出口仍然是 `gh.call()`，所以只读闸门、能力校验与审计行都在原地。面板的「讨论」页签读的是 `list` 那一页。

- **`create`（开贴，免审）**：`title` 与**分类**必填，`body` 可省略。分类的参数名是 `category`——给分类**名字**（大小写不敏感地匹配该仓库的分类，匹配不到就把可用分类列在错误里）或直接给 `DC_…` / `DIC_…` id；`categoryId` 是同一个参数的 GraphQL 拼法，**两个同给即拒**。分类**没有默认值、不猜第一个**（它决定这条讨论出现在谁的视野里）。追加式写，可带 `idempotencyKey`，重试不会开第二条。
- **`delete`（删帖，A 级）**：只收 `number`。整条讨论连同全部回复一起消失，**GitHub 没有恢复端点**，所以它要 `confirm: true` 且走审批卡；`close` 至少还能在网页上 reopen，`delete` 连 reopen 的对象都没有。
- **`close` 也是 A 级**：`reason` 是 `RESOLVED` / `OUTDATED` / `DUPLICATE`，默认 `RESOLVED`，答案里回 `previousState`。
- 能力边界：写动作走 `repoWrite`。App 需要 Discussions 的写权限；**缺权限时你看到的是 GitHub 的原始 GraphQL 错误，不是 `NO_CAPABILITY`**——因为这里刻意没有新增能力键（加错会让所有 App 连接的写一起被拒）。

### 仓库级 Projects v2（`gh_projects`，第 21 个工具）

四个 `action`：`list` / `add` / `set-field` / `remove`。只做**仓库级**看板，用户级与组织级不在这个工具里（那是另一套 id 空间），所以参数形状与其余工具一致：`owner` + `name`。

- `project` 是**看板 URL 里的数字**，不是 `PVT_…` 节点 id；四个 action 都要它。
- `list`：一页条目 + 字段值，游标分页（把 `pageInfo.cursor` 发回来取下一页，**不自己翻到底**）。
- `add`：`content { type: 'issue' | 'pull_request', number }`，节点 id 由工具体解析（不接受自由 `contentId`）；支持 `idempotencyKey`。
- `set-field`：`field` 给字段名或 `PVTF_…` / `PVTSSF_…` id（一个名字匹配到多个字段就拒，不 first-one-wins）；`value` 是 `{ text } | { number } | { date } | { singleSelectOptionId } | { iterationId }` 五选一；它先读当前值并作为 `previous` 回传，**把 `previous` 发回去就是撤销**。
- `remove`（A 级）：把条目从项目里删掉，并把它的字段值作为 `previous` 回传——status / iteration / 自定义字段的值随条目一起消失，事后读不回来（issue / PR 本体还在）。
- 能力边界：写动作**复用 `repoWrite`**，没有新增 `projectWrite`。App 需要被授予 Projects 权限（`organization_projects` / `repository_projects`），或用带 `project` scope 的用户令牌；**缺权限时是 GitHub 的 GraphQL 错误（`INVALID`），不是 `NO_CAPABILITY`**。
- 面板**暂无项目页签**：Projects v2 目前只有工具面（见「已知限制」）。

## 发布插件（控制台的一部分）

发布不是一个单独入口，而是**设置 → 发布与市场**这一页，加上工具面的 `plugin_publish` / `plugin_release` / `plugin_market`。面板与工具调用同一个 job 状态机，所以从哪边发起，步骤、审计与失败提示都一样。

### 发布向导（三步）

面板「发布」页填两样：本地插件目录（绝对路径或相对工作区）、目标 `owner/repo`（**仓库必须已存在**并授权给 App）。向导只问三件事——要发布的插件、发布到哪个账号、仓库名（默认取 `package.json` 的名字）；分支、Release 说明、npm 发布都收在「高级设置」里。

### 发布步骤

全部通过 GitHub REST 完成，不需要本机 git，也不执行任何 `npm install` / `prepare` / `postinstall`：

1. **体检** —— `package.json`（容忍 BOM）、`dsh.bundle.patch`、入口文件、README/LICENSE/.gitignore、疑似密钥正则、本机绝对路径、npm 同名同版本、**敏感文件名拦截**（`.env*`、`.npmrc`、`*.pem/key/p12`、`id_rsa*`、`credentials.json` 直接 block）、**按字节预算的丢弃**（一旦发生就 block，绝不静默）、**分支保护探测**
2. **仓库** —— 确认仓库可访问（不存在时给出 `github.com/new?name=…` 链接）
3. **推送（分批提交）** —— 收集目录内文件（跳过 `node_modules`、`.git`），按目录聚合后分批走 blobs → tree → commit → ref：
   - **每批 ≤250 个文件 / ≤6 MiB**（`maxFilesPerCommit` / `maxPushBytes`，都是**单批**预算），超出自动分批，不再有「文件数超 300 就中止」这种一刀切；步骤详情实时显示 `push n/m`（如 `push 2/3：本批 N 个文件`），提交信息带 `(2/3)`
   - 每批成功后推进一次 ref，所以中途 500 留下的是**可续传的历史**：结果里有 `completedCommits` 与 `resumeFrom`，把它填回 `plugin_publish` 继续，而不会从头重推
   - **目标分支有保护时自动改走 PR**：把同样的分批提交放到 `dsh-publish/v<version>-<ts>` 临时分支 → 开 PR → squash 合并 → 合并成功后删除临时分支（并顺带清理历史遗留的已合并 `dsh-publish/*`）。仓库要求评审时不会假合并，而是把 PR 链接写进推送步骤、**跳过 Release**（tag 不能指向没进主干的代码）。配置项 `publishMode`：`auto`（默认，看分支保护）/ `direct`（总是直推）/ `pr`（总走 PR）
   - **删除同步**：远端有、本地没有的文件会被删除，但 `.github/workflows/*` 与 `.github/dependabot.yml` 属受保护路径，永不删除
   - **执行位**：本地可执行文件按 `100755` 提交，其余 `100644`；提交后回读 tree 校验，结果写进推送步骤详情
4. **topic** —— 读出原有 topics，与配置里的 `topic`（默认 `dsh-plugin`）并集后整体写回；需要 `Administration: write`，没有权限时跳过而不是让发布失败
5. **Release** —— `v<version>`；已存在则跳过并提示。**单个文件超过 `maxRepoFileBytes`（默认 20 MiB）时它不进代码树，而是作为 Release 资产上传**（判定只看体积，不看扩展名；资产名重名时用路径展平，另存一份不带版本号的名字供 `releases/latest/download/` 使用）
6. **市场探测** —— npm、仓库 topic、Release tag、`config.marketIndexUrls` 里的每个索引

探测失败记作 `unknown`，不会写成「未收录」——收录通常滞后 1–2 天。

npm 与市场索引的探测走的是插件自己的传输层（同一个代理 / DNS / CA 设置），不会绕过你的网络配置。

### npm 发布（向导式，在 GitHub Actions 里跑）

面板「发布 → 高级设置 → npm 发布」里点一次「检查状态」，插件会告诉你现在处在哪一步，并按步给按钮和可复制值：

| 状态 | 面板显示 | 你要做的 |
|---|---|---|
| `needs-first-publish` | 「第一步：先在 npm 上发一次」+ 3 条步骤 | 建 npm granular token → 打开 Secrets 页面 → 新建 secret 名为 `NPM_TOKEN`（面板里有复制按钮）→ 回来点「生成 workflow 并触发发布」 |
| `ready` | 「已就绪」+ 5 个待填值，每个带「复制」 | 到 npm 的 Trusted Publisher 页面填 Provider / 用户 / 仓库 / workflow 文件名 / 允许动作，填一次即可 |
| `needs-workflow` | 提示缺 workflow | 点「生成 workflow 并触发发布」 |

面板给的 npm 令牌页地址跟随**当前登录的 GitHub 账号**（`https://www.npmjs.com/settings/<login>/tokens`）；还没连上 GitHub 时给通用入口 `https://www.npmjs.com/settings/`，不再猜一个用户名。想固定成某个账号就显式配 `npmUser`。

为什么还要人工：npm 只允许给**已存在**的包配置 Trusted Publisher（[npm docs](https://docs.npmjs.com/trusted-publishers/)），而且这台机器没有 npm，所以首次发布走「GitHub Actions + NPM_TOKEN」这条路；之后一律 OIDC，不再需要任何密钥。

### 自建市场索引（一键接入）

「市场」页两步：

1. **生成 / 更新市场索引** → 生成 format-1 的 `market/index.json` 提交进仓库（Git 源 + 当前提交，含图标、标题、描述、keywords、`engines.dsh`），并缓存一份在凭据服务里；
2. **一键加入 DSH 市场源** → 直接调 `pluginMarket.setIndexes` 写入你的市场源列表，然后**立刻用市场服务回读一次**（`search`）当作自证：返回条目名与默认版本，说明 Discover 能读到。

给的地址是插件自己的同源路由 `http://127.0.0.1:<端口>/github-console/market/index.json`，图标同源提供在 `/github-console/icon.svg`。这样即使 `raw.githubusercontent.com` 或 CDN 在你的网络里不可达，本机也能装。分享给别人时用仓库里的公开地址。

注意：市场服务有 10 分钟缓存，刷新索引后要等缓存过期（或重启）才看到新版本号。

### 上架 dshmarket（awesome-dsh-plugin 列表）

那是**中央目录**：提 PR 到 `awesome-dsh-plugin/awesome-dsh-plugin`，一个 PR 最多 3 条，CI 会检查条目数、`dsh.bundle`、仓库年龄 ≥1 天、awesome-lint 与双语。面板里点「检查能否上 dshmarket」会把这几条逐项跑一遍，并给出可直接粘贴的条目字段（`url / name / category / icon / tarball`）。

与自建索引的区别：自建索引是**你自己的 JSON + git 源**，加进市场源立刻可见、无需审核；dshmarket 列表是**集中收录**，需要 PR 合并后才进目录（两种可以并存）。

## 安装方式（三选一，都不需要 npm）

```
# 1. git 方式（钉住提交，最稳）
dsh plugin add git+https://github.com/artbnjk/dsh-github-console.git#<commit>

# 2. Release 附件（下载 .tgz，解压后用 Plugins → Add plugin 指向目录）
#    固定名的资产：releases/latest/download/dsh-github-console.tgz
#    带版本号的资产：releases/download/v<版本>/dsh-github-console-<版本>.tgz

# 3. 自建市场索引：把索引地址加进 设置 → 插件 → 发现 / 市场源，然后一键安装
http://127.0.0.1:<DSH 端口>/github-console/market/index.json
```

## 配置（`cordis.patch.yml` 的 config）

| 字段 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `https://api.github.com` | GHES 可改这里 |
| `appName` | 空 | App 名；留空用 `DSH GitHub Console <随机后缀>` |
| `publishBranch` | 空 | 空 = 用仓库的 `default_branch`；显式填则覆盖 |
| `publishMode` | `auto` | `auto` 按分支保护决定直推还是 PR；`direct` 总是直推；`pr` 总走 PR |
| `topic` | `dsh-plugin` | 发布时合并的 topic |
| `marketIndexUrls` | `[]` | format-1 JSON 索引地址，逐个探测 |
| `maxFilesPerCommit` | `250` | **单批**文件数上限（上限 10000，非法值回落 250） |
| `maxPushBytes` | `6291456`（6 MiB） | **单批**字节预算；老配置的 8 MiB 值仍被接受，只是现在读作每批预算 |
| `maxRepoFileBytes` | `20971520`（20 MiB） | 超过它的单个文件走 Release 资产（代码里封顶 100 MiB） |
| `proxy` | 空 | 显式代理（如 `http://127.0.0.1:7897`）；留空则探测 `proxyPorts` 与 `HTTPS_PROXY` |
| `proxyPorts` | `[7897,7890,1080,...]` | 本机代理端口探测列表 |
| `dnsServers` | `['223.5.5.5','119.29.29.29']` | 绕行时用的公共 DNS（代码兜底还会加上 `114.114.114.114`） |
| `bypassHosts` | `false` | **默认尊重本机 hosts**；设为 `true` 才无条件用公共 DNS 直连 |
| `caFile` | 空 | 需要信任自签 CA（企业代理/GHES）时指向 PEM |
| `requestTimeoutMs` | `20000` | 单次请求超时 |
| `npmUser` | 空 | 空 = 跟随当前登录账号；填了才固定 npm 令牌页的用户 |
| `npmWorkflow` | `publish.yml` | 仓库里 npm 发布 workflow 的文件名 |
| `npmPollSeconds` | `90` | 触发后等待 run 结果的最长秒数 |
| `marketIndexPath` | `market/index.json` | 提交到仓库的市场索引路径 |
| `authMode` | `auto` | `auto|app|pat|env|oauth-callback|device`，决定优先用哪种连接 |
| `patEnvName` | `GITHUB_TOKEN` | 环境变量令牌的变量名 |
| `readOnly` | `false` | 打开后任何写请求在唯一出口被拒并留痕 |
| `writeThrottlePerSecond` | `1` | 重复敏感的写（issue / 评论 / 合并 / 派发）每秒速率，上限 20 |
| `gitWritePerSecond` | `5` | Git Data 内容寻址写（blob/tree/commit/ref）每秒速率，上限 20 |

## 网络：开不开代理都能用

选路顺序是 **代理（显式配置或探测到）→ 系统 DNS 直连 → 公共 DNS 直连**，成功的那条会被记住；代理开关变化后 30 秒内自动重新探测。**默认尊重本机 hosts 与 VPN**：只有同时满足「hosts 把这个域名指向回环地址」与「证书不受信或连接被拒」两条证据时，才自动改用 `dnsServers` 里的公共 DNS 直连一次，并把原因记下来。

这条逻辑专治一种常见情况：装过 GitHub 加速工具（Watt Toolkit / Steam++ 等）后，hosts 把 `api.github.com` 改写成 `127.0.0.1`，本机 443 由加速工具用自签证书应答——浏览器信任它，但 Node/Electron 不信任，于是插件报 `fetch failed`。插件会改用公共 DNS 解析真实 IP 直连，因此**不关加速工具也能工作**；`gh_status` 的 `network` 字段给出当前线路（如 `direct:public-dns`）、解析结果、以及 `bypass`（是否已不再遵守 hosts）与 `bypassReason`（为什么绕行）。面板在绕行时显示同一段说明（`network.hint`），不会默默改掉你的系统设置。

## 宿主兼容

- `package.json` 的 `engines.dsh` 是 `">=0.3.0-rc.1 <0.4.0-0"`：支持 DSH `0.3.0-rc.1` 及 `0.3.x`，**不支持 `0.2.x`**，拒绝 `0.4.x`（含预发布）；`lib/compat.mjs` 的 `hostCompatible()` 按同样的 `includePrerelease` 语义判定。
- 状态页「状态」卡多一行「**宿主兼容**」：显示当前宿主版本（如「兼容 0.3.0-rc.1」）或「宿主版本不在支持范围内：…」，并把缺失的宿主服务一并点名（`webServer` 缺失 = 面板路由没注册、`pluginMarket` 缺失 = 市场页降级、`credentials` 缺失 = 致命）。
- 面板与 `gh_status.compat` 用的是同一套判定（`lib/compat.mjs`），不会出现「面板说兼容、宿主却拒绝加载」。

## 幂等：重试不重复建单

GitHub 没有服务端幂等键，所以这件事只能客户端尽力而为：

- 5 个创建类动作支持可选 `idempotencyKey`：`gh_issues#create`、`gh_issues#comment`、`gh_pulls#create`、`gh_pulls#comment`、`gh_actions#dispatch`。同一个 key 第二次调用不发请求，直接返回第一次的结果并标记 `deduped: true`。（`gh_discussions#comment` 与 `gh_discussions#create`、`gh_gists#create`、`gh_projects#add` 也接受它，语义相同。）
- 账本在本机：`$DSH_HOME/storages/dsh-github-console/idempotency.ndjson`，一行一条，保留 7 天（超过 2 MB 轮转 `.1`，与审计同策略）。
- 创建 issue / PR 时前面还有一次按标题的搜索作为**辅助**提示（GitHub 搜索索引有延迟，命中会标 `foundBy: 'search'`）——账本是主判据，搜索只是补充。
- **跨机器、跨会话去重不保证**：换台机器、换个 `$DSH_HOME` 就是一本新账。
- 写节流与它配套：重复敏感的写 1 次/秒（突发 5），Git Data 写 5 次/秒（突发 20），读请求不限速。两个速率都能在配置里调，非法值回落默认、超过 20 封顶。

## 工具参数要点

21 个工具的名字与 schema 由 `test/fixtures/tools.snapshot.json` 逐字锁住（改名/丢项/改参数会让 `scripts/check.mjs` 变红），这里只列容易踩的参数：

- `idempotencyKey`（可选）：`gh_issues#create`、`gh_issues#comment`、`gh_pulls#create`、`gh_pulls#comment`、`gh_actions#dispatch`、`gh_discussions#create`、`gh_discussions#comment`、`gh_gists#create`、`gh_projects#add`。
- `confirm`（必须为 `true`）：`gh_pulls#merge`、`gh_pulls#review`（`event` 为 `APPROVE` / `REQUEST_CHANGES` 时，`COMMENT` 不需要）、`gh_actions#rerun`、`gh_actions#dispatch`、`gh_batch`、`gh_releases#create`、`gh_releases#asset`、`gh_files#write`、`gh_issues#update`（**任何**更新都要，不只是关闭）、`gh_discussions#answer`、`gh_discussions#delete`、`gh_projects#set-field`、`gh_projects#remove`、`plugin_publish#publish`、`plugin_publish#resume`、`plugin_release#asset`、`plugin_release#npm_publish`。有审批通道时它是「这真是一次执行」的信号，没有审批通道时它是唯一的兜底确认。
- `category` / `categoryId`（讨论开贴）：给一个，不要给两个；分类必填。
- `project` / `itemId`（Projects v2）：`project` 是看板 URL 里的数字，`itemId` 是 `list` 返回的 `items[].id`（同一个 issue 在两个项目里是两个 item id）。
- `preview` / `dryRun` / `confirmName`（F1）：`preview: true`（或 `dryRun: true`，`plugin_release#npm_publish` 除外）返回只读预览；23 条 A 级动作执行时必须给 `confirm: true` 与预览给出的 `confirmName`（仓库 `owner/name`、gist id 或 batch 目标仓库列表），否则在请求前拒绝。

## 测试与一致性

```bash
npm test                            # 51 个文件、482 例（481 pass / 1 skipped；node --test，TAP 汇总）
node scripts/build-client.mjs --check # client.js 与 client-src/*.js 拼接逐字一致（改客户端请改 client-src 后运行 build:client）
node scripts/check.mjs              # 工具数 21 / 版本 / 行数上限 / 导入方向 / 安全标记 + 工具快照（当前 21/21）
node scripts/check-i18n.mjs         # t('…') 键 ↔ locale/panel-en.json，双向 MISSING/UNUSED（当前 497/497）
node scripts/check-release.mjs      # package / PLUGIN_VERSION / CHANGELOG / market 索引版本一致（当前 0.14.0）
node scripts/gates.mjs              # 22 项门禁（当前 22/22）
node scripts/acceptance.mjs         # A01…A15 验收判定（FAIL 退出 1，SKIP 不退出）
node scripts/commit-check.mjs       # 提交信息规范（本地无 git 时打印 SKIP(no-git)）
```

`npm run gate` 把上面七条串成一条（CI 的 `ci.yml` 跑的是同一组）。**沙箱 / Windows 注意**：`node --test` 直接跑会 `spawn EPERM`，必须带 `--experimental-test-isolation=none` 并显式列出测试文件——`npm test` 已经这样展开，手动跑单个文件时也要带上。

模块地图（`index.js` 只做装配，234 行；业务都在 `lib/` 的 70 个模块里，各自只做一件事，下表是撑起结构的 39 个）：

| 模块 | 职责 |
|---|---|
| `lib/gh.mjs` | 单一写闸门 `call()`（readOnly / 能力 / 审计）、GitHub API 封装、`gh_status` 状态 |
| `lib/http.mjs` | 传输层：代理 / DNS / hosts 绕行 / CA / 超时 / 重试 / 节流；`PLUGIN_VERSION` 也在这里 |
| `lib/tools.mjs` | 5 个控制台工具（status / auth / audit / ui / approvals）与派发给其余工具模块的入口 |
| `lib/tools-repo.mjs` | 8 个仓库工具（files / issues / actions / notifications / code_search / releases / commits / batch） |
| `lib/tools-git.mjs` | `gh_repos` 的仓库记录与 refs 动作 |
| `lib/tools-pulls.mjs` | `gh_pulls`（含合并门禁） |
| `lib/tools-social.mjs` | `gh_discussions` 与 `gh_gists` 两个工具定义 |
| `lib/tools-projects.mjs` | `gh_projects` 的工具定义与四段前置说明 |
| `lib/tools-plugin.mjs` | 3 个发布工具（publish / release / market） |
| `lib/panel.mjs` | 同源 `/github-console` 路由、桥令牌、面板 API |
| `lib/publish.mjs` | 体检、Git Data 分批推送、PR 回退、Release、分支解析 |
| `lib/jobs.mjs` | 发布 job 状态机（preflight → repo → push → topics → release → market） |
| `lib/collect.mjs` | 目录遍历：敏感文件拒绝、超大文件转资产、预算丢弃可见、执行位 |
| `lib/chunk.mjs` | 分批分区（≤250 文件 / ≤6 MiB，按目录聚合） |
| `lib/assets.mjs` | tarball 打包与 Release 资产上传 |
| `lib/install.mjs` | installation 解析（仓库 → 账号 → 硬指定）与按 id 的令牌缓存 |
| `lib/approval.mjs` | `tools/pre-execute` 审批闸门与 `approval` 审计标记（判定在 `lib/destructive.mjs`；preview 不弹卡、confirmName 未匹配不弹卡） |
| `lib/destructive.mjs` | 判定表本体：23 条 A / 27 条 C / 1 条继承，行是数据、一个循环生成 intent；行携带 preview/confirmPhrase/undo/undoHint |
| `lib/destructive-fields.mjs` / `lib/destructive-query.mjs` | F1 纯字段（values/undo 元数据/预览开关）与查询（rowFor/intentFor/confirmNameFor/previewForCall），无环无依赖 |
| `lib/tool-confirm.mjs` / `lib/tool-kit.mjs` | F1 确认名校验（CONFIRM_NAME_REQUIRED/MISMATCH）与共享参数/拒绝文案 |
| `lib/panel-nonce.mjs` / `lib/panel-confirm.mjs` | F2 一次性写 nonce 服务（哈希存储/TTL/单次/5 次作废/绑定材料）与面板确认名服务端校验 |
| `lib/gh-audit.mjs` | F3 从 `lib/gh.mjs` 逐字拆出的审计路径/轮转/追加/读取/汇总（gh.mjs 同名 re-export） |
| `lib/publish-release.mjs` | F3 从 `lib/publish.mjs` 逐字拆出的 topics/发布分支解析/Release 创建（publish.mjs 同名 re-export） |
| `lib/proposals-core.mjs` | F3 从 `lib/proposals.mjs` 逐字拆出的常量/纯助手/connectionSnapshot（proposals.mjs re-export） |
| `client-src/*.js` + `scripts/build-client.mjs` | F3 客户端源文件（9 个片段，260–674 行，登记行数上限）与零依赖确定性拼接；生成 `client.js`（3,768 行，单入口 bundle） |
| `lib/refs-revert.mjs` | 从 `lib/refs.mjs` 逐字拆出的 `revertPull`（refs.mjs 原地 re-export） |
| `lib/discussions.mjs` | 讨论的 GraphQL 文档与整形（列表 / 详情 / 评论 / 标答案 / 关闭 / 开贴 / 删帖） |
| `lib/gists.mjs` | Gist 的五个 REST 端点与 `PAT_REQUIRED` 缺口 |
| `lib/projects.mjs` | 仓库级 Projects v2 的 GraphQL 操作与字段值投影 |
| `lib/idempotency.mjs` | 幂等账本与写节流双桶 |
| `lib/compat.mjs` | 宿主版本判定与启动能力探测 |
| `lib/hosts.mjs` | hosts 文件解析（绕行前的证据） |
| `lib/secure.mjs` | 恒定时间令牌比较 |
| `lib/pure.mjs` | 纯规则：敏感文件名、受保护路径、能力映射、市场索引文档、ZIP |
| `lib/context.mjs` | 配置归一化、凭据键校验、显式共享上下文 |
| `lib/discover.mjs` | 工作区插件发现与相对目录解析 |
| `lib/market.mjs` | 市场索引生成 / 上架规则 / 探测与本地副本同步 |
| `lib/npm.mjs` | npm 发布状态机与 workflow YAML |

`test/pure.test.mjs`、`test/collect.test.mjs`、`test/chunk.test.mjs` 等覆盖纯规则；`test/flows/*` 用假传输层 + 假 ctx 跑 oauth / manifest / push / protected / retry 五条关键路径；`test/approval.test.mjs`、`test/idempotency.test.mjs`、`test/installation.test.mjs` 覆盖审批、幂等与多安装解析，`test/projects.test.mjs`、`test/discussions-gists.test.mjs` 覆盖这一版新增的两个面。

## 已知限制

- **撤销窗口只有 5 分钟，且只覆盖 2 条提案**：面板「审批队列」里一条 `done` 提案可撤销，当且仅当它在 `docs/decisions/0003` §2 的「能否撤销」列是「是 / 部分」**且**撤销本身不是 A 级动作。按此规则当前只有 `gh_issues#update:state=closed`（**部分**：`state_reason` 不恢复）与 `gh_batch:op=close`（完整无损）。窗口从 **`done` 事件的 `finishedAt`** 起算，不是创建或批准时刻；读不到 `finishedAt` 时撤销通道**关闭**（fail-closed），不会退化成「从现在开始算」。撤销只走面板，Agent 无入口；撤销授权后 60 秒内不确认即作废；撤销 nonce 连续失败 5 次只关闭该提案的撤销通道，**不会**把 `done` 提案转成 `voided`。若 `undone` 事件行丢失，面板显示「撤销结果未知，需人工确认」，**绝不自动重发**——远端可能已经撤销过一次。
- **当前仓库切换会做工作区干净校验，但只对能定位到的本地 git 仓库**：插件**直接读 `.git/` 文件**判断是否「脏」（不执行 git 命令、不调用 git 二进制），五条判据——①工作树有未提交改动（含未跟踪文件）②本地分支比 `refs/remotes/origin/<branch>` **多出提交**（`ahead > 0`）③detached HEAD ④有进行中的 rebase/merge/cherry-pick/revert/bisect ⑤`index.lock` 存在——命中任一条就抛 `WORKSPACE_DIRTY` 并列出命中编号，绑定不写入。读不懂 `.git/`（pack 解压失败、index 版本不支持、对象缺失）抛 `WORKSPACE_UNREADABLE`，**不会**当成干净放行。
  定位不到仓库根（宿主没给工作目录、调用方也没显式传）时**不校验**，返回 `checked: false` 与原因（`no-root` / `no-git`），**界面必须明说这次没校验**——「没检查」与「检查过且干净」是两件事。
  已知边界：`bare` 仓库与没有工作树的目录**不校验**（无处可丢）；`skip-worktree` 条目（稀疏检出里未落盘的文件）**不视为删除**，`intent-to-add` 仍按真实改动报脏；②在遍历不到提交图时（浅克隆、缺对象、单边超 2000 提交）退回「sha 不等即脏」，因此**可能把「已提交但没推送」报脏**，只落后的分支不报脏；只读仓库根与各级 `.gitignore` 及 `.git/info/exclude`，**不读全局 excludesFile**，不支持 `.gitignore` 字符类（`[abc]`）；子模块目录不算未跟踪；**只有换行符（LF/CRLF）变化的改动视为干净**（`autocrlf=false` 的 git 会报脏）；不读 `.gitattributes`。
  绑定同样**不检查仓库是否可访问**：那需要一次 GitHub 请求，会把「设当前仓库」变成一次隐式外呼；可访问性由第一次真实调用去发现。
- **个人仓库创建不在 API 内**：GitHub App 安装令牌结构上无法调用 `POST /user/repos`。请先建仓，或建空仓后让插件推送。
- **不在本机执行 npm**：npm 发布通过 GitHub Actions 完成；当前 0.14.0 仍使用短期 granular `NPM_TOKEN` Secret（2026-12-22 到期，需轮换或切回 Trusted Publisher/OIDC）；本机没有任何 npm 调用，插件本身不保存、不使用 npm 令牌。
- 不自动提交第三方市场 PR：awesome-dsh-plugin 的条目录入仍需你提一次 PR（面板可生成条目字段）。
- 不接收 webhook（本地无公网入口），收件箱是拉取式。
- 体检只做静态读取：命中的密钥会阻断发布并给出行号。
- 写请求（`POST/PATCH/DELETE`）**不自动重试**：超时后可能已经在服务端生效，重发会重复建 Issue/评论；读请求与 `PUT`（contents API 用 `sha` 做乐观锁）才重试，Git Data 的内容寻址写单独只重试 5xx。
- 推送后的执行位校验只能读回 GitHub 侧结果；本机是 Windows 时本地 `chmod` 语义受限，执行位规则的单元测试因此只在 Linux CI 上真跑。
- **GHES 未实测**：`baseUrl` 指向 GHES 只按 GitHub REST 的路径实现，没有真实环境验证。
- **含 `/` 的分支名未实测**：`feature/x` 这类分支名在 API 路径里的编码（`%2F`）没有真实跑过；稳妥做法是用不含斜杠的发布分支。
- **`gh_notifications#mark_read` 一次只能标一条**：GitHub 对这个端点不返回逐条结果，批量标读会出现「部分成功但看不出来」的状态，所以只接受单个 `threadId`（或 `all: true` 整体标读）。这是 0002 收敛时收窄的能力，不是回归。
- **跨机器幂等不保证**：账本在本机，换机器 / 换 `$DSH_HOME` 等于新账。
- **23 个 A 级动作里只有 2 个能在工具内撤销**：`gh_issues#update:state=closed`（用 `state=open` 重开，但 `state_reason` 不会恢复）、`gh_batch:op=close`（用 `op=reopen` 重开**已成功关闭**的那些项，且只有这一条的撤销是完整无损的）。`gh_files#write` 虽然能手工写回旧内容，但它是 **C 级**、永远不会成为提案，**不在撤销窗口内**，也不计入这 23 个 A 级动作。**删除仓库、删除标签、删除里程碑、`update-branch`、`revert` 都没有工具内的撤销路径**：删仓不可恢复；删标签会让**所有打了它的 issue 失去关联**（`DELETE` 回 204 不返回受影响清单，工具会先读一遍再删，但只覆盖一页 100 条）；删里程碑会把它从所有 issue 上摘掉且编号不复用；`update-branch` 是一次真合并写入，撤销要把 ref 指回旧 sha 而本插件没有移动已有 ref 的能力；`revert` 产生新 commit，再 revert 一次是「撤销的撤销」。**删除或覆盖 Actions 密钥（`gh_repos#secret-delete`、`gh_repos#secret-set` 带 `overwrite: true`）也在其中**——GitHub 结构上从不回传密钥的值，所以删掉或覆盖之后，**旧值谁都拿不回来**；能写一个新值不等于能恢复旧值。重建只能用手上留的那份。合并 PR、重跑、触发 workflow、创建 Release / 上传资产、发布插件与 npm **在工具内也都撤不回来**——撤销要么在工具外，要么等于再跑一次 A 级动作。关讨论（`gh_discussions#close`）与删 Gist（`gh_gists#delete`）同样没有工具内撤销：前者得去 GitHub 重新打开，后者根本没有恢复端点。**删讨论（`gh_discussions#delete`）与删项目条目（`gh_projects#remove`）也没有**：前者连 reopen 的对象都没有，后者丢的是条目上的字段值（status / iteration / 自定义字段），issue / PR 本体还在。
- **受保护分支的文件写在工具层被拒**：闸门只看得到 `exec.arguments`，判不了「分支是否受保护」，所以这条**不进 `asksFor`**，改由工具自己查保护状态并抛 `BRANCH_PROTECTED`。读不到保护设置（`protected: null`）时不拦截，交给 contents API 自己拒。
- **Projects v2 只有工具面，面板暂无项目页签**：「讨论」页签也只读列表，开贴 / 删帖、加条目 / 改字段 / 移条目都只在工具面（`gh_projects` / `gh_discussions`）。面板不做管理员式的批量整理，是刻意的：那些动作需要 `confirm` 与审批，而面板没有 agent。
- **App 安装令牌写讨论 / 项目需要对应权限，缺权限报 GitHub 原始错误**：这两个面复用了已有能力键（`repoWrite`），所以 App 没被授予 Discussions 写权限或 Projects 权限时，你看到的是 GitHub 的 GraphQL 错误（`INVALID`），**不是 `NO_CAPABILITY`**。补救：给 App 加权限后重新授权，或改用带 `project` scope 的用户令牌。
- **提案队列依赖面板**：宿主没有 webServer 就没有面板，提案队列不可用（`PANEL_UNAVAILABLE`），A 级动作退回宿主审批卡，再退回 `confirm: true`。
- **跨进程提案不去重**：与幂等账本同一条诚实边界——本机账本不承诺跨机器去重，也不承诺多进程互斥；两个进程可能为同一意图各落一条提案。
- **设备码槽没有清除入口**：`gh_auth` 的 11 个 `action` 里只有 `oauth-clear`，而它**只清 callback 槽**（返回值里的 `deviceKept` 告诉你设备码授权还在）。要清设备码槽，只能重新走一次 `device-start` + `device-poll` 覆盖它，或到凭据服务里手工删 `github-console/oauth-device`。
- **老凭据不会自动清理**：升级前写在 `github-console/oauth` 的记录只读不写、迁移时也不删（留着才能回滚）。要清就显式去凭据服务里删。
- **节流会拖慢批量发布**：重复敏感的写 1 次/秒是刻意的；一次大发布里 Git Data 写按 `gitWritePerSecond`（默认 5/s）走，批间还至少隔 1 秒。嫌慢就调这两个速率（封顶 20），但不要关掉它。
- **工具结果按 24 KB 截断**（`lib/budget.mjs`）：超限时数组砍尾、长字符串砍尾，并附 `truncated`（`limitBytes` / `bytes` / `originalBytes` / `dropped[{path,kept,had}]`）。`total` 恒为 `null`——`had` 是这一页的条数，不是服务端总数，所以界面写「总数未知」而不是一个编出来的数字。要拿全量请分页或缩小 `limit`。JSON 不可表达的值（循环引用、BigInt）原样返回，不做截断。
- **审计行可重放，但命令里没有令牌、也没有请求体**：`replay.command` 用 `$GITHUB_TOKEN` 占位；写请求用 `-d @body.json` 并标 `bodyRequired: true`，因为审计按设计不记录请求体（密文与评论正文都在里面）。一行一条命令，调用方自己补 body。
- **条件读只覆盖 `GET`**：`If-None-Match` + 304 复用上次答案（缓存上限 120 条，按 `方法+URL`）。**写请求一律不走条件请求**——缓存答案不能替写操作判断状态。`gh_status.stats` 里的 `notModified` 是 304 命中数，`cached` 是当前持有验证器的端点数。
- **健康条会显示「未知」，那不等于「正常」**：配额读不到（没有连接、`/rate_limit` 失败）时是 `unknown`，不是绿色。健康条本身不花配额——它只读 `gh_status` 已经取回的数据加一次本地 `stat`。
- **键盘流只在输入框外生效**：`?` `:` `/` `j` `k` `Enter` 在 `input` / `textarea` / `select` 里一律放过，打字不会被吞。`j`/`k` 只作用于收件箱的 PR 列表。

## 已知偏差（诚实记录）

- **三处行数上限相对方案表格上浮**：`lib/gh.mjs` 1680（0.10.1 为 D-14/D-15 上调 40 行，已登记）、`lib/idempotency.mjs` 370、`lib/destructive.mjs` 550（D6 之后实测 476/550，上限没有再动）。这些数字是「逐字迁移后的真实体量 + 余量」，不是新的目标值；上限只写在 `scripts/check.mjs` 的 `LINE_LIMITS` 里，调高必须连带说明理由。**`lib/discussions.mjs` 是这一版新增的一处**：340 → 380（实测 378），理由是两个新的常量文档加 `create` 要的分类查询，已在 `LINE_LIMITS` 旁边写明。**`lib/tools.mjs` 是反例**：工具面历史 41→18 之后文本反而变长（每个工具的 description 重写、`action` 分支展开），所以没有抬上限，而是按职责拆成 `lib/tools.mjs`(350) / `lib/tools-repo.mjs`(500) / `lib/tools-plugin.mjs`(340) 三个模块，三者共用同一个 `register`，审批包装与注册顺序因此不可能分叉。
- **D-09 只落配置与校验脚本**：本机没有 git，不跑 `changeset version`；版本四处一致靠 `scripts/check-release.mjs` 与人工步骤保证。
- **D-10 的本地门禁是安全空转**：`SKIP(no-git)` 不算通过，真门禁在 CI（`commitlint` / `scripts/commit-check.mjs`）。
- **F3 复杂度与 git 边界**：`client.js` 仍是宿主单入口 bundle（3,768 行），源在 `client-src/*.js` 并由 `scripts/build-client.mjs` 确定性拼接（改客户端请改源文件再构建，不要直接改 `client.js`）；`gh.mjs`/`publish.mjs`/`proposals.mjs` 用同名 re-export 保持调用方零改动。自研 git 解析新增浅克隆/缺对象/submodule/symlink/CRLF/仅换行/单边 >2000 提交/idx v1·v2/OFS·REF delta/worktree fixtures；仍不执行 git 子进程。submodule 内部文件不再误报 untracked；CRLF 工作树对 LF blob 视为干净（仅换行等价），新增换行仍算 modified；读不懂保持 `WORKSPACE_UNREADABLE`，不降级为干净或 no-git。
- **面板写 nonce 覆盖 11 条破坏性 POST 路由，不是全部**：0.14.0（F2）为 `repo/delete`、`repo/update`、`git/branch/delete`、`git/tag/delete`、`git/default-branch`、`pull/merge`、`issue/update`（仅 state=closed）、`workflows/dispatch`、`publish/run`、`npm/dispatch`、`release/asset` 增加一次性 nonce（服务端内存只存 sha256、5 分钟 TTL、单次消费、失败 5 次作废，绑定 method+route+最终 body 哈希（排除 nonce）+连接快照+桥身份；缺失/错误/过期/重放全部零 GitHub 请求）。**其它低风险写/读与追加式写仍只靠宿主 route auth + 同源 + 桥令牌**，`approval: 'panel-nonce'` 仍是旧的通道标记，不等于 nonce 校验；`app.ui.nonce`（切 tab 用）与提案 nonce 更不是一回事。提案批准/撤销路径的 nonce 仍按 0004 独立工作。
- **F1 撤销覆盖（真实范围）**：工具内提案撤销仍是 2 条 A 级动作（issue 关闭部分、batch 关闭完整）；`gh_repos#branch-delete`/`tag-delete` 是 C 级，结果返回 `sha` 与 `undo` 记录，可用 `branch-create`/`tag-create` 传 40 位 sha 重建；`variable-set`/`variable-delete`/`default-branch` 返回 `previous`；`thread-resolve` 可用 `resolve:false` 撤销。其余 A 级动作的预览与工具描述都标 `undo: none/partial/manual` 并给备份建议，不提供假撤销按钮。
- **提案的执行入口已接上**：`gh_approvals#approve` 已调用 `proposals.execute()`（`lib/tools.mjs`）；面板批准只把提案转成 `approved`，之后由该工具执行并返回结果。
- **提案 nonce 只能在创建时拿到**：去重命中的提案不补发 nonce（补发等于让一个过期页面批掉一条你没在看的提案），要重新发起请先 `reject` 再建。

## 安全

- 私钥、安装令牌、桥令牌只在 Host 侧；面板用同源 `/github-console/api/*` + `Authorization: Bearer`，无令牌返回 401，令牌比较是恒定时间（先 sha256 摘要再 `timingSafeEqual`）。
- **桥令牌两种传输**（0.11.0 修正）：默认是 HttpOnly + `SameSite=Strict` 的 cookie，页面脚本读不到值；但真实宿主里面板可能跑在不透明源的表面上，cookie 会被直接丢弃（症状：`bridge.token ok=true` 之后每次 `/api/*` 都是 `cookie=absent`，整页 401）。因此新增一条**同样要求 WebServer route auth（`required`）+ 同源**的 `GET /github-console/bridge/token` 作为兜底，客户端只在 cookie 路径失败后才用它，且令牌只存在内存里（不进 `localStorage`、不进 DOM、不进页面全局）。两条通道的取用都有审计行（`bridge.token` / `bridge.token-bearer`），被拒时记 `bridge.reject`（只记存在性与长度，不记值）。详见 `docs/decisions/0008` §7。
- **HTTP 路由准入走宿主 WebServer route auth**（0.13.0 起）：`/github-console/*` 注册时声明 `auth` 选择器——仅市场索引 `/github-console/market/index.json` 为 `anonymous`，其余（含 `/api/*`、`/bridge`、`/bridge/token`、`/setup` 等）全部 `required`。匿名索引仍受宿主 Host/Origin 来源检查；`/api/*` 仍先校验桥令牌（HttpOnly cookie 优先、Bearer 兜底，恒定时间比较），未认证的私密路由由宿主直接拒绝、不进入业务分支。`gh_status.bridge.admission` 只有两态：`webServer`（已挂载 WebServer）或 `none`（未挂载）。旧 `connection` 围栏兼容分支已随 0.2.x 支持一起移除（见 `docs/decisions/0009`）。
- **市场索引有意匿名**：`/github-console/market/index.json` 是 route auth 里唯一的 `anonymous` 路由，因为宿主侧的市场读取器抓取时不带浏览器会话；但它仍受宿主 Host/Origin 来源检查，索引内容与仓库里那份 JSON 相同，不含任何秘密。
- 回调与 setup 路由只在本机 webServer 上注册，不额外开端口。
- 所有对外错误信息不含凭据原文。
- **单一写闸门**：`readOnly`、能力校验与审批标记都在 `gh.call()` 这条出口上，工具与面板路由共用，无法绕过；每个写请求（成功或被拒）都写审计。**这一版新增的两个 GraphQL 面（讨论、Projects v2）也走同一个出口**，没有第二条出网路径。
- **审计轮转**：`audit.ndjson` 超过 2 MB 时改名为 `audit.ndjson.1`（只保留上一份），长期运行不会撑爆磁盘。
- **限流可见**：面板状态页显示 core / search / graphql 的剩余额度与重置时间（每分钟最多读一次）。

## License

MIT
