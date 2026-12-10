# 0005 · B 方案：OAuth 凭据槽分离

> 状态：待编码（契约线产出；`lib/context.mjs` / `lib/gh.mjs` 的凭据读写以此为准）
> 记录原因：设备码与 OAuth 回调**共用一个凭据键**（`OAUTH_CRED`，`lib/creds.mjs:28` @ `1083620`），只靠记录里的
> `via: 'device'` 字段区分（`lib/oauth.mjs:400`）。两种授权的过期时间、refresh token、清除语义都不同，
> 共用一个槽意味着「清回调授权会连带清掉设备码授权」，而 `clearOAuth` 现在就是这么做的
> （`lib/oauth.mjs:435`）。
> 依据：`lib/context.mjs`、`lib/gh.mjs`、`lib/tools.mjs`、`test/flows/oauth.test.mjs`、`test/connection.test.mjs`。

---

## 0 两个新键名与格式校验

### 0.1 键名

```js
export const OAUTH_DEVICE_CRED = 'github-console/oauth-device'
export const OAUTH_CALLBACK_CRED = 'github-console/oauth-callback'
```

**已实测通过格式校验**：键格式守卫的正则在 `lib/creds.mjs:57` @ `1083620`（原写 `lib/context.mjs:46`，
键已随模块拆分迁到 `lib/creds.mjs`），是
`/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/`（下划线与驼峰会被拒）。用 `node -e` 对三个键跑过该正则，
`github-console/oauth-device` 与 `github-console/oauth-callback` 均为 `true`。

### 0.2 必须把新键加进 import 时的守卫数组

`lib/creds.mjs:45-56` @ `1083620`（原写 `lib/context.mjs:45-49`；键与守卫已随模块拆分迁到
`lib/creds.mjs`，`lib/context.mjs` 只做 re-export）：

```js
for (const key of [
  APP_CRED, INSTALL_CRED, BRIDGE_CRED, INDEX_CRED, PAT_CRED, AUTH_CRED,
  OAUTH_CRED, OAUTH_DEVICE_CRED, OAUTH_CALLBACK_CRED, WORKSPACE_CRED,
]) {
  if (!/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(key)) {
    throw new Error(`Invalid credential key "${key}": expected "<scope>/<id>"`)
  }
}
```

**这两个新键必须加进这个数组**。理由：该守卫在 **import 时**跑（模块顶层，不在函数里），
注释（`lib/creds.mjs:43-44` @ `1083620`）说明「一个格式错误的键会污染整个凭据文档并让下次启动中止」，
所以守卫是唯一的防线；不加进去，新键就完全不受校验。

### 0.3 `OAUTH_CRED` 常量保留

`OAUTH_CRED`（`lib/creds.mjs:28` @ `1083620`）的 `export const OAUTH_CRED = 'github-console/oauth'` **不许删**，
`lib/gh.mjs:14` 的 import 也要保留它。它在 B 方案下的唯一用途是**读老记录**（§2）。

---

## 1 `kind` 枚举的确切取值

代码里有**两个不同的 `kind`**，本节分开定死，混用是本轮最容易出的错。

### 1.1 凭据信封的 `kind`（不动）

`lib/gh.mjs:131` 的 `writeRecord` 写死 `{ kind: 'grant', payload: jsonSafe(payload) }`；
`lib/panel.mjs:46` 的 `modifyRecord(BRIDGE_CRED, …)` 同样是 `{ kind: 'grant', payload: { token } }`。
`test/support/fake-ctx.mjs:26-31` 的 `asRecord` 也按 `['kind','payload']` 识别信封。

**决定：信封 `kind` 恒为 `'grant'`，B 方案不改。** 任何「凭据记录的 kind」都是 `'grant'`。

### 1.2 连接种类 `kind`（`AUTH_CRED` 的 payload，改）

`AUTH_CRED = 'github-console/active'`（`lib/creds.mjs:22` @ `1083620`）的 payload 是 `{ kind }`。
B 方案下：

