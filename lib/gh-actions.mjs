/**
 * The Actions face: runs, re-run, workflows, a named dispatch and the log tail.
 *
 * Split out of lib/gh.mjs for the same reason as lib/gh-conversation.mjs — the
 * file had one line of budget left and this cluster is a single responsibility.
 * Four of the five functions reach GitHub only through `call()`, so the
 * read-only gate, the capability matrix and the audit row still cover them.
 *
 * `runLog()` is the one exception, and it was already an exception inside
 * lib/gh.mjs: a log download is a signed-objects redirect that `call()` cannot
 * follow and that needs `cfg.baseUrl` plus the installation token. The fetch
 * therefore stays in lib/gh.mjs as `readRunLogArchive()` and is injected here;
 * only the shaping (unzip, pick the file, tail the lines) moved.
 */
import { unzipEntries } from './pure.mjs'

export function createActions({ call, repoPath, readRunLogArchive }) {
  async function listRuns(owner, name, options = {}) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/actions/runs?per_page=${Math.min(100, options.limit || 15)}`)
    const runs = json.workflow_runs || []
    return {
      total: json.total_count || runs.length,
      items: runs.map((run) => ({
        id: run.id,
        name: run.name,
        status: run.status,
        conclusion: run.conclusion,
        branch: run.head_branch,
        event: run.event,
        createdAt: run.created_at,
        htmlUrl: run.html_url,
      })),
    }
  }

  async function rerunWorkflow(owner, name, runId) {
    const repo = repoPath(owner, name)
    await call(`${repo}/actions/runs/${runId}/rerun`, { method: 'POST' })
    return { ok: true, runId }
  }

  async function listWorkflows(owner, name) {
    const repo = repoPath(owner, name)
    const json = await call(`${repo}/actions/workflows?per_page=50`)
    return {
      items: (json.workflows || []).map((item) => ({
        id: item.id,
        name: item.name,
        path: item.path,
        state: item.state,
        htmlUrl: item.html_url,
      })),
    }
  }

  async function dispatchNamedWorkflow(owner, name, workflow, ref, inputs) {
    const repo = repoPath(owner, name)
    if (!workflow) throw new Error('需要 workflow（文件名或 id）')
    await call(`${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, {
      method: 'POST',
      body: { ref: ref || 'main', ...(inputs && Object.keys(inputs).length ? { inputs } : {}) },
    })
    return { dispatched: true, workflow, ref: ref || 'main', inputs: inputs || {} }
  }

  async function runLog(owner, name, runId, tailLines = 120) {
    const repo = repoPath(owner, name)
    // The download and the token are lib/gh.mjs's: it is the module that owns
    // `cfg.baseUrl` and the transport. What is left here is the answer's shape.
    const entries = unzipEntries(await readRunLogArchive(repo, runId))
    const pick =
      entries.find((entry) => /Publish\.txt$/i.test(entry.name)) ||
      entries.find((entry) => /\.txt$/i.test(entry.name)) ||
      entries[entries.length - 1]
    const lines = pick ? pick.text.split('\n') : []
    return {
      runId,
      files: entries.map((entry) => entry.name),
      name: pick ? pick.name : '',
      tail: lines.slice(-Math.max(10, Math.min(2000, tailLines))).join('\n'),
    }
  }

  return {
    listRuns,
    rerunWorkflow,
    listWorkflows,
    dispatchNamedWorkflow,
    runLog,
  }
}
