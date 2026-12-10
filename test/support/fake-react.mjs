/**
 * A React stand-in just real enough to *execute* a component body.
 *
 * `client.js` is not built and not bundled: it calls `require('react')` inside the
 * host's module loader, so React arrives at runtime from the panel host and is not
 * a dependency of this package. That is why the gate could only ever parse it with
 * `vm.Script` — a syntax error is caught, "read a field of undefined" is not.
 *
 * This is not a renderer and does not try to be: no reconciliation, no keys, no
 * DOM. What it does keep is the one thing a smoke test needs — hook state survives
 * a re-render, so a `setState` from an `await`ed API call actually lands and the
 * next render reads it. A component that assumes `diff.rows` exists, on an answer
 * that carries only `{ tooLarge: true }`, throws here exactly as it would in the
 * browser.
 *
 * Component identity is the position in the tree (a path string). That is weaker
 * than React's identity and it is enough: every state this file holds is per
 * component, and a component that moves to a different position is a component
 * React would have unmounted too.
 */

/* ---- the tree ------------------------------------------------------------ */

export function createElement(type, props, ...children) {
  const flat = []
  const push = (child) => {
    if (child === null || child === undefined || child === false || child === true) return
    if (Array.isArray(child)) {
      for (const nested of child) push(nested)
      return
    }
    flat.push(child)
  }
  for (const child of children) push(child)
  const own = props ? { ...props } : {}
  const kids = own.children === undefined ? flat : flat.length ? [...[].concat(own.children), ...flat] : [].concat(own.children)
  if (kids.length) own.children = kids
  return { type, props: own }
}

/* ---- the runtime --------------------------------------------------------- */

let instances = new Map()
let touched = new Set()
let current = null
let cursor = 0
let scheduled = false
let rootElement = null
let tree = null
let commits = 0

function instance() {
  if (!current) throw new Error('a hook was called outside a render: only component bodies may use hooks')
  return current
}

export function useState(initial) {
  const self = instance()
  const index = cursor
  cursor += 1
  if (!(index in self.values)) self.values[index] = typeof initial === 'function' ? initial() : initial
  const set = (next) => {
    const value = typeof next === 'function' ? next(self.values[index]) : next
    // React bails out of a re-render when the value is unchanged; without that
    // rule an effect that re-sets the same payload would spin forever here.
    if (Object.is(value, self.values[index])) return
    self.values[index] = value
    scheduled = true
  }
  return [self.values[index], set]
}

export function useRef(initial) {
  const self = instance()
  const index = cursor
  cursor += 1
  if (!(index in self.values)) self.values[index] = { current: initial }
  return self.values[index]
}

/**
 * `useMemo` / `useCallback` honour their dependency list, because identity matters
 * more than the computed value: a `useCallback` that returned a fresh function on
 * every render would re-fire every effect that depends on it, and the panel's
 * "load once" effects would quietly become "load on every render". React does not
 * do that, so neither does this.
 */
function memoSlot(compute, deps) {
  const self = instance()
  const index = cursor
  cursor += 1
  const before = self.values[index]
  if (before && before.memo === true && sameDeps(before.deps, deps)) return before.value
  const value = compute()
  self.values[index] = { memo: true, deps, value }
  return value
}

export function useMemo(compute, deps) {
  return memoSlot(compute, deps)
}

export function useCallback(fn, deps) {
  return memoSlot(() => fn, deps)
}

export function useEffect(effect, deps) {
  const self = instance()
  const index = cursor
  cursor += 1
  self.pending.push({ index, effect, deps })
}

const sameDeps = (left, right) => {
  if (!left || !right) return false
  if (left.length !== right.length) return false
  return left.every((value, index) => Object.is(value, right[index]))
}

function renderNode(node, path) {
  if (node === null || node === undefined || node === false || node === true) return null
  if (Array.isArray(node)) {
    const mapped = node.map((child, index) => renderNode(child, `${path}#${index}`))
    return mapped.some((child) => child !== null) ? mapped : null
  }
  if (typeof node === 'string' || typeof node === 'number') return { kind: 'text', text: String(node) }
  if (typeof node.type === 'function') {
    const key = `${path}<${node.type.name || 'anonymous'}>`
    let self = instances.get(key)
    if (!self) {
      self = { key, values: [], pending: [], committed: [] }
      instances.set(key, self)
    }
    const outer = current
    const outerCursor = cursor
    current = self
    cursor = 0
    self.pending = []
    touched.add(self)
    let output
    try {
      output = node.type(node.props)
    } finally {
      current = outer
      cursor = outerCursor
    }
    const rendered = renderNode(output, key)
    self.next = self.pending
    return rendered
  }
  const children = renderNode(node.props.children, `${path}/${node.type}`)
  return { kind: 'host', type: node.type, props: node.props, children: children === null ? [] : [].concat(children) }
}

/** One render pass, then the effects whose dependencies changed. */
function commit() {
  scheduled = false
  touched = new Set()
  commits += 1
  tree = renderNode(rootElement, 'root')
  const jobs = []
  for (const self of touched) {
    const previous = self.committed
    for (const pending of self.pending) {
      const before = previous.find((entry) => entry.index === pending.index)
      if (!before || !sameDeps(before.deps, pending.deps)) jobs.push({ self, pending, before })
    }
    self.committed = self.pending
  }
  for (const job of jobs) {
    if (job.before && typeof job.before.cleanup === 'function') job.before.cleanup()
    const cleanup = job.pending.effect()
    job.before && (job.before.cleanup = typeof cleanup === 'function' ? cleanup : undefined)
    if (!job.before) job.pending.cleanup = typeof cleanup === 'function' ? cleanup : undefined
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

/** Let pending promises (an `await api(...)`) land, and render what they changed. */
export async function settle({ rounds = 80 } = {}) {
  let quiet = 0
  for (let round = 0; round < rounds && quiet < 4; round += 1) {
    await tick()
    if (scheduled) {
      commit()
      quiet = 0
    } else quiet += 1
  }
  if (scheduled) commit()
  return tree
}

export async function mount(element) {
  instances = new Map()
  touched = new Set()
  scheduled = false
  commits = 0
  rootElement = element
  commit()
  return settle()
}

/* ---- reading the tree ---------------------------------------------------- */

export function collect(node, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out)
    return out
  }
  out.push(node)
  if (node.kind === 'host') for (const child of node.children) collect(child, out)
  return out
}

/** Every text node, in render order — the closest thing to what a user reads. */
export function text(node) {
  return collect(node)
    .filter((item) => item.kind === 'text')
    .map((item) => item.text)
    .join(' ')
}

export function query(node, predicate) {
  return collect(node).filter((item) => item.kind === 'host' && predicate(item))
}

/** Click the first host node that matches; returns false when there was none. */
export async function click(node, predicate) {
  const target = query(node, predicate)[0]
  if (!target) return false
  if (typeof target.props.onClick !== 'function') return false
  target.props.onClick({ preventDefault() {}, target: { value: '', checked: false } })
  await settle()
  return true
}

export const getTree = () => tree