| 取值 | 可写入 `AUTH_CRED` | `resolveAuth()` 返回 | 含义 |
|---|---|---|---|
| `auto` | ✅ | ❌ | 「回到默认顺序」的偏好。`lib/gh.mjs:489` 已经在处理 `storedKind !== 'auto'` |
| `app` | ✅ | ✅ | GitHub App 安装令牌（`lib/gh.mjs:494-509`） |
| `pat` | ✅ | ✅ | 用户 PAT（`lib/gh.mjs:516-521`） |
| `env` | ✅ | ✅ | 环境变量令牌（`lib/gh.mjs:522-527`） |
| `oauth-callback` | ✅ | ✅ | **新**：回调式 App 用户授权 |
| `device` | ✅ | ✅ | **新**：设备码式 App 用户授权 |
| `none` | ❌ | ✅ | `resolveAuth` 的兜底返回值（`lib/gh.mjs:492`），不可作为偏好写入 |
| ~~`oauth`~~ | ❌ | ❌ | **废弃**；仅在迁移时读（§2 规则 5） |

**三处枚举已全部统一为 6 个**（`1083620` 实测，原「现状互不一致」已消除）：

| 位置 | 实测值 | 状态 |
|---|---|---|
| `lib/tools.mjs:140`（`gh_auth` 的 `mode` 参数） | `['auto','app','pat','env','oauth-callback','device']` | **已完成**（6 个） |
| `lib/gh.mjs:1299`（`useConnection` 白名单） | 同上 6 个 | **已完成**（6 个） |
| `lib/context.mjs:111`（配置 `authMode`） | 同上 6 个 | **已完成**（6 个） |

三处的取值域**逐字相同**。注意 `lib/context.mjs:111` 是「非法值降级为 `'auto'`」的白名单
（`.includes(config.authMode) ? config.authMode : 'auto'`），而 `lib/gh.mjs:1299` 是
「非法值抛错」的白名单——**语义不同但取值域必须一致**，否则会出现「配置能写、调用必抛」的组合。

`DEFAULT_ORDER` **已是** `['app','oauth-callback','device','pat','env']`（`lib/gh.mjs:485`），
共 **5** 个——**不是 6 个**；6 个的是 `useConnection` 的白名单（`lib/gh.mjs:1299`），两者不要混。
设备码排在回调之后：它不需要回调 URL，是更可靠的兜底。

### 1.3 槽内记录的 payload（不再写 `via`）

新写入两个槽的 payload 与现状一致，**但不再写 `via`**：

```js
{ accessToken, refreshToken, expiresAt, refreshExpiresAt, scope, addedAt }
```

- 回调槽：`lib/oauth.mjs:204` 的 `completeOAuth` 现在就**没有** `via`，直接沿用。
- 设备槽：`lib/oauth.mjs:377-400` 的 `devicePoll` **删掉 `via: 'device'`（:400）**——
  槽名本身即来源，留着 `via` 会让「槽」与「字段」两套来源标记并存。

---

## 2 迁移规则（五条硬性验收）

**迁移的时机与边界**（先定死，否则五条规则无处落地）：

- **惰性 + 每进程一次**。不在 `createGithub()` 构造时跑（`index.js:82`），而在**第一次读任一 oauth 槽**时跑，
  用一个模块内标志保证每进程最多一次。
  理由：`resolveAuth()` 在每次请求的热路径上（`lib/gh.mjs:476-477`，30 秒缓存），
  启动时同步迁移会拖慢 `apply()`，且此时凭据服务可能还没挂上
  （`lib/gh.mjs:145-154` 的 `waitForCredentials()` 就是为这种情况存在的）。
- **迁移只做凭据读写**：`readRecord` / `writeRecord`（`lib/gh.mjs:109-132`）。
- **迁移不调 GitHub API**：不许调 `oauthToken()`（`lib/oauth.mjs:286`），
  因为它会在令牌将过期时触发 `refreshOAuth()`（`lib/oauth.mjs:250`），
  而后者 `POST https://github.com/login/oauth/access_token`（`lib/oauth.mjs:256`）。
  迁移阶段发网络请求 = 启动期的一次隐式外呼。

### 规则 1 · 老记录 `via:'device'` → 读 device 槽

- 现状写入点：`lib/oauth.mjs:400`（`devicePoll` 的 `writeRecord(OAUTH_CRED, { ..., via: 'device', ... })`）。
- 迁移：读 `OAUTH_CRED`，`record.via === 'device'` → 写入 `OAUTH_DEVICE_CRED`。
- 迁移后读 device 槽命中新键；`OAUTH_CRED` 里的老记录**保留不删**（规则 3 的前提）。

### 规则 2 · 老记录无 `via`（回调）→ 读 callback 槽

