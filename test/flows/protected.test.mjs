/**
 * D-02 · flow 4: a protected branch falls back to a pull request
 * (`branchProtection` + `pushViaPullRequest`, index.js:2706-2807).
 *
 * The rule this flow exists for: when the branch refuses direct pushes, the code
 * goes to a `dsh-publish/*` topic branch, opens a PR and squash-merges it; when
 * the merge is refused (review required), the result must say so instead of
 * claiming a release. A tag pointing at a commit that never reached the branch
 * is the failure mode: `runPublish` skips `createRelease` whenever the PR is
 * still open, and these tests pin the contract it reads (`merged`, `prUrl`,
 * `prNumber`) plus the absence of any release call inside the PR path.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { branchProtection, createGithub, pushViaPullRequest } from '../../index.js'
import { fakeCtx, testConfig, useTempAuditHome } from '../support/fake-ctx.mjs'
import { fakeTransport } from '../support/fake-transport.mjs'

useTempAuditHome()

const REPO = '/repos/me/plugin'
const FILES = [
  { path: 'package.json', content: Buffer.from('{"name":"plugin"}'), mode: '100644' },
  { path: 'index.js', content: Buffer.from('export {}'), mode: '100644' },
]
const TOPIC_BRANCH = /^\/repos\/me\/plugin\/git\/refs\/heads\/dsh-publish%2F/

function handler(script) {
  const fake = fakeTransport(script)
  const host = fakeCtx({ credentials: { 'github-console/pat': { token: 'ghp_test' } } })
  const gh = createGithub(host.ctx, testConfig({ authMode: 'pat', publishMode: 'auto' }), fake)
  return { fake, host, gh }
}

/** Everything the PR path needs, up to (but not including) the merge answer. */
function prScript(mergeReply) {
  return [
    { method: 'GET', match: `${REPO}/git/ref/heads/main`, reply: { body: { object: { sha: 'base-commit' } } } },
    // D-06: `base_tree` must be a tree sha, so the base commit is read once and
    // the first batch builds on `base-tree` instead of the commit id.
    { method: 'GET', match: `${REPO}/git/commits/base-commit`, reply: { body: { tree: { sha: 'base-tree' } } } },
    { method: 'POST', match: `${REPO}/git/blobs`, times: FILES.length, reply: { body: { sha: 'blob-pr' } } },
    {
      method: 'GET',
      match: `${REPO}/git/trees/base-tree`,
      reply: { body: { tree: [{ path: 'old.txt', type: 'blob', mode: '100644' }] } },
    },
    { method: 'POST', match: `${REPO}/git/trees`, reply: { body: { sha: 'tree-pr' } } },
    { method: 'POST', match: `${REPO}/git/commits`, reply: { body: { sha: 'commit-pr' } } },
    { method: 'POST', match: `${REPO}/git/refs`, reply: { body: { ref: 'refs/heads/dsh-publish/x' } } },
    { method: 'GET', match: `${REPO}/pulls`, reply: { body: [] } },
    {
      method: 'POST',
      match: `${REPO}/pulls`,
      reply: {
        body: { number: 7, html_url: 'https://github.com/me/plugin/pull/7', merge_commit_sha: 'squashed' },
      },
    },
    { method: 'PUT', match: `${REPO}/pulls/7/merge`, reply: mergeReply },
    { method: 'DELETE', match: TOPIC_BRANCH, reply: { status: 204 } },
    { method: 'GET', match: `${REPO}/git/matching-refs/heads/dsh-publish/`, reply: { body: [] } },
  ]
}

test('the protection probe tells 404 (unprotected) from 200 (protected) from a failure', async () => {
  const { fake, gh } = handler([
    { method: 'GET', match: `${REPO}/branches/main/protection`, times: 1, reply: { body: { required_reviews: 1 } } },
    {
      method: 'GET',
      match: `${REPO}/branches/main/protection`,
      times: 1,
      reply: { status: 404, body: { message: 'Branch not protected' } },
    },
    // An empty body on purpose: with a `message` field GitHub's text would win
    // and the assertion below would never see the status.
    { method: 'GET', match: `${REPO}/branches/main/protection`, times: 1, reply: { status: 500, text: '' } },
  ])

  const guarded = await branchProtection(gh, 'me', 'plugin', 'main')
  assert.equal(guarded.protected, true)
  assert.deepEqual(guarded.body, { required_reviews: 1 })

  const open = await branchProtection(gh, 'me', 'plugin', 'main')
  assert.deepEqual(open, { protected: false })

  // Anything but 404 is "unknown", never "unprotected": a 500 must not turn a
  // protected branch into a direct push.
  const unknown = await branchProtection(gh, 'me', 'plugin', 'main')
  assert.equal(unknown.protected, null)
  assert.match(unknown.error, /HTTP 500/)
  assert.deepEqual(fake.unscripted, [])
})

