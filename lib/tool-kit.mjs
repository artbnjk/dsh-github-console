/**
 * The refusal helpers every repository tool shares.
 *
 * `needConfirm` / `needArgs` were module-local to `lib/tools-repo.mjs`; the git
 * surface (`lib/tools-git.mjs`) needs exactly the same two, and a second copy is
 * how two tools start answering "what is missing" in two different wordings. The
 * messages are part of what a caller sees, so they live in one place.
 *
 * `createScoped` is the F-02a wrapper: owner/name may be omitted together and
 * then come from the bound workspace, half a pair is refused, and the actions
 * that address no repository are left alone. It is a factory rather than a
 * shared instance because `register` and `workspace` are already handed to each
 * module; a shared instance would be a second owner for the same state.
 */

/** The refusal every confirmed action answers with, in one place. */
export const needConfirm = (what) => new Error(`${what}必须显式确认：传 confirm: true`)

export const needArgs = (args, keys, action) => {
  const missing = keys.filter((key) => args[key] === undefined || args[key] === null || args[key] === '')
  if (missing.length) throw new Error(`action=${action} 需要 ${missing.join('、')}`)
}

/**
 * F-02a (0007 §4.1): owner/name may be omitted together, and then come from the
 * bound workspace; half a pair is refused. `actions` is the subset that addresses
 * a repository — `gh_repos#list` does not, and must keep working with nothing
 * bound. `gh_batch` and `gh_code_search` are deliberately not scoped: targets[]
 * carry their own owner/name (defaulting would silently aim a whole batch at the
 * current repository), and `repo` is a single value that 0002 §3.6 forbids
 * degrading into a site-wide search.
 */
export function createScoped(register, workspace) {
  return (definition, actions) =>
    register(definition, async (args) => {
      if (!actions.includes(args.action)) return { args }
      const scope = await workspace.resolve(args)
      return { args: scope.args, resolved: { owner: scope.owner, name: scope.name, source: scope.source } }
    })
}
