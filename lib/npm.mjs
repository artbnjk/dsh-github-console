/**
 * npm publishing through GitHub Actions: the workflow file this bundle writes
 * into the repository, dispatching it, waiting for the run, and the state that
 * tells the user whether a first publish (or a Trusted Publisher) is still
 * missing.
 */
import path from 'node:path'
import { GhError, httpGetJson } from './http.mjs'
import { readLocalPackage, repoFile } from './market.mjs'
import { WORKFLOW_DIR, exists, resolvePublishBranch } from './publish.mjs'

export function publishWorkflowYaml() {
  // npm cannot attach a trusted publisher to a package that does not exist yet,
  // so this workflow also accepts an optional NPM_TOKEN secret for the very
  // first publish; after that, OIDC needs no secret at all.
  return `name: publish
on:
  workflow_dispatch:
    inputs:
      dry_run:
        description: 'Run npm publish --dry-run'
        type: boolean
        default: false
permissions:
  contents: read
  id-token: write
concurrency:
  group: npm-publish
  cancel-in-progress: false
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
          registry-url: 'https://registry.npmjs.org'
      - name: Ensure npm supports trusted publishing (needs >= 11.5.1)
        run: npm install -g npm@11 && npm --version
      - name: Show target
        run: node -e "const p=require('./package.json');console.log(p.name+'@'+p.version)"
      - name: Publish
        run: npm publish --provenance --access public \${{ inputs.dry_run && '--dry-run' || '' }}
        env:
          NODE_AUTH_TOKEN: \${{ secrets.NPM_TOKEN }}
`
}

export async function ensurePublishWorkflow(gh, owner, repo, branch, workflowFile) {
  const filePath = `${WORKFLOW_DIR}/${workflowFile}`
  const desired = publishWorkflowYaml()
  const existing = await repoFile(gh, owner, repo, filePath, branch)
  if (existing && String(existing.text).trim() === desired.trim()) {
    return { path: filePath, changed: false }
  }
  await gh.writeFile(
    owner,
    repo,
    filePath,
    desired,
    existing ? 'ci: update npm publish workflow' : 'ci: add npm publish workflow',
    existing ? existing.sha : undefined,
    branch,
  )
  return { path: filePath, changed: true }
}

