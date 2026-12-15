# 安全策略（SECURITY）

本文件说明 dsh-github-console 的安全边界、凭据放在哪里，以及发现问题时怎么报告。
本项目由单人维护，未接受第三方安全审计；下面的边界说明以仓库代码与可复现测试为准，不构成商业支持承诺。

## 支持的版本

| 版本 | 安全修复 |
| --- | --- |
| `0.14.x` | ✅ 接受报告与修复 |
| `0.13.x` 及更早 | ❌ 不再修复，请升级到 `0.14.x` |

插件是 DSH 的 bundle，装在 DSH 宿主里运行；宿主版本请在状态页核对（`engines.dsh` 声明的区间之外会拒绝加载）。

## 怎么报告

**请不要开公开 issue。** 公开的复现步骤等于把利用方式写给所有人。

- 首选：GitHub Security Advisory —— 仓库 **Security** 页 → *Report a vulnerability*
  （<https://github.com/artbnjk/dsh-github-console/security/advisories/new>；私下、可协作、能附带附件）。
- 备选：在 GitHub 上私下联系仓库所有者（`artbnjk`）。

请在报告里写清：插件版本、DSH 宿主版本、连接方式（App / OAuth / 设备码 / PAT / env）、复现步骤、影响面，以及你认为的攻击者模型。
**不要**在报告里粘贴真实的安装令牌、私钥、PAT、`client_secret`、Cookie 或 `.env` 内容——用 `<token>` 这样的占位符，必要时只给前后各 4 个字符。
维护者会**尽力而为**地查看并回复报告，但**不承诺响应时限或 SLA**；这是单人维护项目，请勿把它当作商业支持通道。

## 0.14.0 的破坏性动作防护、面板写 nonce 与复杂度边界

- **工具层只读预览（0.14.0 F1）**：写操作工具支持 `preview` 参数及同义别名 `dryRun`（例外：`plugin_release#npm_publish` 的 `dryRun` 仍是让 workflow 执行 `npm publish --dry-run`，该动作的只读预览请用 `preview: true`）。
  预览只返回目标、影响面、是否可撤销与确认名要求，**不向 GitHub 发请求、不触发审批、不写审计**。
- **危险动作确认名（0.14.0 F1）**：所有 A 级动作执行时必须同时带 `confirm: true` 与 `confirmName`（仓库类动作为 `owner/name`，
  gist 为 gist id，批量操作为去重后的 `owner/name` 列表）。缺失返回 `CONFIRM_NAME_REQUIRED`，不匹配返回 `CONFIRM_NAME_MISMATCH`，
  两类拒绝都发生在发任何 GitHub 请求、写任何审计之前。
- **面板破坏性操作（0.14.0 预览 + 0.14.0 F2 真 nonce）**：先通过同源 `POST /github-console/api/preview` 展示影响面与备份建议，用户输入确认名后才提交原写路由。
  0.14.0 起以下 11 条面板破坏性 POST 写路由还要求真正的一次性 nonce：`repo/delete`、`repo/update`、`git/branch/delete`、`git/tag/delete`、`git/default-branch`、`pull/merge`、`issue/update`（仅 `state=closed`）、`workflows/dispatch`、`publish/run`、`npm/dispatch`、`release/asset`。
  - 签发接口 `POST /github-console/api/write-nonce` 与校验都位于宿主 WebServer route auth（`required`）和桥令牌校验**之后**；未认证请求先 401，不消耗 nonce 失败次数。
  - 服务端只存**内存中的 sha256 哈希**，绑定 method + route + 规范化 body 哈希 + 连接快照 + 桥身份哈希；5 分钟 TTL、单次消费、失败 5 次作废；明文 nonce 只在签发响应返回一次，不落盘、不进审计/日志。
  - 缺失/错误/过期/重放/错 payload/错连接/错桥身份分别返回 `NONCE_REQUIRED` / `NONCE_INVALID` / `NONCE_EXPIRED`，拒绝时不进入 `gh.call()`、不发 GitHub 请求、不写写审计行（只写 `panel.nonce-*` 拒绝审计）。
  - 审计行里的 `approval: 'panel-nonce'` 仍是旧的通道标记，与真实 nonce 的 `panel.nonce-issued` / `panel.nonce-consumed` / `panel.nonce-reject` 行相互独立；不要把通道标记当成 nonce 校验证据。
  - 普通低风险读写（读路由、`/api/status`、追加式写等）仍只靠宿主 route auth + 同源 + 桥令牌，不要求 nonce。
- `readOnly: true` 时所有写操作仍在唯一写闸门 `call()` 里被拒（`READ_ONLY`），并照样写一行拒绝审计；
  能力位不足（App 只读安装、令牌只读）时同样拒绝，不靠调用方自觉。
