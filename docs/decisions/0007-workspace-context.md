# 0007 · 工作区仓库上下文：`lib/workspace.mjs` 的模块边界（Z-04 / F-02）

> 状态：**已编码**（`52f8649` 落地 `lib/workspace.mjs`，121 行 / 上限 130；
> `1083620` 的 F-02a 已让工具默认 `owner`/`name` 走该上下文）。本文是它的立项边界，**契约仍然有效**——
> 已落地的实现经核对与本文逐条一致（工厂注入、只 import `./creds.mjs`、无模块级 `let`、
> `WORKSPACE_CRED` 在守卫数组内、`persisted` 回读、`WORKSPACE_UNSET`）。
> 记录原因：Z-04 原计划建 `lib/workspace.mjs` 承载「当前仓库上下文」，实际未建
> （改由 `lib/creds.mjs` 腾行数）。它与 F-02 绑定，而 F-02 本轮要做。
> 模块边界不定死，编码线会自己在 `lib/tools-repo.mjs` 里散落 `owner`/`name` 缺省逻辑，
> 或者把它塞进只剩 8 行余量的 `lib/context.mjs`。
> 依据：`lib/context.mjs`、`lib/creds.mjs`、`lib/discover.mjs`、`lib/tools-repo.mjs`、
> `lib/compat.mjs`、`lib/install.mjs`、`lib/proposals.mjs`、`scripts/check.mjs`、
> `docs/decisions/0003` §2、`docs/decisions/0005` §0.2。

本文只定契约，不改代码。行号指向当前工作树（HEAD `72aa15f`）。

---

## 0 先解决一个命名冲突

**`lib/discover.mjs:119` 已经有一个叫 workspace 的东西**：`createWorkspacePaths(ctx)`，
它持的是「**本机目录**」语义——`workspaceRegistry.list()` 里每个条目的
`directory` / `getDirectory()` / `path`（`lib/discover.mjs:159-173`），
以及 `workingDirectory.get(session)` / `.defaultDirectory`（`:124-137`）。

Z-04 要的 `lib/workspace.mjs` 持的是「**远端仓库绑定**」语义——`owner` / `name`。

**裁定：模块名保持 `lib/workspace.mjs`（Z-04 已拍板），但必须在模块注释第一行写明区分口径**，
建议文案：

> This is the *repository* context (which `owner/name` a call defaults to), not the
> local-directory one in `lib/discover.mjs` (`createWorkspacePaths`). Two different
> things share the word "workspace"; they must never be merged.

**不许**把两者合并成一个模块，也**不许**让 `lib/workspace.mjs` import `lib/discover.mjs`
（会制造 `workspace.mjs → discover.mjs → publish.mjs` 的新依赖边，
而 `lib/discover.mjs:8` 已经 import `./publish.mjs`）。

---

## 1 它持有什么状态

### 1.1 状态内容

| 状态 | 类型 | 说明 |
|---|---|---|
| `owner` | string | 仓库 owner（user 或 org） |
| `name` | string | 仓库名 |
| `source` | string | 绑定来源枚举：`'explicit'`（人显式绑定）/ `'git-remote'`（F-09 推导）/ `''`（未绑定） |
| `boundAt` | string | ISO，绑定时刻 |
| `gitRoot` | string | 绑定的本地仓库根（绝对路径）；`source === 'explicit'` 时可为空 |
| `dirty`（**不持久化**） | — | 见 §3：脏判据是**每次切换时重新算**的，绝不落盘 |

### 1.2 持久化位置：新增一个凭据键

**裁定**：新增 `WORKSPACE_CRED = 'github-console/workspace'`，payload 形如
`{ owner, name, source, boundAt, gitRoot }`。

