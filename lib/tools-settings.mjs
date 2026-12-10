/**
 * The Actions settings half of `gh_repos` (F-07 / F-07b): secrets and variables.
 *
 * Why its own module: `lib/tools-git.mjs` sat at 198/200 and this half grew by a
 * sixth action plus the paragraph that has to explain a sealed value. The move is
 * not a second registration — `gh_repos` is one tool with one `action` enum and
 * one `execute`, and splitting the definition would either register the name
 * twice or change the 18-tool surface docs/decisions/0002 pins. So what moved is
 * the action list, the parameter block, the description paragraph and the
 * dispatch arm; `lib/tools-git.mjs` composes the three and keeps the single
 * `scoped({...})` call. The seam is the same one lib/tools-pulls.mjs uses: the
 * `gh` object and `requireWrite` are handed in, so the approval wrapper, the
 * capability matrix and the audit row cannot differ between the halves.
 *
 * Two rules live here rather than in lib/gh.mjs, and both are wording:
 *   - `secretValue` (not `value`) is the secret's plaintext, so a value that is
 *     sealed and never returned cannot be confused with a variable's `value`,
 *     which is stored as-is and handed back by `variables`.
 *   - the refusal for a missing argument names the parameter, and the confirm
 *     prompt names the secret — never the value.
 */
import { needArgs, needConfirm } from './tool-kit.mjs'

/**
 * The six actions, in the order the enum lists them: the two reads first, then
 * each write beside the read it belongs to.
 */
export const SETTINGS_ACTIONS = ['secrets', 'secret-set', 'secret-delete', 'variables', 'variable-set', 'variable-delete']

/**
 * The parameters that only these actions read. `limit` stays in lib/tools-git.mjs
 * because the repository reads use it too.
 */
export const SETTINGS_PARAMETERS = {
  secret: { type: 'string', description: 'Name of one Actions secret, for action=secret-set and action=secret-delete' },
  secretValue: {
    type: 'string',
    description:
      'Plain-text value for action=secret-set. Sealed with the repository public key before it is sent, and never returned, audited or echoed — the answer reports the byte count instead. A variable uses `value`, which is stored in the clear',
  },
  overwrite: {
    type: 'boolean',
    description:
      'For action=secret-set: true replaces an existing secret, whose old value nobody can read back (GitHub never returns one) — so replacing asks for the host approval card, and a name that does not exist yet needs nothing',
  },
  variable: { type: 'string', description: 'Name of one Actions variable, for action=variable-set and action=variable-delete' },
  value: {
    type: 'string',
    description:
      'Plain-text value for action=variable-set, stored as-is and readable by anyone who may edit the repository. A secret uses `secretValue`, which is sealed and never handed back',
  },
}

/**
 * The description paragraph spliced into `gh_repos`. It says what each action
 * does and — the part that matters — what the caller gets back and what an
 * overwrite costs, because the approval card is the only warning they see.
 */
export const SETTINGS_PARAGRAPH =
  'Actions settings — secrets lists the names of the repository\'s Actions secrets with created_at / updated_at and never a value, because GitHub cannot return one; secret-set creates or replaces one secret by sealing the value with the repository public key (the libsodium sealed box GitHub accepts as encrypted_value), so the answer says whether it created or replaced the name and how many bytes it sealed — never the value, never the ciphertext; replacing an existing name destroys a value nobody can read back, so it needs overwrite: true and goes through the host approval card, while a name that does not exist yet is a plain create. variables lists names AND values, and a variable is plain text by design (GitHub shows it to anyone who may edit the repository), so a value that must stay secret belongs in a secret. secret-delete is the one call here with no read-back at all: GitHub never returns the value, so the way back is to set it again with a value you already hold — or, now that a sealed write exists, with secret-set. variable-set creates or replaces one variable and reports the value it replaced as previous (that is the undo); variable-delete reports the value it removed for the same reason.'

/**
 * The dispatch arm for those six actions. Returns the same shapes `gh_repos`
 * always returned: a projection for the reads, a receipt for the writes.
 *
 * `requireWrite('actionsWrite')` is the capability `/actions/` writes need at the
 * exit, so the front check names that one rather than a wider `repoWrite` that
 * would pass here and be refused one layer down.
 */
export async function runSettingsAction(args, { gh, requireWrite }) {
  if (args.action === 'secrets') {
    needArgs(args, ['owner', 'name'], 'secrets')
    return gh.listSecrets(args.owner, args.name, args.limit)
  }
  if (args.action === 'variables') {
    needArgs(args, ['owner', 'name'], 'variables')
    return gh.listVariables(args.owner, args.name, args.limit)
  }
  if (args.action === 'secret-set') {
    needArgs(args, ['owner', 'name', 'secret'], 'secret-set')
    // Presence, not truthiness: an empty secret is a legal value, and `needArgs`
    // would read '' as missing.
    if (typeof args.secretValue !== 'string') throw new Error('action=secret-set 需要 secretValue（明文值，会先用仓库公钥封装）')
    if (args.confirm !== true) throw needConfirm(`写入 secret ${args.secret} `)
    await requireWrite('actionsWrite')
    return gh.setSecret(args.owner, args.name, args.secret, args.secretValue, { overwrite: args.overwrite === true })
  }
  if (args.action === 'secret-delete') {
    needArgs(args, ['owner', 'name', 'secret'], 'secret-delete')
    if (args.confirm !== true) throw needConfirm(`删除 secret ${args.secret} `)
    await requireWrite('actionsWrite')
    return gh.deleteSecret(args.owner, args.name, args.secret)
  }
  if (args.action === 'variable-set') {
    needArgs(args, ['owner', 'name', 'variable'], 'variable-set')
    if (typeof args.value !== 'string') throw new Error('action=variable-set 需要 value（明文值；要清空就传 ""）')
    if (args.confirm !== true) throw needConfirm(`设置变量 ${args.variable} `)
    await requireWrite('actionsWrite')
    return gh.setVariable(args.owner, args.name, args.variable, args.value)
  }
  if (args.action === 'variable-delete') {
    needArgs(args, ['owner', 'name', 'variable'], 'variable-delete')
    if (args.confirm !== true) throw needConfirm(`删除变量 ${args.variable} `)
    await requireWrite('actionsWrite')
    return gh.deleteVariable(args.owner, args.name, args.variable)
  }
  throw new Error(`未知 action：${args.action}`)
}
