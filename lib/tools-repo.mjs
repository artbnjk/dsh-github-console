/**
 * The repository half of the tool surface (docs/decisions/0002): the repository
 * tools that read and write one repository — files, issues, Actions,
 * notifications, code search, releases, commits and the batch runner. `gh_repos`
 * lives in lib/tools-git.mjs and `gh_pulls` in lib/tools-pulls.mjs; this file
 * registers both in place, so the surface order is unchanged.
 *
 * Every write keeps the three controls it always had: the `confirm` check in the
 * tool body (0003's "ask rows are a subset of confirm rows"), the capability
 * check through `requireWrite`, and the audit row written by `gh.call()` itself.
 * `register` is handed in from lib/tools.mjs so these definitions get exactly the
 * same approval wrapper as the console tools.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { attachReleaseAsset } from './assets.mjs'
import { audited } from './gh.mjs'
import { textOf } from './http.mjs'
import { createLabel, createMilestone, deleteLabel, deleteMilestone, listMilestones, updateLabel, updateMilestone } from './labels.mjs'
import { assertBranchWritable, createRelease, resolvePublishBranch } from './publish.mjs'
import { DRY_RUN_ALIAS, PREVIEW_PARAMETERS, createScoped, needArgs, needConfirm } from './tool-kit.mjs'
import { issueDetail } from './threads.mjs'
import { registerGitTools } from './tools-git.mjs'
import { registerPullTools } from './tools-pulls.mjs'

export function registerRepoTools(shared) {
  const { register, gh, cfg, once, requireWrite, resolveDir, workspace } = shared

  // F-02a: the workspace default, shared with lib/tools-git.mjs so the two halves
  // of this surface cannot judge a half-specified owner/name differently.
  const scoped = createScoped(register, workspace)

  // The git-object half (gh_repos) lives in its own module: its nineteen actions
  // and their descriptions do not fit in this file's margin.
  registerGitTools(register, scoped, gh, requireWrite)

  scoped({
    name: 'gh_files',
    description:
      'One file through the contents API. action=read returns the text and the blob sha a later write must carry. action=write creates or updates the file: pass that sha to update it, and a stale sha fails with REF_CONFLICT instead of overwriting someone else\'s commit. action=delete removes one file and always needs that sha, so a delete can never remove a version you did not read. action=commit lands several changes as ONE commit through the Git Data API: files (full new text), deletes and renames, where a rename is the delete and the write of the same tree entry — so no reader ever sees the file twice or missing. Every delete and rename carries its sha and is verified before a single blob is written; a stale one fails with REF_CONFLICT naming the file, and the ref moves with force: false so a concurrent push is a 422 rather than a clobber. A write, delete or commit needs confirm: true, and any of them onto a protected branch is refused with BRANCH_PROTECTED — open a pull request (gh_pulls#create + gh_pulls#merge) or queue a proposal instead. Writing and deleting are reversible: read the old sha and text, then write them back. owner and name may be omitted together, in which case the repository bound as the current workspace is used; passing only one of them is an error.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'write', 'delete', 'commit'] },
        owner: { type: 'string' },
        name: { type: 'string' },
        path: { type: 'string', description: 'Path inside the repository, for example src/index.js' },
        ref: { type: 'string', description: 'Branch, default the repository default branch' },
        text: { type: 'string', description: 'Full new file content, for action=write' },
        message: { type: 'string', description: 'Commit message, for write, delete and commit' },
        sha: { type: 'string', description: 'Current blob sha from action=read, required to update or delete an existing file' },
        files: { type: 'array', description: 'For action=commit: files to create or replace, each { path, text }',
          items: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' } }, required: ['path', 'text'] } },
        deletes: { type: 'array', description: 'For action=commit: files to remove, each { path, sha }',
          items: { type: 'object', properties: { path: { type: 'string' }, sha: { type: 'string' } }, required: ['path', 'sha'] } },
        renames: { type: 'array', description: 'For action=commit: moves, each { from, to, sha }; content and mode are preserved',
          items: {
            type: 'object',
            properties: { from: { type: 'string' }, to: { type: 'string' }, sha: { type: 'string' } },
            required: ['from', 'to', 'sha'],
          } },
        confirm: { type: 'boolean', description: 'Must be true for write, delete and commit' },
        ...DRY_RUN_ALIAS,
        ...PREVIEW_PARAMETERS,
      },
      // `path` used to be schema-required here; a commit names several paths and
      // has no single one, so each action now asks for what it actually uses and
      // a read without a path is refused in words rather than by the schema.
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) =>
        args.action === 'read'
          ? [{ type: 'text', text: `${value.path} · sha ${value.sha} · ${value.size} B\n\n${String(value.text || '')}` }]
          : textOf(value),
    },
    async execute(args) {
      if (args.action === 'read') {
        needArgs(args, ['path'], 'read')
        return gh.readFile(args.owner, args.name, args.path, args.ref)
      }
      if (args.action === 'write') {
        if (args.confirm !== true) throw needConfirm('写文件')
        needArgs(args, ['text'], 'write')
        // 0003 §1.2: the gate cannot know whether the branch is protected, so the
        // tool asks and refuses (BRANCH_PROTECTED). No approval card is involved.
        const repo = `/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.name)}`
        const branch = args.ref || (await gh.call(repo)).default_branch || 'main'
        await assertBranchWritable(gh, args.owner, args.name, branch)
        return gh.writeFile(args.owner, args.name, args.path, args.text, args.message, args.sha, args.ref)
      }
      // 0003 §1.8 (F-05): delete and commit are the same guard as write — the
      // branch question, then the sha question, both before anything is sent.
      if (args.action === 'delete' || args.action === 'commit') {
        if (args.confirm !== true) throw needConfirm(args.action === 'delete' ? '删除文件' : '提交多文件')
        // A commit names several paths, so it has nothing to check here;
        // commitFiles() refuses an empty batch with INVALID (0003 §1.8).
        if (args.action === 'delete') needArgs(args, ['path', 'sha'], 'delete')
        const repo = `/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.name)}`
        const branch = args.ref || (await gh.call(repo)).default_branch || 'main'
        await assertBranchWritable(gh, args.owner, args.name, branch)
        if (args.action === 'delete') return gh.deleteFile(args.owner, args.name, args.path, args.message, args.sha, args.ref)
        return gh.commitFiles(
          args.owner,
          args.name,
          branch,
          args.files || [],
          args.deletes || [],
          args.renames || [],
          args.message,
        )
      }
      throw new Error(`未知 action：${args.action}`)
    },
  }, ['read', 'write', 'delete', 'commit'])

  scoped({
    name: 'gh_issues',
    description:
      'Issues, thirteen actions in one tool. action=list reads them (pull requests are flagged, not filtered out) with state, assignee and label filters; action=detail is one issue with its timeline — the discussion, label and assignee events and cross-references in the order they happened, each comment carrying its body; action=board is the read-only overview of open and recently closed work; action=create and action=comment are append-only writes that accept idempotencyKey, so a retry returns the first result with deduped: true instead of opening a second issue or posting twice (the ledger is local, so dedupe across machines is not promised). action=update changes title, body, state, labels, assignees or milestone — only the fields you pass — and always needs confirm: true; closing is destructive and also goes through the host approval card, so a refusal arrives as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE and changes nothing. Pass milestone: null to clear it. The label and milestone taxonomy is here too, because that is what an issue is filed on: action=label-create, action=label-update (rename, recolour or re-describe one label in one call) and action=label-delete write the repository\'s labels; action=milestones reads them with their progress (open_issues / closed_issues and a percentage, one milestone when milestone is given), and action=milestone-create, action=milestone-update and action=milestone-delete write them. Every one of those six writes needs confirm: true; label-delete and milestone-delete also go through the host approval card, because a deleted label stops being attached to every issue that carried it and a deleted milestone is detached from every issue without GitHub keeping the membership anywhere — label-delete therefore reads and returns the affected issue numbers before deleting, which is the only list an undo can start from, and a milestone number is never reused. owner and name may be omitted together, in which case the repository bound as the current workspace is used; passing only one of them is an error.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'board', 'detail', 'create', 'comment', 'update', 'label-create', 'label-update', 'label-delete', 'milestones', 'milestone-create', 'milestone-update', 'milestone-delete'] },
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1, description: 'Issue or pull request number, for detail, comment and update' },
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Filter for action=list; new state for action=update (open or closed)' },
        assignee: { type: 'string', description: 'Filter by assignee login, for action=list' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Filter for action=list, new labels for action=update' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many issues, for action=list' },
        title: { type: 'string', description: 'For action=create and action=update' },
        body: { type: 'string', description: 'Issue body, comment body, or the new body for action=update' },
        assignees: { type: 'array', items: { type: 'string' }, description: 'For action=update' },
        milestone: { type: ['integer', 'null'], description: 'Milestone number, or null to clear it; for action=update' },
        idempotencyKey: { type: 'string', description: 'Optional caller-chosen key for create and comment; a repeat with the same key does not create a second one' },
        label: { type: 'string', description: 'Label name, for label-create / label-update / label-delete (the current name)' },
        color: { type: 'string', description: 'Label colour as #rrggbb or rrggbb, for label-create and label-update' },
        description: { type: 'string', description: 'Label or milestone description, for the label-* and milestone-* actions' },
        rename: { type: 'string', description: 'New label name, for label-update' },
        dueOn: { type: 'string', description: 'Milestone due date as YYYY-MM-DD or an ISO timestamp, for milestone-create and milestone-update' },
        confirm: { type: 'boolean', description: 'Must be true for action=update and for every label-* / milestone-* write' },
        ...DRY_RUN_ALIAS,
        ...PREVIEW_PARAMETERS,
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.action === 'list') {
        return gh.listIssues(args.owner, args.name, args.state, { limit: args.limit, assignee: args.assignee, labels: args.labels })
      }
      if (args.action === 'board') return gh.board(args.owner, args.name)
      // F-06: the read that was missing. `gh_pulls#detail` already existed, so
      // this is the issue-side counterpart and nothing else reuses the name.
      if (args.action === 'detail') {
        needArgs(args, ['number'], 'detail')
        return issueDetail(gh, args.owner, args.name, args.number)
      }
      if (args.action === 'create') {
        needArgs(args, ['title'], 'create')
        return once('issue.create', args, () => gh.createIssue(args.owner, args.name, args.title, args.body))
      }
      if (args.action === 'comment') {
        needArgs(args, ['number', 'body'], 'comment')
        return once('issue.comment', args, () => gh.commentIssue(args.owner, args.name, args.number, args.body))
      }
      if (args.action === 'update') {
        needArgs(args, ['number'], 'update')
        // 0003 §1.3: every update needs confirm, not only a close. Changing
        // labels, assignees or the milestone moves somebody else's queue, and
        // "no control at all" was the one thing this table tightens.
        if (args.confirm !== true) throw needConfirm('修改 issue')
        if (args.state === 'all') throw new Error('action=update 的 state 只能是 open 或 closed（all 只是 list 的过滤值）')
        await requireWrite('issueWrite')
        // Built from the allowed keys instead of by deleting: `labels` and
        // `state` mean something else for action=list and must not leak into the
        // PATCH body.
        const patch = {}
        for (const key of ['title', 'body', 'state', 'labels', 'assignees', 'milestone']) {
          if (args[key] !== undefined) patch[key] = args[key]
        }
        return audited('issue.update', `${args.owner}/${args.name}#${args.number}`, () =>
          gh.updateIssue(args.owner, args.name, args.number, patch),
        )
      }
      // F-11: the taxonomy an issue is filed on. Labels are repository-scoped, so
      // these six writes address no `number`; the read is `milestones`.
      if (String(args.action).startsWith('label-')) {
        if (args.confirm !== true) throw needConfirm('修改标签')
        await requireWrite('issueWrite')
        if (args.action === 'label-create') return createLabel(gh, args.owner, args.name, args)
        if (args.action === 'label-update') return updateLabel(gh, args.owner, args.name, args)
        return deleteLabel(gh, args.owner, args.name, args.label)
      }
      if (args.action === 'milestones') return listMilestones(gh, args.owner, args.name, args.state, args.milestone)
      if (String(args.action).startsWith('milestone-')) {
        if (args.confirm !== true) throw needConfirm('修改里程碑')
        await requireWrite('issueWrite')
        if (args.action === 'milestone-create') return createMilestone(gh, args.owner, args.name, args)
        if (args.action === 'milestone-update') return updateMilestone(gh, args.owner, args.name, args)
        return deleteMilestone(gh, args.owner, args.name, args.milestone)
      }
      throw new Error(`未知 action：${args.action}`)
    },
  }, ['list', 'board', 'detail', 'create', 'comment', 'update', 'label-create', 'label-update', 'label-delete', 'milestones', 'milestone-create', 'milestone-update', 'milestone-delete'])

  // The pull request tool moved to lib/tools-pulls.mjs: eight actions with a
  // paragraph each did not fit here, and F-08's merge gate adds to its `merge`.
  registerPullTools({ ...shared, scoped })

  scoped({
    name: 'gh_actions',
    description:
      'GitHub Actions, five actions in one tool. action=runs lists recent workflow runs; action=workflows lists the workflows so one can be dispatched by file name; action=log returns the tail of one run log (the archive is unzipped here and works with every connection kind, which is what explains a failed run). action=rerun and action=dispatch write: both need confirm: true and go through the host approval card, so a refusal arrives as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE with nothing sent. dispatch accepts idempotencyKey, so a retry does not queue the workflow twice. owner and name may be omitted together, in which case the repository bound as the current workspace is used; passing only one of them is an error.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['runs', 'workflows', 'log', 'rerun', 'dispatch'] },
        owner: { type: 'string' },
        name: { type: 'string' },
        runId: { type: 'integer', minimum: 1, description: 'Workflow run id, for action=log and action=rerun' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many runs, for action=runs' },
        tailLines: { type: 'integer', minimum: 10, maximum: 2000, description: 'How many trailing log lines, default 120' },
        workflow: { type: 'string', description: 'Workflow file name (publish.yml) or id, for action=dispatch' },
        ref: { type: 'string', description: 'Branch or tag, for action=dispatch; default main' },
        inputs: { type: 'object', description: 'Inputs the workflow declares, for action=dispatch' },
        idempotencyKey: { type: 'string', description: 'Optional caller-chosen key for action=dispatch' },
        confirm: { type: 'boolean', description: 'Must be true for action=rerun and action=dispatch' },
        ...DRY_RUN_ALIAS,
        ...PREVIEW_PARAMETERS,
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (args, value) => (args.action === 'log' ? [{ type: 'text', text: String(value.tail || value.name || '') }] : textOf(value)),
    },
    async execute(args) {
      if (args.action === 'runs') return gh.listRuns(args.owner, args.name, { limit: args.limit })
      if (args.action === 'workflows') return gh.listWorkflows(args.owner, args.name)
      if (args.action === 'log') {
        needArgs(args, ['runId'], 'log')
        return gh.runLog(args.owner, args.name, args.runId, args.tailLines || 120)
      }
      if (args.action === 'rerun') {
        needArgs(args, ['runId'], 'rerun')
        if (args.confirm !== true) throw needConfirm('重跑 CI ')
        return gh.rerunWorkflow(args.owner, args.name, args.runId)
      }
      if (args.action === 'dispatch') {
        needArgs(args, ['workflow'], 'dispatch')
        if (args.confirm !== true) throw needConfirm('触发 workflow ')
        await requireWrite('workflowsWrite')
        return once('workflow.dispatch', args, () =>
          audited('workflow.dispatch', `${args.owner}/${args.name}:${args.workflow}`, () =>
            gh.dispatchNamedWorkflow(args.owner, args.name, args.workflow, args.ref, args.inputs),
          ),
        )
      }
      throw new Error(`未知 action：${args.action}`)
    },
  }, ['runs', 'workflows', 'log', 'rerun', 'dispatch'])

  register({
    name: 'gh_notifications',
    description:
      'GitHub notifications — mentions, review requests, CI failures, assigned issues. action=list reads them (all=true includes read threads, participating=true only threads you are in); action=mark_read marks one thread read by its threadId, or every thread when all=true. Both need a user connection: an installation token cannot read notifications, so use device or PAT. Only one thread can be marked per call, because the API reports no per-item result and a partial batch would be invisible.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'mark_read'] },
        all: { type: 'boolean', description: 'For list: include read threads. For mark_read: mark every thread read.' },
        participating: { type: 'boolean', description: 'Only threads you participate in, for action=list' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many threads, for action=list' },
        threadId: { type: 'string', description: 'One notification thread, for action=mark_read' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.action === 'list') return gh.listNotifications(args)
      if (args.action === 'mark_read') {
        if (args.all !== true && !args.threadId) throw new Error('action=mark_read 需要 threadId，或 all: true')
        const options = args.all === true ? { all: true } : { ids: [args.threadId] }
        return audited('notifications.read', args.all === true ? 'all' : String(args.threadId), () => gh.markNotificationsRead(options))
      }
      throw new Error(`未知 action：${args.action}`)
    },
  })

  register({
    name: 'gh_code_search',
    description:
      'Search code in one repository with GitHub code search syntax. repo is required and must be "owner/name": a search that silently widened to all of GitHub would answer a different question than the one asked. Needs a user connection (device flow, callback authorization or PAT) — an installation token cannot use the code search API — and is rate limited to about ten requests per minute. The result limit is capped at 50, which is what the API returns.',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search terms, GitHub code search syntax' },
        repo: { type: 'string', description: 'Repository to search, as owner/name' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many results, default 20' },
      },
      required: ['q', 'repo'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      const [owner, name] = String(args.repo || '').split('/')
      if (!owner || !name) throw new Error('repo 必须写成 owner/name')
      return gh.searchCode(args.q, { owner, name, limit: args.limit })
    },
  })

  scoped({
    name: 'gh_releases',
    description:
      'Releases, three actions in one tool. action=list returns the releases with their assets and download URLs. action=create makes the release for a tag (with or without the leading v) on the publish branch. action=asset uploads one local file to an existing v<version> release under assetName, defaulting to the file name. create and asset are destructive — this plugin has no tool that deletes a release or an asset — so both need confirm: true and go through the host approval card; a refusal arrives as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE and uploads nothing. owner and name may be omitted together, in which case the repository bound as the current workspace is used; passing only one of them is an error.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'asset'] },
        owner: { type: 'string' },
        name: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many releases, for action=list' },
        tag: { type: 'string', description: 'Tag for action=create, with or without the leading v' },
        notes: { type: 'string', description: 'Release notes body, for action=create' },
        version: { type: 'string', description: 'Release version to attach to, for action=asset (the release must already exist)' },
        file: { type: 'string', description: 'Local file path to upload, for action=asset' },
        assetName: { type: 'string', description: 'Asset name on the release, for action=asset; default the file name' },
        confirm: { type: 'boolean', description: 'Must be true for action=create and action=asset' },
        ...DRY_RUN_ALIAS,
        ...PREVIEW_PARAMETERS,
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args, exec) {
      if (args.action === 'list') return gh.listReleases(args.owner, args.name, { limit: args.limit })
      if (args.action === 'create') {
        needArgs(args, ['tag'], 'create')
        if (args.confirm !== true) throw needConfirm('创建 Release ')
        const version = String(args.tag).replace(/^v/, '')
        const branch = await resolvePublishBranch(gh, args.owner, args.name, cfg)
        return createRelease(gh, args.owner, args.name, version, branch, args.notes)
      }
      if (args.action === 'asset') {
        needArgs(args, ['version', 'file'], 'asset')
        if (args.confirm !== true) throw needConfirm('上传 Release 资产')
        // attachReleaseAsset() takes bytes, so the path is read here — the one
        // place in this tool surface that reads an arbitrary local file.
        const source = resolveDir(args.file, exec)
        const buffer = await fs.readFile(source)
        const assetName = args.assetName || path.basename(source)
        const asset = await attachReleaseAsset(gh, args.owner, args.name, String(args.version).replace(/^v/, ''), assetName, buffer)
        return { ...asset, source, bytes: buffer.length }
      }
      throw new Error(`未知 action：${args.action}`)
    },
  }, ['list', 'create', 'asset'])

  scoped({
    name: 'gh_commits',
    description:
      'Commit history, two reads in one tool. action=list returns commits with author, date and message subject, optionally for one ref and one path (the path filter is applied by GitHub, so the answer is that file\'s real history). action=diff returns one commit with its per-file patches, which is how a change is reviewed without opening a pull request. owner and name may be omitted together, in which case the repository bound as the current workspace is used; passing only one of them is an error.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'diff'] },
        owner: { type: 'string' },
        name: { type: 'string' },
        ref: { type: 'string', description: 'Branch, tag or sha, for action=list; default the repository default branch' },
        path: { type: 'string', description: 'Only commits touching this path, for action=list' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many commits, for action=list' },
        sha: { type: 'string', description: 'Commit sha, for action=diff' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.action === 'list') {
        return gh.listCommits(args.owner, args.name, { ref: args.ref, path: args.path, limit: args.limit })
      }
      if (args.action === 'diff') {
        needArgs(args, ['sha'], 'diff')
        return gh.commitDiff(args.owner, args.name, args.sha)
      }
      throw new Error(`未知 action：${args.action}`)
    },
  }, ['list', 'diff'])

  register({
    name: 'gh_batch',
    description:
      'Run one op over up to 50 issues, pull requests or workflow runs, sequentially with a short delay. Every item goes through the same read-only guard, capability check and audit trail, and a failing item never aborts the rest — the per-item result is returned. op=close and op=rerun are destructive and go through the host approval card; op=label, op=comment and op=reopen only need confirm: true, because each of them is the undo or an append of something reversible. A refusal arrives as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE with no item attempted.',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['label', 'close', 'reopen', 'comment', 'rerun'] },
        targets: {
          type: 'array',
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              owner: { type: 'string' },
              name: { type: 'string' },
              number: { type: 'integer', description: 'Issue or pull request number' },
              runId: { type: 'integer', description: 'Workflow run id, for op=rerun' },
            },
            required: ['owner', 'name'],
          },
        },
        params: {
          type: 'object',
          properties: {
            labels: { type: 'array', items: { type: 'string' } },
            body: { type: 'string' },
          },
        },
        delayMs: { type: 'integer', minimum: 0, maximum: 2000, description: 'Pause between items, default 300' },
        confirm: { type: 'boolean', description: 'Must be true to run the batch' },
        ...DRY_RUN_ALIAS,
        ...PREVIEW_PARAMETERS,
      },
      required: ['op', 'targets', 'confirm'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.confirm !== true) throw needConfirm('批量操作')
      return gh.runBatch(args)
    },
  })
}