| 依据 | 证据 |
|---|---|
| 现有 10 个键都在 `github-console/` scope 下 | `lib/creds.mjs:9-41` @ `1083620`（含本方案新增的 `WORKSPACE_CRED`） |
| 键名过 import 时的格式守卫 | `lib/creds.mjs:57` @ `1083620` 的正则 `/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/`；`github-console/workspace` 两侧都是纯小写字母，✅ |
| **新键必须加进守卫数组** | `lib/creds.mjs:45-56` @ `1083620`。`0005` §0.2 已专门为这条写过：「该守卫在 **import 时**跑（模块顶层，不在函数里）……不加进去，新键就完全不受校验」。**漏加 = 新键零校验**，这是本节最容易漏的一步。**已落地**：`WORKSPACE_CRED` 已在该数组内（`lib/creds.mjs:55`） |
| 不用进程内状态 | `createAppContext`（`lib/context.mjs:139-152`）是 per-apply 的容器，其注释写明「Kept in one explicit container so the same value can never be reached through a second, hidden owner」。仓库绑定**跨会话**有意义（换会话不该丢当前仓库），所以权威必须在凭据槽 |
| **不写 `AUTH_CRED`** | `AUTH_CRED` 的 payload 是 `{ kind }`，取值域已被 `0005` §1.2 定死（6 个 + `none`）。塞 `owner`/`name` 进去会污染连接种类 |

**`lib/creds.mjs` 的改动量**：+1 个 `export const`（约 4 行含注释）+ 1 行加进守卫数组。
**已落地**：`lib/creds.mjs` 现 **60 行**（`1083620`），**不在 `scripts/check.mjs:173-261` 的
`LINE_LIMITS` 里**（已核实：24 个键不含 `creds.mjs` / `oauth.mjs` / `chunk.mjs` / `install-resolve.mjs`）
→ **无上限压力**。

### 1.3 切换校验

切换（`bind`）时必须按顺序做四件事，**任何一步失败都不改凭据槽**：

1. 读当前绑定（`read`）；
2. **若 F-02b 已落地**：`assertClean()`（§3）。脏 → 抛 `WORKSPACE_DIRTY`，**不写槽**；
3. 写 `WORKSPACE_CRED`（`lib/gh.mjs:128-132` 的 `writeRecord` 语义：凭据服务不可用时**抛错**，
   不静默）；
4. **写后回读一次**确认落盘。理由同 `0005` §7.4：`deleteRecord` 的 `.catch(() => {})`
   已经证明这个凭据服务**会静默失败**，所以「写成功」不等于「真写进去了」。
   返回值必须能区分 `{ ok: true, persisted: true }` / `{ ok: true, persisted: false }`。

**连接无关**：仓库绑定与 GitHub 连接种类（`AUTH_CRED`）**互不影响**。
换连接不需要重新绑定仓库，换仓库不需要重新授权。**但**：`owner`/`name` 是否真的可访问，
取决于当前连接的 installation（`lib/install.mjs:55` 的 `resolveInstallation(owner, repo)`），
**绑定时不做可访问性校验**——那要一次 GitHub 请求，会把「设当前仓库」变成一次隐式外呼
（与 `0005` §3「迁移里禁调 GitHub API」同一类纪律）。可访问性由后续第一次真实调用去发现。

---

## 2 谁可以 import 它

`scripts/check.mjs:282-330` 的四条硬规则，逐条对齐：

| 规则 | 位置 | `lib/workspace.mjs` 的遵守方式 |
|---|---|---|
| `lib/*` 不得回指 `index.js` | `check.mjs:309-312`（正则 `/(^\|\/)index\.js$/`） | **零** `index.js` import |
| 不得有运行时包依赖 | `check.mjs:305-308`（非 `node:` 且非 `./` / `../` 一律报错） | 只 import `node:path` / `node:fs/promises`（如需）+ `./creds.mjs` |
| `PURE_MODULES` 只许 import `node:` | `check.mjs:296`、`:294` | **不进 `PURE_MODULES`**。它需要 `ctx`（拿 credentials / workspaceRegistry / workingDirectory）**作为参数**——虽然 `ctx` 是参数不是 import、加进 `PURE_MODULES` 也不会红，但**语义上不该加**：pure 的定义是「不需要宿主就能单测」（`lib/pure.mjs:1-7`、`lib/destructive.mjs:3-5`），workspace 依赖宿主服务 |
| 依赖图无环 | `check.mjs:322-330` | `workspace.mjs → creds.mjs`（`lib/creds.mjs` 零 import，是叶子）→ **无环** |

