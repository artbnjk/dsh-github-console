/**
 * The git-object half of the repository surface: `gh_repos` (docs/decisions/0002
 * §1 #4) — repositories, trees, comparisons, branches, tags, branch protection and
 * the repository record itself.
 *
 * Why its own module: the definition carries one paragraph and one `action` enum
 * value per capability, which does not fit in `lib/tools-repo.mjs`'s margin.
 * Splitting it here keeps the other nine repository tools where they are instead
 * of raising that ceiling again.
 *
 * It registers through the same `register` and the same `scoped` wrapper as the
 * rest of the repo half (both are handed in by `lib/tools-repo.mjs`), so the
 * approval wrapper, the raw-execute map and the F-02a workspace default cannot
 * differ between the two files.
 *
 * The rules themselves live in `lib/refs.mjs` and `lib/repo-admin.mjs`; this file
 * only decides which one an `action` reaches. `create` is the one action that is
 * *not* workspace-scoped: its `name` is the repository to create, so filling it
 * from the bound workspace would create the wrong thing.
 */
import { textOf } from './http.mjs'
import { createUserRepo, deleteRepo, updateRepo } from './repo-admin.mjs'
import {
  createBranch,
  createTag,
  deleteBranch,
  deleteTag,
  listTags,
  readProtection,
  setDefaultBranch,
} from './refs.mjs'
import { DRY_RUN_ALIAS, PREVIEW_PARAMETERS, needArgs, needConfirm } from './tool-kit.mjs'
import { SETTINGS_ACTIONS, SETTINGS_PARAMETERS, SETTINGS_PARAGRAPH, runSettingsAction } from './tools-settings.mjs'

const ACTIONS = [
  'list',
  'tree',
  'compare',
  'branches',
  'tags',
  'protection',
  'branch-create',
  'branch-delete',
  'tag-create',
  'tag-delete',
  'default-branch',
  'update',
  'create',
  'delete',
  // F-07/F-07b: secrets and variables. The action list, the parameter block and
  // the paragraph live with their code in lib/tools-settings.mjs.
  ...SETTINGS_ACTIONS,
]

/** Every action that names an existing repository, and so takes the workspace default. */
const SCOPED = ACTIONS.filter((action) => action !== 'list' && action !== 'create')

