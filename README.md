# GitHub 控制台（dsh-github-console）

[English](README.en.md) | 中文

DSH 的 GitHub 插件：在你自己的账号下注册一个私有 GitHub App，然后用左侧栏面板或 Agent 工具完成仓库浏览、文件读写、Issue / PR / Actions 查看，把本地插件发布到 GitHub，并在 GitHub Actions 里发 npm、生成自建市场索引。

## 装在哪

- 左侧栏「**GitHub 控制台**」页签 → 主面板（状态 / 仓库 / 收件箱 / 发布 / 市场 / 看板 / 审计）
- 设置页同名分区 → 同一个面板
- 仓库页可以打开文件、点「编辑」直接提交到默认分支（带 sha 冲突保护，不自动开 PR）
- Agent 工具（**41 个**，由代码生成核对）：gh_status, gh_auth, gh_audit, gh_repos, gh_tree, gh_file_read, gh_file_write, gh_issues, gh_issue_create, gh_issue_comment, gh_pulls, gh_pull_create, gh_pull_merge, gh_pull_detail, gh_pull_comment, gh_pull_review, gh_issue_update, gh_actions, gh_actions_rerun, gh_actions_log, gh_workflows, gh_workflow_dispatch, gh_notifications, gh_notifications_read, gh_code_search, gh_releases, gh_commits, gh_compare, gh_batch, gh_board, gh_ui, plugin_discover, plugin_preflight, plugin_publish, plugin_publish_status, plugin_release_asset, plugin_npm_publish, plugin_market_index, plugin_market_attach, plugin_market_probe, plugin_market_readiness
- 连接方式 5 种：GitHub App 安装、App 用户授权（OAuth 回调）、**设备码授权（Device Flow）**、个人访问令牌、环境变量

两份随包文档值得先看一眼：**`docs/SELF-TEST.md`** 是陌生人照着敲就能跑完的自测清单（12 步，每步「命令 / 期望 / 失败时怎么办」），**`CHANGELOG.md`** 的 0.10.0 条目逐条写了本轮改了什么、用哪条验收判定。

## 第一次打开：不需要先登录

面板顶部会扫描你的工作区（`workspaceRegistry` 里登记的项目目录），列出所有声明了 `dsh.bundle.patch` 的插件，点「体检」直接出报告——**扫描与体检只读本地文件，不上传、不需要 GitHub 账号**。没扫到就在卡片里填一个父目录再扫。

体检通过后再点「发布」，向导只问三件事：**要发布的插件、发布到哪个账号、仓库名**（默认取 `package.json` 的名字）。分支、Release 说明、npm 发布都收在「高级设置」里。

## 发布到 npm（向导式，在 GitHub Actions 里跑）

面板「发布 → 高级设置 → npm 发布」里点一次「检查状态」，插件会告诉你现在处在哪一步，并按步给按钮和可复制值：

| 状态 | 面板显示 | 你要做的 |
|---|---|---|
| `needs-first-publish` | 「第一步：先在 npm 上发一次」+ 3 条步骤 | 建 npm granular token → 打开 Secrets 页面 → 新建 secret 名为 `NPM_TOKEN`（面板里有复制按钮）→ 回来点「生成 workflow 并触发发布」 |
| `ready` | 「已就绪」+ 5 个待填值，每个带「复制」 | 到 npm 的 Trusted Publisher 页面填 Provider / 用户 / 仓库 / workflow 文件名 / 允许动作，填一次即可 |
| `needs-workflow` | 提示缺 workflow | 点「生成 workflow 并触发发布」 |

面板给的 npm 令牌页地址跟随**当前登录的 GitHub 账号**（`https://www.npmjs.com/settings/<login>/tokens`）；还没连上 GitHub 时给通用入口 `https://www.npmjs.com/settings/`，不再猜一个用户名。想固定成某个账号就显式配 `npmUser`。