**只 import `./creds.mjs`，不 import `./context.mjs`。**
理由：`lib/context.mjs:16-26` 虽然 re-export 了全部键，但它同时 export
`normalizeConfig` / `createAppContext` / `PLUGIN_DIR` / `PREFIX` / `UI_VIEWS` / `UI_SUBS`；
`lib/creds.mjs` 是更小的叶子，且 `0005` §0.2 已确立「键名的归属在 `creds.mjs`」。
**保持最小依赖面。**

**允许 import `lib/workspace.mjs` 的模块**：

| 模块 | 用途 |
|---|---|
| `index.js` | 装配：`const workspace = createWorkspace({ ctx, cfg })`，注入 `createTools` 的 deps（`lib/tools.mjs:34-36` 的解构要加 `workspace`）与 `createPanel` 的 deps（`lib/panel.mjs:45`） |
| `lib/tools.mjs` | 把 `workspace` 放进 `shared`（`lib/tools.mjs:74-94`，`workspace` 在 `:83`），与 `gh` / `cfg` / `proposals` 并列 |
| `lib/tools-repo.mjs` | 消费 `owner`/`name` 缺省（§4） |
| `lib/panel.mjs` | 面板「当前仓库」的设置与展示 |

**必须走参数注入**：`createWorkspace({ ctx, cfg })` 工厂，`ctx` 由 `index.js` 传入。
与 `createInstallations({ call, readRecord, writeRecord })`（`lib/install.mjs:22`）、
`createProposals({ ... })`（`lib/proposals.mjs:146`）、
`createWorkspacePaths(ctx)`（`lib/discover.mjs:119`）同款。
**不许模块级 `let`**（`lib/context.mjs:8-11` 的 D-03 S0 纪律：「没有 module-level `let`，所以没有模块边界能意外够到它」）。

---

## 3 与 `lib/context.mjs` 的职责切分

`lib/context.mjs` **152 行 / 上限 160（`scripts/check.mjs:175`），只剩 8 行余量**。

**裁定：`lib/workspace.mjs` 不往 `lib/context.mjs` 加任何一行。**

| `lib/context.mjs` 持 | `lib/workspace.mjs` 持 |
|---|---|
| `normalizeConfig`（`:46-129`）——配置归一化 | 仓库绑定状态与切换校验 |
| `createAppContext`（`:139-152`）——per-apply 共享可变容器 | 跨会话持久化的 `owner`/`name`（凭据槽） |
| `PLUGIN_DIR`（`:44`）、`PREFIX`（`:30`）、`UI_VIEWS` / `UI_SUBS`（`:38-39`） | 读缓存（闭包内） |
| 凭据键 re-export（`:16-26`） | `WORKSPACE_CRED` **定义在 `lib/creds.mjs`**，不在这里 |

**关键点：读缓存放 `lib/workspace.mjs` 的闭包里，不放 `createAppContext`。**
与 `lib/proposals.mjs:154-164` 的 `records` / `busy` / `plaintextNonces` / `loaded` 同款。
这样 `createAppContext` 完全不动，`context.mjs` 的 13 行余量留给它自己的配置项增长。

---

## 4 F-02 的验收语义（写死）

### 4.1 「省略 owner/name 时取 workspace 值」

**现状（已核实）**：`owner` / `name` 在 schema `required` 里出现 **7 处**：

| 位置 | 内容 | 属于 |
|---|---|---|
| `lib/tools-repo.mjs:85` | `required: ['action', 'owner', 'name', 'path']` | `gh_files` |
| `lib/tools-repo.mjs:133` | `required: ['action', 'owner', 'name']` | `gh_issues` |
| `lib/tools-repo.mjs:197` | `required: ['action', 'owner', 'name']` | `gh_pulls` |
| `lib/tools-repo.mjs:258` | `required: ['action', 'owner', 'name']` | `gh_actions` |
| `lib/tools-repo.mjs:359` | `required: ['action', 'owner', 'name']` | `gh_releases` |
| `lib/tools-repo.mjs:402` | `required: ['action', 'owner', 'name']` | `gh_commits` |
| `lib/tools-repo.mjs:402` | `required: ['owner', 'name']`（**嵌套**，`gh_batch` 的 `targets[]`） | `gh_batch` |