export function registerGitTools(register, scoped, gh, requireWrite) {
  scoped({
    name: 'gh_repos',
    description:
      'Repositories: reads, refs and the repository record, in one tool. Reads — action=list returns what the App installation can access, optionally filtered by a substring of owner/name; tree lists the flat file paths at a ref; compare diffs two refs and reports ahead/behind counts, commits and changed files; branches lists the branches with the protection flag GitHub reports; tags lists the tags with the sha each points at; protection answers what the branch rule requires (required reviews, required checks, whether admins are bound, whether force pushes and deletions are allowed), not just that one exists. Refs — branch-create, branch-delete, tag-create and tag-delete; a tag is lightweight unless message is given, which makes it annotated. Settings — default-branch moves the repository default branch and reports the previous one, which is the undo. Repository record — update renames, re-describes, flips visibility or archives, changing only the fields you pass; create makes a personal repository under the authenticated user and needs a user connection (a PAT or a device/PAT-style token), because POST /user/repos is structurally unavailable to an App installation token — with an App connection it refuses with PAT_REQUIRED and names the fix instead of firing a call that cannot succeed; delete removes the repository and nothing restores it. ' +
      SETTINGS_PARAGRAPH +
      ' Every write needs confirm: true; branch-delete, tag-delete, default-branch, update, create, variable-set and variable-delete are reversible and ask only for that confirmation, while delete, secret-delete and secret-set with overwrite: true go through the host approval card and arrive — when refused — as APPROVAL_REJECTED / APPROVAL_CANCELLED / APPROVAL_UNAVAILABLE. The default branch cannot be deleted and a protected branch cannot be deleted until its rule is removed. owner and name may be omitted together, in which case the repository bound as the current workspace is used; passing only one of them is an error. For action=create the name is the repository to create, so nothing is filled in from the workspace.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS },
        owner: { type: 'string', description: 'Repository owner, for every action except list and create' },
        name: { type: 'string', description: 'Repository name, or — for action=create — the name to create' },
        q: { type: 'string', description: 'Case-insensitive substring filter on owner/name, for action=list' },
        ref: { type: 'string', description: 'Branch, tag or sha, for action=tree; tag source for action=tag-create' },
        base: { type: 'string', description: 'Base ref, for action=compare' },
        head: { type: 'string', description: 'Head ref, for action=compare' },
        branch: { type: 'string', description: 'Branch name, for protection, branch-create, branch-delete and default-branch' },
        from: { type: 'string', description: 'Source branch for action=branch-create; default the repository default branch' },
        tag: { type: 'string', description: 'Tag name, for tag-create and tag-delete' },
        message: { type: 'string', description: 'Tag message for action=tag-create; supplying one makes the tag annotated' },
        newName: { type: 'string', description: 'New repository name, for action=update' },
        description: { type: 'string', description: 'Repository description, for action=update' },
        private: { type: 'boolean', description: 'Visibility as a boolean, for action=create and action=update' },
        visibility: { type: 'string', enum: ['public', 'private', 'internal'], description: 'Visibility, for action=update' },
        archived: { type: 'boolean', description: 'Archive or unarchive the repository, for action=update' },
        ...SETTINGS_PARAMETERS,
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many repositories, tags, secrets, variables or tree entries' },
        confirm: { type: 'boolean', description: 'Must be true for every write' },
        ...DRY_RUN_ALIAS,
        ...PREVIEW_PARAMETERS,
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => textOf(value) },
    async execute(args) {
      if (args.action === 'list') return gh.listRepositories(args.q, args.limit)
      if (args.action === 'tree') {
        needArgs(args, ['owner', 'name'], 'tree')
        return gh.readTree(args.owner, args.name, args.ref, args.limit)
      }
      if (args.action === 'compare') {
        needArgs(args, ['owner', 'name', 'base', 'head'], 'compare')
        return gh.compareRefs(args.owner, args.name, args.base, args.head)
      }
      if (args.action === 'branches') {
        needArgs(args, ['owner', 'name'], 'branches')
        return gh.listBranches(args.owner, args.name)
      }
      if (args.action === 'tags') {
        needArgs(args, ['owner', 'name'], 'tags')
        return listTags(gh, args.owner, args.name, args.limit)
      }
      if (args.action === 'protection') {
        needArgs(args, ['owner', 'name', 'branch'], 'protection')
        return readProtection(gh, args.owner, args.name, args.branch)
      }
      if (args.action === 'branch-create') {
        needArgs(args, ['owner', 'name', 'branch'], 'branch-create')
        return createBranch(gh, args.owner, args.name, args.branch, args.from)
      }
      if (args.action === 'branch-delete') {
        needArgs(args, ['owner', 'name', 'branch'], 'branch-delete')
        if (args.confirm !== true) throw needConfirm(`删除分支 ${args.branch} `)
        return deleteBranch(gh, args.owner, args.name, args.branch)
      }
      if (args.action === 'tag-create') {
        needArgs(args, ['owner', 'name', 'tag'], 'tag-create')
        return createTag(gh, args.owner, args.name, args.tag, args.ref, args.message)
      }
      if (args.action === 'tag-delete') {
        needArgs(args, ['owner', 'name', 'tag'], 'tag-delete')
        if (args.confirm !== true) throw needConfirm(`删除标签 ${args.tag} `)
        return deleteTag(gh, args.owner, args.name, args.tag)
      }
      if (args.action === 'default-branch') {
        needArgs(args, ['owner', 'name', 'branch'], 'default-branch')
        if (args.confirm !== true) throw needConfirm('切换默认分支 ')
        return setDefaultBranch(gh, args.owner, args.name, args.branch)
      }
      if (args.action === 'update') {
        needArgs(args, ['owner', 'name'], 'update')
        if (args.confirm !== true) throw needConfirm('修改仓库设置 ')
        return updateRepo(gh, args.owner, args.name, {
          newName: args.newName,
          description: args.description,
          private: args.private,
          visibility: args.visibility,
          archived: args.archived,
        })
      }
      if (args.action === 'create') {
        needArgs(args, ['name'], 'create')
        if (args.confirm !== true) throw needConfirm('创建仓库 ')
        return createUserRepo(gh, { name: args.name, private: args.private, description: args.description })
      }
      if (args.action === 'delete') {
        needArgs(args, ['owner', 'name'], 'delete')
        if (args.confirm !== true) throw needConfirm('删除仓库 ')
        return deleteRepo(gh, args.owner, args.name)
      }
      if (SETTINGS_ACTIONS.includes(args.action)) return runSettingsAction(args, { gh, requireWrite })
      throw new Error(`未知 action：${args.action}`)
    },
  }, SCOPED)
}
