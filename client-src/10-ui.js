    // [client-src/10-ui.js] — assembled into client.js by scripts/build-client.mjs
    const S = {
      page: { height: '100%', overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)' },
      inner: { padding: '18px 20px 40px', maxWidth: 900, paddingTop: 'calc(var(--dsh-frame-top-clearance, 0px) + 12px)' },
      header: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 12 },
      title: { margin: 0, fontSize: 18, fontWeight: 600 },
      sub: { marginTop: 3, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      tabs: { display: 'flex', gap: 4, margin: '10px 0 14px', borderBottom: '1px solid var(--dsw-alias-border-l1)', flexWrap: 'wrap' },
      card: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 10, background: 'var(--dsw-alias-bg-layer-1)', padding: '13px 15px', marginBottom: 12 },
      line: { display: 'flex', gap: 10, padding: '3px 0', fontSize: 13, alignItems: 'baseline' },
      label: { width: 88, flex: '0 0 auto', color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
      value: { flex: 1, minWidth: 0, overflowWrap: 'anywhere' },
      button: { border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-primary)', borderRadius: 8, padding: '5px 12px', fontSize: 13, cursor: 'pointer' },
      primary: { border: '1px solid #3E6FD8', background: '#3E6FD8', color: '#fff', borderRadius: 8, padding: '7px 16px', fontSize: 13, fontWeight: 500, cursor: 'pointer' },
      danger: { border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-state-error-primary)', borderRadius: 8, padding: '5px 12px', fontSize: 13, cursor: 'pointer' },
      input: { width: '100%', boxSizing: 'border-box', padding: '7px 10px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', fontSize: 13 },
      row: { display: 'flex', alignItems: 'center', gap: 8, padding: '7px 6px', borderBottom: '1px solid var(--dsw-alias-border-l1)', fontSize: 13, borderRadius: 6 },
      name: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      meta: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto' },
      badge: (ok) => ({ fontSize: 11, padding: '2px 9px', borderRadius: 999, border: '1px solid var(--dsw-alias-border-l1)', color: ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-secondary)' }),
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 13, margin: '8px 0', lineHeight: 1.6 },
      notice: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, margin: '6px 0', lineHeight: 1.7 },
      pre: { margin: 0, padding: '10px 12px', background: 'var(--dsw-alias-bg-layer-2)', borderRadius: 8, fontSize: 12, lineHeight: 1.6, overflow: 'auto', maxHeight: 380, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
      warn: { color: 'var(--dsw-alias-state-warn-primary)', fontSize: 13, margin: '6px 0', lineHeight: 1.6 },
    }

    function Tab({ active, onClick, children }) {
      return h(
        'button',
        {
          onClick,
          role: 'tab',
          'aria-selected': active,
          style: {
            border: 'none',
            background: 'transparent',
            padding: '7px 11px',
            fontSize: 13,
            cursor: 'pointer',
            color: active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
            borderBottom: `2px solid ${active ? 'var(--dsw-alias-brand-primary)' : 'transparent'}`,
            marginBottom: -1,
          },
        },
        children,
      )
    }

    /* ---- V-01: the health strip ---------------------------------------
     * Four numbers a user needs before handing the panel a write, rendered once
     * above the tabs so they are true for every view instead of restated per
     * page. The Host decides the levels (lib/health.mjs); this file owns the
     * words, because scripts/check-i18n.mjs reads this file and a sentence
     * assembled on the server would be invisible to that gate.
     */
    const HEALTH_TONE = {
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      bad: 'var(--dsw-alias-state-error-primary)',
      unknown: 'var(--dsw-alias-label-secondary)',
    }

    function healthTone(level) {
      return HEALTH_TONE[level] || HEALTH_TONE.unknown
    }

    function humanBytes(value) {
      const bytes = Number(value) || 0
      if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
      if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
      return `${bytes} B`
    }

    function healthText(item) {
      const data = item || {}
      if (data.key === 'quota') {
        if (data.remaining === undefined || data.limit === undefined) return t('配额未知')
        if (data.level === 'bad') return t('配额已用尽')
        return tf(t('配额 {0}/{1}'), data.remaining, data.limit)
      }
      if (data.key === 'token') {
        if (data.reason === 'no-connection') return t('未连接')
        if (typeof data.leftMs === 'number' && data.leftMs > 0) return tf(t('令牌 {0} 分钟后到期'), Math.max(1, Math.round(data.leftMs / 60000)))
        if (data.level === 'bad') return t('令牌已失效')
        if (data.level === 'warn') return t('令牌待续期')
        return t('令牌有效')
      }
      if (data.key === 'audit') {
        if (data.bytes === undefined) return t('审计体积未知')
        return tf(t('审计 {0}/{1}'), humanBytes(data.bytes), humanBytes(data.limit))
      }
      if (data.key === 'host') {
        if (!data.version) return t('宿主未探测')
        if (data.level === 'warn') return tf(t('宿主 {0}（部分能力缺失）'), data.version)
        if (data.level === 'bad') return tf(t('宿主 {0} 不受支持'), data.version)
        return tf(t('宿主 {0}'), data.version)
      }
      return t('未知')
    }

    function healthHint(item) {
      const data = item || {}
      if (data.key === 'quota' && data.resetAt) return tf(t('配额窗口在 {0} 重置'), new Date(data.resetAt).toLocaleTimeString())
      if (data.key === 'token' && data.slot) return tf(t('连接槽：{0}'), data.slot)
      if (data.key === 'audit') return t('超过上限后会在下一次写入时轮转成 .1')
      if (data.key === 'host' && data.missing) return tf(t('缺少 {0} 个宿主服务'), data.missing)
      return ''
    }

    /** Where a red or yellow item is fixed. `host` has no page: it is the app. */
    function healthJumpTarget(key) {
      return {
        quota: { view: 'settings', sub: 'conn' },
        token: { view: 'settings', sub: 'conn' },
        audit: { view: 'settings', sub: 'audit' },
      }[key] || null
    }

    function HealthStrip({ health, onJump }) {
      const items = health && Array.isArray(health.items) ? health.items : []
      if (!items.length) return null
      // The one item that would be fixed first: the worst level, first seen.
      const urgent = items.find((item) => item.level === 'bad') || items.find((item) => item.level === 'warn') || null
      const target = urgent ? healthJumpTarget(urgent.key) : null
      return h('div', { style: { ...S.card, display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', padding: '8px 13px' } },
        h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, t('健康')),
        items.map((item) =>
          h('span', {
            key: item.key,
            title: healthHint(item),
            style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: healthTone(item.level) },
          },
            h('span', { style: { width: 6, height: 6, borderRadius: 999, background: healthTone(item.level), flex: '0 0 auto' } }),
            healthText(item),
          ),
        ),
        target && onJump
          ? h('button', {
              style: { ...S.button, marginLeft: 'auto', padding: '2px 10px', fontSize: 12 },
              onClick: () => onJump(target),
            }, t('去处理'))
          : null,
      )
    }

    /* ---- F-16: the keyboard layer --------------------------------------
     * The palette (F-01) was already a keyboard surface; this adds the three
     * things a console user reaches for next, and nothing more: `:` and `/` open
     * the palette with a stated intent, `?` lists the keys, and `j`/`k` move a
     * cursor through the list that is actually open. The definitions stay in
     * lib/commands.mjs — this file only decides which key opens what.
     */
    const SHORTCUTS = [
      { keys: 'Ctrl/⌘ + K', what: t('打开命令面板（命令与搜索同一个面板）') },
      { keys: ':', what: t('只打命令：面板会在命令这一侧打开') },
      { keys: '/', what: t('只搜索：issues / 仓库 / 提交 / 用户') },
      { keys: 'j / k', what: t('在收件箱的 PR 列表里上下移动') },
      { keys: 'Enter', what: t('打开光标所在的那一条') },
      { keys: 'Esc', what: t('关闭面板与帮助') },
      { keys: '?', what: t('显示这份快捷键表') },
    ]

    function ShortcutHelp({ onClose }) {
      return h('div', {
        style: { position: 'fixed', inset: 0, zIndex: 60, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', paddingTop: '12vh' },
        onMouseDown: onClose,
      },
        h('div', {
          style: { width: 'min(460px, 92vw)', background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 12, boxShadow: '0 18px 50px rgba(0,0,0,0.35)', padding: 14 },
          onMouseDown: (event) => event.stopPropagation(),
        },
          h('div', { style: { ...S.line, justifyContent: 'space-between' } },
            h('strong', { style: { fontSize: 13 } }, t('快捷键')),
            h('button', { style: { ...S.button, padding: '1px 9px', fontSize: 11 }, onClick: onClose }, t('关闭')),
          ),
          SHORTCUTS.map((item) =>
            h('div', { key: item.keys, style: S.line },
              h('span', { style: { ...S.meta, width: 92, flex: '0 0 auto' } }, item.keys),
              h('span', { style: S.value }, item.what),
            ),
          ),
        ),
      )
    }

    /* ---- F-13: one audit row, with the command that reproduces it ------ */
    function AuditRow({ entry }) {
      const [open, setOpen] = useState(false)
      const replay = entry.replay || null
      return h('div', { style: { borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
        h('div', { style: S.row },
          h('span', { style: { ...S.meta, width: 150 } }, String(entry.at || '').replace('T', ' ').slice(0, 19)),
          h('span', { style: S.name }, String(entry.action || '')),
          h('span', { style: S.meta }, entry.ok === false ? `${t('被拒绝')}${entry.detail ? ` · ${entry.detail}` : ''}` : entry.account || ''),
          replay
            ? h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, onClick: () => setOpen((value) => !value) }, open ? t('收起') : t('重放'))
            : null,
        ),
        open && replay
          ? h('div', { style: { padding: '2px 6px 10px' } },
            h('p', { style: S.notice }, tf(t('请求 ID {0} · 耗时 {1}'), replay.requestId || t('未记录'), replay.ms === null ? t('未记录') : `${replay.ms} ms`)),
            h(CopyValue, { label: t('等价命令：'), value: replay.command }),
            replay.bodyRequired ? h('p', { style: S.notice }, t('这是写请求：审计不记录请求体（可能含密钥或评论正文），所以命令里用 @body.json 代替。')) : null,
          )
          : null,
      )
    }

    function useAsync() {
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const run = useCallback(async (label, fn) => {
        setBusy(label)
        setError('')
        try {
          return await fn()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
          return undefined
        } finally {
          setBusy('')
        }
      }, [])
      // Background refresh: it must not touch busy or the error banner, or a
      // 5-second poll would clear a just-shown failure and unlock a button whose
      // action is still running.
      const runSilent = useCallback(async (fn) => {
        try {
          return await fn()
        } catch {
          return undefined
        }
      }, [])
      // F1-3: like `run`, but the failure is rethrown after the banner is set so
      // the confirmation dialog can stay open and print the server's error.
      const runChecked = useCallback(async (label, fn) => {
        setBusy(label)
        setError('')
        try {
          return await fn()
        } catch (failure) {
          const message = failure instanceof Error ? failure.message : String(failure)
          setError(message)
          throw failure instanceof Error ? failure : new Error(message)
        } finally {
          setBusy('')
        }
      }, [])
      return { busy, error, setError, run, runSilent, runChecked }
    }

    const LEVEL_MARK = { pass: '✓', warn: '!', block: '✕', info: '·' }
    const PROBE_STATE = { listed: t('已收录'), absent: t('未收录'), unknown: t('未知') }
    const NPM_PHASE = {
      'needs-first-publish': t('第一步：先在 npm 上发一次'),
      'needs-workflow': t('第二步：生成发布 workflow'),
      ready: t('已就绪：可以走 OIDC 自动发布'),
    }

    // Selecting the text is the fallback when the clipboard API is blocked.
    function CopyValue({ value, label }) {
      const [copied, setCopied] = useState(false)
      return h(
        'span',
        { style: { display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', margin: '2px 0' } },
        label ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, label) : null,
        h('code', { style: { fontSize: 12, background: 'var(--dsw-alias-bg-layer-2)', padding: '1px 6px', borderRadius: 4, overflowWrap: 'anywhere' } }, value),
        h(
          'button',
          {
            style: { ...S.button, padding: '1px 8px', fontSize: 11 },
            onClick: async () => {
              try {
                await navigator.clipboard.writeText(value)
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              } catch {
                setCopied(false)
              }
            },
          },
          copied ? '已复制' : t('复制'),
        ),
      )
    }

    function PreflightView({ report }) {
      if (!report) return null
      return h(
        'div',
        { style: S.card },
        h('div', { style: { ...S.line, justifyContent: 'space-between' } },
          h('strong', { style: { fontSize: 13 } }, report.ready ? '体检通过，可以发布' : t('体检有阻断项')),
          h('span', { style: S.meta, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, report.dir),
        ),
        report.checks.map((check) =>
          h(
            'div',
            { key: check.id, style: S.line },
            h('span', { style: { ...S.meta, width: 14, flex: '0 0 auto', color: check.level === 'block' ? 'var(--dsw-alias-state-error-primary)' : check.level === 'warn' ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)' } }, LEVEL_MARK[check.level] || '·'),
            h('span', { style: S.value }, check.title, check.detail ? h('span', { style: S.meta }, ` — ${check.detail}`) : null),
          ),
        ),
      )
    }

    function StepsView({ job }) {
      if (!job) return null
      const colors = { pending: 'var(--dsw-alias-label-secondary)', running: 'var(--dsw-alias-brand-primary)', done: 'var(--dsw-alias-state-success-primary)', failed: 'var(--dsw-alias-state-error-primary)' }
      const marks = { pending: '○', running: '◐', done: '✓', failed: '✕' }
      return h(
        'div',
        { style: S.card },
        h('div', { style: { ...S.line, justifyContent: 'space-between' } },
          h('strong', { style: { fontSize: 13 } }, job.finishedAt ? (job.ok ? '发布完成' : t('发布未完成')) : t('发布进行中')),
          h('span', { style: S.meta }, job.createdAt ? new Date(job.createdAt).toLocaleTimeString() : ''),
        ),
        job.steps.map((item) =>
          h(
            'div',
            { key: item.id, style: S.line },
            h('span', { style: { ...S.meta, width: 14, flex: '0 0 auto', color: colors[item.state] || 'inherit' } }, marks[item.state] || '·'),
            h('span', { style: { width: 88, flex: '0 0 auto' } }, item.title),
            h('span', { style: { ...S.value, color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, item.detail || ''),
          ),
        ),
        job.releaseUrl
          ? h('a', { href: job.releaseUrl, target: '_blank', rel: 'noreferrer', style: { fontSize: 12, color: 'var(--dsw-alias-brand-primary)' } }, t('打开 Release'))
          : null,
      )
    }

    /* ---- command palette (F-01) ------------------------------------------
     * The rows come from `POST /api/commands`, which generates them from the
     * tool definitions the host registered. There is deliberately no command
     * list in this file: a second list would drift, and the drift would show as
     * a palette entry whose tool no longer exists.
     *
     * A click cannot execute a tool — the panel is not the agent — so picking a
     * row opens the page that shows that tool's data and prints the call the
     * agent would write. Saying that plainly beats a button that looks like it
     * runs something.
     */
    const PALETTE_SCOPE_LABEL = { issues: 'issues', repositories: '仓库', commits: '提交', users: '用户' }

    function paletteHit(item, scope) {
      if (scope === 'issues') return `${item.repo}${item.number ? `#${item.number}` : ''} · ${item.title}${item.pull ? ' · PR' : ''}`
      if (scope === 'repositories') return `${item.fullName}${item.description ? ` · ${item.description}` : ''}`
      if (scope === 'commits') return `${item.repo}@${String(item.sha || '').slice(0, 7)} · ${item.subject}`
      return `${item.login}${item.type ? ` · ${item.type}` : ''}`
    }

    function Palette({ api, onClose, onPick, intent }) {
      const [query, setQuery] = useState('')
      const [commands, setCommands] = useState(null)
      const [scopes, setScopes] = useState([])
      const [scope, setScope] = useState('')
      const [cursor, setCursor] = useState(0)
      const [hits, setHits] = useState(null)
      const [hitsBusy, setHitsBusy] = useState(false)

      useEffect(() => {
        let alive = true
        api('commands', {})
          .then((data) => {
            if (!alive || !data) return
            setCommands(Array.isArray(data.commands) ? data.commands : [])
            setScopes(Array.isArray(data.scopes) ? data.scopes : [])
            setScope((current) => current || (Array.isArray(data.scopes) && data.scopes[0]) || '')
          })
          .catch(() => {
            if (alive) setCommands([])
          })
        return () => {
          alive = false
        }
      }, [api])

      // Same substring rule as lib/commands.mjs filterCommands, repeated here so
      // typing does not need a round trip. The entries themselves are not.
      const shown = useMemo(() => {
        const list = Array.isArray(commands) ? commands : []
        const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
        const matched = tokens.length
          ? list.filter((entry) => {
            const hay = [entry.id, entry.title, entry.summary].concat(entry.keywords || []).join(' ').toLowerCase()
            return tokens.every((token) => hay.includes(token))
          })
          : list
        return matched.slice(0, 40)
      }, [commands, query])

      useEffect(() => setCursor(0), [query])

      // Search only runs once the query is a question (two characters), and it is
      // debounced: the four endpoints share a 30-requests-a-minute budget.
      useEffect(() => {
        const text = query.trim()
        if (text.length < 2 || !scope) {
          setHits(null)
          return undefined
        }
        let alive = true
        const timer = setTimeout(() => {
          setHitsBusy(true)
          api('search', { scope, q: text, limit: 10 })
            .then((data) => {
              if (alive) setHits(data)
            })
            .catch((failure) => {
              if (alive) setHits({ error: failure instanceof Error ? failure.message : String(failure), items: [] })
            })
            .finally(() => {
              if (alive) setHitsBusy(false)
            })
        }, 350)
        return () => {
          alive = false
          clearTimeout(timer)
        }
      }, [api, query, scope])

      const pick = (entry) => {
        if (!entry) return
        onPick(entry)
        onClose()
      }

      const onKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          onClose()
        } else if (event.key === 'ArrowDown') {
          event.preventDefault()
          setCursor((value) => Math.min(shown.length - 1, value + 1))
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          setCursor((value) => Math.max(0, value - 1))
        } else if (event.key === 'Enter') {
          event.preventDefault()
          pick(shown[cursor])
        }
      }

      const hitItems = hits && Array.isArray(hits.items) ? hits.items : []

      return h('div', {
        style: { position: 'fixed', inset: 0, zIndex: 60, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', paddingTop: '10vh' },
        onMouseDown: onClose,
      },
        h('div', {
          style: { width: 'min(620px, 92vw)', maxHeight: '70vh', overflow: 'auto', background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 12, boxShadow: '0 18px 50px rgba(0,0,0,0.35)', padding: 12 },
          onMouseDown: (event) => event.stopPropagation(),
        },
          h('input', {
            style: S.input,
            autoFocus: true,
            value: query,
            placeholder: intent === 'search'
              ? t('搜索 issues / 仓库 / 提交 / 用户：先输入两个字')
              : intent === 'command'
                ? t('输入命令名，例如 status、publish、audit')
                : t('输入命令，或搜索：issues / 仓库 / 提交 / 用户'),
            onChange: (event) => setQuery(event.target.value),
            onKeyDown,
          }),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', margin: '8px 0 4px' } },
            scopes.map((key) =>
              h('button', {
                key,
                style: { ...S.button, padding: '1px 9px', fontSize: 11, ...(scope === key ? { borderColor: 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-brand-primary)' } : {}) },
                onClick: () => setScope(key),
              }, PALETTE_SCOPE_LABEL[key] || key)),
            h('span', { style: { ...S.meta, marginLeft: 'auto' } }, t('按 Esc 关闭')),
          ),
          commands === null
            ? h('p', { style: S.notice }, t('读取命令中…'))
            : shown.length
              ? shown.map((entry, index) =>
                h('div', {
                  key: entry.id,
                  style: { ...S.row, cursor: 'pointer', ...(index === cursor ? { background: 'var(--dsw-alias-bg-layer-2)' } : {}), flexDirection: 'column', alignItems: 'flex-start', gap: 2 },
                  onMouseEnter: () => setCursor(index),
                  onClick: () => pick(entry),
                },
                  h('div', { style: { display: 'flex', gap: 8, width: '100%', alignItems: 'baseline' } },
                    h('span', { style: { ...S.name, fontWeight: index === cursor ? 600 : 400 } }, entry.title),
                    h('span', { style: S.meta }, entry.group),
                  ),
                  h('div', { style: { ...S.meta, overflowWrap: 'anywhere', whiteSpace: 'normal' } }, entry.invocation || entry.tool),
                  entry.summary ? h('div', { style: { ...S.meta, opacity: 0.8, whiteSpace: 'normal', lineHeight: 1.5 } }, entry.summary) : null,
                ))
              : h('p', { style: S.notice }, query ? t('没有匹配的命令') : t('没有匹配的命令')),
          query.trim().length >= 2
            ? h('div', { style: { marginTop: 10, borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: 8 } },
              h('div', { style: { ...S.meta, marginBottom: 4 } },
                hitsBusy ? t('搜索中…') : hits && !hits.error ? tf(t('{0} 个结果（共 {1} 个）'), hitItems.length, hits.total) : '',
              ),
              hits && hits.error ? h('div', { style: S.warn }, hits.error) : null,
              hitItems.map((item, index) =>
                h('div', { key: `${index}-${item.htmlUrl || item.login || item.fullName || item.sha}`, style: { ...S.row, gap: 6 } },
                  h('span', { style: { ...S.name, whiteSpace: 'normal', overflowWrap: 'anywhere', fontSize: 12 } }, paletteHit(item, hits.scope)),
                  item.htmlUrl
                    ? h('a', { href: item.htmlUrl, target: '_blank', rel: 'noreferrer', style: { ...S.meta, color: 'var(--dsw-alias-brand-primary)' } }, t('打开'))
                    : null,
                )),
              hits && !hitsBusy && !hits.error && !hitItems.length ? h('p', { style: S.notice }, t('没有匹配的结果')) : null,
            )
            : null,
          h('p', { style: { ...S.notice, marginBottom: 0 } }, t('面板不能直接调用 Agent 工具：选中命令会打开对应页面，并给出 Agent 里的写法。')),
        ),
      )
    }

    /* ---- F1-3: destructive confirmation dialog ---------------------------
     * A destructive panel write takes two steps: a read-only preview from
     * `POST /github-console/api/preview` (no GitHub request, no audit), then an
     * explicit confirmation where the user types the exact confirmName the
     * preview returned. The write route enforces `confirm: true` + `confirmName`
     * on the server as well, so this dialog is a UX gate, never the only fence.
     */