- 现状写入点：`lib/oauth.mjs:204`（`completeOAuth` 的 `writeRecord(OAUTH_CRED, {...})`，**无 `via` 字段**）。
- 迁移：`record.via` 缺失 / 不是 `'device'` → 写入 `OAUTH_CALLBACK_CRED`。
- `test/connection.test.mjs:113` 与 `:151` 的种子记录就是这种形状（无 `via`），可作回归基线。

### 规则 3 · 显式读 callback 槽而老记录是 `via:'device'` → 返回 `null`，不串槽、不迁移、不删旧键

这是本方案最关键的一条。**显式槽读必须是严格的**：

- `readSlot('callback')` 的顺序是：`OAUTH_CALLBACK_CRED` → （若 `OAUTH_CRED` 存在且**无** `via`）迁移并返回 →
  否则 `undefined`/`null`。
- 它**绝不**因为 `OAUTH_CRED` 里有 `via:'device'` 的记录而返回那条记录。
- 它**不**把 device 记录搬进 callback 槽，**不**删 `OAUTH_CRED`。
- 验收断言：`{ 'github-console/oauth': { accessToken: 'x', via: 'device', ... } }` 的凭据状态下，
  `oauthStatus('callback')` 返回 `configured: false`，
  且 `credentials.writeCount('github-console/oauth-callback') === 0`、
  `credentials.payload('github-console/oauth')` 仍等于原值。
  （`test/support/fake-ctx.mjs` 提供 `writeCount` / `payload`，
  `test/flows/oauth.test.mjs:78-80` 就是这种断言的现成写法。）

### 规则 4 · 迁移时 `modifyRecord` 抛错 → 继续用旧键，不抛错、不删键

- `writeRecord`（`lib/gh.mjs:128-132`）在 `ctx.get('credentials')` 为空时**抛**
  `凭据服务不可用，无法保存 GitHub 凭据`（:114）；`credentials.modifyRecord` 本身也可能抛。
- 迁移的写入必须 `.catch(() => {})` 吞掉，**并且**记住「迁移未完成」，让本次与后续的槽读
  回落到 `OAUTH_CRED`（按 `via` 路由，规则 1/2）。
- **不许**因此让 `apply()` 失败，**不许**删 `OAUTH_CRED` 里的老记录。
- 注意与 `deleteRecord` 的区别：`lib/gh.mjs:134-137` 的 `deleteRecord` 已经 `.catch(() => {})`，
  迁移**不调用**它。

### 规则 5 · 老 `kind === 'oauth'` → 自动落到新 kind

`AUTH_CRED` 的 payload `{ kind: 'oauth' }` 出现在三处：
`lib/oauth.mjs:400`（`devicePoll` 成功后写）、`lib/gh.mjs:1326`（`useConnection` 写）、
`lib/oauth.mjs:435`（`clearOAuth` 读它决定是否回退到 `app`）。

**映射规则**（必须先读旧槽才能决定，因此与规则 1/2 同批执行）：

| `OAUTH_CRED` 的状态 | `AUTH_CRED` 的 `oauth` 改写为 |
|---|---|
| 存在且 `via === 'device'` | `device` |
| 存在且无 `via`（或 `via` 不是 `'device'`） | `oauth-callback` |
| **不存在** | `app`（与 `lib/oauth.mjs:435` 的回退一致） |
| 读失败（`readRecord` 抛错） | **不改**，保持 `oauth`；`resolveAuth` 会因 `storedKind` 不在 `DEFAULT_ORDER` 里而回落默认顺序（`lib/gh.mjs:489`），不会锁死 |

**改写 `AUTH_CRED` 同样要 `.catch()`**（规则 4 的同一纪律）：写失败就保持 `oauth` 不动。

---

## 3 禁止项（逐条给理由与源码位置）

| 禁止 | 理由 |
|---|---|
| **迁移里调 GitHub API** | `oauthToken()`（`lib/oauth.mjs:286`）会触发 `refreshOAuth()`（:250），
  后者 `POST https://github.com/login/oauth/access_token`（:540）。迁移阶段发外呼会让
  「读一个本地凭据」变成一次隐式网络请求，且在 `readOnly` 模式下也拦不住
  （`transport.request` 不过 `call()` 的 `readOnly` 检查，`lib/gh.mjs:195-198`） |
