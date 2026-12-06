# GitHub 控制台（dsh-github-console）

[English](README.en.md) | 中文

DSH 的 GitHub 插件：在你自己的账号下注册一个私有 GitHub App，然后用左侧栏面板或 Agent 工具完成仓库浏览、文件读写、Issue / PR / Actions 查看，把本地插件发布到 GitHub，并在 GitHub Actions 里发 npm、生成自建市场索引。

## 装在哪

- 左侧栏「**GitHub 控制台**」页签 → 主面板（状态 / 仓库 / 收件箱 / 发布 / 市场）
- 设置页同名分区 → 同一个面板
- 仓库页可以打开文件、点「编辑」直接提交到默认分支（带 sha 冲突保护，不自动开 PR）
- Agent 工具（**41 个**，由代码生成核对）：gh_status, gh_auth, gh_audit, gh_repos, gh_tree, gh_file_read, gh_file_write, gh_issues, gh_issue_create, gh_issue_comment, gh_pulls, gh_pull_create, gh_pull_merge, gh_pull_detail, gh_pull_comment, gh_pull_review, gh_issue_update, gh_actions, gh_actions_rerun, gh_actions_log, gh_workflows, gh_workflow_dispatch, gh_notifications, gh_notifications_read, gh_code_search, gh_releases, gh_commits, gh_compare, gh_batch, gh_board, gh_ui, plugin_discover, plugin_preflight, plugin_publish, plugin_publish_status, plugin_release_asset, plugin_npm_publish, plugin_market_index, plugin_market_attach, plugin_market_probe, plugin_market_readiness
- 连接方式 5 种：GitHub App 安装、App 用户授权（OAuth 回调）、**设备码授权（Device Flow）**、个人访问令牌、环境变量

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
3. 点回调页里的 **安装 App**，把 App 装到你的账号或组织；回到面板点 **刷新状态**，若安装了多处，在「选择 installation」里点「使用」。

manifest 的三步必须在 **1 小时**内完成，`state` 一次性、5 分钟内有效（插件内按 1 小时兜底）。

## 凭据

| 键 | 内容 | 写入方 |
|---|---|---|
| `github-console/app` | App ID、PEM 私钥、slug、client_id/secret | manifest 回调自动写入 |
| `github-console/install` | 选中的 installation | 面板/工具 |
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
- **通知只有 PAT / 环境变量能读**：GitHub 不对 GitHub App 令牌（含 App 用户令牌）开放 `/notifications`，实测返回 `Resource not accessible by integration`。
- 面板「状态 → 连接方式」显示**能力矩阵**（代码读写 / PR / Issue / Actions / Workflow / 管理 / 通知 / 代码搜索），灰度即代表当前连接做不到。
- **只读降级**：`readOnly: true` 时，**任何**写请求（面板路由或 Agent 工具）都在唯一出口 `gh.call()` 被拒绝并留痕，不依赖各工具自觉。
- **审计留痕**：每个写请求（方法 + 路径 + 连接类型 + 结果）追加到 `$DSH_HOME/storages/dsh-github-console/audit.ndjson`，被拒绝的写同样留痕，可用 `gh_audit` 或面板查看。

## 发布一个插件

面板「发布」页填两样：本地插件目录（绝对路径或相对工作区）、目标 `owner/repo`（**仓库必须已存在**并授权给 App）。

发布步骤（全部通过 GitHub REST 完成，不需要本机 git，也不执行任何 `npm install` / `prepare` / `postinstall`）：

1. **体检** —— `package.json`（容忍 BOM）、`dsh.bundle.patch`、入口文件、README/LICENSE/.gitignore、疑似密钥正则、本机绝对路径、npm 同名同版本、**敏感文件名拦截**（`.env*`、`.npmrc`、`*.pem/key/p12` 等直接 block）、**分支保护探测**
2. **仓库** —— 确认仓库可访问（不存在时给出 `github.com/new?name=…` 链接）
3. **推送** —— 收集目录内文件（跳过 `node_modules`、`.git`），经 blobs → tree → commit → ref 提交到目标分支。**目标分支有保护时自动改走 PR**：把改动提交到 `dsh-publish/v<version>-<ts>` 临时分支 → 开 PR → squash 合并 → 合并成功后删除临时分支（并顺带清理历史遗留的已合并 `dsh-publish/*`）。仓库要求评审时不会假合并，而是把 PR 链接写进推送步骤、**跳过 Release**（tag 不能指向没进主干的代码）。配置项 `publishMode`：`auto`（默认，看分支保护）/ `direct`（总是直推）/ `pr`（总走 PR）。：
   - **删除同步**：远端有、本地没有的文件会被删除，但 `.github/workflows/*` 与 `.github/dependabot.yml` 属受保护路径，永不删除
   - **执行位**：本地可执行文件按 `100755` 提交，其余 `100644`；提交后回读 tree 校验，结果写进推送步骤详情
   - **文件数上限 300**：达到上限即 block（不再静默截断），超大文件会计入「跳过」并在详情里显示