**而 `execute` 里只有 3 处 `needArgs` 真的检查它们**：
`lib/tools-repo.mjs:53`（tree）、`:57`（compare）、`:61`（branches）。
`needArgs` 的实现在 `:23-27`。

**这是一个必须写进 F-02 的发现**：另外 6 个工具**完全依赖宿主侧的 schema `required` 校验**，
工具体里没有兜底。因此 F-02 **不是「从 `required` 里删掉 `owner`/`name`」这么简单**——
若删掉而宿主不强制 `required`（**未核实**，见 §6），`owner`/`name` 会以 `undefined`
传进 `gh.*`，拼出 `/repos/undefined/undefined/...`。
**F-02 必须在全部 7 处补 `needArgs` 等价检查**（改成「先取 workspace，再 `needArgs`」），
**而不是只在 3 处**。

**确切规则**：

1. **参数优先**：`args.owner` / `args.name` 只要有一个显式传入，**两个都必须显式传入**
   （只给 `owner` 不给 `name` 仍抛错）。理由：半个缺省会拼出错误的路径，
   而错误路径在 GitHub 上通常表现为 404 而不是「参数缺失」，Agent 无法区分。
2. **两者都省略** → 取 workspace 的 `owner` / `name`。
3. **workspace 未绑定** → 抛 `WORKSPACE_UNSET`，提示「先绑定当前仓库，或显式传 owner/name」。
   **不许**回落到 `resolveInstallation` 的 pinned 安装去猜（`lib/install.mjs:55` 的
   pinned / last / single 顺序是**安装**的解析规则，不是**仓库**的）。
4. **只适用于 `owner` + `name` 成对参数，不适用于 `repo` 单值参数。**
   `gh_code_search` 的 `required: ['q', 'repo']`（`lib/tools-repo.mjs:330`）保持不变——
   `0002` §3.6 已定死 `repo` 不得退化成全站搜索。**两套缺省口径会互相污染，必须只留一套。**
5. **`gh_batch` 不参与**：`targets[]` 每个条目自带 `owner` / `name`
   （`lib/tools-repo.mjs:390-404`），最多 50 个 target 且可能跨仓库。
   缺省会**静默把整批打到当前仓库**，这是最坏的失败模式。**裁定：`gh_batch` 的 `targets[]` 保持必填。**
6. **快照必须重生成**：`test/fixtures/tools.snapshot.json` 逐字锁 schema
   （`scripts/check.mjs:54-64`；`scripts/tools-snapshot.mjs:113` 逐字比对）。
   改 `required` 后必须 `node scripts/tools-snapshot.mjs --write`
   （`scripts/tools-snapshot.mjs:130-141`），且 `:146-161` 会回读校验 JSON round-trip。
7. **返回体必须回显实际用的仓库**：`gh_repos` / `gh_files` 等的返回值里加
   `resolved: { owner, name, source: 'args' | 'workspace' }`。
   理由：Agent 省略了参数就不知道自己打到了哪个仓库，缺了回显等于让「缺省」变成不可验证的行为。

### 4.2 「切换前校验工作区干净，脏则阻断」——「脏」的确切判据

**`dirty === true` 当且仅当 F-09 的本地 git 视图报告下列任一项**：