| **迁移失败中断启动** | `apply()`（`index.js:72-168`）必须能起来；凭据迁移失败只影响「读不到新槽」，
  回落旧键即可（规则 4）。唯一允许 throw 的启动期校验是键名格式
  （`lib/creds.mjs:45-56` @ `1083620`），那是 import 时的静态检查，与迁移无关 |
| **删掉 `OAUTH_CRED` 常量** | `OAUTH_CRED`（`lib/creds.mjs:28` @ `1083620`）是规则 1/2/3 的读入口；删了等于放弃所有老 profile |
| **迁移时删老记录** | 规则 3 的验收要求 `OAUTH_CRED` 原样保留；删了就无法回滚 |
| **在 `resolveAuth()` 的热路径上做迁移** | `lib/gh.mjs:476-477` 每 30 秒缓存一次，迁移写凭据会与 `authCache` 打架 |

---

## 4 向后兼容字段与四个函数的改法

### 4.1 `via` 字段：升级为独立槽，不保留

**决定：`via` 字段废弃，新记录不写（§1.3），只在迁移时读一次（规则 1/2）。**
理由：槽名已经表达了来源；两套来源标记并存会让「这条记录属于哪个槽」出现两个可矛盾的答案。
老记录里的 `via` **永不删除**（规则 3），所以老 profile 反复读都稳定。

### 4.2 `resolveAuth()`（`lib/gh.mjs:476-531`）

| 现状 | 改法 |
|---|---|
| `:478-479` `readRecord(AUTH_CRED)` 拿 `storedKind` | 不变 |
| `:485` `DEFAULT_ORDER = ['app','oauth','pat','env']` | → `['app','oauth-callback','device','pat','env']` |
| `:489` `DEFAULT_ORDER.includes(storedKind)` | 不变（`auto` 与 `oauth` 都不在新 `DEFAULT_ORDER` 里，自动回落） |
| `:510-515` `if (kind === 'oauth')` 分支 | 拆成两个分支：`kind === 'oauth-callback'` 调 `oauthToken('callback')`；
  `kind === 'device'` 调 `oauthToken('device')`；返回值 `value.kind` 分别是 `'oauth-callback'` / `'device'` |
| `:477` 的 `authCache`（30 秒） | 不变。**但槽切换/清除时必须清它**（§4.5） |

### 4.3 `useConnection(kind)`（`lib/gh.mjs:1298-1330`）

| 现状 | 改法 |
|---|---|
| `:1423` 白名单 `['app','oauth','pat','env']` | → 6 个（§1.2） |
| `:1432` `if (kind === 'oauth' && !(await oauthToken()...))` | 拆成两个：`kind === 'oauth-callback'` → `oauthToken('callback')`；
  `kind === 'device'` → `oauthToken('device')` |
| `:1439-1445` 的三条错误文案 | **已按槽区分**：`lib/gh.mjs:1314` 是 `const entry = slot === 'device' ? '面板「状态 → 设备码授权」' : '面板「状态 → App 用户授权」'`，三条文案都插 `${entry}`，回调槽过期时不会再指错入口 |
| `:1450` `writeRecord(AUTH_CRED, { kind })` | 不变（`kind` 现在可能是 6 个值之一） |
| `:1451-1452` 清 `authCache` / `viewerLoginCache` | 不变 |

### 4.4 `capabilitiesOf(auth)`（`lib/gh.mjs:538-595`）

`:564` 的 `if (auth.kind === 'oauth')` 改为
`if (auth.kind === 'oauth-callback' || auth.kind === 'device')`，
**返回的能力对象完全相同**（`:567-578`：`notifications: false`、`codeSearch: true`、`userLevel: true`）。
理由：两个槽都是 App user token，`:565-566` 的注释已经说明「GitHub App user token 仍是 App token」。
`capabilitiesOf` 是纯函数（只读 `auth`），不改签名。

### 4.5 `oauthStatus()`（`lib/oauth.mjs:316`）与 `oauthStale`

| 现状 | 改法 |
|---|---|
| ~~`lib/oauth.mjs:316` `oauthStatus()` 无参数，读 `OAUTH_CRED`~~ | **已完成**：签名已是 `oauthStatus(slot)`（`lib/oauth.mjs:316`），
  读的是 `readSlot(slot)`（`lib/oauth.mjs:317`）而非 `OAUTH_CRED`；返回体**已含 `slot` 字段**（`lib/oauth.mjs:327`），
  其余字段（`configured` / `expiresAt` / `expired` / `refreshable` / `reason`）语义不变。 |
