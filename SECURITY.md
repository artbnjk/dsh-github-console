# 安全策略（SECURITY）

本文件说明 dsh-github-console 的安全边界、凭据放在哪里，以及发现问题时怎么报告。

## 支持的版本

| 版本 | 安全修复 |
| --- | --- |
| `0.13.x` | ✅ 接受报告与修复 |
| `0.12.x` 及更早 | ❌ 不再修复，请先升级到 `0.13.x` |

插件是 DSH 的 bundle，装在 DSH 宿主里运行；宿主版本请在状态页核对（`engines.dsh` 声明的区间之外会拒绝加载）。

## 怎么报告

**请不要开公开 issue。** 公开的复现步骤等于把利用方式写给所有人。

- 首选：GitHub Security Advisory —— 仓库 **Security** 页 → *Report a vulnerability*（私下、可协作、能附带附件）。
- 备选：在 GitHub 上私下联系仓库所有者（`<owner>`）。

请在报告里写清：插件版本、DSH 宿主版本、连接方式（App / OAuth / 设备码 / PAT / env）、复现步骤、影响面，以及你认为的攻击者模型。
**不要**在报告里粘贴真实的安装令牌、私钥、PAT、`client_secret` 或 `.env` 内容——用 `<token>` 这样的占位符，必要时只给前后各 4 个字符。
首次回复是尽力而为（通常一周内），不接受的时间承诺也不会被写进 FAQ 里假装成立。

## 凭据放在哪里

- 所有凭据都交给 **DSH 凭据服务**（host 侧），键为 `github-console/{app, install, pat, oauth, bridge, active}`。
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

## 这个插件会动用你的 GitHub 权限

- 插件通过 GitHub App 的安装令牌**读写你授权的那部分仓库**：提交与推送（Git Data API）、
  创建 Release、建/改 issue 与 PR、合并 PR、重跑 workflow、创建分支与 topic。
- 因此**只安装你自己注册的 App**。别人给你的 `client_id` / 私钥 / 安装链接都不要装：
  那等于把仓库写权限交给对方。安装时只勾选真正需要那几个仓库，不要用 "*All repositories*" 图省事。
- `readOnly: true` 时所有写工具在唯一写闸门 `call()` 里被拒（`READ_ONLY`），并照样写一行拒绝审计；
  能力位不足（App 只读安装、令牌只读）时同样拒绝，不靠调用方自觉。

## 供应链与依赖

- 运行时**零第三方依赖**（`dependencies` 为空）；`lib/` 只用 Node 内置模块。
- npm 发布走 GitHub Actions 的 Trusted Publisher（OIDC），插件本身不保存、也不使用 npm 令牌。
- 发布 preflight 按**文件名**拒绝 `.env*`、`.npmrc`、`.netrc`、`*.pem|key|p12|pfx|jks`、`id_rsa*`、
  `credentials.json`，命中即阻断；命中位置在发布步骤里给出。

## 不做什么（明确的能力边界）

- 不接收 webhook：本机没有公网入口，收件箱是拉取式。
- 不在本机执行 `npm publish`、不保存 npm 令牌。
- 不代为操作第三方市场（awesome-dsh-plugin）的 PR。
- 不把凭据或 GitHub 响应原文写进错误信息。
