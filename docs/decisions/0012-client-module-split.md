# 0012 · client.js 源文件拆分与确定性拼接（F3-2）

> 状态：已采纳（0.14.0）
> 记录原因：`client.js` 单文件 3,760 行（拆分前实测），F3 要求按视图/纯函数拆源文件并保持零运行时依赖、防御式 apply、无 `useSyncExternalStore`、`client applied` 标记、隐私模式与 TDZ 约束。
> 依据：`@deepseek-ai/dsh-client-modules` README/src（0.3.0-rc.2）、`package.json`（`exports["./client"]`）、`scripts/check.mjs`、`test/client-render.test.mjs`。

## 1 先核对宿主加载能力（不凭猜测）

- DSH 0.3 的 client module loader 对一个包只读取 `package.json` 的 `exports["./client"]`（本插件为 `./client.js`），Host 端点把该单文件作为 bundle 快照并通过 `/plugins` combo 提供；浏览器端 `window.__ModuleLoader__.load({ id, factory(require) })` 每个包只注册一个入口 factory。
- README 说明 `require.async('./client.<name>.js')` 的懒加载 chunk 是构建工具（tsdown）产物：需要额外 chunk 文件、注册 `deps` 与构建链。本插件坚持**零第三方依赖、零构建运行时**，不引入 tsdown/额外运行时加载协议，也不假设未验证的 chunk 手写格式可用。
- 因此采用**确定性源码拼接**：把源文件按职责拆到 `client-src/`，由仓库内无依赖脚本 `scripts/build-client.mjs` 按文件名排序逐字拼接生成根目录 `client.js`（仍是宿主读取的 `exports["./client"]` 单文件）。运行时没有新依赖、没有新模块协议；构建只在本地/CI 执行，`check.mjs` 强制 `client.js` 与源文件拼接结果逐字一致，手改 `client.js` 会被门禁打回。

## 2 源文件划分（按视图/纯函数）

| 源文件 | 内容 | 约束 |
|---|---|---|
| `client-src/00-prelude.js` | 模块工厂开头、React/`h`、隐私遮蔽、i18n `t/tf`、compat 文案、locale 安装、bridge 认证、`makeApi`、`confirmedWrite`（F2 nonce 流）、`nonceErrorMessage` | 文件开头保留 `window.__ModuleLoader__.load({ id: 'dsh-github-console', factory(require) {` 原样 |
| `client-src/10-ui.js` | `S` 样式、`Tab`、健康条、快捷键、审计行、`useAsync`、探测/发布步骤视图、命令面板 `Palette` | 纯 UI 组件/工具，不触碰网络策略 |
| `client-src/20-dialog.js` | `undoCapabilityLabel` 与 `DestructiveConfirmDialog`（F1 预览/确认名） | 确认名 trim 后严格相等才启用确认按钮；错误保留弹窗 |
| `client-src/30-repo.js` | `RepoGit`（分支/标签/仓库记录）、本地 diff/`RepoLocal` | 破坏性按钮统一走 `requestConfirm`/`confirmedWrite` |
| `client-src/40-console-state.js` | `Console` 前半：状态声明（Hooks 在 effect 之前，守 TDZ）、effects、数据加载与主要操作 | 所有 `useState/useRef/useCallback/useMemo/useEffect` 必须保持声明顺序 |
| `client-src/50-console-actions.js` | `Console` 中段：提案/审批/发布/市场/发布资产等操作处理器 | 保持 F1/F2 提交流程与错误处理不变 |
| `client-src/60-console-views-a.js` | 渲染段 A：设置页签、审批/连接/总览/仓库/收件箱视图 | 保留原 JSX（`h()`）结构与样式 |
| `client-src/70-console-views-b.js` | 渲染段 B：设置-发布与市场、动态、审计视图与主 return 收尾 | 保留原视图条件与文案 |
| `client-src/80-page-apply.js` | `Page`、侧栏/设置图标、防御式 `apply`（逐槽 try + `client applied` 标记）与工厂收尾 | 不改桥令牌/cookie/bearer 逻辑；不新增 `useSyncExternalStore` |

- 所有片段按文件名顺序拼接，仍位于同一个 `factory(require)` 闭包内，共享作用域与原单文件完全一致；不改变任何函数实现、样式、文案或网络路径。
- 片段中只有 00/80 是文件头尾；中间片段是同一 factory 体内的连续切片（不是独立模块），因此不单独 `node --check`，由 `scripts/build-client.mjs` 拼回 `client.js` 后统一 `node --check`/`vm.Script`/`test/client-render.test.mjs` 与真机刷新验证。

## 3 构建与门禁

- `scripts/build-client.mjs`：按文件名排序读取 `client-src/*.js`，逐字拼接（UTF-8 无 BOM，片段之间保持原换行）写出 `client.js`；支持 `--check` 只校验不写入；输出行数/哈希。
- `scripts/check.mjs`：
  - 要求 `client.js` 存在且等于 `client-src/*.js` 的确定性拼接（不一致直接红，禁止手改生成文件）；
  - 为每个 `client-src/*.js` 与生成的 `client.js` 在 `LINE_LIMITS` 登记上限（不抬任何旧上限），片段上限按实测+余量设定；
  - 保留 `client applied` 标记、`useSyncExternalStore` 禁止、`client.js` 解析检查；
  - `package.json` 的 `files` 增加 `client-src`（让发布包含可复现源），`scripts.build:client = node scripts/build-client.mjs`。
- 改客户端流程：改 `client-src/*.js` → 运行 `node scripts/build-client.mjs` → `node scripts/check.mjs` → `node --test --experimental-test-isolation=none test/client-render.test.mjs` → 重载/刷新页面（Ctrl+R）真机验证；**不要直接改 `client.js`**（`--check` 会报漂移）。

## 4 不变量与验证

- 零新增第三方依赖；`client.js` 仍由 `exports["./client"]` 单文件提供，宿主加载方式不变；不新增网络请求路径。
- 防御式 `apply`（locale try、逐槽 try、每槽失败只丢一个槽、`console.info('[github-console] client applied')`）不变。
- 不使用 `React.useSyncExternalStore`；隐私模式（`maskPath`/`maskName`/`privacy`）与 TDZ 规则（hooks 在 effect 前声明）不变。
- 校验：`node scripts/build-client.mjs --check`、`node scripts/check.mjs`、`test/client-render.test.mjs`（23 例）、`gates.mjs` 22/22、全量门禁、真机重载 + 刷新页面 + 隐私截图（`_backup/dsh-github-console-0.14.0-evidence/`）。
- 未验证项：真实浏览器逐一点击全部破坏性弹窗/普通读写的 UI 全路径仍由 fake-React 测试覆盖；0.14.0 Linux CI 未推送未运行；npm 仍用 2026-12-22 到期的 `NPM_TOKEN`。
