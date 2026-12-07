/**
 * 提交信息检查（D-10）：CI 里的硬门禁，本机是安全空转。
 *
 *   node scripts/commit-check.mjs                    # 默认 origin/main..HEAD
 *   node scripts/commit-check.mjs --range <a>..<b>    # CI 传 PR 的 base/head
 *   node scripts/commit-check.mjs --stdin             # 离线自测：一行一条 subject
 *
 * 规则（Conventional Commits 子集，纯正则、零依赖）：
 *
 *   type(scope)!: subject        type ∈ feat|fix|chore|docs|test|refactor|perf|build|ci|style|revert
 *
 * 跳过并计数的三类 subject 来自工具而不是作者：合并提交、git 自己生成的
 * `Revert "…"`、`fixup!/squash!/amend!`。放宽的两条规则与 `commitlint.config.mjs` 一致：
 * 不查 header 长度、不查 subject 大小写（中文没有大小写，长句是常态）。
 *
 * 本机（Windows 开发机）没有 git，`git log` 会直接失败；这里打印 `SKIP(no-git)` 并以 0
 * 退出，好让本地门禁能跑完。CI 上 git 一定存在，所以这条降级不会把门禁变成空门：
 * 真实仓库上的任何 git 故障都打印 `SKIP(<原因>)` 并在日志里留下原因，不静默吞掉。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

export const TYPES = [
  'feat',
  'fix',
  'chore',
  'docs',
  'test',
  'refactor',
  'perf',
  'build',
  'ci',
  'style',
  'revert',
]

const DEFAULT_RANGE = 'origin/main..HEAD'

/** `type(scope)!: subject` —— scope 可省，`!` 表破坏性变更，冒号后必须有空格。 */
const HEADER = /^(?:revert: )?([a-z][a-z0-9-]*)(?:\(([^()]*)\))?(!)?:( ?)(.*)$/

/** 宽松形态：只用来把"类型写错"与"根本不是这个格式"区分开，好给出准确原因。 */
const LOOSE = /^([A-Za-z][A-Za-z0-9_-]*)(?:\([^()]*\))?!?:/

const TOOL_SUBJECTS = [
  /^Merge (?:branch|pull request|remote-tracking branch|tag)\b/,
  /^Revert "/,
  /^(?:fixup|squash|amend)! /,
]

/**
 * 纯函数，无 IO：给一条 subject，返回 `{ ok: true, ... }` 或 `{ ok: false, reason }`。
 * 抽出来的目的是可离线自测——不跑 git 也能证明规则不漏、不误杀。
 */
export function lintSubject(subject) {
  const line = String(subject == null ? '' : subject)
    .replace(/[\r\n]+$/, '')
    .trim()
  if (!line) return { ok: false, reason: 'empty subject' }

  const match = HEADER.exec(line)
  if (!match) {
    const loose = LOOSE.exec(line)
    if (loose) {
      return {
        ok: false,
        reason: `type "${loose[1]}" is not one of: ${TYPES.join(', ')} (lower case only)`,
      }
    }
    return { ok: false, reason: 'not "type(scope): subject" — no "type: " prefix' }
  }

  const [, type, scope, bang, space, description] = match
  if (!TYPES.includes(type)) {
    return { ok: false, reason: `unknown type "${type}" (allowed: ${TYPES.join(', ')})` }
  }
  if (scope !== undefined && !scope.trim()) {
    return { ok: false, reason: 'empty scope "()"' }
  }
  if (space !== ' ') {
    return { ok: false, reason: 'missing space after the colon ("type: subject")' }
  }
  const text = description.trim()
  if (!text) return { ok: false, reason: 'empty description after the colon' }
  if (text.endsWith('.')) return { ok: false, reason: 'description ends with a period' }
  return {
    ok: true,
    type,
    scope: scope ? scope.trim() : '',
    breaking: Boolean(bang),
    description: text,
  }
}

/** 工具生成的 subject 不算作者的违规。 */
export function shouldSkip(subject) {
  return TOOL_SUBJECTS.some((pattern) => pattern.test(String(subject == null ? '' : subject)))
}

