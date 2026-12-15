## 这个 PR 做了什么

<!--
一句话说明改了什么、对应哪条缺陷（D-0x）或哪个 issue。
判定标准是「陌生人读完这段能自己复现」：写了动机、取舍与验证方式，就不用再问一遍。
不要在这里（或 review 回复、日志、截图中）粘贴令牌、私钥、Cookie、.env、真实仓库内容或完整本机路径。
-->

### 动机

<!--
为什么现在改：用户看到的现象、缺陷编号、复现步骤或评审意见。
只写「重构」「优化」不算动机——说明它解决的是哪个具体问题。
-->

### 取舍与影响面

<!--
考虑了哪几种做法，为什么选这个；代价是什么（慢一点、多一个参数、多一份状态）。
影响面：哪些文件 / 工具 / 面板路由 / 配置项会变，破坏性变更（默认值、配置语义、engines、工具参数）
请逐条写明「旧行为 → 新行为 → 用户要做什么」。
-->

### 验证方式

<!--
给出的命令与原始输出（TAP 汇总、acceptance 的 A0x 行、check-release 的 versions consistent 行）。
贴输出而不是贴「应该能过」；人工项（真实写、真实发布、双账号、审批卡片、干净 profile 冷安装）单独列出来，不要混进自动判定。
**未验证项请如实列出**（做了什么、没做什么、原因），未验证项不当作已通过。
-->

```bash
node scripts/check.mjs
node scripts/check-i18n.mjs
node scripts/check-release.mjs
node scripts/gates.mjs
npm test
node scripts/acceptance.mjs
```

### 门禁与安全确认

- [ ] 已运行并通过：`scripts/check.mjs`（一致性 / 工具数 / 快照 / 行数）
- [ ] 已运行并通过：`scripts/check-i18n.mjs`（词典 MISSING=0、UNUSED=0）
- [ ] 已运行并通过：`scripts/check-release.mjs`（版本四处一致）
- [ ] 已运行并通过：`scripts/gates.mjs`（不变量门禁）
- [ ] 已运行并通过：全部测试（`npm test`，`scripts.test` 显式列出的所有测试文件）
- [ ] 已运行并通过：`scripts/acceptance.mjs`（A01–A15；本机无 git 时 A10 可 SKIP，CI 上必须真跑）
- [ ] 未验证项已如实写在「验证方式」里（含需要人工执行的项）
- [ ] 没有提交任何令牌、私钥、Cookie、`.env`、真实仓库内容或完整本机路径（示例用 `<owner>/<repo>`、`<token>`、`~/…`）
- [ ] 没有新增第三方依赖（`dependencies` 仍为空；`child_process` 未引入，出网仍只走单一 `gh.call()` / `request()` 闸门）
- [ ] 行为或契约有变时已更新 `docs/decisions/`；破坏性变更同时更新 `CHANGELOG.md`（顶部版本条目写「旧行为 → 新行为」）
- [ ] 不重写已发布 tag，不伪造或手改 `market/index.json` 的 `source.commit` / `publishTimestamp`（发布后由 `plugin_market#index` 重新生成）

---

破坏性变更请同时更新 `CHANGELOG.md`（顶部版本条目里写「旧行为 → 新行为」）与 `docs/decisions/`
（把这次最容易被反复重议的取舍记下来：动机 / 取舍 / 影响面）。
