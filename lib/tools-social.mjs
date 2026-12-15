/**
 * The social half of the tool surface (F-12, docs/decisions/0002 §8): the
 * repository forum (`gh_discussions`) and account-level snippets (`gh_gists`).
 *
 * The two live together because they are one feature batch, and apart from
 * lib/tools-repo.mjs because that file has 69 lines left and these are two
 * definitions with a paragraph each. They register through the same `register`
 * handed in by lib/tools.mjs, so the approval wrapper, the raw map and the output
 * budget cannot differ from the other eighteen.
 *
 * **The split of responsibility is the point.** `gh_discussions` is repository
 * scoped and goes through `createScoped`, so `owner`/`name` may be omitted and the
 * bound workspace answers instead. `gh_gists` is *not* scoped: a gist belongs to
 * the account, so the repository default would put an unused pair into every call
 * and a `resolved` block into every answer (`0002` §8.2).
 */
import { textOf } from './http.mjs'
import { addDiscussionComment, closeDiscussion, createDiscussion, deleteDiscussion, discussionDetail, listDiscussions, markAnswer } from './discussions.mjs'
import { createGist, deleteGist, gistDetail, listGists, updateGist } from './gists.mjs'
import { DRY_RUN_ALIAS, PREVIEW_PARAMETERS, createScoped, needArgs, needConfirm } from './tool-kit.mjs'

