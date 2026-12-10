/**
 * The label and milestone taxonomy of one repository (F-11).
 *
 * Labels and milestones are repository-scoped, not issue-scoped: `gh_issues`
 * reaches them here because they are the axes an issue is filed on, but every
 * path below hangs off `/repos/{owner}/{name}` with no issue number in it.
 *
 * **Why its own module.** Seven endpoints plus the shapes they return do not fit
 * lib/gh-conversation.mjs's margin, and that file is F-08's merge gate's home
 * this round. The seam is the one lib/refs.mjs already uses: paths and shapes
 * here, every request through `gh.call()` — the read-only fence, the capability
 * matrix and the audit row are unchanged, and this module holds no credential and
 * no policy of its own.
 *
 * **The one judgement that is not obvious** is why a label delete and a milestone
 * delete are `A` in the judgement table (0003 §1.10) while the create/update arms
 * are `C`. Both deletes are "recoverable in principle" — GitHub keeps nothing, but
 * the *definition* can be typed back — and both are unrecoverable in fact: a
 * deleted label stops being attached to every issue that carried it, and
 * `DELETE /milestones/{n}` detaches the milestone from every issue without keeping
 * the membership anywhere. So `deleteLabel()` reads the affected issues **before**
 * it deletes and returns them: that list is the only record an undo can work from,
 * and without it "recreate the label" restores a name, not the tagging.
 *
 * A milestone's number is never reused either — a recreated milestone gets a new
 * number, so any query or saved link that named the old one is dead.
 */
const enc = (value) => encodeURIComponent(String(value))
const clean = (value) => (value === undefined || value === null ? '' : String(value).trim())

function repoPath(owner, name) {
  const o = clean(owner)
  const n = clean(name)
  if (!o || !n) throw new Error('需要 owner 和 name')
  return `/repos/${enc(o)}/${enc(n)}`
}

