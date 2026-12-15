/**
 * The pull request tool (docs/decisions/0002 §1): list, detail, create, comment,
 * review, thread-reply, thread-resolve and merge — the tool surface over
 * lib/gh-conversation.mjs and lib/threads.mjs.
 *
 * Why its own module: eight actions with a paragraph each do not fit in
 * lib/tools-repo.mjs's margin, and F-08's merge gate adds a parameter to `merge`
 * next. Moving the definition instead of raising that ceiling is the same call
 * that produced lib/tools-git.mjs for `gh_repos`.
 *
 * It registers through the same `register` and the same `scoped` wrapper as the
 * rest of the repo half (both handed in by lib/tools-repo.mjs), so the approval
 * wrapper, the raw-execute map and the F-02a workspace default cannot differ
 * between the files. The rules live in lib/gh.mjs and lib/threads.mjs; this file
 * only decides which one an `action` reaches.
 */
import { audited } from './gh.mjs'
import { textOf } from './http.mjs'
import { revertPull } from './refs.mjs'
import { DRY_RUN_ALIAS, PREVIEW_PARAMETERS, needArgs, needConfirm } from './tool-kit.mjs'
import { replyThread, resolveThread, reviewThreads, setPullDraft } from './threads.mjs'

export function registerPullTools(shared) {
  const { register, scoped, gh, once, requireWrite } = shared

  scoped({
    name: 'gh_pulls',
    description:
      'Pull requests, twelve actions in one tool. action=list and action=detail read them (detail adds the per-file patches, review state, mergeability AND the review threads with their comments and PRRT ids, so one read gives everything needed before replying, resolving or merging); action=create opens one from an existing head branch; action=comment posts a conversation comment, or an inline review comment when path and line are given; action=review submits APPROVE, REQUEST_CHANGES or COMMENT — APPROVE and REQUEST_CHANGES need confirm: true because they move somebody\'s merge, while COMMENT is just a comment. action=thread-reply answers inside one existing review thread by inReplyTo (the REST comment id detail shows); action=thread-resolve flips a thread\'s resolved flag, by threadId or by the commentId it contains, and resolve: false is the undo GitHub itself provides (unresolveReviewThread), so the discussion is never lost. action=merge is irreversible on the remote: it needs confirm: true and goes through the host approval card, so a refusal arrives as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE and sends nothing. thread-resolve needs confirm: true (it is a write, though a reversible one); thread-reply is an append the author can delete, so like action=comment it needs no confirm. create, comment and thread-reply accept idempotencyKey so a retry does not open, post or reply twice. action=gate is the merge gate: one answer that folds mergeability, the draft flag and the checks (success / failure / pending, one sentence plus the names of the checks that failed or are still running) into canMerge, blockers and one advice line, so nobody has to read three raw payloads to decide. action=update-branch merges base into head to clear an out-of-date branch — it is a merge write, so it needs confirm: true and goes through the host approval card, and expectedHeadSha makes GitHub refuse a head that moved instead of updating it under you; it cannot be undone from here, because nothing in this bundle points a ref back at an old sha. action=draft switches draft and ready for review (draft: true / false): REST has no field for it, so this is a GraphQL mutation, and it is the undo of itself, so it only needs confirm. action=revert creates a revert-<n> branch holding the reverse commit of a merged pull request and leaves opening the pull request to you (action=create); it needs confirm: true and goes through the approval card, it is refused with REF_CONFLICT once base has moved past the merge — a whole-tree restore would drop the commits after it, so use gh_commits#diff + gh_files#commit there — and the commit it writes cannot be undone: reverting it again is a revert of a revert, not a restore. owner and name may be omitted together, in which case the repository bound as the current workspace is used; passing only one of them is an error.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'detail', 'create', 'comment', 'review', 'thread-reply', 'thread-resolve', 'merge', 'gate', 'update-branch', 'draft', 'revert'] },
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1, description: 'Pull request number, for detail, comment, review, thread-reply, thread-resolve and merge' },
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Filter for action=list' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many pull requests, for action=list' },
        head: { type: 'string', description: 'Source branch, for action=create' },
        base: { type: 'string', description: 'Target branch, for action=create' },
        title: { type: 'string', description: 'For action=create' },
        body: { type: 'string', description: 'Pull request body, comment body, or the reason for action=review' },
        path: { type: 'string', description: 'File path for an inline comment, for action=comment' },
        line: { type: 'integer', minimum: 1, description: 'Line number in the new file, for an inline comment' },
        event: { type: 'string', enum: ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'], description: 'For action=review' },
        threadId: { type: 'string', description: 'PRRT_ thread id from action=detail, for action=thread-resolve' },
        inReplyTo: { type: 'integer', minimum: 1, description: 'Review comment id to reply inside of, for action=thread-reply' },
        commentId: { type: 'integer', minimum: 1, description: 'Review comment id inside the thread, for action=thread-resolve instead of threadId' },
        resolve: { type: 'boolean', description: 'For action=thread-resolve: false unresolves the thread; default true' },
        method: { type: 'string', enum: ['merge', 'squash', 'rebase'], description: 'For action=merge, default squash' },
        idempotencyKey: { type: 'string', description: 'Optional caller-chosen key for create and comment' },
        draft: { type: 'boolean', description: 'For action=draft: true converts to draft, false marks ready for review' },
        expectedHeadSha: { type: 'string', description: 'For action=update-branch: the head sha you read; a head that moved is refused instead of updated in place' },
        message: { type: 'string', description: 'Commit message for action=revert; default Revert "#<number>"' },
        confirm: { type: 'boolean', description: 'Must be true for merge, revert, update-branch, draft and thread-resolve, and for review unless event is COMMENT' },
        ...DRY_RUN_ALIAS,
        ...PREVIEW_PARAMETERS,
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.action === 'list') return gh.listPulls(args.owner, args.name, args.state, { limit: args.limit })
      if (args.action === 'detail') {
        needArgs(args, ['number'], 'detail')
        // F-06: the threads come with the detail instead of through a second read
        // action — everything a reviewer needs to decide "resolve this one" is in
        // one answer, and there is still exactly one `detail`.
        const [pull, threads] = await Promise.all([
          gh.pullDetail(args.owner, args.name, args.number),
          reviewThreads(gh, args.owner, args.name, args.number),
        ])
        return { ...pull, reviewThreads: threads, threadsReturned: threads.length }
      }
      if (args.action === 'create') {
        needArgs(args, ['head', 'base', 'title'], 'create')
        return once('pull.create', args, () => gh.createPull(args.owner, args.name, args.head, args.base, args.title, args.body))
      }
      if (args.action === 'comment') {
        needArgs(args, ['number', 'body'], 'comment')
        await requireWrite('pullWrite')
        return once('pull.comment', args, () =>
          audited('pull.comment', `${args.owner}/${args.name}#${args.number}`, () =>
            gh.addPullComment(args.owner, args.name, args.number, args.body, args.path ? { path: args.path, number: args.line } : null),
          ),
        )
      }
      if (args.action === 'review') {
        needArgs(args, ['number', 'event'], 'review')
        // 0003 §1.4: the two events that move a merge need confirm; a plain
        // comment does not, and asking for it would train blind approval.
        if (args.event !== 'COMMENT' && args.confirm !== true) throw needConfirm(`提交 ${args.event} review `)
        await requireWrite('pullWrite')
        return audited('pull.review', `${args.owner}/${args.name}#${args.number} ${args.event}`, () =>
          gh.submitReview(args.owner, args.name, args.number, args.event, args.body),
        )
      }
      if (args.action === 'thread-reply') {
        needArgs(args, ['number', 'inReplyTo', 'body'], 'thread-reply')
        // Same class as action=comment and judged the same way: an append the
        // author can delete, so no confirm and no row in 0003's table.
        await requireWrite('pullWrite')
        return once('pull.threadReply', args, () =>
          replyThread(gh, args.owner, args.name, args.number, args.inReplyTo, args.body),
        )
      }
      // 0003 §1.9 (F-06): resolve is C, not A — GitHub ships the undo
      // (`unresolveReviewThread`), and a resolved thread keeps every comment.
      if (args.action === 'thread-resolve') {
        if (args.confirm !== true) throw needConfirm('标记 review 线程')
        await requireWrite('pullWrite')
        return resolveThread(gh, args.owner, args.name, args.number, {
          threadId: args.threadId,
          commentId: args.commentId,
          resolve: args.resolve !== false,
        })
      }
      if (args.action === 'gate') {
        needArgs(args, ['number'], 'gate')
        return gh.mergeGate(args.owner, args.name, args.number)
      }
      // 0003 §1.11: update-branch is a merge write with no in-tool undo (nothing
      // in this bundle moves a ref back to an old sha) and revert writes a commit a
      // second revert cannot restore — both A. draft/ready is its own undo, so C.
      if (args.action === 'update-branch' || args.action === 'revert') {
        needArgs(args, ['number'], args.action)
        if (args.confirm !== true) throw needConfirm(args.action === 'revert' ? '生成回退提交' : '把 base 合进 head 分支 ')
        await requireWrite('pullWrite')
        return args.action === 'revert'
          ? revertPull(gh, args.owner, args.name, args.number, args.message)
          : gh.updateBranch(args.owner, args.name, args.number, args.expectedHeadSha)
      }
      if (args.action === 'draft') {
        needArgs(args, ['number'], 'draft')
        if (args.draft === undefined) throw new Error('action=draft 需要 draft: true（转草稿）或 false（就绪）')
        if (args.confirm !== true) throw needConfirm('切换草稿状态')
        await requireWrite('pullWrite')
        return setPullDraft(gh, args.owner, args.name, args.number, args.draft === true)
      }
      if (args.action === 'merge') {
        needArgs(args, ['number'], 'merge')
        if (args.confirm !== true) throw needConfirm('合并 PR ')
        return gh.mergePull(args.owner, args.name, args.number, args.method)
      }
      throw new Error(`未知 action：${args.action}`)
    },
  }, ['list', 'detail', 'create', 'comment', 'review', 'thread-reply', 'thread-resolve', 'merge', 'gate', 'update-branch', 'draft', 'revert'])
}