| ~~`:405` `let oauthStale = null`~~ | **已完成**：`oauthStale` 已移进工厂，现为 `lib/oauth.mjs:52` 的
  `const oauthStale = { callback: null, device: null }`（在 `createOAuth` 内），按槽读写
  （写 `lib/oauth.mjs:293`/`:300`/`:307`/`:437`，读 `lib/oauth.mjs:325`，对外 `lib/oauth.mjs:469` 的 `stale(slot)`）。
  `authCache`（`lib/gh.mjs:409`）与 `viewerLoginCache`（`lib/gh.mjs:414`）仍在 `createGithub()` 内。 |
| ~~`lib/oauth.mjs:293`、`:300`、`:307`（`oauthToken` 里写 `oauthStale`）~~ | **已完成**：三处**全部**按槽写——
  `lib/oauth.mjs:293` `oauthStale[slot] = null`（刷新成功）、`:300` `oauthStale[slot] = { at, expiresAt, reason }`（刷新失败）、
  `:307` `oauthStale[slot] = null`（未过期）。**写路径无遗漏**。 |
| ~~`lib/oauth.mjs:325`（`oauthStatus` 里读 `oauthStale`）~~ | **已完成**：按槽读——`lib/oauth.mjs:325`
  `const stale = oauthStale[slot] && expired ? oauthStale[slot] : null`。**读路径无遗漏**。 |
| ~~`lib/oauth.mjs:437`（`clearOAuth` 里 `oauthStale = null`）~~ | **已完成**：按槽清——`lib/oauth.mjs:437`
  `oauthStale[slot] = null`，在 `clearOAuth(slot = 'callback')`（`lib/oauth.mjs:435`）内。
  **清路径无遗漏**；且默认槽是 `callback`，device 槽无独立 clear 动作（§7.3），因此**不会跨槽误清**。 |

**写 / 读 / 清三条路径均已按槽区分，无「部分实现」**（`1083620` 实测）。三条路径合起来构成
`oauthStale` 的完整生命周期：`oauthToken` 写（`:293`/`:300`/`:307`）→ `oauthStatus` 读（`:325`）
→ `clearOAuth` 清（`:437`），全部以 `slot` 为下标，**不存在任何一处仍按单值处理的残留**。

### 4.6 `oauthToken()` / `refreshOAuth()`（`lib/oauth.mjs:286` / `:250`）

两个函数都改成按槽：

- `oauthToken(slot)`：`readSlot(slot)`（`lib/oauth.mjs:287`）→ 过期判断（`:288-289`）→
  `refreshOAuth(slot)`（`:574`）→ 写回**同一个槽**（`:559`）→ 再读同一个槽（`:566`）。
- **刷新绝不跨槽**：`refreshOAuth('device')` 的 refresh token 只能换 device 槽的 access token。
- `:538` 的错误文案「用户授权已失效且没有 refresh token，请重新授权」按槽补上来源提示。

### 4.7 槽读的统一入口

新增一个内部函数（建议放 `lib/gh.mjs`，与 `readRecord` / `writeRecord` 同层）：

```js
async function readSlot(slot)   // 'callback' | 'device' → payload | undefined
async function writeSlot(slot, payload)
async function deleteSlot(slot)
```

`readSlot` 内部顺序（**这就是规则 1/2/3 的实现**）：

1. 读新键（`OAUTH_CALLBACK_CRED` / `OAUTH_DEVICE_CRED`）→ 命中即返回。
2. 未命中且本进程**尚未尝试迁移** → 读 `OAUTH_CRED`：
   - `via === 'device'` 且 `slot === 'device'` → 尝试写 device 槽；写成功返回新值，
     写失败返回老值（规则 4）。
   - 无 `via`（或非 `'device'`）且 `slot === 'callback'` → 同上，写 callback 槽。
   - **槽不匹配 → 返回 `undefined`，什么都不写、不删**（规则 3）。
3. 迁移已尝试过 → 返回 `undefined`。

---

## 5 `gh_auth` 的 `action` 与 `mode`（B 方案定稿）

### 5.1 11 个 `action`（与 `lib/tools.mjs:137` 完全一致）