export async function dispatchWorkflow(gh, owner, repo, workflowFile, ref, inputs) {
  const body = inputs && Object.keys(inputs).length ? { ref, inputs } : { ref }
  const url = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`
  // GitHub indexes a new or changed workflow file within seconds; until then the
  // dispatch answers 404 "No workflow found". Retry only that case.
  let lastError = null
  for (const wait of [0, 1000, 2000, 4000, 8000]) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait))
    try {
      await gh.call(url, { method: 'POST', body })
      return { dispatched: true, attempts: wait ? wait : 1 }
    } catch (error) {
      if (error.status !== 404) throw error
      lastError = error
    }
  }
  throw new GhError(
    404,
    'WORKFLOW_NOT_FOUND',
    `${workflowFile} 已提交但 GitHub 尚未索引它；稍等几秒再点一次即可`,
    { cause: lastError ? lastError.message : '' },
  )
}

export async function waitForWorkflowRun(gh, owner, repo, workflowFile, sinceMs, timeoutMs) {
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    const data = await gh
      .call(`${repoPath}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?event=workflow_dispatch&per_page=5`)
      .catch(() => null)
    const run = data && Array.isArray(data.workflow_runs) ? data.workflow_runs[0] : null
    if (run && Date.parse(run.created_at) >= sinceMs - 15000) {
      last = {
        id: run.id,
        status: run.status,
        conclusion: run.conclusion || null,
        url: run.html_url,
        createdAt: run.created_at,
      }
      if (run.status === 'completed') return last
    }
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }
  return last ? { ...last, status: 'timeout' } : { status: 'unknown', url: null }
}

export async function npmPublishState(gh, cfg, { owner, repo, dir }, transport = undefined) {
  // The registry answers whether a first publish is still needed; the workflow
  // file tells whether the automation is already in the repository.
  let pkg = null
  try {
    pkg = await readLocalPackage(dir)
  } catch {
    pkg = null
  }
  const name = pkg ? pkg.name : ''
  let exists = null
  if (name) {
    try {
      const probe = await httpGetJson(transport, `https://registry.npmjs.org/${encodeURIComponent(name)}`)
      exists = probe.status === 200
    } catch {
      exists = null
    }
  }
  const workflowPath = `${WORKFLOW_DIR}/${cfg.npmWorkflow}`
  const branch = owner && repo ? await resolvePublishBranch(gh, owner, repo, cfg) : ''
  const workflow = owner && repo ? await repoFile(gh, owner, repo, workflowPath, branch).catch(() => null) : null
  const workflowPresent = Boolean(workflow)
  const phase = !name ? 'unknown' : exists === true ? (workflowPresent ? 'ready' : 'needs-workflow') : 'needs-first-publish'
  // The token list lives under the npm account name, which is the npm account of
  // whoever is signed in here — never a name baked into the bundle. Without a
  // signed-in user there is nothing to interpolate, so use the generic page.
  const login = cfg.npmUser || (await gh.viewerLogin().catch(() => '')) || ''
  const tokensUrl = login
    ? `https://www.npmjs.com/settings/${encodeURIComponent(login)}/tokens`
    : 'https://www.npmjs.com/settings/'
  return {
    name,
    version: pkg ? pkg.version : '',
    registryHasPackage: exists,
    workflowPath,
    workflowPresent,
    phase,
    npmLogin: login,
    urls: {
      package: name ? `https://www.npmjs.com/package/${name}` : '',
      trustedPublisher: name ? `https://www.npmjs.com/package/${name}/access` : '',
      secrets: owner && repo ? `https://github.com/${owner}/${repo}/settings/secrets/actions/new` : '',
      // /settings/~tokens is a 404; the token list lives under the npm user name.
      tokens: tokensUrl,
      workflow: owner && repo ? `https://github.com/${owner}/${repo}/blob/${branch}/${workflowPath}` : '',
    },
    trustedPublisherValues: {
      provider: 'GitHub Actions',
      userOrOrg: owner || '',
      repository: repo || '',
      workflowFile: cfg.npmWorkflow,
      allowedAction: 'npm publish',
    },
    steps:
      phase === 'needs-first-publish'
        ? [
            '打开下面的 npm 链接，Token name 填 dsh-github-console-ci（唯一的必填项）。',
            '勾上 Bypass two-factor authentication (2FA)——这是第二处需要你点的。',
            '其余保持默认（下表），点 Generate token 后立刻复制。',
            '打开 GitHub 的 Secrets 页面，Name 用 NPM_TOKEN，值粘贴 token，Add secret。',
            '回到这里点「生成 workflow 并触发发布」。',
          ]
        : phase === 'ready'
          ? [
              '包已经在 npm 上：打开该包的 Settings → Trusted Publisher，按下面五个值填一次（Provider 选 GitHub Actions）。',
              '注意 48 小时窗口：配好信任后要在 48 小时内跑一次发布，否则要重新配置。',
              '回到这里点「生成 workflow 并触发发布」。运行里会先把 npm 升到 11（可信发布要求 ≥ 11.5.1），再以 OIDC 身份发布，不再需要任何 token。',
            ]
          : ['先在 npm 上发一次这个包（本机没有 npm），或添加 NPM_TOKEN 后再触发。'],
    // Mirrors the real form field by field, so the user compares instead of guessing.
    fields: [
      { label: 'Token name', value: 'dsh-github-console-ci', note: '必填，只有这里需要你输入' },
      { label: 'Description', value: '（可留空）', note: '' },
      { label: 'Bypass two-factor authentication (2FA)', value: '勾上', note: '第二处需要你点的：CI 里没人能输 OTP' },
      { label: 'Allowed IP ranges', value: '留空', note: 'Actions 出口 IP 不固定' },
      { label: 'Permissions', value: 'Read and write (publish and stage)', note: '不要选 stage only' },
      { label: 'Select packages', value: 'All packages', note: '新包还不存在，只有它能覆盖未来创建的包' },
      { label: 'Organizations → Permissions', value: 'No access', note: '' },
      { label: 'Expiration Date', value: '7 days（默认）', note: '最长 90 天；发完就撤销' },
    ],
  }
}