/** `#abc123`, `abc123` and `ABC123` are the same colour; anything else is refused. */
function normaliseColor(value) {
  const text = clean(value).replace(/^#/, '').toLowerCase()
  if (!/^[0-9a-f]{6}$/.test(text)) throw new Error(`color 必须是 6 位十六进制（#rrggbb），收到 ${JSON.stringify(String(value))}`)
  return text
}

const labelShape = (json, extra = {}) => ({
  label: json && json.name ? json.name : '',
  color: json && json.color ? `#${json.color}` : '',
  description: (json && json.description) || '',
  ...extra,
})

/**
 * One milestone with its progress.
 *
 * `open_issues` / `closed_issues` are the counters `GET /milestones/{n}` carries;
 * the percentage is computed here rather than left to the caller because
 * "0/0" — a milestone nobody filed against — must read as 0%, not as NaN.
 */
function milestoneShape(json) {
  const open = Number(json && json.open_issues) || 0
  const closed = Number(json && json.closed_issues) || 0
  const total = open + closed
  return {
    milestone: json && json.number,
    title: (json && json.title) || '',
    state: (json && json.state) || '',
    description: (json && json.description) || '',
    dueOn: (json && json.due_on) || '',
    open,
    closed,
    total,
    progress: total ? Math.round((closed / total) * 100) : 0,
    progressText: total ? `${closed}/${total} 已关闭（${Math.round((closed / total) * 100)}%）` : '还没有 issue 挂在这个里程碑上',
    htmlUrl: (json && json.html_url) || '',
  }
}

export async function createLabel(gh, owner, name, options = {}) {
  const label = clean(options.label)
  if (!label) throw new Error('action=label-create 需要 label')
  const body = { name: label, color: normaliseColor(options.color) }
  if (options.description !== undefined) body.description = clean(options.description)
  const json = await gh.call(`${repoPath(owner, name)}/labels`, { method: 'POST', body })
  return labelShape(json, { created: true })
}

/**
 * Rename, recolour or re-describe one label — the three edits are one PATCH, and
 * `new_name` is what makes a rename distinguishable from a colour change in the
 * answer.
 */
export async function updateLabel(gh, owner, name, options = {}) {
  const label = clean(options.label)
  if (!label) throw new Error('action=label-update 需要 label（当前名字）')
  const body = {}
  if (clean(options.rename)) body.new_name = clean(options.rename)
  if (options.color !== undefined) body.color = normaliseColor(options.color)
  if (options.description !== undefined) body.description = clean(options.description)
  if (!Object.keys(body).length) throw new Error('action=label-update 需要 rename、color 或 description 之一')
  const json = await gh.call(`${repoPath(owner, name)}/labels/${enc(label)}`, { method: 'PATCH', body })
  return labelShape(json, { previous: label, renamed: Boolean(body.new_name) })
}

/**
 * Delete one label, after recording who loses it.
 *
 * `DELETE /labels/{name}` answers 204 with no body, so the affected issues are
 * read first: they are the evidence for the `A` judgement (0003 §1.10) and the
 * only list a "recreate the label and re-tag them" undo can start from. The read
 * is not a promise of completeness — `/issues` is one page of 100 — so the answer
 * says `affectedTruncated` instead of pretending the list is exact.
 */
export async function deleteLabel(gh, owner, name, label) {
  const target = clean(label)
  if (!target) throw new Error('action=label-delete 需要 label')
  const repo = repoPath(owner, name)
  const affected = await gh.call(`${repo}/issues?labels=${enc(target)}&state=all&per_page=100`)
  const numbers = (Array.isArray(affected) ? affected : []).map((item) => item.number)
  await gh.call(`${repo}/labels/${enc(target)}`, { method: 'DELETE' })
  return {
    label: target,
    deleted: true,
    affectedIssues: numbers,
    affectedTruncated: numbers.length >= 100,
    lostTagging: `这 ${numbers.length} 个 issue 已失去该标签；重建同名同色只恢复标签本身，不恢复关联`,
  }
}

/**
 * Milestones, each with its progress. One milestone when `milestone` is given
 * (`GET /milestones/{n}`), the whole list otherwise — the same fields, because the
 * progress question is asked about both.
 */
export async function listMilestones(gh, owner, name, state, milestone) {
  const repo = repoPath(owner, name)
  const number = Number(milestone || 0)
  if (number) {
    const one = await gh.call(`${repo}/milestones/${number}`)
    return { returned: 1, items: [milestoneShape(one)] }
  }
  const json = await gh.call(`${repo}/milestones?state=${clean(state) || 'open'}&per_page=100`)
  const items = (Array.isArray(json) ? json : []).map(milestoneShape)
  return { returned: items.length, items }
}

export async function createMilestone(gh, owner, name, options = {}) {
  const title = clean(options.title)
  if (!title) throw new Error('action=milestone-create 需要 title')
  const body = { title }
  if (options.description !== undefined) body.description = clean(options.description)
  if (clean(options.dueOn)) body.due_on = clean(options.dueOn)
  const json = await gh.call(`${repoPath(owner, name)}/milestones`, { method: 'POST', body })
  return { ...milestoneShape(json), created: true }
}

export async function updateMilestone(gh, owner, name, options = {}) {
  const number = Number(options.milestone || 0)
  if (!number) throw new Error('action=milestone-update 需要 milestone（里程碑编号）')
  const body = {}
  if (clean(options.title)) body.title = clean(options.title)
  if (options.description !== undefined) body.description = clean(options.description)
  if (options.dueOn !== undefined) body.due_on = clean(options.dueOn) || null
  if (options.state !== undefined) {
    if (!['open', 'closed'].includes(clean(options.state))) throw new Error('milestone 的 state 只能是 open 或 closed')
    body.state = clean(options.state)
  }
  if (!Object.keys(body).length) throw new Error('action=milestone-update 需要 title、description、dueOn 或 state 之一')
  const repo = repoPath(owner, name)
  await gh.call(`${repo}/milestones/${number}`, { method: 'PATCH', body })
  // Re-read instead of shaping the PATCH echo: close/reopen moves the counters,
  // and the progress a caller asks for right after the edit is the new one.
  const json = await gh.call(`${repo}/milestones/${number}`)
  return { ...milestoneShape(json), updated: true }
}

/**
 * Delete one milestone. GitHub detaches it from every issue that carried it and
 * keeps no record of that membership; the number is not reused either. Both facts
 * are why this is `A` and why the answer says so in words.
 */
export async function deleteMilestone(gh, owner, name, milestone) {
  const number = Number(milestone || 0)
  if (!number) throw new Error('action=milestone-delete 需要 milestone（里程碑编号）')
  const before = await gh.call(`${repoPath(owner, name)}/milestones/${number}`)
  await gh.call(`${repoPath(owner, name)}/milestones/${number}`, { method: 'DELETE' })
  const shape = milestoneShape(before)
  return {
    milestone: number,
    title: shape.title,
    deleted: true,
    detachedIssues: shape.total,
    lostMembership: `该里程碑已从 ${shape.total} 个 issue 上摘掉，编号 ${number} 不会复用；重建得到的是新编号`,
  }
}
