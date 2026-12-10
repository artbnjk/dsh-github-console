/**
 * The command registry behind the panel palette (F-01) and, later, the keyboard
 * command line (F-16's `:` / `/` modes).
 *
 * **The entries are generated, never listed.** `commandCatalog()` takes the
 * definitions `createTools()` returns — the same array the host registers — and
 * emits one entry per tool plus one per `action` in that tool's enum. A tool
 * added tomorrow shows up in the palette without a second edit here, and a tool
 * whose action enum grows grows here too. A hand-written command list would be
 * the one thing this file must not become: it drifts the moment the surface
 * changes, and the drift is invisible (the palette silently offers a command the
 * tool cannot run).
 *
 * **Why the entries carry `view` / `sub`.** The panel is not the agent: a palette
 * click cannot execute a tool, so the honest thing it can do is open the page
 * that shows that tool's data and print the exact call the agent would make. The
 * tool→page map below is a *navigation* fact the definitions do not carry; a tool
 * missing from it falls back to the overview instead of disappearing, so adding a
 * tool never needs this map edited to stay complete. That is the difference
 * between a fallback map and the hand-written list this module refuses to be.
 *
 * Nothing here reaches the network and nothing here reads state: the module takes
 * definitions in and returns plain data, which is what lets the same catalog serve
 * the browser palette and an agent-facing surface without a second code path.
 */

/** The page each tool's data lives on. Unknown tools fall back to the overview. */
const VIEW_OF = {
  gh_status: ['settings', 'conn'],
  gh_auth: ['settings', 'conn'],
  gh_audit: ['settings', 'audit'],
  gh_approvals: ['settings', 'approve'],
  gh_repos: ['repos', ''],
  gh_files: ['repos', ''],
  gh_code_search: ['repos', ''],
  gh_issues: ['inbox', ''],
  gh_pulls: ['inbox', ''],
  gh_batch: ['inbox', ''],
  gh_notifications: ['inbox', ''],
  gh_actions: ['activity', ''],
  gh_commits: ['activity', ''],
  gh_releases: ['settings', 'publish'],
  plugin_publish: ['settings', 'publish'],
  plugin_release: ['settings', 'publish'],
  plugin_market: ['settings', 'publish'],
}

const CONSOLE_TOOLS = new Set(['gh_status', 'gh_auth', 'gh_audit', 'gh_ui', 'gh_approvals'])

/** The `group` a tool belongs to, shown as the palette's section heading. */
function groupOf(name) {
  if (CONSOLE_TOOLS.has(name)) return 'console'
  return name.startsWith('plugin_') ? 'plugin' : 'repo'
}

/**
 * The first sentence of a tool description, capped.
 *
 * The definitions carry a paragraph each (they are written for the agent). A
 * palette row needs one line, and a truncated paragraph with an ellipsis reads
 * better than a wrapped wall of text.
 */
function summaryOf(description) {
  const text = String(description || '').trim()
  if (!text) return ''
  const stop = text.search(/\.(\s|$)/)
  const sentence = stop > 0 ? text.slice(0, stop + 1) : text
  return sentence.length > 160 ? `${sentence.slice(0, 157)}…` : sentence
}

/** The `action` enum a definition declares, or `[]` when it has no `action`. */
function actionsOf(definition) {
  const properties = definition && definition.parameters && definition.parameters.properties
  const action = properties && properties.action
  return action && Array.isArray(action.enum) ? action.enum.filter((value) => typeof value === 'string') : []
}

/**
 * One catalog entry per tool, plus one per action.
 *
 * `id` is stable (`gh_repos`, `gh_repos#branches`) so a future `:` line can
 * address an entry without a second naming scheme, and `invocation` is the
 * spelling an agent would type — the palette shows it verbatim instead of
 * pretending a click runs the tool.
 *
 * @param {Array<{name?: string, description?: string, parameters?: object}>} definitions
 * @returns {Array<object>} plain, JSON-serializable entries
 */
export function commandCatalog(definitions) {
  const entries = []
  for (const definition of Array.isArray(definitions) ? definitions : []) {
    const name = String((definition && definition.name) || '')
    if (!name) continue
    const properties = (definition.parameters && definition.parameters.properties) || {}
    const required = Array.isArray(definition.parameters && definition.parameters.required)
      ? definition.parameters.required.filter((key) => typeof key === 'string')
      : []
    const [view, sub] = VIEW_OF[name] || ['overview', '']
    const shared = {
      tool: name,
      group: groupOf(name),
      summary: summaryOf(definition.description),
      args: Object.keys(properties).filter((key) => key !== 'action'),
      required,
      view,
      sub,
    }
    entries.push({ id: name, kind: 'tool', action: '', title: name, keywords: [groupOf(name)], ...shared })
    for (const action of actionsOf(definition)) {
      entries.push({
        id: `${name}#${action}`,
        kind: 'action',
        action,
        title: `${name} · ${action}`,
        keywords: [action, groupOf(name)],
        ...shared,
      })
    }
  }
  return entries
}

/** The call an agent would write for this entry, with required arguments as holes. */
export function invocationOf(entry) {
  if (!entry || !entry.tool) return ''
  const action = entry.action ? ` action=${entry.action}` : ''
  const holes = entry.required
    .filter((key) => key !== 'action')
    .map((key) => ` ${key}=<${key}>`)
    .join('')
  return `${entry.tool}${action}${holes}`
}

/**
 * The entries matching every whitespace-separated token of `query`.
 *
 * Matching is a substring test over one lowercase haystack (id, title, summary,
 * keywords) instead of a fuzzy score: a palette that reorders by a score the user
 * cannot see makes two similar queries return the same rows in different orders,
 * and the tool names are short enough that substring matching already lands.
 */
export function filterCommands(entries, query, limit = 40) {
  const list = Array.isArray(entries) ? entries : []
  const tokens = String(query || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  if (!tokens.length) return list.slice(0, limit)
  const matched = list.filter((entry) => {
    const hay = [entry.id, entry.title, entry.summary, ...(Array.isArray(entry.keywords) ? entry.keywords : [])]
      .join(' ')
      .toLowerCase()
    return tokens.every((token) => hay.includes(token))
  })
  return matched.slice(0, limit)
}
