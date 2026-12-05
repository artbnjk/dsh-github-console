# GitHub 控制台（dsh-github-console）

DSH 的 GitHub 插件：在你自己的账号下注册一个私有 GitHub App，然后用左侧栏面板或 Agent 工具完成仓库浏览、文件读写、Issue / PR / Actions 查看，把本地插件发布到 GitHub，并在 GitHub Actions 里发 npm、生成自建市场索引。

## 装在哪

- 左侧栏「**GitHub 控制台**」页签 → 主面板（状态 / 仓库 / 收件箱 / 发布 / 市场）
- 设置页同名分区 → 同一个面板
- 仓库页可以打开文件、点「编辑」直接提交到默认分支（带 sha 冲突保护，不自动开 PR）
- Agent 工具（21 个）：`plugin_discover`、`gh_status`、`gh_auth`、`gh_repos`、`gh_tree`、`gh_file_read`、`gh_file_write`、`gh_issues`、`gh_issue_create`、`gh_issue_comment`、`gh_pulls`、`gh_pull_create`、`gh_pull_merge`、`gh_actions`、`gh_actions_rerun`、`plugin_preflight`、`plugin_publish`、`plugin_publish_status`、`plugin_npm_publish`、`plugin_market_index`、`plugin_market_probe`

## 第一次打开：不需要先登录

面板顶部会扫描你的工作区（`workspaceRegistry` 里登记的项目目录），列出所有声明了 `dsh.bundle.patch` 的插件，点「体检」直接出报告——**扫描与体检只读本地文件，不上传、不需要 GitHub 账号**。没扫到就在卡片里填一个父目录再扫。

体检通过后再点「发布」，向导只问三件事：**要发布的插件、发布到哪个账号、仓库名**（默认取 `package.json` 的名字）。分支、Release 说明、npm 发布都收在「高级设置」里。

## 发布到 npm（在 GitHub Actions 里跑）

面板「发布 → 高级设置 → npm 发布」或工具 `plugin_npm_publish`：插件会写入 `.github/workflows/publish.yml`、用安装令牌触发 `workflow_dispatch`，并等这次运行结束回传结论与链接。**不保存任何 npm 令牌**。

两条门槛，都属于 npm 侧的规定而不是插件：

1. **首次发布不能用 OIDC**。npm 只允许给**已经存在**的包配置 Trusted Publisher，所以第一个版本必须手动发一次（`npm login && npm publish --access public`），或者给仓库加一个 `NPM_TOKEN` secret，让 workflow 用令牌发。
2. 之后在 npmjs.com → 该包 → **Settings → Trusted Publisher → GitHub Actions** 填三样：GitHub 用户（`artbnjk`）、仓库名（`dsh-github-console`）、workflow 文件名（`publish.yml`），并勾上允许的动作 `npm publish`。配好之后每次触发都不需要任何密钥。

包名必须是可发布的名字：本插件用的是 `dsh-github-console`（无 scope、无 `private: true`）。

## 自建市场索引（format 1）

`plugin_market_index` 生成 `market/index.json`（Git 源 + 当前提交，含图标、标题、描述、keywords、`engines.dsh`），提交进仓库后返回两个地址：

- **公开地址**：`https://raw.githubusercontent.com/<owner>/<repo>/main/market/index.json` —— 分享给别人用；
- **本机地址**：`http://127.0.0.1:<DSH 端口>/github-console/market/index.json` —— 由插件直接提供（同源、免鉴权、图标也一起提供给 `/github-console/icon.svg`）。当 raw 或 CDN 在你的网络里不可达时用这个。

把任一地址加进 DSH 的插件市场源（设置 → 插件 → 发现/市场源），Discover 里就能看到它。索引**钉住生成时的提交**，所以顺序是：先发布 → 再刷新索引。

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

## 发布一个插件

面板「发布」页填两样：本地插件目录（绝对路径或相对工作区）、目标 `owner/repo`（**仓库必须已存在**并授权给 App）。

发布步骤（全部通过 GitHub REST 完成，不需要本机 git，也不执行任何 `npm install` / `prepare` / `postinstall`）：

1. **体检** —— `package.json`、`dsh.bundle.patch`、入口文件、README/LICENSE/.gitignore、疑似密钥正则、本机绝对路径、npm 同名同版本
2. **仓库** —— 确认仓库可访问（不存在时给出 `github.com/new?name=…` 链接）
3. **推送** —— 收集目录内文件（跳过 `node_modules`、`.git`），经 blobs → tree → commit → ref 提交到目标分支
4. **topic** —— 读出原有 topics，与配置里的 `topic`（默认 `dsh-plugin`）并集后整体写回（该接口是全量替换，不会清掉你已有的 topic，也不会额外加别的 topic）
5. **Release** —— `v<version>`；已存在则跳过并提示
6. **市场探测** —— npm、仓库 topic、Release tag、`config.marketIndexUrls` 里的每个索引

探测失败记作 `unknown`，不会写成「未收录」——收录通常滞后 1–2 天。

## 配置（`cordis.patch.yml` 的 config）

| 字段 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `https://api.github.com` | GHES 可改这里 |
| `appName` | 空 | App 名；留空用 `DSH GitHub Console <随机后缀>` |
| `publishBranch` | `main` | 发布目标分支 |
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
- 不做 npm publish、不提交市场 PR：市场收录靠爬虫刷新。
- 不接收 webhook（本地无公网入口），收件箱是拉取式。
- 只处理单个 installation；多账号需在面板里切换。
- 合并 PR / 重跑 CI 需要显式 `confirm: true`；它们不会走宿主的审批弹窗。
- 体检只做静态读取：命中的密钥会阻断发布并给出行号。

## 安全

- 私钥、安装令牌、桥令牌只在 Host 侧；面板用同源 `/github-console/api/*` + `Authorization: Bearer`，无令牌返回 401。
- 回调与 setup 路由只在本机 webServer 上注册，不额外开端口。
- 所有对外错误信息不含凭据原文。

## License

MIT