4. **topic** —— 读出原有 topics，与配置里的 `topic`（默认 `dsh-plugin`）并集后整体写回；需要 `Administration: write`，没有权限时跳过而不是让发布失败
5. **Release** —— `v<version>`；已存在则跳过并提示
6. **市场探测** —— npm、仓库 topic、Release tag、`config.marketIndexUrls` 里的每个索引

探测失败记作 `unknown`，不会写成「未收录」——收录通常滞后 1–2 天。

npm 与市场索引的探测走的是插件自己的传输层（同一个代理 / 公共 DNS / CA 设置），不会绕过你的网络配置。

## 配置（`cordis.patch.yml` 的 config）

| 字段 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `https://api.github.com` | GHES 可改这里 |
| `appName` | 空 | App 名；留空用 `DSH GitHub Console <随机后缀>` |
| `publishBranch` | `main` | 发布目标分支 |
| `publishMode` | `auto` | `auto` 按分支保护决定直推还是 PR；`direct` 总是直推；`pr` 总走 PR |
| `topic` | `dsh-plugin` | 发布时合并的 topic |
| `marketIndexUrls` | `[]` | format-1 JSON 索引地址，逐个探测 |
| `maxPushBytes` | 8388608 | 单次推送的文件总字节上限 |
| `proxy` | 空 | 显式代理（如 `http://127.0.0.1:7897`）；留空则探测 `proxyPorts` 与 `HTTPS_PROXY` |
| `proxyPorts` | `[7897,7890,1080,...]` | 本机代理端口探测列表 |
| `dnsServers` | `['223.5.5.5','119.29.29.29']` | 绕过 hosts 的公共 DNS |
| `bypassHosts` | `true` | 用公共 DNS 直连，避免 hosts 劫持 |
| `caFile` | 空 | 需要信任自签 CA（企业代理/GHES）时指向 PEM |
| `requestTimeoutMs` | 20000 | 单次请求超时 |

## 网络：开不开代理都能用

插件按 **代理 → 公共 DNS 直连 → 系统 DNS 直连** 的顺序自动选路，成功的那条会被记住；代理开关变化后 30 秒内自动重新探测。

这条逻辑专治一种常见情况：装过 GitHub 加速工具（Watt Toolkit / Steam++ 等）后，hosts 把 `api.github.com` 改写成 `127.0.0.1`，本机 443 由加速工具用自签证书应答——浏览器信任它，但 Node/Electron 不信任，于是插件报 `fetch failed`。插件现在会改用公共 DNS 解析真实 IP 直连，因此**不关加速工具也能工作**；`gh_status` 的 `network` 字段会显示当前线路（如 `direct:public-dns`）与解析结果。

## 已知限制

- **个人仓库创建不在 API 内**：GitHub App 安装令牌结构上无法调用 `POST /user/repos`。请先建仓，或建空仓后让插件推送。
- **不在本机执行 npm**：npm 发布通过 GitHub Actions + Trusted Publisher（OIDC）完成；本机没有任何 npm 调用，也不保存 npm 令牌。
- 不自动提交第三方市场 PR：awesome-dsh-plugin 的条目录入仍需你提一次 PR（面板可生成条目字段）。
- 不接收 webhook（本地无公网入口），收件箱是拉取式。
- 只处理单个 installation；多账号需在面板里切换。
- 合并 PR / 重跑 CI 需要显式 `confirm: true`；它们不会走宿主的审批弹窗。
- 体检只做静态读取：命中的密钥会阻断发布并给出行号。
- 写请求（`POST/PATCH/DELETE`）**不自动重试**：超时后可能已经在服务端生效，重发会重复建 Issue/评论；读请求与 `PUT`（contents API 用 `sha` 做乐观锁）才重试。
- 推送后的执行位校验只能读回 GitHub 侧结果；本机是 Windows 时本地 `chmod` 语义受限，执行位规则的单元测试因此只在 Linux CI 上真跑。

## 测试与一致性

```bash
node scripts/check.mjs   # 工具数/版本/README/locale 一致性 + 安全标记存在性
node --test test/        # 纯函数与目录收集规则（CI 上跑，Linux 才检查执行位）
```

`test/pure.test.mjs` 覆盖：敏感文件名拦截、受保护路径、写操作能力映射、市场索引文档（单/多条目、时间戳稳定）、ZIP 解析（含 GitHub 日志那种「数据描述符导致本地头长度为 0」的回归用例）；`test/collect.test.mjs` 覆盖：拒绝敏感文件、300 上限标记 `truncated`、超大文件计入 `skipped`、执行位映射。

## 安全

- 私钥、安装令牌、桥令牌只在 Host 侧；面板用同源 `/github-console/api/*` + `Authorization: Bearer`，无令牌返回 401。
- 回调与 setup 路由只在本机 webServer 上注册，不额外开端口。
- 所有对外错误信息不含凭据原文。
- **单一写闸门**：`readOnly` 与能力校验都在 `gh.call()` 里，工具与面板路由共用，无法绕过；每个写请求（成功或被拒）都写审计。
- **审计轮转**：`audit.ndjson` 超过 2 MB 时改名为 `audit.ndjson.1`（只保留上一份），长期运行不会撑爆磁盘。
- **限流可见**：面板状态页显示 core / search / graphql 的剩余额度与重置时间（每分钟最多读一次）。

## License

MIT