```
start  installations  select  use  pat-set  pat-clear
oauth-start  oauth-clear  device-start  device-poll  capabilities
```

参考快照 `ref/tools.snapshot.18.json` 只有 9 个（砍掉了 `oauth-start` / `oauth-clear`），
**必须加回来**（`0002` §4.1）：`oauth-start` 走 `lib/tools.mjs:178-184`（`gh.beginOAuth`），
`oauth-clear` 走 `lib/tools.mjs:185-189`（`gh.clearOAuth`）。

### 5.2 6 个 `mode`（`action=use`）

`['auto','app','pat','env','oauth-callback','device']`（§1.2）。

### 5.3 `action=use` 的返回体

`lib/tools.mjs:162-166` 返回 `{ active: auth.kind, capabilities: gh.capabilitiesOf(auth) }`。
B 方案下 `active` 的取值域变成 6 个 + `none`（`resolveAuth` 兜底）。

### 5.4 五个连接方式都在

| 连接方式 | `mode` | 建立入口 | 凭据键 |
|---|---|---|---|
| App 安装 | `app` | `action=start` + `installations` / `select` | `github-console/app` + `github-console/install` |
| PAT | `pat` | `action=pat-set` | `github-console/pat` |
| 环境变量 | `env` | 配置 `patEnvName`（`lib/context.mjs:119`） | 无（读 `process.env`） |
| OAuth 回调 | `oauth-callback` | `action=oauth-start` → 浏览器回调（`lib/panel-pages.mjs:110`） | `github-console/oauth-callback` |
| 设备码 | `device` | `action=device-start` + `device-poll`（或面板 `/device`，`lib/panel-pages.mjs:126`、`:162`） | `github-console/oauth-device` |

---

## 6 `gh_status.connections` 的结构变化

### 6.1 现状（`lib/gh.mjs:765-788`）

```js
connections: {
  app: Boolean(app),
  'oauth-callback': { configured, expiresAt, expired, refreshable, reason },   // :770-778
  'oauth-device':   { configured, expiresAt, expired, refreshable, reason },   // :779-785
  pat: { configured, fingerprint },
  env: { name, present, fingerprint },
}
```

**已完成**：两个条目分别由 `lib/gh.mjs:685` 的 `oauthStatus('callback')` 与 `:686` 的
`oauthStatus('device')` 填，**与 §6.2 的定稿一致**——本节「现状」已等于定稿，不再有差异要收敛。

### 6.2 B 方案定稿

```js
connections: {
  app: Boolean(app),
  'oauth-callback': { configured, expiresAt, expired, refreshable, reason },
  'oauth-device':   { configured, expiresAt, expired, refreshable, reason },
  pat: { configured, fingerprint },
  env: { name, present, fingerprint },
}
```

**键名用连字符，与 `mode` 枚举同形**（`oauth-callback` / `device`）——
但注意 `connections` 的键是 `oauth-device` 而 `mode` 是 `device`。
**定稿：`connections` 的键 = `oauth-callback` / `oauth-device`；`mode` = `oauth-callback` / `device`。**
两者不同名是刻意的：`connections` 是「槽」的命名空间（避免与 `pat` / `env` 这类连接种类混淆），
`mode` 是连接种类。文档与测试都必须按这个区分写。

### 6.3 `expired` / `refreshable` 各自分开

- 两个槽**各自**调 `oauthStatus(slot)`（§4.5），**不许**用一个槽的结果推另一个。
- `expired` **有两个字段**，分别来自 `lib/gh.mjs:775`（`oauth-callback`）与 `lib/gh.mjs:784`（`oauth-device`），
  各自读 `oauthStatus(slot)` 返回的 `expired`（`lib/oauth.mjs:320`：`accessToken && expiresAt && Date.now() > expiresAt - 120000`）；
  `refreshable` 来自 `:604-606`（`refreshToken && (!refreshExpiresAt || now < refreshExpiresAt)`）。
  两个槽的 `refreshToken` / `refreshExpiresAt` 独立，因此完全可能出现
  「callback 槽 expired 且不可刷新、device 槽仍有效」——这正是分离的目的。
- `reason`（`:613`）按槽取自各自的 `oauthStale[slot]`（§4.5）。

### 6.4 面板侧同步