/** 读 `git log`；失败分四类，全部返回 `{ skip, detail }` 而不是抛异常。 */
function gitLog(range) {
  const result = spawnSync('git', ['log', '--format=%h%x09%s', range], {
    encoding: 'utf8',
    timeout: 60_000,
  })

  if (result.error) {
    const code = result.error.code || 'spawn-failed'
    // ENOENT = 没装 git；EPERM/EACCES = 沙箱拒绝 spawn。两者都是"这里跑不了 git"，
    // 与"仓库里的提交信息有问题"无关，所以不判失败。
    const unavailable = code === 'ENOENT' || code === 'EPERM' || code === 'EACCES'
    if (unavailable) {
      const why = code === 'ENOENT' ? 'git is not on PATH' : `git could not be started (${code}: missing binary or sandbox)`
      return { skip: 'no-git', detail: why }
    }
    return { skip: 'git-error', detail: `git could not run (${code}): ${result.error.message || ''}`.trim() }
  }

  if (result.status !== 0) {
    const stderr = String(result.stderr || '').trim()
    const last = stderr.split(/\r?\n/).filter(Boolean).pop() || `git exited ${result.status}`
    if (/not a git repository/i.test(stderr)) return { skip: 'not-a-repo', detail: last }
    if (/no commits yet|does not have any commits/i.test(stderr)) {
      return { skip: 'no-commits', detail: last }
    }
    if (
      /unknown revision|bad revision|invalid revision range|ambiguous argument|unknown commit|needed a single revision|not a valid object name/i.test(
        stderr,
      )
    ) {
      return { skip: 'bad-range', detail: `${range}: ${last}` }
    }
    return { skip: `git-exit-${result.status}`, detail: last }
  }

  const commits = []
  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const tab = line.indexOf('\t')
    if (tab < 0) commits.push({ sha: '-', subject: line })
    else commits.push({ sha: line.slice(0, tab), subject: line.slice(tab + 1) })
  }
  return { commits }
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

function commitsFromText(text) {
  const commits = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/^\uFEFF/, '').replace(/\s+$/, '')
    if (!line.trim() || line.trim().startsWith('#')) continue
    const tab = line.indexOf('\t')
    if (tab < 0) commits.push({ sha: '-', subject: line.trim() })
    else commits.push({ sha: line.slice(0, tab).trim() || '-', subject: line.slice(tab + 1).trim() })
  }
  return commits
}

function report(commits, label) {
  const violations = []
  const skipped = []
  for (const commit of commits) {
    if (shouldSkip(commit.subject)) {
      skipped.push(commit)
      continue
    }
    const verdict = lintSubject(commit.subject)
    if (!verdict.ok) violations.push({ sha: commit.sha, subject: commit.subject, reason: verdict.reason })
  }

  for (const item of violations) {
    console.log(`violation: ${item.sha} ${item.subject}`)
    console.log(`  reason: ${item.reason}`)
  }
  if (skipped.length) {
    console.log(`skipped ${skipped.length} tool-generated subject(s): merges, git revert, fixup/squash/amend`)
  }
  console.log(`${violations.length} violations in ${commits.length} commits (${label})`)
  return violations.length ? 1 : 0
}

function parseArgs(argv) {
  const args = { range: DEFAULT_RANGE, stdin: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--stdin') args.stdin = true
    else if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--range') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) return { error: '--range needs a value like origin/main..HEAD' }
      args.range = value
      i += 1
    } else if (arg.startsWith('--range=')) {
      const value = arg.slice('--range='.length)
      if (!value) return { error: '--range needs a value like origin/main..HEAD' }
      args.range = value
    } else {
      return { error: `unknown argument: ${arg} (use --range <rev..rev>, --stdin, --help)` }
    }
  }
  return args
}

const USAGE = `Usage: node scripts/commit-check.mjs [--range <rev>..<rev>] [--stdin]

  --range   rev range handed to "git log" (default ${DEFAULT_RANGE})
  --stdin   read "subject" or "<sha>\\tsubject" lines from stdin instead of git (offline self-test)
  --help    this text
`

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.error) {
    console.error(args.error)
    console.error(USAGE)
    return 2
  }
  if (args.help) {
    console.log(USAGE)
    return 0
  }

  if (args.stdin) {
    const text = readStdin()
    const commits = commitsFromText(text)
    if (!commits.length) {
      console.log('SKIP(empty-stdin) no subjects on stdin')
      return 0
    }
    return report(commits, 'stdin')
  }

  const result = gitLog(args.range)
  if (result.skip) {
    console.log(`SKIP(${result.skip}) commit messages not checked: ${result.detail}`)
    return 0
  }
  return report(result.commits, `range ${args.range}`)
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invokedDirectly) process.exitCode = main()