export function registerSocialTools(shared) {
  const { register, gh, once, requireWrite, workspace } = shared
  const scoped = createScoped(register, workspace)

  // Bound rather than passed as a literal so `name:` keeps the 4-space column
  // `scripts/check.mjs:41` counts registrations at.
  const discussions = {
    name: 'gh_discussions',
    description:
      'Discussions, seven actions in one tool — the repository forum, which GitHub exposes only through GraphQL (no REST endpoint exists), so every call still leaves through the same single gate as the rest. action=list reads a page of discussions: cursor-paginated, so pass the pageInfo.cursor from the previous answer, with optional categoryId and answered filters; action=detail is one discussion with its body, category, chosen answer and one page of comments; action=comment appends a comment or a reply (replyToId) and accepts idempotencyKey, so a retry returns the first result with deduped: true instead of posting twice. action=answer marks a comment as the chosen answer — commentId is the DC_… node id or the number the page shows — and returns previousAnswerId, which is where an undo starts; it needs confirm: true. action=close closes the discussion with a reason (RESOLVED / OUTDATED / DUPLICATE) and goes through the host approval card, so a refusal arrives as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE and changes nothing; reopen is not exposed, so closing can only be undone on GitHub. action=create opens a new discussion: title is required, body is optional, and the category is required — give its name (the tool looks the repository\'s categories up, swaps in the id and lists the usable names when a name matches nothing) or a DC_… id; categoryId is the same thing under its GraphQL name, pass one and not both. create needs no confirm because it only appends, and it accepts idempotencyKey so a retry does not open a second thread. action=delete removes the discussion together with all of its replies and goes through the host approval card, so it needs confirm: true and a refusal changes nothing; GitHub has no restore endpoint, so what it deletes is gone (closing, by contrast, can still be reopened on the web page). owner and name may be omitted together, in which case the repository bound as the current workspace is used. Reads write no audit row and are allowed in read-only mode.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'detail', 'comment', 'answer', 'close', 'create', 'delete'] },
        owner: { type: 'string' },
        name: { type: 'string' },
        number: { type: 'integer', minimum: 1, description: 'Discussion number, for detail, comment, answer, close and delete' },
        cursor: { type: 'string', description: 'For action=list: pageInfo.cursor from the previous answer (GraphQL pages by cursor, not by page number)' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many discussions or comments per page, default 20 (list) / 50 (detail)' },
        category: { type: 'string', description: 'For action=create: the category the thread belongs to, as its name (matched case-insensitively) or a DC_… node id. Required for create, and never defaulted' },
        categoryId: { type: 'string', description: 'For action=list: only discussions in this category. For action=create: an alias for category — pass one of the two, not both' },
        answered: { type: 'boolean', description: 'For action=list: true = answered only, false = unanswered only, omitted = both' },
        title: { type: 'string', description: 'Discussion title, for action=create (required)' },
        body: { type: 'string', description: 'Comment body, for action=comment (required there); discussion body, for action=create (optional)' },
        replyToId: { type: 'string', description: 'For action=comment: DC_… node id of the comment being replied to' },
        commentId: { type: 'string', description: 'For action=answer: DC_… node id or the numeric id the page shows' },
        reason: { type: 'string', enum: ['RESOLVED', 'OUTDATED', 'DUPLICATE'], description: 'For action=close, default RESOLVED' },
        idempotencyKey: { type: 'string', description: 'Optional caller-chosen key for comment and create; a repeat with the same key does not post twice' },
        confirm: { type: 'boolean', description: 'Must be true for action=answer, action=close and action=delete' },
        ...DRY_RUN_ALIAS,
        ...PREVIEW_PARAMETERS,
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.action === 'list') {
        return listDiscussions(gh, args.owner, args.name, {
          limit: args.limit,
          cursor: args.cursor,
          categoryId: args.categoryId,
          answered: args.answered,
        })
      }
      if (args.action === 'create') {
        needArgs(args, ['title'], 'create')
        return once('discussion.create', args, () =>
          createDiscussion(gh, args.owner, args.name, { title: args.title, body: args.body, category: args.category, categoryId: args.categoryId }),
        )
      }
      needArgs(args, ['number'], args.action)
      if (args.action === 'detail') return discussionDetail(gh, args.owner, args.name, args.number, { limit: args.limit })
      if (args.action === 'comment') {
        needArgs(args, ['body'], 'comment')
        return once('discussion.comment', args, () =>
          addDiscussionComment(gh, args.owner, args.name, args.number, args.body, { replyToId: args.replyToId }),
        )
      }
      if (args.action === 'answer') {
        needArgs(args, ['commentId'], 'answer')
        if (args.confirm !== true) throw needConfirm('把评论标为答案')
        await requireWrite('repoWrite')
        return markAnswer(gh, args.owner, args.name, args.number, args.commentId)
      }
      if (args.action === 'close') {
        if (args.confirm !== true) throw needConfirm('关闭讨论')
        await requireWrite('repoWrite')
        return closeDiscussion(gh, args.owner, args.name, args.number, args.reason)
      }
      if (args.action === 'delete') {
        if (args.confirm !== true) throw needConfirm('删除讨论（连同全部回复）')
        await requireWrite('repoWrite')
        return deleteDiscussion(gh, args.owner, args.name, args.number)
      }
      throw new Error(`未知 action：${args.action}`)
    },
  }
  scoped(discussions, ['list', 'detail', 'comment', 'answer', 'close', 'create', 'delete'])

  register({
    name: 'gh_gists',
    description:
      'Gists, five actions in one tool: the account-level snippets, which are not part of any repository. action=list reads the authenticated user\'s gists; action=detail is one gist with its file contents; action=create makes one from files ({ name: { content } }, or a bare string as shorthand) and accepts idempotencyKey, so a retry returns the first result with deduped: true; action=update changes the description or the files — a null file deletes it — and returns the previous state so the change can be reversed; action=delete removes the gist and goes through the host approval card, so a refusal arrives as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE and nothing restores a deleted gist. Every write needs confirm: true. Needs a user connection: gists belong to the account, and an App installation token cannot read or write them (the call refuses with PAT_REQUIRED before sending anything). public: false only unlists the gist — anyone holding the link can still read it, so never paste a secret there.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'detail', 'create', 'update', 'delete'] },
        gistId: { type: 'string', description: 'Gist id from the list, for detail, update and delete' },
        description: { type: 'string', description: 'Gist description, for create and update' },
        files: {
          type: 'object',
          description: 'For create and update: { filename: { content } }, where a bare string means { content } and null deletes that file on update',
        },
        public: { type: 'boolean', description: 'For create: default false. A secret gist is unlisted, not private — anyone with the link can read it' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many gists, for action=list, default 30' },
        idempotencyKey: { type: 'string', description: 'Optional caller-chosen key for create; a repeat with the same key does not create a second gist' },
        confirm: { type: 'boolean', description: 'Must be true for create, update and delete' },
        ...DRY_RUN_ALIAS,
        ...PREVIEW_PARAMETERS,
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.action === 'list') return listGists(gh, { limit: args.limit })
      if (args.action === 'detail') {
        needArgs(args, ['gistId'], 'detail')
        return gistDetail(gh, args.gistId)
      }
      if (args.action === 'create') {
        needArgs(args, ['files'], 'create')
        if (args.confirm !== true) throw needConfirm('创建 Gist')
        await requireWrite('userLevel')
        return once('gist.create', args, () =>
          createGist(gh, { description: args.description, files: args.files, public: args.public }),
        )
      }
      if (args.action === 'update') {
        needArgs(args, ['gistId'], 'update')
        if (args.confirm !== true) throw needConfirm('修改 Gist')
        await requireWrite('userLevel')
        return updateGist(gh, args.gistId, { description: args.description, files: args.files })
      }
      if (args.action === 'delete') {
        needArgs(args, ['gistId'], 'delete')
        if (args.confirm !== true) throw needConfirm('删除 Gist')
        await requireWrite('userLevel')
        return deleteGist(gh, args.gistId)
      }
      throw new Error(`未知 action：${args.action}`)
    },
  })
}