| # | 判据 | 精确含义 |
|---|---|---|
| 1 | 工作树有未提交改动 | index 与 worktree 相对 `HEAD` 有差异，**含 untracked 文件** |
| 2 | 有未推送的本地提交 | **`ahead > 0`**：本地 branch 比 `refs/remotes/origin/<branch>` 多出提交（遍历提交图得出）。**遍历不到图时**（浅克隆、缺对象、单边超 2000 提交）退回保守近似：**sha 不等即脏** |
| 3 | detached HEAD | `HEAD` 内容不是 `ref: refs/heads/...`，且 `HEAD` 不在任何 `refs/heads/*` 上 |
| 4 | 有进行中的 rebase / merge / cherry-pick / revert / bisect | `.git/` 下存在 `rebase-merge` / `rebase-apply` / `MERGE_HEAD` / `CHERRY_PICK_HEAD` / **`REVERT_HEAD`** / `BISECT_LOG` 之一 |
| 5 | 索引被锁 | `.git/index.lock` 存在（另一进程正在写） |

**明确排除（不算脏）**：

| 情形 | 为什么不算 |
|---|---|
| 只有被 `.gitignore` 忽略的文件有改动 | 它们不在 index 也不在工作树的有效差异里 |
| `git stash` 里有东西 | stash 不影响工作树，也不影响「当前仓库指向哪」 |
| `origin` remote 缺失 | 那是**无绑定**（`NO_REMOTE`），不是**脏**（`DIRTY`）。两者必须分成两个错误码：前者提示「这个目录没有 origin remote，请显式绑定」，后者提示「先提交或丢弃改动」 |
| 只有 `refs/remotes/origin/*` 落后于远端（behind） | 落后不影响「切走」，切回来还能 `pull`。**这条与判据 #2 的一致性由「ahead > 0」保证**：只落后时 `ahead === 0`，不判脏 |

#### 4.2.1 `assertClean()` 的完整回答集（五态，`checked` 是「有没有检查」不是「脏不脏」）

| 情形 | 回答 | 是否阻断 |
|---|---|---|
| 是 git 仓库、干净 | `{ dirty: false, checked: true }` | 否 |
| 是 git 仓库、脏 | 抛 `WORKSPACE_DIRTY`，带 `{ dirty: true, reasons: [...] }` | **是** |
| 有 `.git/` 但读不懂（pack 解压失败 / index 版本不支持 / 对象缺失） | 抛 `WORKSPACE_UNREADABLE` | **是** |
| `core.bare = true`，或目录里没有 `.git` | `{ dirty: false, checked: false, reason: 'bare' / 'no-git' }` | 否 |
| 定位不到仓库根 | `{ dirty: false, checked: false, reason: 'no-root' }` | 否 |

**`checked: false` 与 `dirty: false` 必须分开表达**：「没检查」和「检查过且干净」是两个不同的承诺，
UI 必须能说清是哪一种。**读不懂绝不许降级成 `no-git`**——那是把「不知道」说成「没有问题」。

**`reasons` 是上表 #1–#5 的命中编号数组**。不许只说「工作区不干净」而不说哪一条
（Agent 需要能说清该 commit 还是该 stash）。

#### 4.2.2 阻断文案不得声称会丢数据

`bind()` 只写一个凭据槽（`lib/workspace.mjs:85` 的 `modifyRecord(WORKSPACE_CRED, …)`）。
**本插件没有 checkout / reset / switch 任何动作，也没有 `child_process`。** 所以脏校验不写、不删工作树里的任何东西。
文案必须说「这些改动不会自动保存、先提交或暂存」，**不许说「切换会丢改动」**——那是过度声称，
用户会以为工具动了文件，从而误判风险来源。

#### 4.2.3 skip-worktree 与 bare 的语义

- **`skip-worktree` 条目跳过不判**（稀疏检出里未落盘的文件不是「被删除」）。判据在
  `entry.extendedFlags & 0x4000`——**不是 `entry.flags & 0x4000`**：后者是 `CE_EXTENDED`
  （「本条目带扩展字」），skip-worktree 与 intent-to-add **都会置它**。用错位会把 intent-to-add
  当成 skip-worktree 跳过，**把真实改动放走**。
- **`intent-to-add` 仍须报 modified**（它是真实改动）。
- **`assume-unchanged` 不跳**：现状会报脏（git 不报），属于安全方向，保持。
- **`core.bare = true` 报 `bare` 而不是「干净」**：bare 没有工作树，说「检查过且干净」是过度声称。