为什么还要人工：npm 只允许给**已存在**的包配置 Trusted Publisher（[npm docs](https://docs.npmjs.com/trusted-publishers/)），而且这台机器没有 npm，所以首次发布走「GitHub Actions + NPM_TOKEN」这条路；之后一律 OIDC，不再需要任何密钥。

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

## 图标与截图

- 插件图标：`icon.svg`（本插件的 Manifest 用 SVG，DSH 接受）。
- 位图图标：`assets/icon-512.png`、`icon-180.png`、`icon-96.png`，供商店卡片类列表使用（它们只收 GitHub 托管的 PNG/JPEG/WebP，拒收 SVG 与第三方图床）。
- 面板截图（真机截取，`screenshots.json` 指定顺序，1–8 张）。截图前点一下面板里的「**隐私：开**」：本机路径会显示成 `~/…`、本地插件名显示成 `@local/•••`、installation id 打码，分享出去不泄露机器信息：

| 状态页 | 发布页 | 市场页 | 仓库页 |
|---|---|---|---|
| ![状态：App、installation、令牌有效期、能力矩阵](assets/screenshots/01-status.png) | ![发布向导：三步表单与本地发现](assets/screenshots/02-publish.png) | ![市场：索引生成与一键加入市场源](assets/screenshots/03-market.png) | ![仓库：文件树、代码搜索与提交历史](assets/screenshots/04-repos.png) |

| 收件箱 | 看板 | 审计 |
|---|---|---|
| ![收件箱：通知、Issue/PR、批量操作](assets/screenshots/05-inbox.png) | ![看板：四列状态与统计](assets/screenshots/06-board.png) | ![审计：写操作留痕，可按被拒/成功筛选](assets/screenshots/07-audit.png) |

## 上架 dshmarket（awesome-dsh-plugin 列表）

那是**中央目录**：提 PR 到 `awesome-dsh-plugin/awesome-dsh-plugin`，一个 PR 最多 3 条，CI 会检查条目数、`dsh.bundle`、仓库年龄 ≥1 天、awesome-lint 与双语。面板里点「检查能否上 dshmarket」会把这几条逐项跑一遍，并给出可直接粘贴的条目字段（`url / name / category / icon / tarball`）。

与自建索引的区别：自建索引是**你自己的 JSON + git 源**，加进市场源立刻可见、无需审核；dshmarket 列表是**集中收录**，需要 PR 合并后才进目录（两种可以并存）。

## 自建市场索引（一键接入）

「市场」页两步：

1. **生成 / 更新市场索引** → 生成 format-1 的 `market/index.json` 提交进仓库（Git 源 + 当前提交，含图标、标题、描述、keywords、`engines.dsh`），并缓存一份在凭据服务里；
2. **一键加入 DSH 市场源** → 直接调 `pluginMarket.setIndexes` 写入你的市场源列表，然后**立刻用市场服务回读一次**（`search`）当作自证：返回条目名与默认版本，说明 Discover 能读到。

给的地址是插件自己的同源路由 `http://127.0.0.1:<端口>/github-console/market/index.json`，图标同源提供在 `/github-console/icon.svg`。这样即使 `raw.githubusercontent.com` 或 CDN 在你的网络里不可达，本机也能装。分享给别人时用仓库里的公开地址。

注意：市场服务有 10 分钟缓存，刷新索引后要等缓存过期（或重启）才看到新版本号。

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

- 选择存进 `github-console/active`，切换不会丢另一种连接的凭据；`authMode` 可固定成 `app|oauth|pat|env`。
- **记住的选择是偏好，不是锁**（0.10.1 起）：上次用的那种连接先试，失败时其余连接照常兜底；只有 `authMode` 是显式钉死。**过期且刷新失败的 OAuth 令牌会被跳过**，不再交给 GitHub（否则每个调用都回一句不透明的 `Bad credentials`），`gh_status.connections.oauth` 的 `expired` / `refreshable` / `reason` 与面板提示会告诉你「重新授权一次」。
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
- 面板里自己点的写操作**不走审批卡**（面板没有 agent，审批缝到不了它）：审计行记 `approval: 'panel-nonce'`，`detail` 里加 `via=panel`。这是「人自己点的」通道标记，不是服务端一次性 nonce 校验（面板写仍由同源 + 桥令牌保护，见「已知偏差」）。

审批策略是 `never` 时破坏性动作一律被拒；无人值守场景请改用面板路径或开 `readOnly`。

## 发布一个插件

面板「发布」页填两样：本地插件目录（绝对路径或相对工作区）、目标 `owner/repo`（**仓库必须已存在**并授权给 App）。

发布步骤（全部通过 GitHub REST 完成，不需要本机 git，也不执行任何 `npm install` / `prepare` / `postinstall`）：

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
| `authMode` | `auto` | `auto|app|oauth|pat|env`，决定优先用哪种连接 |
| `patEnvName` | `GITHUB_TOKEN` | 环境变量令牌的变量名 |
| `readOnly` | `false` | 打开后任何写请求在唯一出口被拒并留痕 |
| `writeThrottlePerSecond` | `1` | 重复敏感的写（issue / 评论 / 合并 / 派发）每秒速率，上限 20 |
| `gitWritePerSecond` | `5` | Git Data 内容寻址写（blob/tree/commit/ref）每秒速率，上限 20 |

## 网络：开不开代理都能用

选路顺序是 **代理（显式配置或探测到）→ 系统 DNS 直连 → 公共 DNS 直连**，成功的那条会被记住；代理开关变化后 30 秒内自动重新探测。**默认尊重本机 hosts 与 VPN**：只有同时满足「hosts 把这个域名指向回环地址」与「证书不受信或连接被拒」两条证据时，才自动改用 `dnsServers` 里的公共 DNS 直连一次，并把原因记下来。

这条逻辑专治一种常见情况：装过 GitHub 加速工具（Watt Toolkit / Steam++ 等）后，hosts 把 `api.github.com` 改写成 `127.0.0.1`，本机 443 由加速工具用自签证书应答——浏览器信任它，但 Node/Electron 不信任，于是插件报 `fetch failed`。插件会改用公共 DNS 解析真实 IP 直连，因此**不关加速工具也能工作**；`gh_status` 的 `network` 字段给出当前线路（如 `direct:public-dns`）、解析结果、以及 `bypass`（是否已不再遵守 hosts）与 `bypassReason`（为什么绕行）。面板在绕行时显示同一段说明（`network.hint`），不会默默改掉你的系统设置。

## 宿主兼容

- `package.json` 的 `engines.dsh` 是 `">=0.2.1-0 <0.3.0-0"`：宿主用 `includePrerelease` 语义判定，所以 `0.2.2-rc.5` 通过、`0.3.0-rc.1` 被拒。
- **0.3 发布后本插件会拒绝加载**——这是有意的取舍（装不上好过装坏了），届时 48 小时内出兼容版并标注。
- 状态页「状态」卡多一行「**宿主兼容**」：显示当前宿主版本（如「兼容 0.2.2-rc.5」）或「宿主版本不在支持范围内：…」，并把缺失的宿主服务一并点名（`webServer` 缺失 = 面板路由没注册、`pluginMarket` 缺失 = 市场页降级、`credentials` 缺失 = 致命）。
- 面板与 `gh_status.compat` 用的是同一套判定（`lib/compat.mjs`），不会出现「面板说兼容、宿主却拒绝加载」。

## 幂等：重试不重复建单

GitHub 没有服务端幂等键，所以这件事只能客户端尽力而为：

- 5 个创建类工具支持可选 `idempotencyKey`：`gh_issue_create`、`gh_issue_comment`、`gh_pull_create`、`gh_pull_comment`、`gh_workflow_dispatch`。同一个 key 第二次调用不发请求，直接返回第一次的结果并标记 `deduped: true`。
- 账本在本机：`$DSH_HOME/storages/dsh-github-console/idempotency.ndjson`，一行一条，保留 7 天（超过 2 MB 轮转 `.1`，与审计同策略）。
- 创建 issue / PR 时前面还有一次按标题的搜索作为**辅助**提示（GitHub 搜索索引有延迟，命中会标 `foundBy: 'search'`）——账本是主判据，搜索只是补充。
- **跨机器、跨会话去重不保证**：换台机器、换个 `$DSH_HOME` 就是一本新账。
- 写节流与它配套：重复敏感的写 1 次/秒（突发 5），Git Data 写 5 次/秒（突发 20），读请求不限速。两个速率都能在配置里调，非法值回落默认、超过 20 封顶。

## 工具参数要点

41 个工具的名字与 schema 由 `test/fixtures/tools.snapshot.json` 逐字锁住（改名/丢项/改参数会让 `scripts/check.mjs` 变红），这里只列容易踩的新增参数：

- `idempotencyKey`（可选）：上面 5 个创建类工具。
- `confirm`（必须为 `true`）：`gh_pull_merge`、`gh_actions_rerun`、`gh_batch`、`gh_workflow_dispatch`、`plugin_publish`、`plugin_npm_publish`、`plugin_release_asset`；`gh_issue_update` 只在 `state: closed` 时需要（重开不需要）。有审批通道时它是「这真是一次执行」的信号，没有审批通道时它是唯一的兜底确认。

## 测试与一致性

```bash
npm test                            # 15 个文件、91 例（node --test，TAP 汇总）
node scripts/check.mjs              # 工具数/版本/行数上限/导入方向/安全标记 + 工具快照
node scripts/check-i18n.mjs         # t('…') 键 ↔ locale/panel-en.json，双向 MISSING/UNUSED
node scripts/check-release.mjs      # package / PLUGIN_VERSION / CHANGELOG / market 索引版本一致
node scripts/acceptance.mjs         # A01…A13 验收判定（FAIL 退出 1，SKIP 不退出）
node scripts/commit-check.mjs       # 提交信息规范（本地无 git 时打印 SKIP(no-git)）
```

`npm run gate` 把上面六条串成一条（CI 的 `ci.yml` 跑的是同一组）。**沙箱 / Windows 注意**：`node --test` 直接跑会 `spawn EPERM`，必须带 `--experimental-test-isolation=none` 并显式列出测试文件——`npm test` 已经这样展开，手动跑单个文件时也要带上。

模块地图（`index.js` 只做装配，167 行；业务都在 `lib/` 的 20 个模块里，各自只做一件事）：

| 模块 | 职责 |
|---|---|
| `lib/gh.mjs` | 单一写闸门 `call()`（readOnly / 能力 / 审计）、GitHub API 封装、`gh_status` 状态 |
| `lib/http.mjs` | 传输层：代理 / DNS / hosts 绕行 / CA / 超时 / 重试 / 节流 |
| `lib/tools.mjs` | 41 个工具定义与执行 |
| `lib/panel.mjs` | 同源 `/github-console` 路由、桥令牌、面板 API |
| `lib/publish.mjs` | 体检、Git Data 分批推送、PR 回退、Release、分支解析 |
| `lib/jobs.mjs` | 发布 job 状态机（preflight → repo → push → topics → release → market） |
| `lib/collect.mjs` | 目录遍历：敏感文件拒绝、超大文件转资产、预算丢弃可见、执行位 |
| `lib/chunk.mjs` | 分批分区（≤250 文件 / ≤6 MiB，按目录聚合） |
| `lib/assets.mjs` | tarball 打包与 Release 资产上传 |
| `lib/install.mjs` | installation 解析（仓库 → 账号 → 硬指定）与按 id 的令牌缓存 |
| `lib/approval.mjs` | 破坏性集合、`tools/pre-execute` 审批闸门、`approval` 审计标记 |
| `lib/idempotency.mjs` | 幂等账本与写节流双桶 |
| `lib/compat.mjs` | 宿主版本判定与启动能力探测 |
| `lib/hosts.mjs` | hosts 文件解析（绕行前的证据） |
| `lib/secure.mjs` | 恒定时间令牌比较 |
| `lib/pure.mjs` | 纯规则：敏感文件名、受保护路径、能力映射、市场索引文档、ZIP |
| `lib/context.mjs` | 配置归一化、凭据键校验、显式共享上下文 |
| `lib/discover.mjs` | 工作区插件发现与相对目录解析 |
| `lib/market.mjs` | 市场索引生成 / 上架规则 / 探测与本地副本同步 |
| `lib/npm.mjs` | npm 发布状态机与 workflow YAML |

`test/pure.test.mjs`、`test/collect.test.mjs`、`test/chunk.test.mjs` 等覆盖纯规则；`test/flows/*` 用假传输层 + 假 ctx 跑 oauth / manifest / push / protected / retry 五条关键路径；`test/approval.test.mjs`、`test/idempotency.test.mjs`、`test/installation.test.mjs` 覆盖审批、幂等与多安装解析。

## 已知限制

- **个人仓库创建不在 API 内**：GitHub App 安装令牌结构上无法调用 `POST /user/repos`。请先建仓，或建空仓后让插件推送。
- **不在本机执行 npm**：npm 发布通过 GitHub Actions + Trusted Publisher（OIDC）完成；本机没有任何 npm 调用，也不保存 npm 令牌。
- 不自动提交第三方市场 PR：awesome-dsh-plugin 的条目录入仍需你提一次 PR（面板可生成条目字段）。
- 不接收 webhook（本地无公网入口），收件箱是拉取式。
- 体检只做静态读取：命中的密钥会阻断发布并给出行号。
- 写请求（`POST/PATCH/DELETE`）**不自动重试**：超时后可能已经在服务端生效，重发会重复建 Issue/评论；读请求与 `PUT`（contents API 用 `sha` 做乐观锁）才重试，Git Data 的内容寻址写单独只重试 5xx。
- 推送后的执行位校验只能读回 GitHub 侧结果；本机是 Windows 时本地 `chmod` 语义受限，执行位规则的单元测试因此只在 Linux CI 上真跑。
- **GHES 未实测**：`baseUrl` 指向 GHES 只按 GitHub REST 的路径实现，没有真实环境验证。
- **含 `/` 的分支名未实测**：`feature/x` 这类分支名在 API 路径里的编码（`%2F`）没有真实跑过；稳妥做法是用不含斜杠的发布分支。
- **跨机器幂等不保证**：账本在本机，换机器 / 换 `$DSH_HOME` 等于新账。
- **节流会拖慢批量发布**：重复敏感的写 1 次/秒是刻意的；一次大发布里 Git Data 写按 `gitWritePerSecond`（默认 5/s）走，批间还至少隔 1 秒。嫌慢就调这两个速率（封顶 20），但不要关掉它。

## 已知偏差（诚实记录）

- **三处行数上限相对方案表格上浮**：`lib/gh.mjs` 1680（0.10.1 为 D-14/D-15 上调 40 行，已登记）、`lib/tools.mjs` 1170、`lib/idempotency.mjs` 370。这些数字是「逐字迁移后的真实体量 + 余量」，不是新的目标值；上限只写在 `scripts/check.mjs` 的 `LINE_LIMITS` 里，调高必须连带说明理由。**待办**：`createGithub()` 仍是约 1.6k 行的单个闭包，下一步先拆 OAuth 那一簇（token / refresh / status / device flow → `lib/oauth.mjs`），再按请求族继续拆。
- **D-09 只落配置与校验脚本**：本机没有 git，不跑 `changeset version`；版本四处一致靠 `scripts/check-release.mjs` 与人工步骤保证。
- **D-10 的本地门禁是安全空转**：`SKIP(no-git)` 不算通过，真门禁在 CI（`commitlint` / `scripts/commit-check.mjs`）。
- **面板写路径没有一次性 nonce**：`approval: 'panel-nonce'` 目前只是通道标记（`usingApproval('panel-nonce')` + `detail` 带 `via=panel`），没有「服务端下发、单次有效」的 nonce 校验；面板写仍靠同源路由 + 桥令牌（恒定时间比较）保护。方案 §4.12 第 6 条想要的那层校验列为待办。

## 安全

- 私钥、安装令牌、桥令牌只在 Host 侧；面板用同源 `/github-console/api/*` + `Authorization: Bearer`，无令牌返回 401，令牌比较是恒定时间（先 sha256 摘要再 `timingSafeEqual`）。
- **HTTP 路由走宿主的信任围栏**（0.10.1 起）：除市场索引外，每个 `/github-console/*` 请求先问 `ctx.connection.requestRejection()`——宿主的 Host/Origin 白名单挡 DNS rebinding 与跨站调用，未认证调用者得 401，被拒时按 403/401 直接回绝、不进入业务分支。`gh_status.bridge.admission` 显示围栏是否生效（宿主没挂 `connection` 服务时降级为桥令牌校验并如实标注）。
- **市场索引有意匿名**：`/github-console/market/index.json` 不过围栏，因为宿主侧的市场读取器抓取时不带浏览器会话；索引内容与仓库里那份 JSON 相同，不含任何秘密。
- 回调与 setup 路由只在本机 webServer 上注册，不额外开端口。
- 所有对外错误信息不含凭据原文。
- **单一写闸门**：`readOnly`、能力校验与审批标记都在 `gh.call()` 这条出口上，工具与面板路由共用，无法绕过；每个写请求（成功或被拒）都写审计。
- **审计轮转**：`audit.ndjson` 超过 2 MB 时改名为 `audit.ndjson.1`（只保留上一份），长期运行不会撑爆磁盘。
- **限流可见**：面板状态页显示 core / search / graphql 的剩余额度与重置时间（每分钟最多读一次）。

## License

MIT