`client.js` 读 `connections.oauth` 的分支必须改成两个键。
`lib/panel-pages.mjs:110-161`（`/oauth/callback`）与 `:126-176`（`/device`、`/device/check`）
的**成功文案**要改：`:825` 现在写「已保存用户令牌到「设备码」槽，并切换为「App 用户授权（设备码）」连接」，
`:778` 的回调成功文案写「App 的用户授权已保存到「OAuth 回调」槽」——**两处都已按槽区分**（`306b1a6` 实测）。

---

## 7 `oauth-clear` 的语义（只清 callback 槽）

### 7.1 现状

`lib/oauth.mjs:435`：

```js
clearOAuth: async () => {
  await deleteRecord(OAUTH_CRED)                       // lib/oauth.mjs:436  删掉唯一的槽
  oauthStale = null                                    // lib/oauth.mjs:437
  const stored = await readRecord(AUTH_CRED).catch(() => undefined)   // lib/oauth.mjs:438
  if (stored && stored.kind === 'oauth') await writeRecord(AUTH_CRED, { kind: 'app' })  // lib/oauth.mjs:440
  authCache = null                                     // lib/oauth.mjs:447
  return { ok: true }
}
```

`lib/tools.mjs:185-189` 的 `action=oauth-clear` 调它，并写一行审计 `auth.oauth-clear`。

### 7.2 B 方案定稿

`clearOAuth()` → `clearOAuth('callback')`（**只清 callback 槽**）：

1. `deleteSlot('callback')`：删 `github-console/oauth-callback`。
   **不动** `github-console/oauth-device`，**不动** `OAUTH_CRED`（老记录留着，规则 3）。
2. `oauthStale.callback = null`（§4.5）。
3. 读 `AUTH_CRED`（`lib/oauth.mjs:435`）：
   - `stored.kind === 'oauth-callback'` → `writeRecord(AUTH_CRED, { kind: 'app' })`；
   - `stored.kind === 'device'` → **不动**（设备槽仍然有效）；
   - `stored.kind === 'oauth'`（未迁移的老 profile）→ 按规则 5 先判定它指向哪个槽：
     指向 callback 才回退到 `app`，指向 device 则**不动**。
4. `authCache = null`（`lib/oauth.mjs:435`）。
5. 返回 `{ ok: true, slot: 'callback', deviceKept: <boolean> }`。
   `deviceKept` 是**必须**的：调用方要知道设备码授权还在。
6. `lib/tools.mjs:187` 的审计行 `auth.oauth-clear` 的 `detail` 加上 `slot=callback`（现已写 `slot=${result.slot}`）。

### 7.3 设备槽没有清除入口（能力缺口，写进 README）

11 个 `action` 里**没有** `device-clear`，而已拍板「11 个 action 不增不减」。
因此：

- **设备槽只能被覆盖**：`action=device-start` + `device-poll` 成功时整条 `writeSlot('device', {...})`
  覆盖（`lib/oauth.mjs:377-400` 现在的写法）。
- **不许**为了补这个缺口偷偷加第 12 个 `action`，也**不许**让 `oauth-clear` 连带清设备槽
  （那正是 B 方案要消灭的行为）。
- 这条必须写进 README 的「限制」段，并说明手动清除的办法（删凭据服务里的
  `github-console/oauth-device`，或用 `dsh` 的凭据管理界面）。

### 7.4 `deleteRecord` 吞错的既有行为

`lib/gh.mjs:134-137` 的 `deleteRecord` 是 `credentials.deleteRecord(key).catch(() => {})`——
删失败**不报错**。因此 `oauth-clear` 的 `{ ok: true }` **不代表真的删掉了**。
B 方案下 `clearOAuth` 应改为：删后回读一次槽（`readSlot`），把「确实没了」写进返回值
（`{ ok: true, removed: true }` / `{ ok: true, removed: false }`）。
这是本节唯一一处**行为收紧**，理由是分离后「清错了槽」会静默发生。

---

## 8 测试同步点