### 4.3 依赖顺序：F-02 必须分两批（**这一条是本节的关键**）

「脏则阻断」**依赖 F-09**（本地 git 视图），而 F-09 本轮才做。
把「脏校验」直接写成 F-02 的验收条件会**让 F-02 被 F-09 阻塞**，而两者本可并行。

**裁定：F-02 分两批落地。**

| 批次 | 内容 | 依赖 | 必须写进 README 限制段 |
|---|---|---|---|
| **F-02a** | 「省略 `owner`/`name` 时取 workspace 值」+ 显式绑定 / 切换（**切换不做脏校验**）+ `WORKSPACE_CRED` + `gh_status` 回显当前仓库 | 无 | 「当前仓库切换**不做**工作区干净校验」——必须明说，否则用户会以为切走是安全的 |
| **F-02b** | 接入 `assertClean()`（§4.2 的五条判据），脏则阻断 | **F-09** | — |

**F-02b 不得早于 F-09 合并。** 理由：没有 F-09 时若强行「校验」，判据只能是恒真——
**恒真的校验等于没校验，但比明说「不校验」更危险**（它会让 F-02a 的 README 声明变成谎言）。

### 4.4 F-09 的实现约束（因为 workspace 依赖它）

`docs/decisions/0003-destructive-matrix.md:206` 写「需要 git，**本插件不执行 git 命令（`README` 的限制段）**」。

**已核实：这句话引用的 README 事实不存在。** grep `README.md` 与 `README.en.md`
的「git 命令 / git 二进制 / no git binary」全部**零命中**；唯一命中是 `0003:206` 自身。
`README.md:273-292` 的「已知限制」段里没有这一条。
`README.md:19` 与 `locale/zh.json:4` 只说「不需要 git 命令」（指**发布路径**不调 git，不是「本插件永不执行 git」）。

**这是一条「契约引用了不存在的事实」，必须由契约线修一处**（补 README 限制段，或改 `0003:206` 的措辞）。
**本文不擅自改 `0003` 或 README，只点明。**

在此前提下，F-09 的实现约束：

| 约束 | 理由 |
|---|---|
| **必须直接读 `.git/` 文件**，不许 `child_process` 调 git | `scripts/commit-check.mjs` 的 `SKIP(no-git)`（`README.md:239`）说明本仓刻意不依赖本机 git；`scripts/gates.mjs` 也没有 git 白名单 |
| 需要读的文件 | `HEAD`、`refs/heads/*`、`refs/remotes/origin/*`、`packed-refs`、`config`（取 remote URL 推 `owner`/`name`）、`index`（判 #1）、`ORIG_HEAD`、各 `*_HEAD` 锁文件（判 #4）、`index.lock`（判 #5） |
| **判据 #2：原先判为「不可精确实现」，已被 F-09a 证伪** | 本节旧版说「遍历 commit 对象图纯文件读取做不到」，于是裁定用「sha 不等即脏」。**这个前提是错的**：`lib/git-pack.mjs` 已经能解 packfile 与 delta 链，commit 图是可达的。现行口径（§4.2 判据 #2）是 **`ahead > 0`**，遍历不到图时才退回 sha 不等。**旧口径还与排除表「behind 不算脏」直接矛盾**——sha 不等在仅落后时也成立。这里保留这段是为了让「为什么改」可追溯，**不要按旧口径实现** |

---

## 5 `lib/workspace.mjs` 的行数上限建议

### 5.1 预估体量

| 部分 | 行数 |
|---|---|
| 模块注释（含 §0 的命名区分声明） | ~16 |
| `createWorkspace({ ctx, cfg })` 签名 + 闭包状态（读缓存 / `loaded`） | ~8 |
| `read()`：读槽 + 形状校验 + 缓存 | ~18 |
| `bind(owner, name, opts)`：写槽 + 回读确认 + F-02b 钩子 | ~24 |
| `resolve(args)`：`owner`/`name` 缺省填充（§4.1 规则 1-3） | ~12 |
| `assertClean()`：F-02a 阶段是恒真 stub 并注明；F-02b 接 F-09 | ~14 |
| 返回对象 | ~8 |
| **合计** | **~100** |

