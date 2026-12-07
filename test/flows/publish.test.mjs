/**
 * The publish orchestrator (lib/jobs.mjs) had no test, and that is how a scope
 * bug shipped: `meta` was a `const` inside a `try`, used after the `catch`, so
 * `plugin_publish` answered "meta is not defined" before doing anything.
 *
 * This test walks the orchestrator up to the point where it resolves the branch
 * from the repository metadata. It deliberately stops there: the push needs a
 * fully scripted Git Data conversation, which test/flows/push.test.mjs already
 * covers at the function level. What matters here is that the step sequence and
 * the branch resolution run at all.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createGithub } from '../../index.js'
import { normalizeConfig } from '../../lib/context.mjs'
import { createJobStore, runPublish, step } from '../../lib/jobs.mjs'
import { fakeCtx } from '../support/fake-ctx.mjs'
import { fakeTransport } from '../support/fake-transport.mjs'

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dgh-publish-'))
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'published-plugin', version: '1.2.3', dsh: { bundle: { patch: './cordis.patch.yml' } } }, null, 2),
  )
  await fs.writeFile(path.join(dir, 'cordis.patch.yml'), '- insert:\n    - id: published-plugin\n      name: published-plugin\n')
  await fs.writeFile(path.join(dir, 'index.js'), 'export const inject = []\nexport function apply() {}\n')
  await fs.writeFile(path.join(dir, 'README.md'), '# published-plugin\n')
  await fs.writeFile(path.join(dir, 'LICENSE'), 'MIT\n')
  await fs.writeFile(path.join(dir, '.gitignore'), 'node_modules\n')
  return dir
}

test('runPublish resolves the branch from repository metadata and reaches the push', async () => {
  const dir = await fixture()
  const transport = fakeTransport([
    // preflight asks the registry whether the name/version already exists.
    { method: 'GET', url: 'https://registry.npmjs.org/published-plugin', reply: { status: 404, body: {} } },
    // The connection is a PAT, so resolveAuth() confirms it with /user.
    { method: 'GET', match: /^\/user$/, reply: { status: 200, body: { login: 'me', id: 1 } } },
    // ensureRepo: the repository exists and its default branch is `trunk`.
    { method: 'GET', match: /^\/repos\/me\/published-plugin$/, reply: { status: 200, body: { default_branch: 'trunk' } } },
    // Branch protection probe on the resolved branch: 404 = unprotected.
    { method: 'GET', match: /\/branches\/trunk\/protection$/, reply: { status: 404, body: {} } },
  ])
  const cfg = normalizeConfig({ publishBranch: '', topic: 'dsh-plugin' })
  // A PAT connection: the orchestrator has to authenticate before it can read the
  // repository metadata, and the fake store speaks the real record shape.
  const { ctx } = fakeCtx({
    credentials: {
      'github-console/pat': { kind: 'grant', payload: { token: 'test-token' } },
      'github-console/active': { kind: 'grant', payload: { kind: 'pat' } },
    },
  })
  const gh = createGithub(ctx, cfg, transport)
  const jobs = createJobStore()
  const job = jobs.create({ id: 'job-1', dir, owner: 'me', repo: 'published-plugin' })
  for (const id of ['preflight', 'repo', 'push', 'topics', 'release', 'market']) step(job, id)

  const result = await runPublish({ job, gh, cfg, transport, dir, owner: 'me', repo: 'published-plugin', version: '1.2.3', notes: 'notes' })

  // The repository step must have run: that is the line that used to throw.
  assert.equal(job.steps.find((item) => item.id === 'preflight').state, 'done')
  const repo = job.steps.find((item) => item.id === 'repo')
  assert.equal(repo.state, 'done')
  // An empty publishBranch resolves to the repository default branch: `trunk`.
  assert.match(repo.detail, /trunk/)
  assert.equal(result.ok, false)
  // The push stage is where this stops (its Git Data calls are not scripted here;
  // test/flows/push.test.mjs covers that conversation). Reaching "read-ref" proves
  // the branch was resolved and the push actually started.
  const push = job.steps.find((item) => item.id === 'push')
  assert.equal(push.state, 'failed')
  assert.match(push.detail, /read-ref/)
  assert.doesNotMatch(push.detail, /meta is not defined/)
  assert.ok(transport.unscripted.some((pathname) => /git\/ref\/heads\/trunk/.test(pathname)), 'the push read the trunk ref')
  await fs.rm(dir, { recursive: true, force: true })
})
