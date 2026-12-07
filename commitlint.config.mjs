/**
 * commitlint 配置（D-10）—— **只给 CI 用**，本机没有 git 时它不参与任何命令。
 *
 * CI 里真正把关的是 `node scripts/commit-check.mjs --range <base>..<head>`：零依赖、
 * 纯正则，跑在 Linux runner 上。本文件存在的意义是「同一条规则有第二份可执行的说明」——
 * 任何人在有 git 的机器上都能直接复核：
 *
 *   npx --yes @commitlint/cli --from origin/main --to HEAD
 *
 * 因此 `@commitlint/config-conventional` 只是 CI 的临时工具，**不进
 * dependencies / devDependencies**（本包运行时零第三方依赖，这里也不破例）。
 *
 * 只放宽了两条上游规则，其余保持 config-conventional 默认值：
 *   1. body 折行：中文段落一行常超过 100 字符，按列数硬折会切断语义，折行交给编辑器；
 *   2. subject 大小写：中文没有大小写概念，subject-case 在中文提交上只产生噪声。
 *      （英文提交的大小写仍由 review 把关，不由机器误杀。）
 */
export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    'body-max-line-length': [0, 'always', 100],
    'subject-case': [0, 'always', []],
  },
}