### 5.2 建议登记 `LINE_LIMITS['lib/workspace.mjs'] = 130`

**余量理由**（30 行）：F-02b 的 `assertClean()` 会从 stub 变成真实调用，
`reasons` 数组的构造、以及 F-09 的 git 视图适配调用会落在这里；
**余量是给「F-02b 接入」准备的，不是给新逻辑**——与 `scripts/check.mjs:209-214`
对 `lib/destructive.mjs` 的写法同款（「The ceiling keeps a margin for the rows the
tool-surface batch will add, not for logic」）。

**建议的注释文案**（按 `scripts/check.mjs:216-246` 对 `lib/proposals.mjs` 的既有写法）：

> The repository context (docs/decisions/0007): which `owner`/`name` a tool call
> defaults to when the caller omits them, persisted in one credential slot. It is
> deliberately its own module — `lib/context.mjs` has 8 lines of budget left and
> this is stateful business logic, not host-facing constants. **Estimated ~100; the
> module does not exist yet, so this ceiling is registered before the code so the
> first implementation cannot grow unbounded.** The margin covers the F-02b
> dirty-check hook, which lands after F-09 (docs/decisions/0007 §4.3) and adds the
> git-view adapter call plus the `reasons` array, not logic of its own.

### 5.3 一条必须写死的落地约束

`scripts/check.mjs:270-275` 会对 `LINE_LIMITS` 里**不存在的文件**报
`missing (the D-03 split expects it)`。

**因此：登记 `lib/workspace.mjs` 的上限，必须与创建该文件在同一批改动里完成。**
只登记不建文件 → `node scripts/check.mjs` 立刻红。
（现状：Z-04 未建该模块、也未登记上限，所以 `check.mjs` 现在是绿的——本节不动它。）

**顺带核实**：`lib/creds.mjs`（53）、`lib/oauth.mjs`（471）、`lib/chunk.mjs`（106）、
`lib/install-resolve.mjs`（253）**都不在 `LINE_LIMITS` 里**——「不登记上限」在本仓有先例。
但 Z-04 明确要求给上限，且 workspace 是**有状态模块**（比纯叶子更容易长），
**建议登记**。

---

## 6 未核实项

| 结论 | 状态 | 核实方法 |
|---|---|---|
| 宿主是否按 `parameters.required` 在工具体之前拒绝调用 | **未核实（宿主侧）**：`0002` §7 已把「`exec.arguments` 是冻结快照」列为未核实，schema 校验时机同样未核实。**这条直接决定 §4.1 的改动量**：若宿主强制 `required`，只需改 `required` 数组；若不强制，必须在 7 处补 `needArgs` | 装一个带 `dsh-tools` 的宿主，对一个 `required` 缺失的调用观察是否进 `execute` |
| `workspaceRegistry.list()` 返回对象的形状 | **未核实**：`lib/discover.mjs:162-172` 按 `directory` / `getDirectory()` / `path` **三种兜底**，说明形状本身未定。workspace 若要用它推导 `owner`/`name`，必须同样兜底，且**兜底失败时不得猜** | 读已安装宿主的 `workspaceRegistry` 实现 |
| `workingDirectory.get(session)` 的 `session` 来源 | **未核实（宿主侧）**：`lib/discover.mjs:126` 读 `exec.agent.session`；`lib/compat.mjs:30` 把 `workingDirectory` 标为 `soft: true`（缺失不算 fatal） | 同上 |
| F-09 在「不执行 git」约束下能否判定「有未推送提交」 | **已解决（F-09a）**：不再需要 `child_process`。`lib/git-pack.mjs` 直接解 packfile + delta 链，commit 图可达，按 `ahead > 0` 判定；遍历不到图时退回 sha 不等。真实仓验证：133 文件与 index 零差异 | — |
| 凭据服务对同一 scope 下键数量的限制 | **未核对**：`0005` §9 已把「`dsh` 凭据服务对同一 scope 下键数量的限制」列为未核对（仓库内只看到 9 个键）。`WORKSPACE_CRED` 会是第 10 个 | 补跑 `check_docs.py`；或实测 `modifyRecord` 第 10 个键 |
| `0003:206` 引用的「README 的限制段：本插件不执行 git 命令」 | **已核实为不存在**：grep `README.md` / `README.en.md` 零命中，唯一命中是 `0003:206` 自身。**属契约引用了不存在的事实，须修一处** | 契约线决定补 README 还是改 `0003` |
| workspace 绑定是否需要跨 profile 隔离 | **未核实**：`lib/creds.mjs` 的键是 `github-console/*`，没有 profile 维度；`$DSH_HOME` 决定存储根（`lib/gh.mjs:29`） | 读凭据服务的 profile 语义 |