test('a protected branch is pushed through a topic branch, a PR, and a squash merge', async () => {
  const { fake, gh } = handler(prScript({ body: { merged: true, sha: 'squashed' } }))

  const result = await pushViaPullRequest(gh, 'me', 'plugin', 'main', FILES, 'chore(release): v1.2.3', {
    version: '1.2.3',
    notes: 'notes',
  })

  // Temporary branch → PR → merge → branch deleted.
  assert.equal(fake.count('POST', `${REPO}/git/refs`), 1)
  const [ref] = fake.bodies('POST', `${REPO}/git/refs`)
  assert.match(ref.ref, /^refs\/heads\/dsh-publish\/v1\.2\.3-/)

  assert.equal(fake.count('POST', `${REPO}/pulls`), 1)
  const [pull] = fake.bodies('POST', `${REPO}/pulls`)
  assert.equal(pull.base, 'main')
  assert.equal(pull.head, ref.ref.replace('refs/heads/', ''))
  assert.match(pull.body, /分支保护/)

  assert.equal(fake.count('PUT', `${REPO}/pulls/7/merge`), 1)
  assert.equal(fake.bodies('PUT', `${REPO}/pulls/7/merge`)[0].merge_method, 'squash')

  // D-06: the topic branch starts from the protected branch's current tree, so a
  // merge cannot delete files this publish never mentioned.
  const [tree] = fake.bodies('POST', `${REPO}/git/trees`)
  assert.equal(tree.base_tree, 'base-tree')
  assert.deepEqual(fake.bodies('POST', `${REPO}/git/commits`)[0].parents, ['base-commit'])
  assert.equal(result.batches, 1)

  const deleted = fake.calls.filter((call) => call.method === 'DELETE' && TOPIC_BRANCH.test(call.pathname))
  assert.equal(deleted.length, 1)
  // Recorded explicitly because the two ends disagree today: the ref is created
  // with `ref: 'refs/heads/dsh-publish/v…'` in the body, but removed through a
  // path where `encodeURIComponent(head)` turns the slash into %2F
  // (index.js:2748 vs 2780). Whether GitHub resolves that path is untested
  // without a live repository; the leftover-branch sweep below reads it back
  // through matching-refs, which is why a 404 there stays invisible.
  assert.match(deleted[0].pathname, /^\/repos\/me\/plugin\/git\/refs\/heads\/dsh-publish%2Fv1\.2\.3-/)

  assert.equal(result.merged, true)
  assert.equal(result.prNumber, 7)
  assert.equal(result.prUrl, 'https://github.com/me/plugin/pull/7')
  assert.equal(result.commit, 'squashed')

  // No tag is created inside the PR path: runPublish owns that step and skips it
  // while the change is not on the branch.
  assert.deepEqual(
    fake.calls.filter((call) => call.pathname.includes('/releases')),
    [],
  )
  assert.deepEqual(fake.unscripted, [])
})

test('a merge blocked by required reviews reports the pull request and keeps the branch', async () => {
  const { fake, gh } = handler(
    prScript({ body: { merged: false, message: 'Pull request is not mergeable: reviews required' } }),
  )

  const result = await pushViaPullRequest(gh, 'me', 'plugin', 'main', FILES, 'chore(release): v1.2.3', {
    version: '1.2.3',
  })

  assert.equal(result.merged, false)
  assert.match(result.mergeNote, /reviews required/)
  assert.equal(result.prNumber, 7)
  assert.equal(result.prUrl, 'https://github.com/me/plugin/pull/7')
  // The branch still holds the only copy of the commit, so deleting it would
  // throw the work away.
  assert.equal(fake.count('DELETE'), 0)
  assert.deepEqual(
    fake.calls.filter((call) => call.pathname.includes('/releases')),
    [],
  )
  assert.deepEqual(fake.unscripted, [])
})