- **复杂度与 git 解析边界（0.14.0 F3）**：`lib/gh.mjs` / `lib/publish.mjs` / `lib/proposals.mjs` 的大块功能逐字拆到 `lib/gh-audit.mjs` / `lib/publish-release.mjs` / `lib/proposals-core.mjs` 并同名 re-export；`client.js` 由 `client-src/*.js` 确定性拼接生成（`scripts/build-client.mjs`，`scripts/check.mjs` 校验逐字一致），运行时仍单文件加载、零第三方依赖；自研 git 解析新增浅克隆/缺对象/submodule/symlink/CRLF/大历史/idx v1·v2/OFS·REF delta/worktree fixtures，仍不执行 git 子进程，读不懂保持 `WORKSPACE_UNREADABLE`，不降级为干净或 no-git。

## 凭据放在哪里

- 所有凭据都交给 **DSH 凭据服务**（host 侧），键都在 `github-console/` scope 下：
  `github-console/app`、`install`、`pat`、`oauth`、`oauth-device`、`oauth-callback`、`active`、`bridge`、`index`、`workspace`。
  其中 `github-console/oauth` 是 0.10.2 及以前设备码/回调共用的旧槽，只读保留、不自动删除（迁移逻辑与回滚见 0005）。
- 凭据**不写入**插件的配置文件、不写入被发布的仓库文件、不写入日志、不出现在面板 DOM 里。
  面板只显示账户名、App id、installation id（隐私模式下打码）与令牌到期时间。
- 私钥与令牌只在 Host 侧进程内使用；面板通过同源 `/github-console/api/*` + `Authorization: Bearer <桥令牌>`
  与 Host 通信，无令牌返回 `401`。
- 插件不内置任何 App/Secret：App 是**你自己注册、自己安装**的。

## 审计与本地留存

- 每个写请求（成功或被拒）追加一行到 `$DSH_HOME/storages/dsh-github-console/audit.ndjson`：
  时间、动作（`METHOD path`）、账户、结果、失败原因。
- 该文件**只在本机留存**，不上传、不同步；超过 2 MB 轮转为 `audit.ndjson.1`（只保留上一份）。
- 审计行里不含令牌原文；卸载插件不会自动删除该目录，需要你自己清掉。
- 只读预览（`preview` / `dryRun`）与被 `confirmName` 拒绝的调用不写审计；真实的写请求（含被 `readOnly` / 能力位拒绝的写）仍会写审计。

## 这个插件会动用你的 GitHub 权限

- 插件通过 GitHub App 的安装令牌**读写你授权的那部分仓库**：提交与推送（Git Data API）、
  创建 Release、建/改 issue 与 PR、合并 PR、重跑 workflow、创建分支与 topic。
- 因此**只安装你自己注册的 App**。别人给你的 `client_id` / 私钥 / 安装链接都不要装：
  那等于把仓库写权限交给对方。安装时只勾选真正需要那几个仓库，不要用 "*All repositories*" 图省事。

## 供应链与依赖

- 运行时**零第三方依赖**（`dependencies` 为空）；`lib/` 只用 Node 内置模块；不使用 `child_process`。
- **npm 发布现状**：`publish.yml` 目前通过 GitHub Actions 的 `NPM_TOKEN` secret 鉴权（短期 granular token，仅 `dsh-github-console`、
  Read and write、Bypass 2FA，**2026-12-22 到期**），并保留 `id-token: write` 用于 provenance 签名；计划在到期前轮换或切换到
  npm Trusted Publisher（OIDC）。**插件本身不保存、也不使用 npm 令牌**，本机不执行 `npm publish`，也不读取 `NODE_AUTH_TOKEN`。
  不要在任何文件、issue 或日志里写 token 值。
- 发布 preflight 按**文件名**拒绝 `.env*`、`.npmrc`、`.netrc`、`*.pem|key|p12|pfx|jks`、`id_rsa*`、
  `credentials.json`，命中即阻断；命中位置在发布步骤里给出。

## 不做什么（明确的能力边界）

- 不接收 webhook：本机没有公网入口，收件箱是拉取式。
- 不在本机执行 `npm publish`、不保存 npm 令牌（npm 发布由 GitHub Actions 使用仓库 secret 执行）。
- 不代为操作第三方市场（awesome-dsh-plugin）的 PR。
- 不把凭据或 GitHub 响应原文写进错误信息。
- 不声称所有面板写都有非对称/审批卡级保护：一次性 nonce 只覆盖 0011 列出的 11 条破坏性 POST 写路由；不声称经过第三方安全审计或提供 SLA。
