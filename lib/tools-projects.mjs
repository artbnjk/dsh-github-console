/**
 * `gh_projects` — the twenty-first tool (docs/decisions/0002 §8.10): the Projects
 * v2 boards attached to a repository.
 *
 * It lives in its own module because lib/tools-social.mjs has no room for a fourth
 * definition and its two paragraphs, and because §8.4 already answered this
 * question once: split the file, do not raise the ceiling. It registers through the
 * same `register` handed in by lib/tools.mjs, so the approval wrapper, the raw map
 * and the output budget cannot differ from the other twenty.
 *
 * `createScoped` wraps all four actions: `owner`/`name` may be omitted together and
 * the bound workspace answers instead. `list` is repository-scoped but still
 * declares its action, because the default would otherwise be asked for a call
 * that names no repository. Every label the module writes is
 * `graphql <operation>` — the method comes from `call()` (0002 §8.3).
 */
import { textOf } from './http.mjs'
import { addProjectItem, listProjectItems, removeProjectItem, setProjectField } from './projects.mjs'
import { DRY_RUN_ALIAS, PREVIEW_PARAMETERS, createScoped, needArgs, needConfirm } from './tool-kit.mjs'

export function registerProjectTools(shared) {
  const { register, gh, once, requireWrite, workspace } = shared
  const scoped = createScoped(register, workspace)

  // Bound rather than passed as a literal so `name:` keeps the 4-space column
  // `scripts/check.mjs:41` counts registrations at.
  const projects = {
    name: 'gh_projects',
    description:
      'Repository-level GitHub Projects v2, four actions in one tool — the boards attached to one repository. User-level and organization-level projects are deliberately not exposed: they need another id space (U_… / O_…), so this tool keeps the one shape the rest of the surface uses, owner + name. action=list reads one page of a project\'s items — pass project (the number in the board URL, not a PVT_… id) and it returns the board plus its items with their content (issue / pull request / draft issue) and field values, cursor-paginated: send pageInfo.cursor back for the next page, it never pages through by itself. action=add puts an existing issue or pull request on the board: give content { type: \'issue\' | \'pull_request\', number } — the node id is resolved here, because a free contentId would let a caller build GraphQL\'s id space by hand — and it accepts idempotencyKey. action=set-field sets one field value on one item: itemId is the items[].id from list, field is a field name or a PVTF_… / PVTSSF_… id (a name that matches several fields is refused, never first-one-wins), and value is exactly one of { text } | { number } | { date } | { singleSelectOptionId } | { iterationId } (a bare string or number is boxed as text / number). It reads the current value first through the same query list uses and returns it as previous, already in the shape value takes, so sending previous back undoes the change; previous is only readable on those five field types: previousReadable: false means the field was empty, and a field holding a value this tool cannot express is refused before anything is written. action=remove deletes the item from the project and returns its field values as previous, because status / iteration / custom values disappear with the item and cannot be read back afterwards (the issue or pull request itself stays). Needs the App to be granted Projects permission (organization_projects / repository_projects) or a user token carrying the project scope; without it GitHub answers a GraphQL error (INVALID), not NO_CAPABILITY, because this bundle maps the write to the existing repoWrite capability instead of inventing a projectWrite key. set-field and remove need confirm: true. owner and name may be omitted together, in which case the repository bound as the current workspace is used. Reads write no audit row and are allowed in read-only mode.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'set-field', 'remove'] },
        owner: { type: 'string' },
        name: { type: 'string' },
        project: {
          type: 'integer',
          minimum: 1,
          description: 'Project number — the number the board URL shows, not a PVT_… node id. Required by all four actions',
        },
        itemId: { type: 'string', description: 'For set-field and remove: PVTI_… id, exactly as action=list returned items[].id (the same issue in two projects is two item ids)' },
        content: {
          type: 'object',
          description: 'For add: the issue or pull request to put on the board, as { type: \'issue\' | \'pull_request\', number } (type defaults to issue). No free node id is accepted',
          properties: {
            type: { type: 'string', enum: ['issue', 'pull_request'] },
            number: { type: 'integer', minimum: 1 },
          },
          additionalProperties: false,
        },
        field: { type: 'string', description: 'For set-field: field name (e.g. Status) or field id (PVTF_… / PVTSSF_…); a name matching several fields is refused' },
        value: {
          description:
            'For set-field: exactly one of { text }, { number }, { date }, { singleSelectOptionId }, { iterationId }; a bare string or number is boxed as text / number. Omitted is an error — this tool cannot clear a field',
        },
        cursor: { type: 'string', description: 'For action=list: pageInfo.cursor from the previous answer (GraphQL pages by cursor, not by page number)' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many items per page, for action=list, default 20' },
        idempotencyKey: { type: 'string', description: 'Optional caller-chosen key for add; a repeat with the same key does not add the item twice' },
        confirm: { type: 'boolean', description: 'Must be true for set-field and remove' },
        ...DRY_RUN_ALIAS,
        ...PREVIEW_PARAMETERS,
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.action === 'list') {
        return listProjectItems(gh, args.owner, args.name, args.project, { limit: args.limit, cursor: args.cursor })
      }
      if (args.action === 'add') {
        needArgs(args, ['content'], 'add')
        await requireWrite('repoWrite')
        return once('graphql.addProjectV2ItemById', args, () =>
          addProjectItem(gh, args.owner, args.name, args.project, args.content),
        )
      }
      if (args.action === 'set-field') {
        needArgs(args, ['itemId', 'field', 'value'], 'set-field')
        if (args.confirm !== true) throw needConfirm('改项目字段')
        await requireWrite('repoWrite')
        return setProjectField(gh, args.owner, args.name, args.project, { itemId: args.itemId, field: args.field, value: args.value })
      }
      if (args.action === 'remove') {
        needArgs(args, ['itemId'], 'remove')
        if (args.confirm !== true) throw needConfirm('删除项目条目')
        await requireWrite('repoWrite')
        return removeProjectItem(gh, args.owner, args.name, args.project, args.itemId)
      }
      throw new Error(`未知 action：${args.action}`)
    },
  }
  scoped(projects, ['list', 'add', 'set-field', 'remove'])
}