| 位置 | 现状 | 改法 |
|---|---|---|
| `test/flows/oauth.test.mjs:78-80` | `credentials.writeCount('github-console/oauth') === 1`、`payload(...).accessToken === 'gho_once'`、`scope === 'repo,read:user'` | 键改 `github-console/oauth-callback` |
| `test/flows/oauth.test.mjs:96` | 种子 `{'github-console/oauth': {accessToken:'gho_cached', ...}}` | 改 `github-console/oauth-callback` |
| `test/flows/oauth.test.mjs:128-129` | `payload('github-console/oauth') === undefined` 且 `writeCount === 0` | 改 callback 槽；**新增** device 槽仍存在的断言 |
| `test/flows/oauth.test.mjs:135` | `payload('github-console/oauth').accessToken === 'gho_after_retry'` | 改 callback 槽 |
| `test/connection.test.mjs:113` | 种子 `{'github-console/oauth': {accessToken:'gho_expired', refreshToken:'', expiresAt, addedAt}}`（**无 `via`**） | 改 callback 槽；**另加**一条 `via:'device'` 的种子测规则 1/3 |
| `test/connection.test.mjs:114`、:137 | `'github-console/active': { kind:'grant', payload:{ kind:'oauth' } }` | 改 `kind:'oauth-callback'`；**另加** `kind:'oauth'` 的老记录测规则 5 |
| `test/connection.test.mjs:126-130` | `gh.oauthStatus()` 断言 `configured/expired/refreshable/reason` | 改 `gh.oauthStatus('callback')`，并断言返回体含 `slot` |
| `test/connection.test.mjs:136`、:151 | 种子 oauth 记录 | 同上分槽 |
| `test/connection.test.mjs:155` | `gh.useConnection('oauth')` 断言 `/过期/` | 改 `useConnection('oauth-callback')`；**另加** `useConnection('device')` |
| 新增 | — | 规则 3 的验收：`via:'device'` 的老记录下 `oauthStatus('callback').configured === false` 且两个新键 `writeCount === 0` 且 `OAUTH_CRED` 原值不变 |
| 新增 | — | 规则 4 的验收：`modifyRecord` 抛错时 `oauthStatus('device')` 仍能读到老记录、`apply()` 不失败 |
| 新增 | — | `oauthStale` 不跨实例：两个 `createGithub()` 实例各持一份（§4.5） |

---

## 9 未核实项

| 结论 | 状态 | 核实方法 |
|---|---|---|
| 两个新键过键格式守卫的正则 | **已实测**：`node -e` 跑该正则（`lib/creds.mjs:57` @ `1083620`），两键均为 `true` | — |
| `credentials.modifyRecord(key, mutation)` 的 `mutation` 是否收到当前记录 | **未核实**：`lib/gh.mjs:131` 的 mutation `async () => ({ kind:'grant', payload })` **完全不读参数**，仓库内没有任何调用点证明它收到记录；`test/support/fake-ctx.mjs:9-13` 的文档声称「hands the mutation the record as it stands」，但那是对 `@deepseek-ai/dsh-credentials` 的**转述**，包不在本仓库 | 读已安装的 `@deepseek-ai/dsh-credentials` 源码。**本方案的迁移不需要它**：迁移是「读老键 → 写新键」的两次独立调用，不依赖 mutation 看到当前值 |
| 迁移后老 `OAUTH_CRED` 记录何时清理 | **未定**：本方案**永不自动删**（规则 3/4）。是否提供一次性清理属产品决定 | 若要清理，必须是**显式的**用户动作，且在规则 3 的验收通过之后 |
| `dsh` 凭据服务对同一 scope 下键数量的限制 | **未核对**：`develop/framework/service.md` 拉取超时属「未核对」；仓库内现有 **10 个键**（`lib/creds.mjs:9-41` @ `1083620`）——本方案的两个新键已在其中，另有 `52f8649`（Z-04）加入的 `WORKSPACE_CRED` | 补跑 `check_docs.py`；或实测 `modifyRecord` 第 11 个键 |
| 面板 `client.js` 读 `connections.oauth` 的具体分支 | **未核对**：`client.js` 有 113 KB，本轮未逐行核 | 编码线改 `gh_status.connections` 时同步搜索 `connections.oauth` |
| 宿主侧凭据文档的格式校验是否与插件自设守卫一致 | **未核对**：仓库内的守卫是插件自设的（`lib/creds.mjs:43-44` @ `1083620` 的注释说明「一个格式错误的键会污染整个凭据文档」） | 读 `@deepseek-ai/dsh-credentials` 的键校验 |

本方案的结论**不依赖** 4 页未核对的官方文档：键格式、凭据读写、连接解析、能力矩阵、
状态结构全部在 `lib/context.mjs` 与 `lib/gh.mjs` 内可查。