本节结论**不依赖**任何未核对页：`check.mjs` 的导入方向与 `LINE_LIMITS` 规则、
`lib/creds.mjs` 的键格式守卫、`lib/tools-repo.mjs` 的 7 处 `required` 与 3 处 `needArgs`、
`lib/discover.mjs` 的既有 workspace 语义、`lib/context.mjs` 的 8 行余量全部在仓库内可查。
**未核实项集中在宿主侧与凭据服务侧，不影响 §4.1 的规则与 §4.3 的分批裁定。**

---

## 7 F3-3 增量（0.14.0）：自研 git 解析边界 fixtures 与两处修正

新增 `test/git-edge-fixtures.test.mjs`（已显式登记 `package.json` `scripts.test`）与 `test/support/git-fixture.mjs` 的 `writePack(..., { idxVersion: 1 })`：

| 边界 | fixture 断言 | 对应语义 |
|---|---|---|
| pack idx v1 / v2 + OFS/REF delta | 两种 idx 都能解析 base + `OBJ_OFS_DELTA` + `OBJ_REF_DELTA` 并读出目标字节；截断/越界 idx v1 抛 `GIT_UNREADABLE`，不返回空索引 | §4.4 解析边界 |
| linked worktree | `.git` 文件 `gitdir:` + `worktrees/<name>/commondir` 指向主仓；`resolveGitDir().commonDir` 是主 `.git`；工作树干净/脏分别回答（干净需有对应 `refs/remotes/origin/<branch>`） | §4.2 #1/#2 |
| submodule | index 160000 gitlink 项：`skipped` 记 `{path,reason:'submodule'}`，既不算 deleted 也不算 untracked；修正 `lib/git-untracked.mjs` 不再下钻 gitlink 目录（避免把子模块内部文件误报为 superproject untracked） | §4.2 #1 |
| symlink (`core.symlinks=false`) | 120000 项在工作树是普通文件（内容是目标路径）时按字节比较视为干净；同长度不同目标判 modified | §4.2 #1 |
| CRLF / 仅换行 | LF blob 对 CRLF 工作树视为干净；新增换行判 modified；修正 `lib/git-status.mjs` 在 stat 大小与 index 不同时仍走 `blobMatches()` 再判 modified（原先在 size 分支提前判脏） | §4.2 #1 |
| 浅克隆 | `.git/shallow` + 缺父提交对象：`ahead=null`、按 #2 sha 不等保守判脏（`WORKSPACE_DIRTY`），不抛 unreadable、不降级 no-git；两侧 sha 相同直接干净 | §4.2 #2 |
| 缺失对象 | HEAD commit 或 tree 对象缺失：`inspect`/`assertClean` 抛 `WORKSPACE_UNREADABLE`，不降级为 clean/no-git | §4.2.1 |
| 大历史（单边 >2000 提交） | 2001 个本地提交 vs 远端根：遍历超过 `GRAPH_LIMIT` 返回 `ahead=null`，回退 #2 sha 不等判脏，不卡死/不栈溢出 | §4.2 #2 |
| worktree / 零 child_process | 所有 fixture 均以 node:fs/zlib/crypto 手写字节，不调用 git 二进制；保持四态 | §4.4 |

以上修正均为 fail-closed 方向的准确性修复，不改变错误码与 `{dirty,checked}` 语义。
