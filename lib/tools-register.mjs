/**
 * The one seam every tool registration passes through.
 *
 * It lived inside `createTools()` until the surface ran out of lines twice; the
 * move changes nothing about what it does, and it is worth its own file for one
 * reason: **this is where three cross-cutting rules are enforced for all eighteen
 * tools at once**, and a rule that lives in a 350-line file full of schemas is a
 * rule nobody can find when they add the nineteenth.
 *
 * The three rules, in the order they apply:
 *
 * 1. **Defaults before judgement.** `prepare` resolves call-site defaults such as
 *    the F-02a workspace owner/name *before* the approval wrapper looks at the
 *    call, so an approval card names the repository the write will really hit
 *    instead of an empty pair (0007 §4.1 rule 7 also wants the answer to say
 *    which repository it defaulted to, which is why `resolved` is merged back).
 * 2. **One approval channel per call.** The agent-facing `execute` goes through
 *    `approval.run()`; the unwrapped body is kept in `raw` for exactly one caller —
 *    `gh_approvals#approve` re-issues an already approved proposal and must not
 *    open a second card or overwrite the `proposal:<id>` audit marker.
 * 3. **One output ceiling (F-15).** `withBudgetNote` runs last, on the finished
 *    answer, so the 24 KB budget covers the `resolved` field too. Per-tool limits
 *    would be eighteen chances to forget one.
 *
 * `definitions` is what `index.js` wires to `ctx.effect()`, so a reload drops the
 * tools again; nothing here registers anything with the host itself.
 */
import { withBudgetNote } from './budget.mjs'
import { isPreviewCall, previewForCall } from './destructive.mjs'
import { F1_TOOL_SUFFIX } from './tool-kit.mjs'
import { assertDestructiveConfirmation } from './tool-confirm.mjs'

export function createToolRegister({ approval }) {
  const definitions = []
  // Unwrapped bodies, by tool name. See rule 2 above.
  const raw = new Map()

  const register = (definition, prepare) => {
    const run = definition.execute
    const withDefaults = async (args, exec, approve) => {
      const scoped = prepare ? await prepare(args) : null
      const call = scoped ? scoped.args : args
      let value
      if (isPreviewCall(definition.name, call)) {
        // F1-2: previews are read-only: no tool body, no approval, no audit.
        value = previewForCall(definition.name, call)
      } else {
        assertDestructiveConfirmation(definition.name, call)
        value = await (approve ? approval.run(definition.name, call, () => run(call, exec)) : run(call, exec))
      }
      const merged =
        !scoped || !scoped.resolved
          ? value
          : value && typeof value === 'object' && !Array.isArray(value)
            ? { ...value, resolved: scoped.resolved }
            : { value, resolved: scoped.resolved }
      return withBudgetNote(merged)
    }
    raw.set(definition.name, (args, exec) => withDefaults(args, exec, false))
    const hasPreview = Boolean(definition.parameters && definition.parameters.properties && definition.parameters.properties.preview)
    const described = hasPreview && typeof definition.description === 'string' && !definition.description.includes('F1: preview:')
      ? { ...definition, description: `${definition.description} ${F1_TOOL_SUFFIX}` }
      : definition
    definitions.push({ ...described, execute: (args, exec) => withDefaults(args, exec, true) })
  }

  return { definitions, raw, register }
}
