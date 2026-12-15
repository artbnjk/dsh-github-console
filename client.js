window.__ModuleLoader__.load({
  id: 'dsh-github-console',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback, useMemo } = React

    /* ---- privacy mode -------------------------------------------------
     * Publishing screenshots must not leak the machine's account name or the
     * plugins installed beside this one, so masking happens at render time and
     * the host can switch it on for a capture run.
     */
    const maskPath = (value) =>
      String(value || '')
        .replace(/[A-Za-z]:\\+Users\\+[^\\/]+/g, '~')
        .replace(/[A-Za-z]:\\+Documents(\\+[^\\/]+)*/g, '~/…')
        .replace(/\/(Users|home)\/[^/]+/g, '~')
    const maskName = (name) => (/^@local\//.test(String(name || '')) ? '@local/•••' : name)

    /* ---- localization ---------------------------------------------------
     * Source text is the key, so a missing dictionary degrades to readable
     * Chinese instead of blank labels. The dictionary itself lives in
     * locale/panel-en.json and is served by the Host half, which keeps this
     * file free of a second copy of every string.
     */
    const LOCALE_NS = 'dsh-github-console'
    // V-10: one flag, written once, so the first-visit card cannot come back on
    // every render or every reload.
    const ONBOARD_KEY = 'dsh-github-console.onboarded'
    const LOCALE_DICT_URL = '/github-console/locale/panel-en.json'
    let translate = (key) => key
    let localeRevision = 0
    const localeListeners = new Set()

    function tf(text, ...values) {
      return String(text).replace(/\{(\d+)\}/g, (match, index) => {
        const value = values[Number(index)]
        return value === undefined || value === null ? '' : String(value)
      })
    }

    function t(key) {
      return translate(key)
    }

    /* ---- host compatibility --------------------------------------------
     * Which tabs a missing host service actually breaks, so the status row says
     * more than "something is missing". tools is not listed: the Host half only
     * runs at all when the tools service exists.
     */
    function surfaceTabs(service) {
      return {
        credentials: [t('状态')],
        webServer: [t('面板')],
        workspaceRegistry: [t('发布')],
        pluginMarket: [t('市场')],
      }[service] || []
    }

    function compatText(compat) {
      if (!compat || !compat.version) return { text: t('尚未探测宿主版本'), warn: false }
      if (compat.supported === false) {
        return { text: tf(t('宿主版本不在支持范围内：{0}'), compat.version), warn: true }
      }
      const missing = Array.isArray(compat.missing) ? compat.missing : []
      if (!missing.length) return { text: tf(t('兼容 {0}'), compat.version), warn: false }
      const services = missing.map((item) => (item && item.service ? item.service : String(item || ''))).filter(Boolean)
      const tabs = [...new Set(missing.flatMap((item) => surfaceTabs(item && item.service)))]
      return {
        text: tf(t('缺少宿主服务：{0}（受影响页签：{1}）'), services.join(', ') || '-', tabs.join('、') || '-'),
        warn: true,
      }
    }

    function installLocale(ctx) {
      try {
        return installLocaleUnsafe(ctx)
      } catch {
        return () => {}
      }
    }

    function installLocaleUnsafe(ctx) {
      const service = ctx && ctx.locale
      if (!service || typeof service.register !== 'function' || typeof service.bind !== 'function') {
        return () => {}
      }
      try {
        translate = service.bind(LOCALE_NS)
      } catch {
        translate = (key) => key
      }
      const register = (dict) => {
        try {
          service.register(LOCALE_NS, 'en', dict)
        } catch {
          try {
            service.register(LOCALE_NS, { zh: {}, en: dict })
          } catch {
            /* keep the Chinese fallback */
          }
        }
        translate = service.bind(LOCALE_NS)
      }
      if (typeof fetch === 'function') {
        fetch(LOCALE_DICT_URL)
          .then((response) => (response && response.ok ? response.json() : null))
          .then((dict) => {
            if (dict && typeof dict === 'object') register(dict)
          })
          .catch(() => {})
      }
      if (typeof service.subscribe !== 'function') return () => {}
      const bump = () => {
        localeRevision += 1
        for (const listener of localeListeners) listener()
      }
      const unsubscribe = service.subscribe(bump)
      return typeof unsubscribe === 'function' ? unsubscribe : () => {}
    }

    /** Re-render slot content when the user switches language. */
    function useLocale() {
      const [, bump] = useState(0)
      useEffect(() => {
        const listener = () => bump((value) => value + 1)
        localeListeners.add(listener)
        return () => localeListeners.delete(listener)
      }, [])
      return localeRevision
    }

    // N-01: the bridge token arrives as an HttpOnly cookie that
    // `/github-console/bridge` sets, so this module normally never holds the value
    // — `same-origin` on each request is all it takes for the browser to attach it.
    //
    // **A real host broke that**: the panel runs in a surface with an opaque origin,
    // where a `SameSite=Strict` cookie is neither stored nor sent. The evidence was
    // `bridge.token ok=true` immediately followed by
    // `bridge.reject … cookie=absent cookieLen=0` for every route, i.e. a panel that
    // answered 401 on every page. So the token also exists in memory here, filled
    // only after the cookie path has already failed, from `/bridge/token` — a route
    // behind the same host fence, which is the same trust the cookie was meant to
    // add to. Cookie first, bearer as the fallback that keeps the panel alive.
    const bridgeAuth = { token: '' }

    function useBridge() {
      const [ready, setReady] = useState(false)
      useEffect(() => {
        let alive = true
        let tries = 0
        let timer
        const attempt = async () => {
          try {
            const response = await fetch('/github-console/bridge', { credentials: 'same-origin' })
            if (response.ok) {
              if (alive) setReady(true)
              return
            }
          } catch {
            /* the host is not serving the panel yet */
          }
          tries += 1
          // A cold host start can take a while (credential store + apply), and a
          // panel that gives up silently stays "unauthorized" until the user
          // reloads by hand — which is what happened on a real restart. 60 × 400 ms
          // is 24 s, and `makeApi` re-asks on its own after that.
          if (alive && tries <= 60) timer = setTimeout(attempt, 400)
        }
        attempt()
        return () => {
          alive = false
          clearTimeout(timer)
        }
      }, [])
      return ready
    }

    const CODE_HINT = {
      AUTH_MISSING: t('还没有可用的 GitHub App 或 installation'),
      AUTH_EXPIRED: t('凭据已失效，需要重新注册或安装 App'),
      SCOPE_DENIED: t('App 权限不足，到 GitHub 的 App 设置里补授权'),
      RATE_LIMITED: t('触发 GitHub 限流，稍后再试'),
      BRIDGE_UNAUTHORIZED: t('面板没拿到桥令牌'),
      NOT_FOUND: t('仓库或文件不存在，或未授权给当前 App'),
      REF_CONFLICT: t('远端文件已被修改，请重新读取后再提交'),
      INVALID: t('GitHub 拒绝了这次请求（参数或状态不合法）'),
    }

    function makeApi() {
      return async function call(route, body, method) {
        const send = () =>
          fetch(`/github-console/api/${route}`, {
            method: method || 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', ...(bridgeAuth.token ? { Authorization: `Bearer ${bridgeAuth.token}` } : {}) },
            body: method === 'GET' ? undefined : JSON.stringify(body || {}),
          })
        // Cookie first, then the fenced bearer token: the second attempt is the one
        // that works where the host refuses to store the cookie at all.
        const obtainBearer = async () => {
          try {
            const response = await fetch('/github-console/bridge/token', { credentials: 'same-origin' })
            if (!response.ok) return false
            // `text()` + parse rather than `.json()`: the rest of this module reads
            // bodies the same way, and a host stub without `.json()` must not be the
            // reason the panel goes dark.
            const raw = await response.text()
            const data = raw ? JSON.parse(raw) : null
            if (data && typeof data.token === 'string' && data.token.length >= 32) {
              bridgeAuth.token = data.token
              return true
            }
          } catch {
            /* the host is not serving yet */
          }
          return false
        }
        let response = await send()
        if (response.status === 401 && !bridgeAuth.token) {
          // The cookie is session-scoped and the stored token can be rotated, so a
          // 401 means "ask /bridge for a fresh cookie once", not "the user is out".
          await fetch('/github-console/bridge', { credentials: 'same-origin' }).catch(() => {})
          response = await send()
        }
        if (response.status === 401) {
          if (!bridgeAuth.token && (await obtainBearer())) response = await send()
          if (response.status === 401 && bridgeAuth.token) {
            // A rotated token: drop the held value, ask once more, then give up.
            bridgeAuth.token = ''
            if (await obtainBearer()) response = await send()
          }
          if (response.status === 401) {
            // Still refused: say what to do instead of showing the bare word
            // "unauthorized". The Host records `bridge.reject` rows with
            // presence-only detail, which is where the real answer lives.
            throw Object.assign(new Error(t('桥令牌没拿到：宿主可能刚重启，或浏览器拒收了这个 cookie。点右上角「刷新状态」再试；仍不行就重启 DeepSeek Harness。')), {
              code: 'BRIDGE_UNAUTHORIZED',
              status: 401,
            })
          }
        }
        const text = await response.text()
        let data = null
        try {
          data = text ? JSON.parse(text) : null
        } catch {
          data = { error: text }
        }
        if (!response.ok) {
          const code = data && data.code ? String(data.code) : ''
          const message = data && data.error ? String(data.error) : `HTTP ${response.status}`
          const hint = CODE_HINT[code]
          const failure = new Error(hint ? `${hint}：${message}` : message)
          failure.code = code
          failure.status = response.status
          throw failure
        }
        return data
      }
    }

    /* ---- F2: one-time nonce for destructive panel writes ----------------
     * Every destructive confirmation fetches a nonce bound to this exact final
     * payload, then submits that payload once with the nonce. The value lives
     * only in this call's local scope and is never retried automatically: an
     * expired/invalid nonce asks the user to close the dialog and confirm again.
     */
    function nonceErrorMessage(code) {
      if (code === 'NONCE_EXPIRED') return t('确认已过期，请关闭弹窗后重新点击并再次输入确认名')
      if (code === 'NONCE_INVALID') return t('确认校验失败（已使用或内容已变化），请关闭弹窗后重新点击并再次输入确认名')
      if (code === 'NONCE_REQUIRED') return t('本次提交缺少确认令牌，请关闭弹窗后重新点击并再次输入确认名')
      if (code === 'NONCE_ROUTE_NOT_ALLOWED') return t('该操作不支持面板一次性确认，已取消提交')
      return ''
    }

    async function confirmedWrite(api, route, args, confirmName) {
      const finalPayload = { ...(args || {}), confirm: true, confirmName }
      let issued
      try {
        issued = await api('write-nonce', { route: `/github-console/api/${route}`, body: finalPayload })
      } catch (failure) {
        const hint = nonceErrorMessage(failure && failure.code)
        if (hint) throw new Error(hint)
        throw failure
      }
      const nonce = issued && typeof issued.nonce === 'string' ? issued.nonce : ''
      if (!nonce) {
        throw new Error(t('没有拿到一次性确认令牌，操作未提交：请关闭弹窗后重新点击并再次输入确认名'))
      }
      try {
        return await api(route, { ...finalPayload, nonce })
      } catch (failure) {
        const hint = nonceErrorMessage(failure && failure.code)
        if (hint) throw new Error(hint)
        throw failure
      }
    }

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
    // [client-src/20-dialog.js] — assembled into client.js by scripts/build-client.mjs
    function undoCapabilityLabel(capability) {
      if (capability === 'full') return t('可撤销')
      if (capability === 'partial') return t('部分可撤销')
      if (capability === 'manual') return t('需手工补偿')
      return t('不可撤销')
    }

    function DestructiveConfirmDialog({ preview, expectedName, title, note, onCancel, onConfirm }) {
      const [value, setValue] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const data = preview || {}
      const undo = data.undo || {}
      const matched = Boolean(expectedName) && value.trim() === expectedName
      useEffect(() => {
        const onKeyDown = (event) => {
          if (String((event && event.key) || '') === 'Escape' && !busy) {
            event.preventDefault()
            onCancel()
          }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [busy, onCancel])
      const submit = async () => {
        if (busy || !matched) return
        setBusy(true)
        setError('')
        try {
          await onConfirm(value.trim())
          onCancel()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setBusy(false)
        }
      }
      return h('div', {
        style: { position: 'fixed', inset: 0, zIndex: 70, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', paddingTop: '10vh' },
        onMouseDown: () => { if (!busy) onCancel() },
        role: 'dialog',
        'aria-modal': true,
      },
        h('div', {
          style: { width: 'min(520px, 92vw)', maxHeight: '76vh', overflow: 'auto', background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 12, boxShadow: '0 18px 50px rgba(0,0,0,0.35)', padding: 16 },
          onMouseDown: (event) => event.stopPropagation(),
        },
          h('div', { style: { ...S.line, justifyContent: 'space-between' } },
            h('strong', { style: { fontSize: 14 } }, title || t('确认破坏性操作')),
            h('button', { style: { ...S.button, padding: '1px 9px', fontSize: 11 }, disabled: busy, onClick: onCancel }, t('关闭')),
          ),
          h('div', { style: S.line },
            h('span', { style: S.label }, t('动作')),
            h('span', { style: S.value }, `${data.tool || ''}${data.action ? `#${data.action}` : ''}` || '—'),
          ),
          h('div', { style: S.line },
            h('span', { style: S.label }, t('目标')),
            h('span', { style: S.value }, data.target || expectedName || '—'),
          ),
          h('div', { style: S.line },
            h('span', { style: S.label }, t('影响面')),
            h('span', { style: S.value }, data.impact || '—'),
          ),
          h('div', { style: S.line },
            h('span', { style: S.label }, t('可撤销性')),
            h('span', { style: S.value },
              h('strong', null, undoCapabilityLabel(undo.capability)),
              undo.hint ? h('span', { style: S.meta }, ` · ${undo.hint}`) : null,
            ),
          ),
          note ? h('p', { style: S.notice }, note) : null,
          h('p', { style: { ...S.warn, marginTop: 10 } }, tf(t('请输入确认名：{0}'), expectedName)),
          h('input', {
            style: S.input,
            value,
            disabled: busy,
            autoFocus: true,
            placeholder: tf(t('输入确认名（{0}）'), expectedName),
            onChange: (event) => setValue(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter' && matched && !busy) {
                event.preventDefault()
                void submit()
              }
            },
          }),
          error ? h('div', { style: S.error }, error) : null,
          h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 } },
            h('button', { style: S.button, disabled: busy, onClick: onCancel }, t('取消')),
            h('button', { style: S.danger, disabled: busy || !matched, onClick: () => void submit() }, busy ? t('执行中…') : t('确认执行')),
          ),
        ),
      )
    }

    /* ---- branches, tags and the repository record (F-03 / F-04) ----------
     * One page, three questions: what refs exist, what the branch rules require,
     * and what the repository record says. Every write here needs `confirm: true`
     * and the route refuses without it, exactly like the tool body — the panel is
     * a second front door to the same gate, not a bypass.
     *
     * The create card is the one place that must not pretend: an App installation
     * token cannot call POST /user/repos at all, so when the connection is an App
     * the card is **static text plus a link to the connection settings**. A greyed
     * button with a tooltip would suggest one missing permission, and the gap is
     * structural — the permission does not exist.
     */
    // [client-src/30-repo.js] — assembled into client.js by scripts/build-client.mjs
    function RepoGit({ api, repo, onOpenConnection, requestConfirm }) {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [note, setNote] = useState('')
      const [busy, setBusy] = useState('')
      const [protection, setProtection] = useState(null)
      const [branchDraft, setBranchDraft] = useState('')
      const [fromDraft, setFromDraft] = useState('')
      const [tagDraft, setTagDraft] = useState('')
      const [rename, setRename] = useState('')
      const [visibility, setVisibility] = useState('')
      const [createName, setCreateName] = useState('')
      const [createPrivate, setCreatePrivate] = useState(true)
      const [confirmDelete, setConfirmDelete] = useState(false)
      const owner = String(repo || '').split('/')[0] || ''
      const name = String(repo || '').split('/')[1] || ''

      const load = useCallback(async () => {
        if (!owner || !name) return
        setBusy('load')
        setError('')
        try {
          const result = await api('git', { owner, name, limit: 50 })
          setData(result)
          setRename(result.record.name)
          setVisibility(result.record.visibility)
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setBusy('')
        }
      }, [api, owner, name])

      useEffect(() => {
        void load()
      }, [load])

      const actWithError = async (label, route, body, done, confirmName) => {
        setBusy(label)
        setError('')
        setNote('')
        try {
          if (confirmName === undefined) await api(route, body)
          else await confirmedWrite(api, route, body, confirmName)
          setNote(done || '')
          await load()
          return { ok: true, error: '' }
        } catch (failure) {
          const message = failure instanceof Error ? failure.message : String(failure)
          setError(message)
          return { ok: false, error: message }
        } finally {
          setBusy('')
        }
      }

      const act = async (label, route, body, done) => (await actWithError(label, route, body, done)).ok

      // F1-3/F2: destructive writes open the preview dialog first; after the user
      // confirms, the final payload gets a one-time nonce and is submitted once.
      const confirmAct = (tool, action, args, label, route, done) => {
        void requestConfirm({
          tool,
          action,
          args,
          onConfirm: async (confirmName) => {
            const result = await actWithError(label, route, args, done, confirmName)
            if (!result.ok) throw new Error(result.error)
          },
        })
      }

      if (!owner || !name) return h('p', { style: S.notice }, t('先选一个仓库'))

      const record = data ? data.record : null
      const creation = data ? data.creation : null
      const branches = data && Array.isArray(data.branches) ? data.branches : []
      const tags = data && Array.isArray(data.tags) ? data.tags : []

      return h('div', null,
        error ? h('div', { style: S.error }, error) : null,
        note ? h('p', { style: S.notice }, note) : null,
        h('div', { style: S.card },
          h('div', { style: { ...S.line, justifyContent: 'space-between' } },
            h('strong', { style: { fontSize: 13 } }, repo),
            h('div', { style: { display: 'flex', gap: 6 } },
              record ? h('span', { style: S.badge(!record.archived) }, record.archived ? t('已归档') : record.visibility) : null,
              h('button', { style: S.button, disabled: busy === 'load', onClick: load }, busy === 'load' ? t('读取中…') : t('刷新')),
            ),
          ),
          record
            ? h('div', null,
              h('div', { style: S.line }, h('span', { style: S.label }, t('默认分支')), h('span', { style: S.value }, record.defaultBranch)),
              h('div', { style: S.line }, h('span', { style: S.label }, t('可见性')), h('span', { style: S.value }, record.visibility)),
            )
            : h('p', { style: S.notice }, t('读取中…')),
        ),

        // F-03: the gap, stated as a fact.
        data && creation && !creation.allowed
          ? h('div', { style: S.card },
            h('strong', { style: { fontSize: 13 } }, t('创建个人仓库：需要 PAT')),
            h('p', { style: S.warn }, creation.reason),
            h('p', { style: S.notice }, creation.remedy),
            h('div', { style: { display: 'flex', gap: 6, marginTop: 4 } },
              h('button', { style: S.primary, onClick: onOpenConnection }, t('去连接方式设置')),
              // The tool still answers honestly when called with an App connection,
              // so the working path is one click away.
              h('a', { href: 'https://github.com/new', target: '_blank', rel: 'noreferrer', style: { ...S.button, textDecoration: 'none', alignSelf: 'center' } }, t('在 GitHub 上新建')),
            ),
          )
          : data
            ? h('div', { style: S.card },
              h('strong', { style: { fontSize: 13 } }, t('创建个人仓库')),
              h('p', { style: S.notice }, tf(t('当前连接是 {0}，可以创建个人仓库；创建后会出现在 App 的可见列表里之前，先在 GitHub 上安装 App。'), creation ? creation.kind : '')),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                h('input', { style: { ...S.input, flex: 1, minWidth: 140 }, value: createName, placeholder: t('仓库名'), onChange: (event) => setCreateName(event.target.value) }),
                h('label', { style: { ...S.meta, display: 'flex', gap: 4, alignItems: 'center' } },
                  h('input', { type: 'checkbox', checked: createPrivate, onChange: (event) => setCreatePrivate(event.target.checked) }),
                  t('私有'),
                ),
                h('button', {
                  style: S.primary,
                  disabled: busy === 'create',
                  onClick: () => act('create', 'repo/create', { name: createName.trim(), private: createPrivate, confirm: true }, t('仓库已创建')),
                }, busy === 'create' ? t('创建中…') : t('创建')),
              ),
            )
            : null,

        h('div', { style: S.card },
          h('strong', { style: { fontSize: 13 } }, tf(t('分支（{0}）'), String(branches.length))),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', margin: '6px 0' } },
            h('input', { style: { ...S.input, flex: 1, minWidth: 120 }, value: branchDraft, placeholder: t('新分支名'), onChange: (event) => setBranchDraft(event.target.value) }),
            h('input', { style: { ...S.input, flex: 1, minWidth: 120 }, value: fromDraft, placeholder: t('从哪个分支（默认分支留空）'), onChange: (event) => setFromDraft(event.target.value) }),
            h('button', {
              style: S.button,
              disabled: busy === 'branch-create',
              onClick: () => act('branch-create', 'git/branch/create', { owner, name, branch: branchDraft.trim(), from: fromDraft.trim() }, t('分支已创建')),
            }, busy === 'branch-create' ? t('创建中…') : t('创建分支')),
          ),
          branches.map((item) =>
            h('div', { key: item.name, style: { ...S.row, gap: 6 } },
              h('span', { style: S.name }, item.name),
              item.name === (record && record.defaultBranch) ? h('span', { style: S.badge(true) }, t('默认')) : null,
              item.protected ? h('span', { style: S.badge(false) }, t('受保护')) : null,
              h('button', {
                style: { ...S.button, padding: '1px 8px', fontSize: 11 },
                disabled: busy === 'protection',
                onClick: async () => {
                  setBusy('protection')
                  setError('')
                  try {
                    setProtection(await api('git/protection', { owner, name, branch: item.name }))
                  } catch (failure) {
                    setError(failure instanceof Error ? failure.message : String(failure))
                  } finally {
                    setBusy('')
                  }
                },
              }, t('保护详情')),
              item.name === (record && record.defaultBranch)
                ? null
                : h('button', {
                  style: { ...S.button, padding: '1px 8px', fontSize: 11 },
                  disabled: busy === 'default-branch',
                  onClick: () => confirmAct('gh_repos', 'default-branch', { owner, name, branch: item.name }, 'default-branch', 'git/default-branch', t('默认分支已切换')),
                }, t('设为默认')),
              item.name === (record && record.defaultBranch)
                ? null
                : h('button', {
                  style: { ...S.danger, padding: '1px 8px', fontSize: 11 },
                  disabled: busy === 'branch-delete',
                  onClick: () => confirmAct('gh_repos', 'branch-delete', { owner, name, branch: item.name }, 'branch-delete', 'git/branch/delete', t('分支已删除（提交仍在，可按 sha 找回）')),
                }, t('删除')),
            ),
          ),
          protection
            ? h('p', { style: S.notice },
              protection.protected === true
                ? tf(t('{0} 的保护：必需评审 {1} 人，必需检查 {2}，管理员也受限：{3}'),
                  protection.branch,
                  String(protection.requiredReviews === null ? '—' : protection.requiredReviews),
                  (protection.requiredChecks || []).join(', ') || '—',
                  protection.enforceAdmins ? t('是') : t('否'))
                : protection.protected === false
                  ? tf(t('{0} 没有保护规则'), protection.branch)
                  : tf(t('读不到 {0} 的保护规则：{1}'), protection.branch, protection.error || ''),
            )
            : null,
        ),

        h('div', { style: S.card },
          h('strong', { style: { fontSize: 13 } }, tf(t('标签（{0}）'), String(tags.length))),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', margin: '6px 0' } },
            h('input', { style: { ...S.input, flex: 1, minWidth: 120 }, value: tagDraft, placeholder: t('新标签名，例如 v1.0.1'), onChange: (event) => setTagDraft(event.target.value) }),
            h('button', {
              style: S.button,
              disabled: busy === 'tag-create',
              onClick: () => act('tag-create', 'git/tag/create', { owner, name, tag: tagDraft.trim() }, t('标签已创建')),
            }, busy === 'tag-create' ? t('创建中…') : t('创建标签')),
          ),
          tags.length
            ? tags.map((item) =>
              h('div', { key: item.name, style: { ...S.row, gap: 6 } },
                h('span', { style: S.name }, item.name),
                h('span', { style: S.meta }, String(item.sha || '').slice(0, 7)),
                h('button', {
                  style: { ...S.danger, padding: '1px 8px', fontSize: 11 },
                  disabled: busy === 'tag-delete',
                  onClick: () => confirmAct('gh_repos', 'tag-delete', { owner, name, tag: item.name }, 'tag-delete', 'git/tag/delete', t('标签已删除')),
                }, t('删除')),
              ),
            )
            : h('p', { style: S.notice }, t('没有标签')),
        ),

        h('div', { style: S.card },
          h('strong', { style: { fontSize: 13 } }, t('仓库设置')),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', margin: '6px 0' } },
            h('input', { style: { ...S.input, flex: 1, minWidth: 120 }, value: rename, placeholder: t('新仓库名'), onChange: (event) => setRename(event.target.value) }),
            h('input', { style: { ...S.input, flex: 1, minWidth: 120 }, value: visibility, placeholder: t('public / private / internal'), onChange: (event) => setVisibility(event.target.value) }),
            h('button', {
              style: S.button,
              disabled: busy === 'update',
              onClick: () => {
                const patch = { owner, name }
                if (rename && rename !== name) patch.newName = rename
                if (visibility && visibility !== (record && record.visibility)) patch.visibility = visibility
                void requestConfirm({
                  tool: 'gh_repos',
                  action: 'update',
                  args: patch,
                  onConfirm: async (confirmName) => {
                    const result = await actWithError('update', 'repo/update', patch, t('仓库设置已更新'), confirmName)
                    if (!result.ok) throw new Error(result.error)
                    // A rename moves the repository, so the page has to follow it.
                    if (patch.newName) setNote(tf(t('仓库已改名为 {0}，重新选一次仓库即可继续'), patch.newName))
                  },
                })
              },
            }, busy === 'update' ? t('保存中…') : t('保存改名 / 可见性')),
            record
              ? h('button', {
                style: S.button,
                disabled: busy === 'update',
                onClick: () => {
                  const patch = { owner, name, archived: !record.archived }
                  void requestConfirm({
                    tool: 'gh_repos',
                    action: 'update',
                    args: patch,
                    onConfirm: async (confirmName) => {
                      const result = await actWithError('update', 'repo/update', patch, record.archived ? t('已取消归档') : t('已归档'), confirmName)
                      if (!result.ok) throw new Error(result.error)
                    },
                  })
                },
              }, record.archived ? t('取消归档') : t('归档'))
              : null,
          ),
          h('p', { style: S.notice }, t('归档把仓库变成只读并隐藏它的写入入口；取消归档是同一句话的反向操作，所以只要求一次确认。')),
          confirmDelete
            ? h('div', null,
              h('p', { style: S.warn }, tf(t('删除 {0} 会移除仓库、issue、PR 与所有分支引用；本面板和插件都没有撤销。'), repo)),
              h('div', { style: { display: 'flex', gap: 8 } },
                h('button', {
                  style: S.danger,
                  disabled: busy === 'delete',
                  onClick: () => confirmAct('gh_repos', 'delete', { owner, name }, 'delete', 'repo/delete', t('仓库已删除')),
                }, busy === 'delete' ? t('删除中…') : t('确认删除仓库')),
                h('button', { style: S.button, onClick: () => setConfirmDelete(false) }, t('取消')),
              ),
            )
            : h('button', { style: S.danger, onClick: () => setConfirmDelete(true) }, t('删除仓库…')),
        ),
      )
    }

    /* F-09b: one repository's working tree, read from `.git/` on this machine.
     *
     * Three groups — staged / not staged / untracked — and one file at a time as
     * two columns, left old and right new, with line numbers. The rows come from
     * lib/git-diff.mjs already aligned, so the panel renders two columns instead
     * of parsing a unified patch it did not write.
     *
     * The one rule this view must not break: **`checked: false` is not "clean".**
     * When the host has no working directory, the directory has no `.git`, or the
     * repository is bare, the answer is "this directory was never compared" — and
     * that has to be said in words. A greyed-out button with a tooltip would read
     * as "one permission missing" instead of "nobody looked", which is the exact
     * confusion the dirty gate was built to avoid (0007 §4.2).
     */
    function localReasonLabel(reason) {
      if (reason === 'no-root') return t('宿主没有给出工作目录，绑定里也没有填')
      if (reason === 'no-git') return t('这个目录里没有 .git')
      if (reason === 'bare') return t('这是个裸仓库，没有工作树可比')
      return reason || t('未知')
    }

    function localStatusLabel(status) {
      return { added: t('新增'), modified: t('已改动'), deleted: t('已删除'), untracked: t('未跟踪') }[status] || status
    }

    /** The left/right column titles depend on which two copies were compared. */
    function localSideLabels(group) {
      // 'HEAD' is a git name, not a word: it stays untranslated on purpose.
      if (group === 'staged') return ['HEAD', t('索引')]
      if (group === 'changes') return [t('索引'), t('工作区')]
      return [t('（不存在）'), t('工作区')]
    }

    function DiffCell({ side, tone }) {
      const background = tone === 'del' ? 'rgba(214,80,80,0.12)' : tone === 'add' ? 'rgba(60,160,110,0.14)' : 'transparent'
      return h(
        'td',
        { style: { padding: '0 6px', verticalAlign: 'top', background, width: '50%', borderRight: '1px solid var(--dsw-alias-border-l1)' } },
        h('span', { style: { color: 'var(--dsw-alias-label-secondary)', userSelect: 'none', marginRight: 6, display: 'inline-block', minWidth: 26, textAlign: 'right' } },
          side ? String(side.line) : ''),
        h('span', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, side ? side.text : ''),
      )
    }

    function SideBySide({ diff }) {
      return h('div', { style: { ...S.card, padding: 0, overflow: 'auto', maxHeight: 480 } },
        h('table', { style: { width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12, lineHeight: 1.55 } },
          h('tbody', null, diff.rows.map((row, index) =>
            h('tr', { key: index },
              h(DiffCell, { side: row.left, tone: row.type === 'del' ? 'del' : '' }),
              h(DiffCell, { side: row.right, tone: row.type === 'add' ? 'add' : '' }),
            ),
          )),
        ),
      )
    }

    function RepoLocal({ api }) {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')
      const [picked, setPicked] = useState(null)
      const [file, setFile] = useState(null)

      const load = useCallback(async () => {
        if (!api) return
        setBusy('load')
        setError('')
        try {
          setData(await api('local', { what: 'status' }))
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
          setData(null)
        } finally {
          setBusy('')
        }
      }, [api])

      useEffect(() => {
        void load()
      }, [load])

      const openFile = async (group, path) => {
        setPicked({ group, path })
        setFile(null)
        setBusy('diff')
        setError('')
        try {
          setFile(await api('local', { what: 'diff', group, path }))
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setBusy('')
        }
      }

      const groups = data && data.groups ? data.groups : { staged: [], changes: [], untracked: [] }
      const list = [
        ['staged', tf(t('已暂存（{0}）'), String((groups.staged || []).length)), groups.staged || []],
        ['changes', tf(t('未暂存（{0}）'), String((groups.changes || []).length)), groups.changes || []],
        ['untracked', tf(t('未跟踪（{0}）'), String((groups.untracked || []).length)), groups.untracked || []],
      ]
      const sideLabels = picked ? localSideLabels(picked.group) : ['', '']

      return h('div', null,
        error ? h('div', { style: S.error }, error) : null,
        h('div', { style: S.card },
          h('div', { style: { ...S.line, justifyContent: 'space-between' } },
            h('strong', { style: { fontSize: 13 } }, t('本地改动')),
            h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
              data
                ? h('span', { style: S.badge(Boolean(data.checked)) }, data.checked ? t('已校验') : t('未校验'))
                : null,
              h('button', { style: S.button, disabled: busy === 'load', onClick: load }, busy === 'load' ? t('读取中…') : t('刷新')),
            ),
          ),
          data && data.root
            ? h('div', { style: S.line },
              h('span', { style: S.label }, t('目录')),
              h('span', { style: S.value }, maskPath(data.root)))
            : null,
          h('p', { style: S.notice }, t('这一页读的是「当前仓库」绑定的目录（没绑定时用宿主默认工作目录），与文件页里选中的仓库无关。')),
          // The distinction the whole gate rests on, spelled out rather than implied.
          data === null
            ? h('p', { style: S.notice }, t('读取中…'))
            : data.checked === true
              ? h('p', { style: S.notice }, t('已读过这个目录的 .git/：下面三组就是它现在的状态。'))
              : h('p', { style: S.warn },
                tf(t('这个目录没有做工作区校验（{0}）：{1}'), data.reason || t('未知'), localReasonLabel(data.reason)),
                h('br'),
                t('未校验不等于干净：这一页没有读过工作树，别把它当成「检查过，没问题」。')),
          data && data.present
            ? h('div', null,
              h('div', { style: S.line },
                h('span', { style: S.label }, t('分支')),
                h('span', { style: S.value },
                  data.head.detached ? t('HEAD 不在任何分支上（detached）') : data.head.branch || t('未知'),
                  h('span', { style: S.meta }, ` · ${String(data.head.sha || '').slice(0, 7)}`)),
              ),
              h('div', { style: S.line },
                h('span', { style: S.label }, t('领先 / 落后')),
                h('span', { style: S.value },
                  data.ahead === null || data.behind === null
                    ? t('未知（没有远端跟踪分支，或提交图太深）')
                    : tf(t('领先 {0} · 落后 {1}'), String(data.ahead), String(data.behind)))),
              data.operations && data.operations.length
                ? h('p', { style: S.warn }, tf(t('进行中：{0}'), data.operations.map((item) => item.name).join(', ')))
                : null,
              data.lock ? h('p', { style: S.warn }, t('index.lock 存在：可能有另一个 git 进程正在写索引')) : null,
              data.skipped && data.skipped.length
                ? h('p', { style: S.notice }, tf(t('已跳过（子模块 / skip-worktree）：{0}'), data.skipped.map((item) => item.path).join(', ')))
                : null,
            )
            : null,
        ),

        // Only a *checked* answer has groups to show. A bare repository answers
        // `present: true, checked: false` with three empty lists because there is
        // no worktree to walk — rendering those would print "没有改动" three times
        // directly under "未校验不等于干净", which is the one thing this page may
        // not do: present "nothing was checked" as "checked, nothing there".
        data && data.present && data.checked === true
          ? h('div', null, list.map(([key, title, items]) =>
            h('div', { key, style: S.card },
              h('strong', { style: { fontSize: 13 } }, title),
              items.length
                ? items.map((item) =>
                  h('div', {
                    key: `${key}:${item.path}`,
                    style: {
                      ...S.row,
                      cursor: 'pointer',
                      background: picked && picked.path === item.path && picked.group === key ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
                    },
                    onClick: () => openFile(key, item.path),
                  },
                    h('span', { style: S.name }, item.path),
                    h('span', { style: S.meta }, localStatusLabel(item.status)),
                  ),
                )
                : h('p', { style: S.notice }, t('没有改动')),
            ),
          ))
          : null,

        picked
          ? h('div', { style: S.card },
            h('div', { style: { ...S.line, justifyContent: 'space-between' } },
              h('strong', { style: { fontSize: 13 } }, picked.path),
              h('span', { style: S.meta }, busy === 'diff' ? t('读取 diff 中…') : tf(t('左：{0} · 右：{1}'), sideLabels[0], sideLabels[1])),
            ),
            file && file.missing
              ? h('p', { style: S.warn }, t('这个文件不在刚才读到的那一组里，可能已经被改动，刷新再看。'))
              : file && file.diff
                ? file.diff.binary
                  ? h('p', { style: S.notice }, t('二进制文件，不做行比对'))
                  : file.diff.tooLarge
                    ? h('p', { style: S.warn },
                      file.diff.reason === 'edits'
                        ? tf(t('差异过多未逐行比对：超过 {0} 处改动'), String(file.diff.limit))
                        : file.diff.reason === 'lines'
                          ? tf(t('文件过大未比对：{0} 行，上限 {1}'), String(file.diff.lines), String(file.diff.limit))
                          : tf(t('文件过大未比对：{0} 字节，上限 {1}'), String(file.diff.bytes), String(file.diff.limit)),
                      h('br'),
                      t('未比对不等于相同：这一页没有比较内容。'))
                    : h('div', null,
                      h('p', { style: S.notice }, tf(t('新增 {0} 行 · 删除 {1} 行'), String(file.diff.counts.add), String(file.diff.counts.del))),
                      file.diff.identical
                        ? h('p', { style: S.notice }, t('两侧内容相同'))
                        : h(SideBySide, { diff: file.diff }),
                    )
                : h('p', { style: S.notice }, t('读取 diff 中…')),
          )
          : h('p', { style: S.notice }, t('点一个文件看并排 diff')),
      )
    }

    // [client-src/40-console-state.js] — assembled into client.js by scripts/build-client.mjs
    function Console() {
      useLocale()
      const bridgeReady = useBridge()
      const api = useMemo(() => (bridgeReady ? makeApi() : null), [bridgeReady])
      const [view, setView] = useState('overview')
      const [sub, setSub] = useState('conn')
      // Declared here, above the auto-load effect that lists it as a dependency:
      // `repoRef()` needs `status` (the installation account) to name a repository,
      // so a tab switched before the first status answer must load once it arrives —
      // and a dependency array is evaluated when the hook is called, which puts a
      // later `const` in its temporal dead zone (the 41→18 lesson at line 1271).
      const [status, setStatus] = useState(null)
      // F1-3: the destructive confirmation dialog. Declared above every effect
      // (TDZ rule) and rendered from the main component return below; `null` means
      // no dialog, otherwise it carries the read-only preview and the write callback.
      const [confirmFlow, setConfirmFlow] = useState(null)
      // The host can ask for a view (documentation screenshots); a user click wins
      // because we only react when the nonce changes.
      const uiNonce = useRef(0)
      useEffect(() => {
        if (!api) return undefined
        let alive = true
        const poll = () => {
          api('ui', {})
            .then((state) => {
              if (!alive || !state) return
              if (state.privacy === true) setPrivacy(true)
              if (state.nonce && state.nonce !== uiNonce.current) {
                uiNonce.current = state.nonce
                if (state.view) setView(state.view)
                // An empty `sub` means "the tool asked for a view that has no
                // sub-page"; fall back to the first settings page rather than
                // leaving the previous one on screen.
                if (typeof state.sub === 'string') setSub(state.sub || 'conn')
                // F-12: the repository sub-page. The host window refuses synthetic
                // input, so this is the only way a screenshot can show 讨论 (or any
                // other tab) — the same reason `view` exists at all.
                if (typeof state.tab === 'string' && state.tab) setRepoTab(state.tab)
              }
            })
            .catch(() => {})
        }
        poll()
        const timer = setInterval(poll, 1500)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [api])
      // V-03: the board used to be its own top-level view, which made it look like
      // a second inbox. It is an Issue/PR overview of one repository, so it lives
      // under the repositories view as a sub-page next to the file browser.
      //
      // Declared here, above its first use: the auto-load effect below lists it as
      // a dependency, and a dependency array is evaluated *when the hook is called*.
      // A `const` declared sixty lines further down is still in its temporal dead
      // zone at that point, so `[view, sub, api, repoTab]` threw on every render —
      // and no parse-only check can see a TDZ.
      const [repoTab, setRepoTab] = useState('files')
      // Opening a view loads its own data: a page that arrives empty looks broken,
      // and it is what makes host-driven screenshots meaningful.
      useEffect(() => {
        if (!api) return
        try {
          if (view === 'repos' && !reposLoaded) loadRepos()
          // The board is a sub-page of the repositories view (V-03), so it opens
          // with that view rather than with a view of its own.
          else if (view === 'repos' && repoTab === 'board' && !boardData) loadBoard()
          else if (view === 'repos' && repoTab === 'discussions' && !discussionsData) loadDiscussions()
          else if (view === 'inbox' && !inbox.issues) loadInbox()
          else if (view === 'activity' && !activity) loadActivity()
          else if (view === 'settings' && sub === 'audit' && !audit) loadAudit('all')
          else if (view === 'settings' && sub === 'publish' && !readiness) checkReadiness()
          else if (view === 'settings' && sub === 'approve' && !proposals) loadProposals()
        } catch {
          /* a failed auto-load must not break the panel */
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [view, sub, api, repoTab, status])

      const revealRequested = useRef(false)
      useEffect(() => {
        if (!api || revealRequested.current) return
        revealRequested.current = true
        api('ui', {}).catch(() => {})
      }, [api])
      const { busy, error, setError, run, runSilent, runChecked } = useAsync()
      // F-01: the palette is a keyboard surface, not a tab — it opens over
      // whatever page is showing and closes back to it.
      const [palette, setPalette] = useState(false)
      // F-16: the keyboard layer's own state. Declared before the handler below so
      // the handler reads refs rather than a `const` that is still in its temporal
      // dead zone — that TDZ is the failure that took the whole panel down once.
      const [help, setHelp] = useState(false)
      const [paletteIntent, setPaletteIntent] = useState('')
      const [listCursor, setListCursor] = useState(0)
      const cursorRef = useRef(0)
      const keyboard = useRef({ pulls: [], openPull: null })
      useEffect(() => {
        cursorRef.current = listCursor
      }, [listCursor])
      useEffect(() => {
        const onKeyDown = (event) => {
          const key = String(event.key || '')
          const lower = key.toLowerCase()
          const inField = Boolean(event.target && /^(input|textarea|select)$/i.test(String(event.target.tagName || '')))
          if ((event.metaKey || event.ctrlKey) && lower === 'k') {
            event.preventDefault()
            setPaletteIntent('')
            setPalette(true)
            return
          }
          if (lower === 'escape') {
            setPalette(false)
            setHelp(false)
            return
          }
          // A shortcut must never eat a keystroke meant for a text field.
          if (inField || event.metaKey || event.ctrlKey || event.altKey) return
          if (key === '?') {
            event.preventDefault()
            setHelp(true)
            return
          }
          if (key === ':') {
            event.preventDefault()
            setPaletteIntent('command')
            setPalette(true)
            return
          }
          if (key === '/') {
            event.preventDefault()
            setPaletteIntent('search')
            setPalette(true)
            return
          }
          const pulls = keyboard.current.pulls || []
          if (lower === 'j' || lower === 'k') {
            if (!pulls.length) return
            event.preventDefault()
            setListCursor((value) => Math.max(0, Math.min(pulls.length - 1, value + (lower === 'j' ? 1 : -1))))
            return
          }
          if (key === 'Enter' && pulls.length && keyboard.current.openPull) {
            event.preventDefault()
            const entry = pulls[Math.max(0, Math.min(pulls.length - 1, cursorRef.current))]
            if (entry) keyboard.current.openPull(entry.number)
          }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [])
      // Keeping the previous sub-page when the command has none is deliberate: a
      // `gh_audit` command opened from settings → audit should not bounce the
      // user back to 连接方式.
      const pickCommand = useCallback((entry) => {
        if (!entry || !entry.view) return
        setView(entry.view)
        if (entry.view === 'settings' && entry.sub) setSub(entry.sub)
      }, [])

      const [repos, setRepos] = useState([])
      const [repoQuery, setRepoQuery] = useState('')
      const [selectedRepo, setSelectedRepo] = useState('')
      const [tree, setTree] = useState(null)
      const [file, setFile] = useState(null)
      const [fileError, setFileError] = useState('')
      const [editing, setEditing] = useState(false)
      const [draft, setDraft] = useState('')
      const [commitMessage, setCommitMessage] = useState('')

      const [inbox, setInbox] = useState({ issues: null, pulls: null, runs: null, errors: [] })
      const [pullDetail, setPullDetail] = useState(null)
      const [commentDraft, setCommentDraft] = useState('')
      const [reviewNote, setReviewNote] = useState('')
      const [inlineTarget, setInlineTarget] = useState('')
      const [runLog, setRunLog] = useState(null)
      const [searchQuery, setSearchQuery] = useState('')
      const [searchResults, setSearchResults] = useState(null)
      const [commits, setCommits] = useState(null)
      const [notifications, setNotifications] = useState(null)
      const [audit, setAudit] = useState(null)
      const [auditFilter, setAuditFilter] = useState('all')
      const [selected, setSelected] = useState({})
      const [batchResult, setBatchResult] = useState(null)
      const [boardData, setBoardData] = useState(null)
      // F-12: the forum, as its own sub-page of the repositories view. Reads only —
      // posting, marking an answer and closing are tool calls, where the approval
      // gate can see them; the panel deliberately offers no write that would bypass it.
      const [discussionsData, setDiscussionsData] = useState(null)
      // V-05: the activity view used to render the board's statistics, which is
      // why the name kept misleading people. It now reads GitHub's repository
      // event feed — a different question from the audit trail under settings.
      const [activity, setActivity] = useState(null)
      const [privacy, setPrivacy] = useState(false)
      // V-10: publishing moved under settings (V-06), so the first visit to
      // settings says so once. Storage is read and written defensively — a
      // blocked localStorage must cost the card, not the panel.
      const [onboarded, setOnboarded] = useState(() => {
        try {
          return typeof window === 'undefined' || window.localStorage.getItem(ONBOARD_KEY) === '1'
        } catch {
          return true
        }
      })
      const dismissOnboarding = useCallback(() => {
        setOnboarded(true)
        try {
          window.localStorage.setItem(ONBOARD_KEY, '1')
        } catch {
          /* a blocked storage only means the card shows again next time */
        }
      }, [])

      const [publishDir, setPublishDir] = useState('')
      const [report, setReport] = useState(null)
      const [job, setJob] = useState(null)

      const [probeName, setProbeName] = useState('')
      const [probeVersion, setProbeVersion] = useState('')
      const [probe, setProbe] = useState(null)
      const [npmRun, setNpmRun] = useState(null)
      const [npmState, setNpmState] = useState(null)
      const [releaseAsset, setReleaseAsset] = useState(null)
      const [readiness, setReadiness] = useState(null)
      const [marketIndex, setMarketIndex] = useState(null)
      const [marketAttach, setMarketAttach] = useState(null)
      const [reposLoaded, setReposLoaded] = useState(false)
      const [reposTotal, setReposTotal] = useState(0)
      const [patInput, setPatInput] = useState('')
      const [authBusy, setAuthBusy] = useState('')
      const [authMessage, setAuthMessage] = useState('')
      const [device, setDevice] = useState(null)
      const [setupUrl, setSetupUrl] = useState('')
      const [discovered, setDiscovered] = useState(null)
      const [discoverError, setDiscoverError] = useState('')
      const [discoverRoot, setDiscoverRoot] = useState('')
      const [repoTarget, setRepoTarget] = useState('')
      const [repoTargetEdited, setRepoTargetEdited] = useState(false)
      const [preflightingDir, setPreflightingDir] = useState('')
      const [showAdvanced, setShowAdvanced] = useState(false)
      const [publishBranch, setPublishBranch] = useState('')
      const [publishNotes, setPublishNotes] = useState('')
      const [proposals, setProposals] = useState(null)
      // 0007: the bound repository comes back on gh_status, so the card reads the
      // same snapshot the agent sees instead of asking a second route.
      const workspace = status && status.workspace ? status.workspace : null
      const [wsOwner, setWsOwner] = useState('')
      const [wsName, setWsName] = useState('')
      // F-09b: the directory the dirty gate reads. It has to be typed here because
      // the host's `workingDirectory.defaultDirectory` is a property lib/compat.mjs
      // does not declare (its surface is `get`), so a host that implements only what
      // it declared leaves the gate with no root at all — `checked: false` forever.
      const [wsRoot, setWsRoot] = useState('')
      const [wsVerdict, setWsVerdict] = useState(null)
      const [wsBusy, setWsBusy] = useState('')

      const bindWorkspace = async () => {
        setWsBusy('bind')
        setWsVerdict(null)
        try {
          const bound = await api('workspace/bind', { owner: wsOwner, name: wsName, gitRoot: wsRoot.trim() })
          setWsVerdict(bound)
          setWsOwner('')
          setWsName('')
          setWsRoot('')
          await refreshStatus()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setWsBusy('')
        }
      }

      const clearWorkspace = async () => {
        setWsBusy('clear')
        try {
          await api('workspace/clear', {})
          await refreshStatus()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setWsBusy('')
        }
      }

      const refreshStatus = useCallback(async () => {
        if (!api) return
        const next = await run('status', () => api('status'))
        if (next) setStatus(next)
      }, [api, run])

      // Background poll: silent, so it never clears a failure banner or unlocks
      // a button whose action is still in flight.
      const refreshStatusSilently = useCallback(async () => {
        if (!api) return
        const next = await runSilent(() => api('status'))
        if (next) setStatus(next)
      }, [api, runSilent])

      useEffect(() => {
        if (!api) return
        void refreshStatus()
      }, [api, refreshStatus])

      // Re-attach to a publish job that was still running when the panel unmounted.
      useEffect(() => {
        if (!api) return
        void (async () => {
          const data = await runSilent(() => api('publish/jobs'))
          const items = data && Array.isArray(data.items) ? data.items : []
          const latest = items[items.length - 1]
          if (latest) setJob(latest)
        })()
      }, [api, runSilent])

      // Local discovery needs no GitHub sign-in, so the panel has something
      // useful to show on first open even before an App exists.
      useEffect(() => {
        if (!api) return
        let cancelled = false
        void (async () => {
          const data = await runSilent(() => api('discover'))
          if (cancelled) return
          if (!data) {
            setDiscoverError(t('扫描失败：Host 没有返回结果。可以在卡片里手填一个父目录再试。'))
            return
          }
          setDiscovered(data)
          const first = data.items && data.items[0]
          if (first) {
            setPublishDir((current) => current || first.dir)
            setRepoTarget((current) => (current || repoTargetEdited ? current : first.suggestedRepo))
            setProbeName((current) => current || first.name)
          }
        })()
        return () => {
          cancelled = true
        }
      }, [api, runSilent, repoTargetEdited])

      // Poll fast while the chain is incomplete, and slowly afterwards so an
      // uninstall on GitHub is noticed instead of freezing the panel at 已连接.
      useEffect(() => {
        if (!api) return undefined
        const interval = status && status.installation ? 30000 : 5000
        const timer = setInterval(() => {
          void refreshStatusSilently()
        }, interval)
        return () => clearInterval(timer)
      }, [api, status, refreshStatusSilently])

      if (!api) {
        return h('div', { style: S.inner },
          h('h2', { style: S.title }, t('GitHub 控制台')),
          h('p', { style: S.error }, t('面板桥未注入：刷新页面（Ctrl+R）。若仍然如此，插件 Host 未激活或 webServer 未就绪。')),
        )
      }
      // F1-3: fetch the read-only preview for a destructive write and open the
      // confirmation dialog. A missing confirmName fails closed: the action is
      // never submitted without the exact phrase the server expects.
      const requestConfirm = async (spec) => {
        if (!api || !spec) return
        setError('')
        try {
          const preview = await api('preview', { tool: spec.tool, action: spec.action, args: spec.args })
          const expected = preview && preview.confirm ? String(preview.confirm.confirmName || '') : ''
          if (!expected) {
            setError(t('预览没有返回确认名，操作已取消'))
            return
          }
          setConfirmFlow({
            preview,
            expectedName: expected,
            title: spec.title || '',
            note: spec.note || '',
            onConfirm: spec.onConfirm,
          })
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      }

      const loadRepos = () => run('repos', async () => {
        const data = await api('repos', { q: repoQuery })
        setRepos(data.items || [])
        setReposTotal(data.total || 0)
        setReposLoaded(true)
        return data
      })

      const openRepo = (fullName) => {
        const [owner, name] = String(fullName).split('/')
        setSelectedRepo(fullName)
        setFile(null)
        setFileError('')
        void run('tree', async () => {
          const data = await api('tree', { owner, name })
          setTree(data)
        })
      }

      const openFile = (entryPath) => {
        const [owner, name] = selectedRepo.split('/')
        setFileError('')
        setEditing(false)
        setDraft('')
        void run('file', async () => {
          try {
            const data = await api('file/read', { owner, name, path: entryPath })
            setFile(data)
          } catch (failure) {
            setFileError(failure instanceof Error ? failure.message : String(failure))
          }
        })
      }

      // The sha read with the file is sent back, so a concurrent edit on GitHub
      // fails with REF_CONFLICT instead of being overwritten.
      const saveFile = () => {
        if (!file) return
        const [owner, name] = selectedRepo.split('/')
        void run('save', async () => {
          try {
            const result = await api('file/write', {
              owner,
              name,
              path: file.path,
              text: draft,
              sha: file.sha,
              message: commitMessage || `chore: update ${file.path}`,
            })
            setEditing(false)
            setCommitMessage('')
            const fresh = await api('file/read', { owner, name, path: file.path })
            setFile(fresh)
            return result
          } catch (failure) {
            setFileError(failure instanceof Error ? failure.message : String(failure))
            return undefined
          }
        })
      }

      const targetRepoFull = () => {
        const owner = status && status.installation ? status.installation.account : ''
        const repo = String(repoTarget).trim()
        return owner && repo ? `${owner}/${repo}` : ''
      }

      const runDiscover = async (root) => {
        setDiscoverError('')
        const data = await runSilent(() => api('discover', { root: typeof root === 'string' ? root.trim() : '' }))
        if (!data) {
          setDiscoverError(t('扫描失败：Host 没有返回结果。换一个父目录再试，或直接在「发布」页填插件目录。'))
          return
        }
        setDiscovered(data)
        // Keep the wizard pointing at something that exists after a rescan.
        const first = data.items && data.items[0]
        if (first) {
          setPublishDir((current) => current || first.dir)
          setRepoTarget((current) => (current || repoTargetEdited ? current : first.suggestedRepo))
          setProbeName((current) => current || first.name)
        }
      }

      const useCandidate = (item) => {
        setPublishDir(item.dir)
        // Choosing a directory re-derives the repository name unless the user
        // typed one; otherwise plugin B's files could be pushed into A's repo.
        if (!repoTargetEdited) setRepoTarget(item.suggestedRepo || item.name.replace(/^@[^/]+\//, ''))
        setProbeName(item.name)
        setReport(null)
        setView('settings')
        setSub('publish')
        void runPreflight(item.dir)
      }

      const loadInbox = () => {
        const [owner, name] = String(selectedRepo || targetRepoFull()).split('/')
        if (!owner || !name) {
          setError(t('先选一个仓库'))
          return
        }
        void run('inbox', async () => {
          // One missing permission must not blank the other two sections.
          const settled = await Promise.allSettled([
            api('issues', { owner, name, state: 'open' }),
            api('pulls', { owner, name, state: 'open' }),
            api('actions', { owner, name }),
          ])
          const errors = settled
            .map((item, index) => (item.status === 'rejected' ? `${['Issues', 'Pull requests', 'Actions'][index]}：${item.reason && item.reason.message ? item.reason.message : item.reason}` : ''))
            .filter(Boolean)
          setInbox({
            issues: settled[0].status === 'fulfilled' ? settled[0].value : null,
            pulls: settled[1].status === 'fulfilled' ? settled[1].value : null,
            runs: settled[2].status === 'fulfilled' ? settled[2].value : null,
            errors,
          })
        })
      }

      const repoRef = () => {
        const [owner, name] = String(selectedRepo || targetRepoFull()).split('/')
        if (!owner || !name) {
          setError(t('先选一个仓库（仓库页或发布页填写 owner/repo）'))
          return null
        }
        return { owner, name }
      }

      const openPull = (number) => {
        const ref = repoRef()
        if (!ref) return
        void run('pull', async () => {
          const detail = await api('pull/detail', { ...ref, number })
          setPullDetail(detail)
          setCommentDraft('')
          setReviewNote('')
        })
      }

      const sendPullComment = (inline) => {
        const ref = repoRef()
        if (!ref || !pullDetail) return
        const body = inline ? inlineTarget.trim() : commentDraft.trim()
        if (!body) {
          setError(t('评论内容不能为空'))
          return
        }
        void run('comment', async () => {
          const payload = { ...ref, number: pullDetail.number, body }
          if (inline) {
            const [path, line] = inline.split('#')
            payload.path = path
            payload.line = Number(line)
          }
          await api('pull/comment', payload)
          if (inline) setInlineTarget('')
          else setCommentDraft('')
          const detail = await api('pull/detail', { ...ref, number: pullDetail.number })
          setPullDetail(detail)
        })
      }

      const sendReview = (event) => {
        const ref = repoRef()
        if (!ref || !pullDetail) return
        void run('review', async () => {
          await api('pull/review', { ...ref, number: pullDetail.number, event, body: reviewNote.trim() })
          setReviewNote('')
          const detail = await api('pull/detail', { ...ref, number: pullDetail.number })
          setPullDetail(detail)
        })
      }

      const runCodeSearch = () => {
        if (!searchQuery.trim()) {
          setError(t('先输入搜索词'))
          return
        }
        const ref = repoRef()
        void run('search', async () => {
          setSearchResults(await api('search/code', { q: searchQuery.trim(), ...(ref || {}) }))
        })
      }

      const loadCommits = () => {
        const ref = repoRef()
        if (!ref) return
        void run('commits', async () => {
          setCommits(await api('commits', { ...ref, limit: 20 }))
        })
      }

      const loadNotifications = () => {
        void run('notice', async () => {
          setNotifications(await api('notifications', { limit: 30 }))
        })
      }

      const toggleSelected = (kind, id, title) => {
        setSelected((prev) => {
          const key = `${kind}:${id}`
          const next = { ...prev }
          if (next[key]) delete next[key]
          else next[key] = { kind, id, title }
          return next
        })
      }

      const runBatchOp = (op) => {
        const ref = repoRef()
        if (!ref) return
        const items = Object.values(selected)
        if (!items.length) {
          setError('先勾选要处理的条目')
          return
        }
        const params = {}
        if (op === 'label') {
          const raw = window.prompt('标签，逗号分隔', 'triage')
          if (!raw) return
          params.labels = raw
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
          if (!params.labels.length) return
        }
        if (op === 'comment') {
          const body = window.prompt('评论内容')
          if (!body || !body.trim()) return
          params.body = body
        }
        const preview = items.slice(0, 10).map((item) => item.title || item.id).join('\n')
        const more = items.length > 10 ? `\n… 以及另外 ${items.length - 10} 条` : ''
        if (!window.confirm(`${op} · ${items.length} 条：\n${preview}${more}`)) return
        const targets = items.map((item) =>
          item.kind === 'run' ? { ...ref, runId: item.id } : { ...ref, number: item.id },
        )
        void run('batch', async () => {
          setBatchResult(await api('batch', { op, targets, params }))
          setSelected({})
        })
      }
      const loadBoard = () => {
        const ref = repoRef()
        if (!ref) return
        void run('board', async () => {
          setBoardData(await api('board', ref))
        })
      }
      const loadDiscussions = () => {
        const ref = repoRef()
        if (!ref) return
        void run('discussions', async () => {
          setDiscussionsData(await api('discussions', { what: 'list', ...ref, limit: 20 }))
        })
      }
      const loadActivity = () => {
        const ref = repoRef()
        if (!ref) return
        void run('activity', async () => {
          setActivity(await api('events', { ...ref, limit: 40 }))
        })
      }
      const loadAudit = (filter) => {
        const mode = filter || auditFilter
        setAuditFilter(mode)
        void run('audit', async () => {
          const args = { limit: 200 }
          if (mode === 'failed') args.ok = false
          if (mode === 'ok') args.ok = true
          setAudit(await api('audit', args))
        })
      }

      // The proposal queue is read with GET: POST on the same route *creates* a
      // proposal, and a page that only wants to look must not queue anything.
      const loadProposals = () => {
        void run('proposals', async () => {
          setProposals(await api('proposals', undefined, 'GET'))
        })
      }

      const rejectProposal = (id) => {
        void run('reject', async () => {
          await api(`proposals/${id}/reject`, {})
          await loadProposals()
        })
      }

    // [client-src/50-console-actions.js] — assembled into client.js by scripts/build-client.mjs
      // The nonce comes from the same panel read that listed the proposal
      // (0004 §6.3 step 3), so approving here needs nothing the page does not
      // already hold. A proposal whose nonce is gone — created before a restart,
      // or already decided — has no approve button at all.
      const approveProposal = (item) => {
        void run('approve', async () => {
          await api(`proposals/${item.id}/approve`, { nonce: item.nonce })
          await loadProposals()
        })
      }

      // 0004 §7: two calls on purpose. The first authorizes and returns a nonce
      // bound to *this* undo; the second presents it. A page that only authorized
      // never compensates anything.
      const undoProposal = (item) => {
        void run('undo', async () => {
          const authorized = await api(`proposals/${item.id}/undo`, {})
          await api(`proposals/${item.id}/undo`, { nonce: authorized.nonce })
          await loadProposals()
        })
      }

      /**
       * 0004 §7.7: irreversibility is a permanent fact, not a temporary state, so it
       * is static text. A greyed-out button would contradict the approval card the
       * user just read and train them to believe an undo exists here.
       */
      const undoLine = (item) => {
        const undo = item.undo || {}
        if (!item.undoable) return t('远端不可逆：这个动作没有撤销通道。')
        if (undo.unknown) return t('撤销结果未知，需人工确认：不会自动重发。')
        if (undo.state === 'failed') return tf(t('撤销失败：{0}。要补救请重新发起一次。'), undo.error || '')
        if (undo.state === 'undone') return t('已撤销。')
        if (undo.state === 'blocked') return tf(t('撤销通道已关闭：{0}'), undo.error || '')
        if (undo.state === 'authorized') return t('撤销已授权，请在 60 秒内确认。')
        const by = Date.parse(String(item.undoBy || ''))
        if (!Number.isFinite(by) || Date.now() >= by) {
          return tf(t('撤销窗口已关闭（远端动作发生在 {0}）'), String(item.undoBy || '').replace('T', ' ').slice(11, 16))
        }
        return h('button', { style: S.danger, disabled: busy === 'undo', onClick: () => undoProposal(item) }, busy === 'undo' ? t('撤销中…') : t('撤销这个动作'))
      }

      const readAllNotifications = () => {
        void run('notice-read', async () => {
          await api('notifications/read', { all: true })
          setNotifications(await api('notifications', { limit: 30 }))
        })
      }

      const toggleIssue = (item) => {
        const ref = repoRef()
        if (!ref) return
        if (item.state === 'open') {
          const args = { ...ref, number: item.number, state: 'closed' }
          void requestConfirm({
            tool: 'gh_issues',
            action: 'update',
            args,
            onConfirm: (confirmName) =>
              runChecked('issue', async () => {
                await confirmedWrite(api, 'issue/update', args, confirmName)
                loadInbox()
              }),
          })
          return
        }
        void run('issue', async () => {
          await api('issue/update', { ...ref, number: item.number, state: 'open' })
          loadInbox()
        })
      }

      const showLog = (runId) => {
        const ref = repoRef()
        if (!ref) return
        void run('log', async () => {
          setRunLog(await api('actions/log', { ...ref, runId, tailLines: 80 }))
        })
      }

      const runPreflight = async (dirOverride) => {        const dir = dirOverride || publishDir
        if (!String(dir).trim()) {
          setError(t('先选一个插件目录：可以在上方「本地发现」里点体检，或在这里填绝对路径'))
          return undefined
        }
        setPreflightingDir(dir)
        const data = await run('preflight', () => api('publish/preflight', { dir }))
        setPreflightingDir('')
        if (!data) return undefined
        setReport(data)
        if (data.package) {
          setProbeName((current) => current || data.package.name)
          setProbeVersion((current) => current || data.package.version)
          if (!repoTargetEdited) {
            setRepoTarget(String(data.package.name || '').replace(/^@[^/]+\//, '').replace(/[^A-Za-z0-9._-]/g, '-'))
          }
        }
        if (dirOverride) setPublishDir(dir)
        return data
      }

      // The wizard asks three questions: which directory, which account, which
      // repository name. Branch, message and notes live under 高级.
      const startPublish = () => {
        const owner = status && status.installation ? status.installation.account : ''
        const repo = String(repoTarget).trim()
        if (!String(publishDir).trim()) {
          setError(t('还没有选插件目录：先在「本地发现」里点一个，或填写目录路径'))
          return
        }
        if (!owner) {
          setError(t('还没有连接 GitHub 账号：先完成第 2 步'))
          return
        }
        if (!repo) {
          setError(t('还需要一个仓库名（默认取 package.json 的名字）'))
          return
        }
        const args = {
          dir: publishDir,
          owner,
          repo,
          branch: publishBranch.trim() || undefined,
          notes: publishNotes.trim() || undefined,
        }
        void requestConfirm({
          tool: 'plugin_publish',
          action: 'publish',
          args,
          onConfirm: async (confirmName) => {
            const started = await runChecked('publish', async () => {
              const result = await confirmedWrite(api, 'publish/run', args, confirmName)
              setView('settings')
              setSub('publish')
              return result
            })
            // The write was accepted: the dialog closes, and polling continues in
            // the background exactly as before (so a transient poll error cannot
            // tempt the user into submitting the publish a second time).
            void run('publish', async () => {
              for (let attempt = 0; attempt < 120; attempt++) {
                const next = await api('publish/job', { jobId: started.jobId })
                setJob(next)
                if (next.preflight && next.preflight.package) {
                  setProbeName((current) => current || next.preflight.package.name)
                  setProbeVersion((current) => current || next.preflight.package.version)
                }
                if (next.finishedAt) return next
                await new Promise((resolve) => setTimeout(resolve, 1000))
              }
              setError(t('发布轮询超过 120 秒仍未结束：任务仍在 Host 侧运行，可稍后重新发布同一版本（已完成步骤会跳过）'))
              return undefined
            })
          },
        })
      }

      const targetOwner = status && status.installation ? status.installation.account : ''
      const createRepoUrl = targetOwner
        ? targetOwner === (status && status.app && status.app.owner)
          ? `https://github.com/new?name=${encodeURIComponent(repoTarget || 'my-plugin')}&visibility=private&description=${encodeURIComponent('DSH plugin')}`
          : `https://github.com/organizations/${encodeURIComponent(targetOwner)}/repositories/new?name=${encodeURIComponent(repoTarget || 'my-plugin')}&visibility=private&description=${encodeURIComponent('DSH plugin')}`
        : ''

      // npm publishing runs in GitHub Actions: the workflow file is the only
      // thing written to the repo, and the token/IPC never leaves the runner.
      const runNpmPublish = () => {
        const owner = targetOwner
        const repo = String(repoTarget).trim()
        if (!owner || !repo) {
          setError(t('先完成第 2 步并填好仓库名'))
          return
        }
        void (async () => {
          let prepared
          try {
            prepared = await runChecked('npm', () => api('npm/prepare', { dir: publishDir, owner, repo }))
          } catch {
            return
          }
          const args = { owner, repo }
          void requestConfirm({
            tool: 'plugin_release',
            action: 'npm_publish',
            args,
            note: tf(t('会在 {0}/{1} 里写入 {2}，然后触发一次 npm 发布（{3}）。继续？'), owner, repo, prepared.path, prepared.package),
            onConfirm: (confirmName) =>
              runChecked('npm', async () => {
                const dispatched = await confirmedWrite(api, 'npm/dispatch', args, confirmName)
                setNpmRun(dispatched.run)
                return dispatched
              }),
          })
        })()
      }

      const loadNpmState = () => {
        const owner = targetOwner
        const repo = String(repoTarget).trim()
        if (!owner || !repo) {
          setError(t('先完成第 2 步并填好仓库名'))
          return
        }
        void run('npmstate', async () => {
          const state = await api('npm/status', { dir: publishDir, owner, repo })
          setNpmState(state)
          return state
        })
      }

      const attachMarket = () => {
        void run('attach', async () => {
          const result = await api('market/attach', {})
          setMarketAttach(result)
          return result
        })
      }

      const checkReadiness = () => {
        const owner = targetOwner
        const repo = String(repoTarget).trim()
        if (!owner || !repo) {
          setError(t('先完成第 2 步并填好仓库名'))
          return
        }
        void run('readiness', async () => {
          const result = await api('market/readiness', { dir: publishDir, owner, repo })
          setReadiness(result)
          return result
        })
      }

      const makeReleaseAsset = () => {
        const owner = targetOwner
        const repo = String(repoTarget).trim()
        if (!owner || !repo) {
          setError(t('先完成第 2 步并填好仓库名'))
          return
        }
        const args = { dir: publishDir, owner, repo }
        void requestConfirm({
          tool: 'plugin_release',
          action: 'asset',
          args,
          onConfirm: (confirmName) =>
            runChecked('asset', async () => {
              const result = await confirmedWrite(api, 'release/asset', args, confirmName)
              setReleaseAsset(result)
              return result
            }),
        })
      }

      const makeMarketIndex = () => {        const owner = targetOwner
        const repo = String(repoTarget).trim()
        if (!owner || !repo) {
          setError(t('先完成第 2 步并填好仓库名'))
          return
        }
        void run('index', async () => {
          const data = await api('market/index', { dir: publishDir, owner, repo })
          setMarketIndex(data)
          return data
        })
      }

      const runProbe = () => {        const [owner, repo] = targetRepoFull().split('/')
        if (!probeName.trim()) {
          setError(t('先填包名（package.json 的 name）'))
          return
        }
        void run('probe', async () => {
          const data = await api('market/probe', {
            name: probeName.trim(),
            owner,
            repo,
            version: probeVersion.trim(),
          })
          setProbe(data)
          return data
        })
      }

      // An existing App must never be re-registered by accident: that replaces
      // the private key and drops the chosen installation. Only the status page
      // offers 重新注册, and it passes reset after a confirmation.
      const registerApp = (reset) => run('register', async () => {
        const data = await api('auth/register', reset === true ? { reset: true } : {})
        setSetupUrl(data.setupUrl)
        // Popups are often blocked in the desktop window; the visible link below
        // the header stays available either way.
        try {
          window.open(data.setupUrl, '_blank', 'noreferrer')
        } catch {
          /* the visible link is the fallback */
        }
        return data
      })

      const useConnection = async (kind) => {
        setAuthBusy(kind)
        setAuthMessage('')
        try {
          await api('auth/use', { kind })
          await refreshStatus()
          setAuthMessage(tf(t('已切换到 {0}'), kind))
        } catch (failure) {
          setAuthMessage(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setAuthBusy('')
        }
      }

      const savePat = async () => {
        if (!patInput.trim()) {
          setAuthMessage(t('先粘贴一个令牌'))
          return
        }
        setAuthBusy('pat')
        setAuthMessage('')
        try {
          const result = await api('auth/pat', { token: patInput.trim() })
          setPatInput('')
          setAuthMessage(tf(t('已保存令牌（{0} · {1}），并设为当前连接'), result.login || '未知账号', result.fingerprint))
          await refreshStatus()
        } catch (failure) {
          setAuthMessage(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setAuthBusy('')
        }
      }

      const clearPat = async () => {
        setAuthBusy('pat-clear')
        setAuthMessage('')
        try {
          await api('auth/pat/clear', {})
          setAuthMessage(t('已删除本机保存的令牌'))
          await refreshStatus()
        } catch (failure) {
          setAuthMessage(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setAuthBusy('')
        }
      }

      // Device flow needs no callback URL, so it is independent of the web port.
      const startDevice = async () => {
        setAuthBusy('device')
        setAuthMessage('')
        try {
          const started = await api('auth/device/start', {})
          setDevice(started)
          setAuthMessage(tf(t('在 {0} 输入 {1}（{2} 分钟内有效）'), started.verificationUri, started.userCode, Math.round(started.expiresIn / 60)))
          const poll = async () => {
            try {
              const result = await api('auth/device/poll', { deviceCode: started.deviceCode })
              if (result.status === 'ok') {
                setDevice(null)
                setAuthMessage(t('授权完成，已保存到设备码槽：通知与代码搜索现在可用'))
                await refreshStatus()
                return
              }
              if (result.status === 'expired' || result.status === 'denied') {
                setDevice(null)
                setAuthMessage(result.status === 'expired' ? '设备码已过期，请重新发起' : t('授权被拒绝'))
                return
              }
              setTimeout(() => { void poll() }, result.slowDown ? 8000 : 5000)
            } catch (failure) {
              setDevice(null)
              setAuthMessage(failure instanceof Error ? failure.message : String(failure))
            }
          }
          setTimeout(() => { void poll() }, 5000)
        } catch (failure) {
          setAuthMessage(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setAuthBusy('')
        }
      }

      const installUrl = status && status.app && status.app.slug        ? `https://github.com/apps/${status.app.slug}/installations/new`
        : 'https://github.com/settings/installations'

      // The saved installation may be gone (uninstalled on GitHub): compare it
      // with the live list instead of trusting the local record.
      const liveIds = Array.isArray(status && status.installations)
        ? status.installations.map((item) => String(item.id))
        : []
      const installationStale = Boolean(
        status && status.installation && liveIds.length > 0 && !liveIds.includes(String(status.installation.id)),
      )

      const authKind = status && status.auth ? status.auth.kind : 'none'
      const authAccount = status && status.auth ? status.auth.account : ''

      // D-07: which installation is in use, and how it was chosen. The host
      // always sends the field on a new build; an older host (or no App at all)
      // simply has no row, so this stays a read of a default value.
      const installationMatch = status && status.installationMatch ? status.installationMatch : null
      const matchSourceLabel = installationMatch
        ? {
            auto: installationMatch.owner && installationMatch.repo
              ? tf(t('自动匹配（仓库 {0}）'), `${installationMatch.owner}/${installationMatch.repo}`)
              : t('自动匹配（按账号）'),
            pinned: t('手动指定'),
            single: t('唯一安装'),
          }[installationMatch.source] || installationMatch.source
        : ''

      const badge = status && status.configured
        ? status.installation ? `已连接 ${status.installation.account}` : t('App 已注册，尚未安装')
        : t('未配置')

      const compatView = compatText(status && status.compat)
      // An empty publish branch means "the repository's default branch", so the
      // row must not look like a missing value.
      const publishBranchLabel = status && status.publish ? status.publish.branch || t('默认分支') : ''

      // V-07: the gate itself, not the "read-only" the status page derives — a
      // connection without write capability also reads as read-only, and this
      // switch must not pretend it can fix that. A deployment-declared gate is
      // locked on, because the server refuses to undo it.
      const gateOn = Boolean(status && status.auth && status.auth.readOnlyGate)
      const gateLocked = Boolean(status && status.auth && status.auth.readOnlySource === 'config')
      const toggleGate = () => {
        void run('readonly', async () => {
          await api('readonly', { enabled: !gateOn })
          await refreshStatus()
        })
      }

      // F-16: what j/k and Enter act on. A ref, because the key handler is
      // registered once and must not be re-registered on every render (that would
      // also drop the listener for a frame on every state change).
      const pullItems = inbox.pulls && Array.isArray(inbox.pulls.items) ? inbox.pulls.items : []
      keyboard.current = { pulls: pullItems, openPull }
      const cursorOn = pullItems.length ? Math.max(0, Math.min(pullItems.length - 1, listCursor)) : -1

      return h('div', { style: S.inner },
        h('div', { style: S.header },
          h('div', null,
            h('h2', { style: S.title }, t('GitHub 控制台')),
            h('div', { style: S.sub }, `v${status ? status.version : '—'} · ${badge}${status && status.repositoryCount !== null && status.repositoryCount !== undefined ? ` · ${status.repositoryCount} 个仓库` : ''}`),
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            // F-10: the account switch belongs in the top bar, not three cards
            // down the overview — with more than one installation everything on
            // every page is "for this account", so the choice has to be visible
            // from wherever the user notices it is wrong. One installation is
            // not a choice, so the control stays away entirely.
            status && Array.isArray(status.installations) && status.installations.length > 1
              ? h('select', {
                  style: { ...S.input, width: 'auto', padding: '3px 6px', fontSize: 12 },
                  title: t('切换 installation：面板每一页都以当前账号为准'),
                  value: status.installation ? String(status.installation.id) : '',
                  onChange: (event) => run('select', async () => {
                    await api('installations/select', { id: event.target.value })
                    await refreshStatus()
                  }),
                }, status.installations.map((item) =>
                  h('option', { key: item.id, value: String(item.id) }, `${item.account}${item.accountType ? ` · ${item.accountType}` : ''}`),
                ))
              : null,
            h('button', {
              style: { ...S.button, padding: '3px 10px', fontSize: 12 },
              title: t('打开命令面板（⌘K / Ctrl+K）'),
              onClick: () => setPalette(true),
            }, t('命令')),
            h('span', { style: S.badge(Boolean(status && status.installation)) }, busy ? '处理中…' : status && status.installation ? '已连接' : t('未就绪')),
            // Always visible, because "can I stop this right now" is the one
            // question the console must answer without a click.
            h('button', {
              style: gateOn ? { ...S.danger, padding: '3px 10px', fontSize: 12 } : { ...S.button, padding: '3px 10px', fontSize: 12 },
              disabled: busy === 'readonly' || gateLocked,
              title: gateLocked ? t('配置里把 readOnly 设成了 true，面板不能把它关掉') : t('只读闸门：关掉后写操作才允许'),
              onClick: toggleGate,
            }, gateOn ? t('只读闸门：开') : t('只读闸门：关')),
          ),
        ),
        // V-01: the health strip sits above the palette and above every view, so
        // "am I about to hit a wall" is answered on the page the user is on.
        h(HealthStrip, {
          health: status && status.health,
          onJump: (target) => {
            setView(target.view)
            if (target.sub) setSub(target.sub)
          },
        }),
        palette ? h(Palette, { api, onClose: () => setPalette(false), onPick: pickCommand, intent: paletteIntent }) : null,
        help ? h(ShortcutHelp, { onClose: () => setHelp(false) }) : null,
        confirmFlow
          ? h(DestructiveConfirmDialog, {
              preview: confirmFlow.preview,
              expectedName: confirmFlow.expectedName,
              title: confirmFlow.title,
              note: confirmFlow.note,
              onCancel: () => setConfirmFlow(null),
              onConfirm: confirmFlow.onConfirm,
            })
          : null,
        error ? h('div', { style: S.error }, error) : null,
        installationStale
          ? h('div', { style: S.warn },
              tf(t('本地记录的安装（id {0}）在 App 的安装列表里已经找不到了：可能已在 GitHub 上取消。'), status.installation.id),
              h('button', { style: { ...S.button, marginLeft: 8, padding: '2px 10px', fontSize: 12 }, onClick: () => run('resetInstall', async () => { await api('auth/reset'); await refreshStatus() }) }, t('清除本地凭据')),
            )
          : null,
        // A blocked popup must never be a dead end: this link works everywhere.
        setupUrl
          ? h('div', { style: { ...S.card, borderColor: 'var(--dsw-alias-border-l2)' } },
            h('strong', { style: { fontSize: 13 } }, t('新窗口没打开？手动继续')),
            h('p', { style: S.notice }, t('复制或点下面的地址打开 GitHub 创建页；完成后回到这里，状态会自动更新。')),
            h('a', { href: setupUrl, target: '_blank', rel: 'noreferrer', style: { color: 'var(--dsw-alias-brand-primary)', fontSize: 12, overflowWrap: 'anywhere' } }, setupUrl),
          )
          : null,
        // First-run card: local discovery and an offline report work with no
        // GitHub account at all, so the first thing a new user sees is value.
        h('div', { style: { ...S.card, borderColor: 'var(--dsw-alias-border-l2)' } },
          h('div', { style: { ...S.line, justifyContent: 'space-between' } },
            h('strong', { style: { fontSize: 13 } },
              discovered && discovered.count
                ? tf(t('发现 {0} 个可以发布的插件'), discovered.count)
                : t('先看本地：哪些目录可以发布')),
            h('div', { style: { display: 'flex', gap: 6 } },
              h('button', {
                style: { ...S.button, padding: '2px 8px', fontSize: 12 },
                title: t('遮蔽本机路径与本地插件名，方便截图分享'),
                onClick: () => setPrivacy((value) => !value),
              }, privacy ? t('隐私：开') : t('隐私：关')),
              h('button', { style: S.button, disabled: busy === 'discover', onClick: () => runDiscover(discoverRoot) }, busy === 'discover' ? '扫描中…' : t('重新扫描')),
            ),
          ),
          discovered === null && !discoverError
            ? h('p', { style: S.notice }, t('正在扫描工作区…'))
            : null,
          discoverError
            ? h('div', null,
              h('div', { style: S.warn }, discoverError),
              h('div', { style: { display: 'flex', gap: 8, marginTop: 6 } },
                h('input', { style: S.input, value: discoverRoot, placeholder: t('换一个父目录再试，例如 C:\\Users\\你\\projects'), onChange: (event) => setDiscoverRoot(event.target.value), onKeyDown: (event) => { if (event.key === 'Enter') void runDiscover(discoverRoot) } }),
                h('button', { style: S.button, onClick: () => runDiscover(discoverRoot) }, t('扫描')),
              ),
            )
            : null,
          discovered && discovered.count === 0
            ? h('div', null,
              h('p', { style: S.notice }, t('没找到声明 dsh.bundle.patch 的插件目录（只扫项目根及其下两级）。填一个父目录再扫一次：')),
              h('div', { style: { display: 'flex', gap: 8, marginTop: 6 } },
                h('input', { style: S.input, value: discoverRoot, placeholder: t('例如 C:\\Users\\你\\projects'), onChange: (event) => setDiscoverRoot(event.target.value), onKeyDown: (event) => { if (event.key === 'Enter') void runDiscover(discoverRoot) } }),
                h('button', { style: S.button, disabled: busy === 'discover', onClick: () => runDiscover(discoverRoot) }, t('扫描')),
              ),
            )
            : null,
          // A route's answer is somebody else's return value: `{}` is a legal
          // shape for it, so the list is read as "an array, or nothing" instead of
          // "whatever `.items` happens to be" — the same root as the TDZ crash, a
          // read of a field that was never promised.
          (discovered && Array.isArray(discovered.items) ? discovered.items : []).slice(0, 8).map((item) =>
            h('div', { key: item.dir, style: S.row },
              h('span', { style: S.name, title: privacy ? maskPath(item.dir) : item.dir }, privacy ? maskName(item.name || maskPath(item.dir)) : item.name || item.dir),
              h('span', { style: S.meta }, item.version || ''),
              h('button', { style: S.button, disabled: Boolean(preflightingDir), onClick: () => useCandidate(item) }, preflightingDir === item.dir ? '体检中…' : t('体检')),
            ),
          ),
          discovered && discovered.count > 8
            ? h('p', { style: S.notice }, tf(t('只列出最近修改的 8 个（共 {0} 个{1}）；其余可在「发布」页直接填目录。'), discovered.count, discovered.limited ? '，已达到 40 条扫描上限' : ''))
            : null,
          discovered && discovered.roots && discovered.roots.length
            ? h('p', { style: S.notice }, t('已扫描：'), discovered.roots.map((item) => `${privacy ? maskPath(item.root) : item.root}${item.exists ? `（${item.found}）` : '（不存在）'}`).join(' · '))
            : null,
          h('p', { style: S.notice }, t('扫描只读本地文件；体检会把包名发到 npm registry 查重，除此之外不上传任何内容，也不需要 GitHub 账号。')),
        ),
        h('div', { style: S.tabs, role: 'tablist' },
          ['overview', 'repos', 'inbox', 'activity', 'settings'].map((key) =>
            h(Tab, { key, active: view === key, onClick: () => { setView(key); if (key === 'repos' && !reposLoaded) loadRepos() } },
              { overview: t('总览'), repos: t('仓库'), inbox: t('收件箱'), activity: t('动态'), settings: t('设置') }[key]),
          ),
        ),
    // [client-src/60-console-views-a.js] — assembled into client.js by scripts/build-client.mjs
        view === 'settings'
          ? h('div', { style: S.tabs, role: 'tablist' },
            ['conn', 'approve', 'publish', 'audit'].map((key) =>
              h(Tab, { key, active: sub === key, onClick: () => setSub(key) },
                { conn: t('连接方式'), approve: t('审批队列'), publish: t('发布与市场'), audit: t('审计') }[key]),
            ),
          )
          : null,
        // V-10: the first-run card for settings. Publishing used to be a top-level
        // view and is now one page in here (V-06); a user who saw the old plugin
        // will look for it in the tab row and find four pages that all look new.
        view === 'settings' && !onboarded
          ? h('div', { style: { ...S.card, borderColor: 'var(--dsw-alias-brand-primary)' } },
            h('strong', { style: { fontSize: 13 } }, t('第一次进设置：三件事')),
            h('p', { style: S.notice }, t('连接方式决定面板能做什么：App 有仓库写权限但读不到通知，PAT 能读通知、也能建个人仓库。')),
            h('p', { style: S.notice }, t('发布与市场现在是设置里的一页，不再是主页面：发版、体检、npm 与市场索引都在「发布与市场」。')),
            h('p', { style: S.notice }, t('审批队列放行由 Agent 排队的写操作；审计是排查用的写操作流水，两者不相邻。')),
            h('div', { style: { display: 'flex', gap: 8, marginTop: 10 } },
              h('button', { style: S.button, onClick: dismissOnboarding }, t('知道了')),
              h('button', { style: S.button, onClick: () => { dismissOnboarding(); setSub('conn') } }, t('从连接方式开始')),
            ),
          )
          : null,

        view === 'settings' && sub === 'approve'
          ? h('div', null,
            h('div', { style: S.card },
              h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                h('strong', { style: { fontSize: 13 } }, t('审批队列')),
                h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, disabled: busy === 'proposals', onClick: loadProposals }, busy === 'proposals' ? t('读取中…') : t('刷新队列')),
              ),
              h('p', { style: S.notice }, t('破坏性动作先落成提案，人批准之后才会发往 GitHub。队列文件在本机，不上传。')),
              h('p', { style: S.warn }, t('批准用创建提案时签发的 nonce，签发后只在本页有效一次；提案离开待批准状态后，nonce 立即失效。重启后未批的提案只能拒绝。')),
            ),
            proposals && proposals.items && proposals.items.length
              ? proposals.items.map((item) =>
                h('div', { key: item.id, style: S.card },
                  h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                    h('strong', { style: { fontSize: 12 } }, `${item.tool}${item.action ? `#${item.action}` : ''}${item.op ? `:op=${item.op}` : ''}`),
                    h('span', { style: S.badge(item.state === 'approved') }, item.state),
                  ),
                  h('p', { style: S.notice }, (item.intent && item.intent.displayReason) || (item.intent && item.intent.reason) || ''),
                  h('p', { style: S.meta }, `${t('创建于')} ${String(item.createdAt || '').replace('T', ' ').slice(0, 19)} · ${t('过期于')} ${String(item.expiresAt || '').replace('T', ' ').slice(0, 19)}`),
                  item.state === 'pending'
                    ? h('div', { style: { display: 'flex', gap: 6, marginTop: 4 } },
                      item.nonce
                        ? h('button', { style: S.primary, disabled: busy === 'approve', onClick: () => approveProposal(item) }, busy === 'approve' ? t('批准中…') : t('批准这个提案'))
                        : h('p', { style: S.warn }, t('这个提案的 nonce 已不在本页（例如重启之前创建），无法批准，只能拒绝。')),
                      h('button', { style: S.danger, disabled: busy === 'reject', onClick: () => rejectProposal(item.id) }, t('拒绝这个提案')),
                    )
                    : null,
                  // Only a `done` proposal has an undo question at all.
                  item.state === 'done' ? h('p', { style: S.notice }, undoLine(item)) : null,
                ),
              )
              : h('p', { style: S.notice }, proposals ? t('队列里没有提案') : t('点「刷新队列」读取本机的提案账本')),
          )
          : null,

        view === 'settings' && sub === 'conn'
          ? h('div', null,
            h('div', { style: S.card },
              h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                h('strong', { style: { fontSize: 13 } }, t('当前仓库')),
                h('span', { style: S.badge(Boolean(workspace && workspace.owner)) },
                  workspace && workspace.owner ? `${workspace.owner}/${workspace.name}` : t('未绑定')),
              ),
              h('p', { style: S.notice }, t('仓库类工具省略 owner 和 name 时默认打到这个仓库；只给其中一个会报错。绑定前会按下面填的目录校验有没有未提交改动；校验不到时会明说是哪一种，不会当成干净。')),
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 } },
                h('input', {
                  style: { ...S.input, flex: 1, minWidth: 120 },
                  value: wsOwner,
                  placeholder: t('owner'),
                  onChange: (event) => setWsOwner(event.target.value),
                }),
                h('input', {
                  style: { ...S.input, flex: 1, minWidth: 120 },
                  value: wsName,
                  placeholder: t('name'),
                  onChange: (event) => setWsName(event.target.value),
                }),
                h('button', {
                  style: S.primary,
                  disabled: wsBusy !== '' || !wsOwner.trim() || !wsName.trim(),
                  onClick: bindWorkspace,
                }, wsBusy === 'bind' ? t('绑定中…') : t('绑定')),
                workspace && workspace.owner
                  ? h('button', { style: S.danger, disabled: wsBusy !== '', onClick: clearWorkspace }, t('解除绑定'))
                  : null,
              ),
              h('div', { style: { marginTop: 6 } },
                h('input', {
                  style: { ...S.input, fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12 },
                  value: wsRoot,
                  placeholder: t('仓库根目录（可选）：留空则用宿主默认工作目录'),
                  onChange: (event) => setWsRoot(event.target.value),
                }),
                h('p', { style: S.notice }, t('填的是本地目录（不是 GitHub 地址）。宿主没有声明工作目录能力时，留空就等于不校验；填上才真的会检查这一个目录。')),
              ),
              workspace && workspace.gitRoot
                ? h('p', { style: S.notice }, tf(t('记录的根目录：{0}'), maskPath(workspace.gitRoot)))
                : null,
              // The verdict of the bind that just ran: checked and clean, or not
              // checked and why. "Bound" alone would read as "verified".
              wsVerdict
                ? h('div', { style: { marginTop: 4 } },
                  h('div', { style: S.line },
                    h('span', { style: S.label }, t('校验')),
                    h('span', { style: S.value }, wsVerdict.checked ? t('已校验') : t('未校验'))),
                  h('div', { style: S.line },
                    h('span', { style: S.label }, t('原因')),
                    h('span', { style: S.value }, wsVerdict.checked ? '—' : tf(t('{0}：{1}'), wsVerdict.reason || t('未知'), localReasonLabel(wsVerdict.reason)))),
                  h('div', { style: S.line },
                    h('span', { style: S.label }, t('根目录')),
                    h('span', { style: S.value }, maskPath(wsVerdict.gitRoot || '') || '—')),
                )
                : null,
            ),
            h('div', { style: S.card },
              h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                h('strong', { style: { fontSize: 13 } }, t('连接方式')),
                h('span', { style: S.badge(authKind === 'app' || authKind === 'pat' || authKind === 'env') },
                  { app: 'GitHub App', 'oauth-callback': t('App 用户授权（回调）'), device: t('设备码授权'), pat: t('个人访问令牌'), env: t('环境变量'), none: t('未连接') }[authKind] || authKind),
              ),
              h('p', { style: S.notice }, tf(t('当前账号：{0}{1}'), authAccount || '—', status && status.auth && status.auth.readOnly ? ' · 只读模式' : '')),
              installationMatch
                ? h('p', { style: S.notice }, tf(t('installation 匹配来源：{0}（id {1}）'), matchSourceLabel, String(installationMatch.id)))
                : null,
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', margin: '6px 0' } },
                [['app', 'GitHub App'], ['oauth-callback', t('App 用户授权（回调）')], ['device', t('设备码授权')], ['pat', t('个人访问令牌')], ['env', tf(t('环境变量（{0}）'), status && status.connections ? status.connections.env.name : 'GITHUB_TOKEN')]].map(([kind, label]) =>
                  h('button', {
                    key: kind,
                    style: authKind === kind ? { ...S.primary, padding: '4px 12px', fontSize: 12 } : { ...S.button, padding: '4px 12px', fontSize: 12 },
                    disabled: authBusy === kind,
                    onClick: () => useConnection(kind),
                  }, label),
                ),
              ),
              h('div', { style: { display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap' } },
                h('input', {
                  style: { ...S.input, flex: 1, minWidth: 200 },
                  type: 'password',
                  value: patInput,
                  placeholder: status && status.connections && status.connections.pat.configured ? `已保存 ${status.connections.pat.fingerprint}（粘贴新值可替换）` : t('粘贴个人访问令牌（ghp_… / github_pat_…）'),
                  onChange: (event) => setPatInput(event.target.value),
                }),
                h('button', { style: S.button, disabled: authBusy === 'pat', onClick: savePat }, authBusy === 'pat' ? '验证中…' : t('保存令牌')),
                status && status.connections && status.connections.pat.configured
                  ? h('button', { style: S.danger, disabled: authBusy === 'pat-clear', onClick: clearPat }, t('删除令牌'))
                  : null,
              ),
              h('p', { style: S.notice }, t('令牌只写入 DSH 凭据服务，面板只显示末四位；环境变量方式不落盘。通知中心与代码搜索只有用户令牌能做，App 安装令牌做不到。')),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 } },
                h('button', {
                  style: S.primary,
                  disabled: authBusy === 'device' || Boolean(device),
                  onClick: startDevice,
                }, authBusy === 'device' ? '申请中…' : device ? `等待授权：${device.userCode}` : t('设备码授权（推荐，无需回调地址）')),
                h('button', {
                  style: S.button,
                  disabled: authBusy === 'oauth',
                  onClick: async () => {
                    setAuthBusy('oauth')
                    setAuthMessage('')
                    try {
                      const result = await api('auth/oauth/start', {})
                      window.open(result.url, '_blank', 'noreferrer')
                      setAuthMessage(
                        result.callbackRegistered
                          ? t('已打开 GitHub 授权页：同意后回来点「刷新状态」，再选「App 用户授权（回调）」。')
                          : tf(t('先在 App 设置里加这个回调地址再授权：{0}'), result.callbackUrl),
                      )
                    } catch (failure) {
                      setAuthMessage(failure instanceof Error ? failure.message : String(failure))
                    } finally {
                      setAuthBusy('')
                    }
                  },
                }, authBusy === 'oauth' ? '打开中…' : t('授权 App 用户身份（拿通知与代码搜索）')),
                status && status.connections && status.connections['oauth-callback'] && status.connections['oauth-callback'].configured
                  ? h('button', {
                      style: S.danger,
                      onClick: async () => {
                        await api('auth/oauth/clear', {})
                        setAuthMessage(t('已删除回调授权（设备码授权不受影响）'))
                        await refreshStatus()
                      },
                    }, t('撤销回调授权'))
                  : null,
              ),
              authMessage ? h('p', { style: /失败|没有|拒绝|过期|不能|需要/.test(authMessage) ? S.warn : S.notice }, authMessage) : null,
              status && status.app && status.app.slug
                ? h('p', { style: S.notice },
                  t('App 设置页（Device Flow / 回调地址都在这里）：'),
                  h('a', {
                    href: `https://github.com/settings/apps/${status.app.slug}`,
                    target: '_blank',
                    rel: 'noreferrer',
                    style: { color: 'var(--dsw-alias-brand-primary)', overflowWrap: 'anywhere' },
                  }, `github.com/settings/apps/${status.app.slug}`),
                )
                : null,
              device
                ? h('p', { style: S.notice },
                  t('在浏览器打开 '),
                  h('a', { href: device.verificationUri, target: '_blank', rel: 'noreferrer', style: { color: 'var(--dsw-alias-brand-primary)' } }, device.verificationUri),
                  t('，输入 '),
                  h(CopyValue, { value: device.userCode }),
                  t(' 并确认。插件会自动轮询结果。'),
                )
                : null,
              h('p', { style: S.notice },
                t('按钮没反应？直接打开这个页面授权（不依赖面板）：'),
                h('br'),
                h('a', {
                  href: '/github-console/device',
                  target: '_blank',
                  rel: 'noreferrer',
                  style: { color: 'var(--dsw-alias-brand-primary)', overflowWrap: 'anywhere' },
                }, `${typeof window !== 'undefined' ? window.location.origin : ''}/github-console/device`),
              ),
              status && status.auth && status.auth.capabilities
                ? h('div', { style: { marginTop: 6 } },
                  h('div', { style: S.meta }, t('当前连接的能力')),
                  h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 4, fontSize: 12 } },
                    [
                      ['repoRead', t('代码读')],
                      ['repoWrite', t('代码写')],
                      ['pullWrite', t('PR 写')],
                      ['issueWrite', t('Issue 写')],
                      ['actionsWrite', 'Actions'],
                      ['workflowsWrite', 'Workflow'],
                      ['adminWrite', t('管理')],
                      ['notifications', t('通知')],
                      ['codeSearch', t('代码搜索')],
                    ].map(([key, label]) =>
                      h('span', { key, style: { color: status.auth.capabilities[key] ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-secondary)' } },
                        `${status.auth.capabilities[key] ? '✓' : '✕'} ${label}`),
                    ),
                  ),
                )
                : null,
              status && status.auth && status.auth.readOnly
                ? h('p', { style: S.warn }, tf(t('只读：{0}'), status.auth.readOnlyReason || '当前连接没有写权限'))
                : null,
            ),
          )
          : null,

        view === 'overview'
          ? h('div', null,
            h('div', { style: S.card },
              h('div', { style: S.line }, h('span', { style: S.label }, 'GitHub App'), h('span', { style: S.value }, status && status.app ? `${status.app.name || '未命名'} · ID ${status.app.appId}` : t('尚未注册'))),
              h('div', { style: S.line }, h('span', { style: S.label }, t('安装')), h('span', { style: S.value }, status && status.installation ? `${status.installation.account} (id ${privacy ? '•••' : status.installation.id})` : status && status.app ? 'App 已就绪，但还没安装到任何账号' : t('尚未注册'))),
              status && status.app
                ? h('div', { style: S.line }, h('span', { style: S.label }, t('令牌')), h('span', { style: S.value }, status.installationToken ? `有效至 ${new Date(status.installationToken.expiresAt).toLocaleTimeString()}` : t('尚未换取（首次调用时自动获取）')))
                : null,
              h('div', { style: S.line }, h('span', { style: S.label }, t('发布默认')), h('span', { style: S.value }, status && status.publish ? tf(t('分支 {0} · topic {1}'), publishBranchLabel, status.publish.topic) : '')),
              h('div', { style: S.line }, h('span', { style: S.label }, t('宿主兼容')), h('span', { style: compatView.warn ? { ...S.value, color: 'var(--dsw-alias-state-warn-primary)' } : S.value }, compatView.text)),
              status && status.error ? h('div', { style: S.warn }, status.error) : null,
              status && status.errors && status.errors.length
                ? status.errors.map((item, index) => h('div', { key: index, style: S.warn }, item))
                : null,
              status && status.network && status.network.hint
                ? h('div', { style: S.warn }, status.network.hint)
                : null,
            ),
            // Next-step card: exactly one primary action per state, so a user who
            // just registered is never told to register again.
            h('div', { style: S.card },
              h('strong', { style: { fontSize: 13 } }, !status || !status.configured
                ? t('第 1 步：注册一个仅你可见的 GitHub App')
                : !status.installation
                  ? t('第 2 步：把 App 安装到你的账号或组织')
                  : t('已就绪：可以浏览仓库与发布插件')),
              h('p', { style: S.notice }, !status || !status.configured
                ? t('点击后会在你的 GitHub 账号下创建一个私有 App（权限：仓库内容读写 / 管理 / PR / Issue / Actions / Workflows）。私钥只写入 DSH 凭据服务，面板永远拿不到原文。')
                : !status.installation
                  ? t('安装时选择要交给插件的仓库（可选全部或指定仓库）。装完通常几秒后自动更新；没反应再点「刷新状态」。')
                  : t('仓库页可以浏览文件并直接提交修改；发布页可以体检并推送到已存在的仓库。')),
              h('div', { style: { display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap', alignItems: 'center' } },
                !status || !status.configured
                  ? h('button', { style: S.primary, disabled: busy === 'register', onClick: () => registerApp(false) }, busy === 'register' ? '准备中…' : t('注册 GitHub App'))
                  : !status.installation
                    ? h('a', { href: installUrl, target: '_blank', rel: 'noreferrer', style: { ...S.primary, display: 'inline-block', textDecoration: 'none' } }, t('打开 App 安装页'))
                    : null,
                h('button', { style: S.button, disabled: busy === 'status', onClick: refreshStatus }, busy === 'status' ? '刷新中…' : t('刷新状态')),
                status && status.configured
                  ? h('button', {
                      style: S.danger,
                      disabled: busy === 'register',
                      onClick: () => {
                        const ok = typeof window === 'undefined' || window.confirm(t('重新注册会替换本机保存的 App 私钥，并清掉已选安装。确定继续？'))
                        if (!ok) return
                        void registerApp(true)
                      },
                    }, t('重新注册 GitHub App'))
                  : null,
                status && status.configured
                  ? h('button', {
                      style: S.danger,
                      disabled: busy === 'reset',
                      onClick: () => {
                        const ok = typeof window === 'undefined' || window.confirm(t('清除本机保存的 GitHub App 凭据？私钥本机只有这一份，清除后需要重新注册 App。'))
                        if (!ok) return
                        void run('reset', async () => {
                          await api('auth/reset')
                          setSetupUrl('')
                          await refreshStatus()
                        })
                      },
                    }, t('清除本地 App 凭据'))
                  : null,
              ),
              setupUrl
                ? h('p', { style: S.notice },
                  t('若新窗口没有自动打开，手动打开：'),
                  h('br'),
                  h('a', { href: setupUrl, target: '_blank', rel: 'noreferrer', style: { color: 'var(--dsw-alias-brand-primary)', overflowWrap: 'anywhere' } }, setupUrl),
                )
                : null,
            ),
            status && status.installations && status.installations.length
              ? h('div', { style: S.card },
                h('strong', { style: { fontSize: 13 } }, t('选择 installation')),
                status.installations.map((item) =>
                  h('div', { key: item.id, style: S.row },
                    h('span', { style: S.name }, `${item.account}${item.accountType ? ` · ${item.accountType}` : ''}`),
                    h('span', { style: S.meta }, privacy ? 'id •••' : `id ${item.id}`),
                    status.installation && String(status.installation.id) === String(item.id)
                      ? h('span', { style: S.badge(true) }, t('当前'))
                      : h('button', { style: S.button, disabled: busy === 'select', onClick: () => run('select', async () => { await api('installations/select', { id: item.id }); await refreshStatus() }) }, t('使用')),
                  ),
                ),
              )
              : null,
          )
          : null,

        view === 'repos'
          ? h('div', null,
            // V-03: the board is an Issue/PR overview of one repository, so it is a
            // sub-page here instead of a top-level view of its own (it used to sit
            // under 「动态」, where it read as a second inbox).
            h('div', { style: S.tabs, role: 'tablist' },
              ['files', 'git', 'board', 'discussions', 'local'].map((key) =>
                h(Tab, { key, active: repoTab === key, onClick: () => setRepoTab(key) },
                  { files: t('文件'), git: t('分支与标签'), board: t('Issue / PR 看板'), discussions: t('讨论'), local: t('本地改动') }[key]),
              ),
            ),
            // F-09b: the working tree of the bound repository, as its own tab for the
            // same reason V-03 made the board one — it is about *this* repository,
            // not a second kind of thing the console can do.
            repoTab === 'local'
              ? h(RepoLocal, { api })
              : null,
            // F-03/F-04: one page for refs, branch rules and the repository record.
            repoTab === 'git'
              ? h(RepoGit, {
                api,
                repo: selectedRepo || targetRepoFull(),
                onOpenConnection: () => { setView('settings'); setSub('conn') },
                requestConfirm,
              })
              : null,
            repoTab === 'files'
              ? h('div', null,
            h('div', { style: { display: 'flex', gap: 8, marginBottom: 10 } },
              h('input', { style: S.input, value: repoQuery, placeholder: t('按 owner/name 过滤'), onChange: (event) => setRepoQuery(event.target.value), onKeyDown: (event) => { if (event.key === 'Enter') void loadRepos() } }),
              h('button', { style: S.button, disabled: busy === 'repos', onClick: loadRepos }, busy === 'repos' ? '查询中…' : t('查询')),
            ),
            h('div', { style: { display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' } },
              h('input', { style: { ...S.input, flex: 1, minWidth: 180 }, value: searchQuery, placeholder: t('代码搜索（需要用户连接；按当前仓库限定）'), onChange: (event) => setSearchQuery(event.target.value), onKeyDown: (event) => { if (event.key === 'Enter') runCodeSearch() } }),
              h('button', { style: S.button, disabled: busy === 'search', onClick: runCodeSearch }, busy === 'search' ? '搜索中…' : t('搜索')),
              h('button', { style: S.button, disabled: busy === 'commits', onClick: loadCommits }, busy === 'commits' ? '读取中…' : t('提交历史')),
            ),
            searchResults
              ? h('div', { style: S.card },
                h('strong', { style: { fontSize: 13 } }, tf(t('代码搜索：{0} 条'), searchResults.total)),
                searchResults.items.map((item) =>
                  h('div', { key: item.sha + item.path, style: S.row },
                    h('span', { style: S.name }, item.path),
                    h('span', { style: S.meta }, item.repo),
                  ),
                ),
              )
              : null,
            commits
              ? h('div', { style: S.card },
                h('strong', { style: { fontSize: 13 } }, tf(t('提交历史（{0}）'), commits.items.length)),
                commits.items.map((item) =>
                  h('div', { key: item.sha, style: S.row },
                    h('span', { style: { ...S.meta, width: 64 } }, item.short),
                    h('span', { style: S.name }, item.message),
                    h('span', { style: S.meta }, `${item.author} · ${(item.date || '').slice(0, 10)}`),
                  ),
                ),
              )
              : null,
            !reposLoaded
              ? h('p', { style: S.notice }, t('点「查询」列出 App 安装范围内的仓库。'))
              : repos.length === 0
                ? h('p', { style: S.notice }, reposTotal > 0 ? '没有匹配的仓库，换个过滤词试试。' : t('App 的安装范围内还没有仓库：到 GitHub → Settings → Applications 里给这个安装添加仓库。'))
                : h('div', { style: S.card },
                  h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                    h('span', { style: S.meta }, tf(t('共 {0} 个，显示 {1} 个'), reposTotal, repos.length)),
                  ),
                  repos.map((repo) =>
                    h('div', { key: repo.id, style: { ...S.row, cursor: 'pointer', background: selectedRepo === repo.fullName ? 'var(--dsw-alias-bg-layer-2)' : 'transparent' }, onClick: () => openRepo(repo.fullName) },
                      h('span', { style: S.name }, repo.fullName),
                      h('span', { style: S.meta }, repo.private ? '私有' : t('公开')),
                      h('span', { style: S.meta }, repo.defaultBranch),
                    ),
                  ),
                ),
            tree
              ? h('div', { style: S.card },
                h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                  h('strong', { style: { fontSize: 13 } }, `${selectedRepo} @ ${tree.ref}`),
                  h('span', { style: S.meta }, tf(t('{0} 项{1}'), tree.returned, tree.truncated ? '（已截断）' : '')),
                ),
                h('div', { style: { maxHeight: 260, overflowY: 'auto' } },
                  tree.entries.filter((entry) => entry.type === 'blob').slice(0, 200).map((entry) =>
                    h('div', { key: entry.sha + entry.path, style: { ...S.row, cursor: 'pointer' }, onClick: () => openFile(entry.path) },
                      h('span', { style: S.name }, entry.path),
                      h('span', { style: S.meta }, entry.size === null ? '' : `${entry.size} B`),
                    ),
                  ),
                ),
              )
              : null,
            fileError ? h('div', { style: S.error }, fileError) : null,
            file
              ? h('div', { style: S.card },
                h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                  h('strong', { style: { fontSize: 13 } }, file.path),
                  h('span', { style: S.meta }, `${file.size} B · sha ${String(file.sha).slice(0, 7)}`),
                ),
                editing
                  ? h('div', null,
                    h('textarea', {
                      style: { ...S.input, minHeight: 260, fontFamily: 'ui-monospace, Consolas, monospace', lineHeight: 1.5, marginTop: 8 },
                      value: draft,
                      spellCheck: false,
                      onChange: (event) => setDraft(event.target.value),
                    }),
                    h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
                      h('input', { style: { ...S.input, flex: 1, minWidth: 180 }, value: commitMessage, placeholder: `chore: update ${file.path}`, onChange: (event) => setCommitMessage(event.target.value) }),
                      h('button', { style: S.primary, disabled: busy === 'save', onClick: saveFile }, busy === 'save' ? '提交中…' : t('提交并直接进默认分支')),
                      h('button', { style: S.button, onClick: () => { setEditing(false); setDraft('') } }, t('放弃')),
                      h('button', { style: S.button, disabled: busy === 'file', onClick: () => openFile(file.path) }, t('重新读取远端版本')),
                    ),
                    h('p', { style: S.notice }, t('提交会直接写到仓库的默认分支（不自动开 PR）。若远端在你编辑期间有改动，提交会被拒绝并提示冲突，此时先「重新读取远端版本」，草稿仍在编辑框里。')),
                  )
                  : h('div', null,
                    h('pre', { style: S.pre }, file.text),
                    h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
                      h('button', { style: S.button, onClick: () => { setEditing(true); setDraft(file.text) } }, t('编辑')),
                    ),
                  ),
              )
              : null,
              )
              : null,
            repoTab === 'board'
              ? h('div', null,
                h('div', { style: { ...S.card, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                  h('span', { style: S.meta }, selectedRepo || targetRepoFull() || t('未选仓库')),
                  h('button', { style: S.button, disabled: busy === 'board', onClick: loadBoard }, busy === 'board' ? t('读取中…') : t('读取看板')),
                  h('span', { style: S.meta }, t('只读视图：按状态分列，不做拖拽（拖拽等于隐式写操作）')),
                ),
                boardData
                  ? h('div', null,
                    h('div', { style: S.card },
                      h('strong', { style: { fontSize: 13 } }, t('统计')),
                      h('div', { style: { ...S.line, flexWrap: 'wrap' } },
                        h('span', { style: S.value },
                          tf(t('未关闭 Issue {0} · 开放 PR {1} · 最近关闭 {2} · 最近合并 {3}'),
                            String(boardData.stats.openIssues),
                            String(boardData.stats.openPulls),
                            String(boardData.stats.closedIssues),
                            String(boardData.stats.mergedPulls))),
                      ),
                      h('div', { style: S.line },
                        h('span', { style: S.label }, t('闲置')),
                        h('span', { style: S.value },
                          tf(t('{0} 条超过 {1} 天没有更新'), String(boardData.stats.stale), String(boardData.stats.staleDays))),
                      ),
                      boardData.stats.authors.length
                        ? h('div', { style: S.line },
                          h('span', { style: S.label }, t('活跃作者')),
                          h('span', { style: S.value }, boardData.stats.authors.map((item) => `${item.user} (${item.count})`).join(' · ')),
                        )
                        : null,
                    ),
                    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 10 } },
                      boardData.columns.map((column) =>
                        h('div', { key: column.id, style: S.card },
                          h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                            h('strong', { style: { fontSize: 12 } },
                              { openIssues: t('未关闭 Issue'), openPulls: t('开放 PR'), closed: t('最近关闭'), merged: t('最近合并') }[column.id]),
                            h('span', { style: S.meta }, String(column.items.length)),
                          ),
                          column.items.length
                            ? column.items.slice(0, 20).map((item) =>
                              h('div', { key: `${column.id}-${item.number}`, style: { ...S.row, alignItems: 'flex-start' } },
                                h('span', { style: { ...S.meta, width: 46 } }, `#${item.number}`),
                                h('span', { style: S.name }, item.title),
                                item.labels.length ? h('span', { style: S.meta }, item.labels.join(', ')) : null,
                              ),
                            )
                            : h('p', { style: S.notice }, t('空')),
                        ),
                      ),
                    ),
                    h('p', { style: S.notice }, t('每列最多显示 20 条，按 GitHub 的更新时间排序。')),
                  )
                  : null,
              )
              : null,
            // F-12: the forum of this repository. A read-only page on purpose — the
            // three writes (comment, answer, close) live in `gh_discussions`, where
            // the approval card can see them, and a panel button that skipped the
            // gate would be the one way around it.
            repoTab === 'discussions'
              ? h('div', null,
                h('div', { style: { ...S.card, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                  h('span', { style: S.meta }, selectedRepo || targetRepoFull() || t('未选仓库')),
                  h('button', { style: S.button, disabled: busy === 'discussions', onClick: loadDiscussions }, busy === 'discussions' ? t('读取中…') : t('读取讨论')),
                  h('span', { style: S.meta }, t('只读：发帖 / 标答案 / 关闭请用 gh_discussions（那里有审批闸门）')),
                ),
                discussionsData
                  ? h('div', { style: S.card },
                    h('strong', { style: { fontSize: 13 } },
                      tf(t('讨论（共 {0} 条，已取回 {1} 条）'), String(discussionsData.totalCount), String(discussionsData.returned))),
                    discussionsData.items.length
                      ? discussionsData.items.map((item) =>
                        h('div', { key: item.id, style: { ...S.row, alignItems: 'flex-start' } },
                          h('span', { style: { ...S.meta, width: 46 } }, `#${item.number}`),
                          h('span', { style: S.name }, item.title),
                          h('span', { style: S.meta },
                            [item.category, item.answered ? t('已回答') : t('未回答'), item.closed ? t('已关闭') : ''].filter(Boolean).join(' · ')),
                        ),
                      )
                      : h('p', { style: S.notice }, t('这个仓库没有讨论（或没启用 Discussions）。')),
                    discussionsData.pageInfo && discussionsData.pageInfo.hasNextPage
                      ? h('p', { style: S.notice }, t('还有更多：翻页要用 gh_discussions 带 cursor（面板只取第一页）。'))
                      : null,
                  )
                  : null,
              )
              : null,
          )
          : null,

    // [client-src/70-console-views-b.js] — assembled into client.js by scripts/build-client.mjs
        view === 'inbox'
          ? h('div', null,
            h('div', { style: { display: 'flex', gap: 8, marginBottom: 10, flexWrap: 'wrap' } },
              h('span', { style: { ...S.meta, alignSelf: 'center' } }, selectedRepo || targetRepoFull() || t('未选仓库')),
              h('button', { style: S.button, disabled: busy === 'inbox', onClick: loadInbox }, busy === 'inbox' ? '拉取中…' : t('拉取')),
            ),
            inbox.errors && inbox.errors.length
              ? inbox.errors.map((item, index) => h('div', { key: index, style: S.warn }, item))
              : null,
            h('div', { style: S.card },
              h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                h('strong', { style: { fontSize: 13 } }, t('通知')),
                h('div', { style: { display: 'flex', gap: 6 } },
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, disabled: busy === 'notice', onClick: loadNotifications }, t('拉取')),
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, disabled: busy === 'notice-read', onClick: readAllNotifications }, t('全部已读')),
                ),
              ),
              h('p', { style: S.notice }, t('通知只有「个人访问令牌 / 环境变量」连接能读；GitHub 不对 App 令牌开放这个接口。')),
              notifications
                ? notifications.items.length
                  ? notifications.items.map((item) =>
                    h('div', { key: item.id, style: S.row },
                      h('span', { style: { ...S.meta, width: 64 } }, item.reason),
                      h('span', { style: S.name }, item.title || item.type),
                      h('span', { style: S.meta }, item.repo),
                    ),
                  )
                  : h('p', { style: S.notice }, tf(t('没有未读通知（{0} 条）'), notifications.count))
                : null,
            ),
            h('div', { style: S.card },
              h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                h('strong', { style: { fontSize: 13 } }, tf(t('批量操作（已选 {0} 条）'), String(Object.keys(selected).length))),
                h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, onClick: () => runBatchOp('label') }, t('打标签')),
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, onClick: () => runBatchOp('close') }, t('关闭')),
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, onClick: () => runBatchOp('reopen') }, t('重开')),
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, onClick: () => runBatchOp('comment') }, t('批量评论')),
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, onClick: () => runBatchOp('rerun') }, t('重跑流水线')),
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, onClick: () => setSelected({}) }, t('清除选择')),
                ),
              ),
              h('p', { style: S.notice }, t('勾选下面的 Issue / 运行条目后在这里执行；一次最多 50 条，逐条串行、每条都过同一守卫并留痕，单条失败不影响其余。')),
              batchResult
                ? h('div', null,
                  h('p', { style: batchResult.failed ? S.warn : S.notice },
                    tf(t('{0}：成功 {1} / 失败 {2}'), batchResult.op, String(batchResult.ok), String(batchResult.failed)),
                  ),
                  batchResult.results.map((item, index) =>
                    h('div', { key: `${item.target}-${index}`, style: S.row },
                      h('span', { style: S.name }, item.target),
                      h('span', { style: S.meta }, item.ok ? item.detail : `${t('失败')} · ${item.detail}`),
                    ),
                  ),
                )
                : null,
            ),
            inbox.issues
              ? h('div', { style: S.card },
                h('strong', { style: { fontSize: 13 } }, `Issues (${inbox.issues.returned})`),
                inbox.issues.items.map((item) =>
                  h('div', { key: item.number, style: S.row },
                    h('input', {
                      type: 'checkbox',
                      checked: Boolean(selected[`issue:${item.number}`]),
                      onChange: () => toggleSelected('issue', item.number, `#${item.number} ${item.title}`),
                    }),
                    h('span', { style: { ...S.meta, width: 46 } }, `#${item.number}`),
                    h('span', { style: S.name }, item.title),
                    h('span', { style: S.meta }, item.isPullRequest ? 'PR' : item.user),
                    h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, disabled: busy === 'issue', onClick: () => toggleIssue(item) }, item.state === 'open' ? '关闭' : t('重开')),
                  ),
                ),
              )
              : null,
            inbox.pulls
              ? h('div', { style: S.card },
                h('strong', { style: { fontSize: 13 } }, `Pull requests (${inbox.pulls.returned})`),
                inbox.pulls.items.map((item, index) =>
                  h('div', {
                    key: item.number,
                    style: { ...S.row, cursor: 'pointer', ...(index === cursorOn ? { background: 'var(--dsw-alias-bg-layer-2)', outline: '1px solid var(--dsw-alias-border-l2)' } : {}) },
                    onClick: () => { setListCursor(index); openPull(item.number) },
                  },
                    h('span', { style: { ...S.meta, width: 46 } }, `#${item.number}`),
                    h('span', { style: S.name }, item.title),
                    h('span', { style: S.meta }, `${item.head} → ${item.base}`),
                  ),
                ),
              )
              : null,
            inbox.runs
              ? h('div', { style: S.card },
                h('strong', { style: { fontSize: 13 } }, `Actions (${inbox.runs.items.length})`),
                inbox.runs.items.map((item) =>
                  h('div', { key: item.id, style: S.row },
                    h('input', {
                      type: 'checkbox',
                      checked: Boolean(selected[`run:${item.id}`]),
                      onChange: () => toggleSelected('run', item.id, `run ${item.id} ${item.name}`),
                    }),
                    h('span', { style: S.name }, item.name),
                    h('span', { style: S.meta }, `${item.status}${item.conclusion ? ` / ${item.conclusion}` : ''}`),
                    h('span', { style: S.meta }, item.branch || ''),
                    h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, disabled: busy === 'log', onClick: () => showLog(item.id) }, t('日志')),
                  ),
                ),
              )
              : null,
            runLog
              ? h('div', { style: S.card },
                h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                  h('strong', { style: { fontSize: 13 } }, tf(t('日志 · {0}'), runLog.name || runLog.runId)),
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, onClick: () => setRunLog(null) }, t('关闭')),
                ),
                h('pre', { style: S.pre }, runLog.tail),
              )
              : null,
            pullDetail
              ? h('div', { style: S.card },
                h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                  h('strong', { style: { fontSize: 13 } }, `#${pullDetail.number} ${pullDetail.title}`),
                  h('span', { style: S.badge(pullDetail.mergeableState === 'clean' || pullDetail.mergeable) }, `${pullDetail.state} · ${pullDetail.mergeableState || '?'}`),
                ),
                h('div', { style: S.line }, h('span', { style: S.label }, t('分支')), h('span', { style: S.value }, `${pullDetail.head} → ${pullDetail.base}`)),
                h('div', { style: S.line }, h('span', { style: S.label }, t('变更')), h('span', { style: S.value }, tf(t('+{0} / -{1} · {2} 个文件'), pullDetail.additions, pullDetail.deletions, pullDetail.changedFiles))),
                pullDetail.body ? h('pre', { style: S.pre }, pullDetail.body) : null,
                pullDetail.files.map((file) =>
                  h('div', { key: file.path, style: { marginTop: 8 } },
                    h('div', { style: { ...S.meta } }, tf(t('{0} · {1} +{2}/-{3} · 行内评论示例：'), file.path, file.status, file.additions, file.deletions), h('code', null, `${file.path}#1`)),
                    h('pre', { style: { ...S.pre, maxHeight: 220 } }, file.patch || t('（二进制或过大，无 patch）')),
                  ),
                ),
                h('div', { style: { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' } },
                  h('input', { style: { ...S.input, flex: 1, minWidth: 200 }, value: inlineTarget, placeholder: t('行内评论：path#line，例如 src/index.js#42'), onChange: (event) => setInlineTarget(event.target.value) }),
                  h('button', { style: S.button, disabled: busy === 'comment', onClick: () => sendPullComment(true) }, t('行内评论')),
                ),
                h('div', { style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' } },
                  h('input', { style: { ...S.input, flex: 1, minWidth: 200 }, value: commentDraft, placeholder: t('会话评论'), onChange: (event) => setCommentDraft(event.target.value) }),
                  h('button', { style: S.button, disabled: busy === 'comment', onClick: () => sendPullComment(false) }, t('发表评论')),
                ),
                h('div', { style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' } },
                  h('input', { style: { ...S.input, flex: 1, minWidth: 200 }, value: reviewNote, placeholder: t('review 说明（请求修改必填）'), onChange: (event) => setReviewNote(event.target.value) }),
                  h('button', { style: S.primary, disabled: busy === 'review', onClick: () => sendReview('APPROVE') }, t('批准')),
                  h('button', { style: S.button, disabled: busy === 'review', onClick: () => sendReview('REQUEST_CHANGES') }, t('请求修改')),
                  h('button', { style: S.button, disabled: busy === 'review', onClick: () => sendReview('COMMENT') }, t('仅评论')),
                ),
                h('div', { style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' } },
                  h('button', {
                    style: S.danger,
                    disabled: busy === 'merge',
                    onClick: () => {
                      const ref = repoRef()
                      if (!ref) return
                      const args = { ...ref, number: pullDetail.number, method: 'squash' }
                      void requestConfirm({
                        tool: 'gh_pulls',
                        action: 'merge',
                        args,
                        title: tf(t('合并 #{0}（squash）？'), pullDetail.number),
                        onConfirm: (confirmName) =>
                          runChecked('merge', async () => {
                            await confirmedWrite(api, 'pull/merge', args, confirmName)
                            await openPull(pullDetail.number)
                          }),
                      })
                    },
                  }, t('合并（squash）')),
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, onClick: () => setPullDetail(null) }, t('收起')),
                ),
              )
              : null,
          )
          : null,

        view === 'settings' && sub === 'publish'
          ? h('div', null,
            h('div', { style: S.card },
              h('strong', { style: { fontSize: 13 } }, t('把它发到 GitHub')),
              h('label', { style: { display: 'block', margin: '10px 0 4px', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, t('1. 要发布的插件')),
              h('input', { style: S.input, value: privacy ? maskPath(publishDir) : publishDir, placeholder: t('插件目录，例如 …\\my-plugin'), onChange: (event) => setPublishDir(event.target.value) }),
              discovered && discovered.items && discovered.items.length
                ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 } },
                  h('span', { style: { ...S.meta, alignSelf: 'center' } }, t('或从本地发现里选：')),
                  discovered.items.slice(0, 4).map((item) =>
                    h('button', { key: item.dir, style: { ...S.button, padding: '2px 8px', fontSize: 12 }, disabled: Boolean(preflightingDir), onClick: () => useCandidate(item) }, privacy ? maskName(item.name || maskPath(item.dir)) : item.name || item.dir),
                  ),
                )
                : null,
              h('label', { style: { display: 'block', margin: '10px 0 4px', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, t('2. 发布到哪个账号')),
              targetOwner
                ? h('div', { style: { ...S.line, padding: '2px 0' } },
                    h('span', { style: S.value }, targetOwner),
                    h('span', { style: S.meta }, status && status.installation ? `installation ${privacy ? '•••' : status.installation.id}` : ''),
                  )
                : !status || !status.configured
                  ? h('button', { style: S.primary, disabled: busy === 'register', onClick: () => registerApp(false) }, busy === 'register' ? '准备中…' : t('连接 GitHub（点一次）'))
                  : h('div', null,
                    h('a', { href: installUrl, target: '_blank', rel: 'noreferrer', style: { ...S.primary, display: 'inline-block', textDecoration: 'none' } }, t('打开 App 安装页')),
                    h('p', { style: S.notice }, t('App 已注册但还没安装到账号；装完几秒后这里会自动变成账号名。')),
                  ),
              h('label', { style: { display: 'block', margin: '10px 0 4px', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, t('3. 仓库名')),
              h('input', { style: S.input, value: repoTarget, placeholder: 'my-plugin', onChange: (event) => { setRepoTarget(event.target.value); setRepoTargetEdited(true) } }),
              targetOwner && repoTarget
                ? h('p', { style: S.notice }, t('将发布到：'), h('strong', null, `${targetOwner}/${repoTarget}`))
                : null,
              h('p', { style: { ...S.warn, fontSize: 12 } }, t('目标仓库必须已经存在，并且已经授权给这个 App；插件不会替你新建仓库。')),
              createRepoUrl
                ? h('p', { style: S.notice },
                    t('还没有这个仓库？'),
                    h('a', { href: createRepoUrl, target: '_blank', rel: 'noreferrer', style: { color: 'var(--dsw-alias-brand-primary)' } }, t('在 GitHub 上建一个同名仓库')),
                    t('，建好后回 GitHub 把新仓库勾进这个 App 的安装范围，再回来点发布。'),
                  )
                : null,
              h('div', { style: { display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' } },
                h('button', { style: S.button, disabled: busy === 'preflight', onClick: () => { void runPreflight() } }, preflightingDir ? '体检中…' : t('先体检（不推送文件）')),
                h('button', { style: S.primary, disabled: busy === 'publish' || !targetOwner, onClick: startPublish }, busy === 'publish' ? '发布中…' : t('发布到 GitHub')),
              ),
              !targetOwner
                ? h('p', { style: S.notice }, t('按钮灰着是因为还没完成第 2 步。'))
                : null,
              h('button', { style: { ...S.button, marginTop: 10, padding: '3px 10px', fontSize: 12 }, onClick: () => setShowAdvanced((value) => !value) },
                showAdvanced ? '收起高级设置' : t('高级设置（分支 / 说明）')),
              showAdvanced
                ? h('div', null,
                  h('label', { style: { display: 'block', margin: '10px 0 4px', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, tf(t('分支（默认 {0}）'), status && status.publish ? status.publish.branch : 'main')),
                  h('input', { style: S.input, value: publishBranch, placeholder: status && status.publish ? status.publish.branch : 'main', onChange: (event) => setPublishBranch(event.target.value) }),
                  h('label', { style: { display: 'block', margin: '10px 0 4px', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, t('Release 说明（可留空）')),
                  h('textarea', { style: { ...S.input, minHeight: 70 }, value: publishNotes, onChange: (event) => setPublishNotes(event.target.value) }),
                  h('p', { style: S.notice }, tf(t('发布会在仓库上设置 {0} topic，供插件市场索引抓取。'), status && status.publish ? status.publish.topic : 'dsh-plugin')),
                  h('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l1)', marginTop: 12, paddingTop: 10 } },
                    h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                      h('strong', { style: { fontSize: 12 } }, t('可选：发到 npm（需要 npm 通行密钥）')),
                      npmState ? h('span', { style: S.badge(npmState.phase === 'ready') }, NPM_PHASE[npmState.phase] || npmState.phase) : null,
                    ),
                    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 } },
                      h('button', { style: S.button, disabled: busy === 'npmstate' || !targetOwner, onClick: loadNpmState }, busy === 'npmstate' ? '检查中…' : t('检查状态')),
                      h('button', { style: S.button, disabled: busy === 'npm' || !targetOwner, onClick: runNpmPublish }, busy === 'npm' ? '处理中…' : t('生成 workflow 并触发发布')),
                      npmState && npmState.urls && npmState.urls.secrets
                        ? h('a', { href: npmState.urls.secrets, target: '_blank', rel: 'noreferrer', style: { ...S.button, textDecoration: 'none', display: 'inline-block' } }, t('打开 Secrets 页面'))
                        : null,
                      npmState && npmState.urls && npmState.urls.trustedPublisher
                        ? h('a', { href: npmState.urls.trustedPublisher, target: '_blank', rel: 'noreferrer', style: { ...S.button, textDecoration: 'none', display: 'inline-block' } }, t('打开 Trusted Publisher'))
                        : null,
                    ),
                    npmState && npmState.phase === 'needs-first-publish'
                      ? h('div', null,
                        h('p', { style: S.warn }, t('如果 npm 要求通行密钥而你的手机/电脑连不上：跳过 npm，用上面的「分发（不需要 npm）」。npm 只是额外渠道，不是 DSH 插件的必需项。')),
                        h('p', { style: S.notice }, t('仍然想发 npm 的话，按顺序做：')),
                        h('ol', { style: { ...S.notice, paddingLeft: 20, margin: '4px 0', lineHeight: 1.8 } },
                          (npmState.steps || []).map((step, index) => h('li', { key: index }, step)),
                        ),
                        npmState.fields && npmState.fields.length
                          ? h('div', { style: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8, marginTop: 8, overflow: 'hidden' } },
                            h('div', { style: { padding: '5px 10px', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', background: 'var(--dsw-alias-bg-layer-2)' } }, t('npm 表单对照表（按顺序从上往下核一遍）')),
                            npmState.fields.map((field, index) =>
                              h('div', { key: index, style: { display: 'grid', gridTemplateColumns: '1.05fr 1fr', gap: 8, padding: '5px 10px', fontSize: 12, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
                                h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, field.label),
                                h('span', null,
                                  field.label === 'Token name' ? h(CopyValue, { value: field.value }) : field.value,
                                  field.note ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)', marginLeft: 6 } }, `· ${field.note}`) : null,
                                ),
                              ),
                            ),
                          )
                          : null,
                        h('p', { style: S.notice }, t('secret 的名字必须是：'), h(CopyValue, { value: 'NPM_TOKEN' })),
                        npmState.urls && npmState.urls.tokens
                          ? h('a', { href: npmState.urls.tokens, target: '_blank', rel: 'noreferrer', style: { fontSize: 12, color: 'var(--dsw-alias-brand-primary)' } }, t('打开 npm 建 token 页面（已带你的用户名）'))
                          : null,
                      )
                      : null,
                    npmState && npmState.phase === 'ready'
                      ? h('div', null,
                        h('p', { style: S.notice }, t('包已在 npm 上。把这些值填进 Trusted Publisher（填一次，以后不需要任何 token）：')),
                        h('div', null,
                          h(CopyValue, { label: 'Provider', value: npmState.trustedPublisherValues.provider }),
                          h(CopyValue, { label: 'Organization/user', value: npmState.trustedPublisherValues.userOrOrg }),
                          h(CopyValue, { label: 'Repository', value: npmState.trustedPublisherValues.repository }),
                          h(CopyValue, { label: 'Workflow filename', value: npmState.trustedPublisherValues.workflowFile }),
                          h(CopyValue, { label: 'Allowed action', value: npmState.trustedPublisherValues.allowedAction }),
                        ),
                      )
                      : null,
                    npmState && npmState.phase === 'needs-workflow'
                      ? h('p', { style: S.notice }, t('包已在 npm 上，但仓库里还没有发布 workflow：点上面的「生成 workflow 并触发发布」即可。'))
                      : null,
                    npmRun
                      ? h('p', { style: S.notice },
                        tf(t('运行状态：{0}{1}'), npmRun.status || 'unknown', npmRun.conclusion ? ` / ${npmRun.conclusion}` : ''),
                        npmRun.url ? h('a', { href: npmRun.url, target: '_blank', rel: 'noreferrer', style: { marginLeft: 8, color: 'var(--dsw-alias-brand-primary)' } }, t('打开 run')) : null,
                      )
                      : null,
                  ),
                )
                : null,
              h('p', { style: S.notice }, t('发布会把目录里的文件提交到这个仓库，建一个 v<版本> 的 Release，并检查是否已被市场收录。不会执行 npm install 或仓库里的任何脚本；同一版本重跑不会产生第二个 Release。')),
            ),
            h(PreflightView, { report }),
            h(StepsView, { job }),
            h('div', { style: S.card },
              h('strong', { style: { fontSize: 13 } }, t('分发（不需要 npm）')),
              h('p', { style: S.notice }, t('把插件打包成 .tgz 挂到这次 Release 上，并给出钉住提交的 git 地址。Market 索引用的也是同一个 git 源，所以 Discover 安装同样不需要 npm。')),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                h('button', { style: S.primary, disabled: busy === 'asset' || !targetOwner, onClick: makeReleaseAsset }, busy === 'asset' ? '打包中…' : t('打包并挂到 Release')),
                h('button', { style: S.button, disabled: busy === 'readiness' || !targetOwner, onClick: checkReadiness }, busy === 'readiness' ? '检查中…' : t('检查能否上 dshmarket')),
              ),
              readiness
                ? h('div', { style: { marginTop: 8 } },
                  h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                    h('strong', { style: { fontSize: 12 } }, readiness.ready ? '可以提交到 dshmarket 了' : t('还有阻断项未满足')),
                    h('span', { style: S.badge(readiness.ready) }, readiness.ready ? 'ready' : 'blocked'),
                  ),
                  readiness.checks.map((item) =>
                    h('div', { key: item.id, style: S.line },
                      h('span', { style: { ...S.meta, width: 14, flex: '0 0 auto', color: item.level === 'block' ? 'var(--dsw-alias-state-error-primary)' : item.level === 'warn' ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)' } }, item.level === 'pass' ? '✓' : item.level === 'block' ? '✕' : item.level === 'warn' ? '!' : '·'),
                      h('span', { style: S.value }, item.title, item.detail ? h('span', { style: S.meta }, ` — ${item.detail}`) : null),
                    ),
                  ),
                  readiness.entry && readiness.entry.tarball
                    ? h(CopyValue, { label: t('条目字段 tarball：'), value: readiness.entry.tarball })
                    : null,
                )
                : null,
              releaseAsset
                ? h('div', null,
                  releaseAsset.asset && releaseAsset.asset.uploaded
                    ? h('p', { style: S.notice }, tf(t('已上传 {0}（{1} KB）：'), releaseAsset.asset.name, Math.round(releaseAsset.asset.size / 1024)),
                        h('a', { href: releaseAsset.asset.url, target: '_blank', rel: 'noreferrer', style: { marginLeft: 6, color: 'var(--dsw-alias-brand-primary)' } }, t('下载')))
                    : h('p', { style: S.warn }, tf(t('上传失败：{0}'), releaseAsset.asset ? releaseAsset.asset.reason : '未知原因')),
                  releaseAsset.gitInstall ? h(CopyValue, { label: t('git 安装地址：'), value: releaseAsset.gitInstall }) : null,
                )
                : null,
            ),
          )
          : null,

        view === 'settings' && sub === 'publish'
          ? h('div', null,
            h('div', { style: S.card },
              h('label', { style: { display: 'block', fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginBottom: 4 } }, t('包名（npm 名，如 dsh-my-plugin）')),
              h('input', { style: S.input, value: probeName, placeholder: 'dsh-my-plugin', onChange: (event) => setProbeName(event.target.value) }),
              h('label', { style: { display: 'block', fontSize: 12, color: 'var(--dsw-alias-label-secondary)', margin: '10px 0 4px' } }, t('版本号（探测 Release 用；体检后自动填入 package.json 的版本）')),
              h('input', { style: S.input, value: probeVersion, placeholder: '0.1.0', onChange: (event) => setProbeVersion(event.target.value) }),
              h('p', { style: S.notice }, tf(t('仓库取自发布页：{0}。探测失败一律记作「未知」，不判为未收录；收录通常滞后 1–2 天。'), targetOwner ? `${targetOwner}/${repoTarget || '?'}` : '未连接账号（GitHub 侧两项会跳过）')),
              h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
                h('button', { style: S.button, disabled: busy === 'probe', onClick: runProbe }, busy === 'probe' ? '探测中…' : t('探测')),
              ),
            ),
            probe
              ? h('div', { style: S.card },
                h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                  h('strong', { style: { fontSize: 13 } }, t('探测结果')),
                  h('span', { style: S.badge(probe.summary === 'listed') }, PROBE_STATE[probe.summary] || probe.summary),
                ),
                probe.results.map((item) =>
                  h('div', { key: item.id, style: S.row },
                    h('span', { style: S.name }, item.id),
                    h('span', { style: { ...S.meta, width: 52 } }, PROBE_STATE[item.state] || item.state),
                    h('span', { style: { ...S.meta, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.detail),
                  ),
                ),
              )
              : null,
            h('div', { style: S.card },
              h('strong', { style: { fontSize: 13 } }, t('自建市场索引')),
              h('p', { style: S.notice }, t('在仓库里生成 format-1 的 market/index.json（Git 源 + 当前提交），你把自己的这个地址加进 DSH 插件市场源后，Discover 里就能直接看到并安装。')),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                h('button', { style: S.button, disabled: busy === 'index' || !targetOwner, onClick: makeMarketIndex }, busy === 'index' ? '生成中…' : t('生成 / 更新市场索引')),
                h('button', { style: S.primary, disabled: busy === 'attach', onClick: attachMarket }, busy === 'attach' ? '写入中…' : t('一键加入 DSH 市场源')),
              ),
              marketAttach
                ? marketAttach.attached
                  ? h('p', { style: S.notice }, tf(t('已加入市场源：{0}{1}。打开设置 → 插件 → 发现即可看到。'), marketAttach.url, marketAttach.added ? '' : '（原本已在列表里）'))
                  : h('div', null,
                    h('p', { style: S.warn }, marketAttach.reason || t('没能自动写入市场源')),
                    marketAttach.url ? h(CopyValue, { label: t('手动添加这个地址：'), value: marketAttach.url }) : null,
                    marketAttach.manual ? h('p', { style: S.notice }, marketAttach.manual) : null,
                  )
                : null,
              marketIndex
                ? h('div', null,
                  h('p', { style: S.notice }, t('本机可用地址（raw / CDN 在你的网络里不通时用这个，加进 DSH 市场源）：'),
                    h('br'),
                    h('span', { style: { color: 'var(--dsw-alias-brand-primary)', overflowWrap: 'anywhere' } },
                      `${typeof window !== 'undefined' ? window.location.origin : ''}${marketIndex.localUrl || ''}`),
                  ),
                  h('p', { style: S.notice }, t('公开地址（分享给别人用）：'),
                    h('br'),
                    h('span', { style: { color: 'var(--dsw-alias-brand-primary)', overflowWrap: 'anywhere' } }, marketIndex.url),
                  ),
                  h('p', { style: S.notice }, tf(t('安装标识：{0}'), marketIndex.installSpec)),
                )
                : null,
            ),
          )
          : null,
        view === 'activity'
          ? h('div', null,
            h('div', { style: { ...S.card, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h('span', { style: S.meta }, selectedRepo || targetRepoFull() || t('未选仓库')),
              h('button', { style: S.button, disabled: busy === 'activity', onClick: loadActivity }, busy === 'activity' ? t('读取中…') : t('刷新动态')),
              h('span', { style: S.meta }, t('这里读的是 GitHub 上这个仓库的事件流；本插件自己的写操作留痕在「设置 → 审计」。')),
            ),
            activity
              ? h('div', { style: S.card },
                h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                  h('strong', { style: { fontSize: 13 } }, tf(t('最近 {0} 条事件'), String(activity.returned))),
                  h('span', { style: S.meta }, t('GitHub 最多保留 300 条 / 90 天')),
                ),
                activity.items.length
                  ? activity.items.map((item) =>
                    h('div', { key: item.id, style: { ...S.row, alignItems: 'flex-start' } },
                      h('span', { style: { ...S.meta, width: 150 } }, String(item.createdAt || '').replace('T', ' ').slice(0, 19)),
                      h('span', { style: { ...S.meta, width: 130 } }, item.type),
                      h('span', { style: { ...S.meta, width: 110 } }, item.actor),
                      h('span', { style: S.value }, item.action ? `${item.action}${item.subject ? ` · ${item.subject}` : ''}` : item.subject || '—'),
                    ),
                  )
                  : h('p', { style: S.notice }, t('这个仓库最近没有事件。')),
              )
              : h('p', { style: S.notice }, t('点「刷新动态」读取这个仓库在 GitHub 上的最近事件。')),
          )
          : null,
        view === 'settings' && sub === 'audit'
          ? h('div', null,
            h('div', { style: S.card },
              h('div', { style: { ...S.line, justifyContent: 'space-between' } },
                h('strong', { style: { fontSize: 13 } }, t('审计')),
                h('div', { style: { display: 'flex', gap: 6 } },
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, disabled: busy === 'audit', onClick: () => loadAudit('all') }, t('全部')),
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, disabled: busy === 'audit', onClick: () => loadAudit('failed') }, t('仅被拒绝')),
                  h('button', { style: { ...S.button, padding: '1px 8px', fontSize: 11 }, disabled: busy === 'audit', onClick: () => loadAudit('ok') }, t('仅成功')),
                ),
              ),
              h('p', { style: S.notice }, t('每个写请求（成功或被拒）都在这里留痕；文件在本地，不会上传。')),
              audit
                ? h('div', null,
                  h('p', { style: S.notice },
                    tf(t('共 {0} 条，其中被拒绝 {1} 条。文件：{2}'),
                      String(audit.summary ? audit.summary.returned : 0),
                      String(audit.summary ? audit.summary.refused : 0),
                      audit.path ? (privacy ? maskPath(audit.path) : audit.path) : ''),
                  ),
                  // F-14: what the request budget actually cost. `304 命中` is the
                  // saving, `缓存` is how many endpoints hold a validator, and
                  // `限流` is counted rather than inferred from a red row.
                  status && status.stats
                    ? h('p', { style: S.notice },
                      tf(t('请求 {0} 次 · 304 命中 {1} 次 · 缓存 {2} 个端点 · 限流 {3} 次'),
                        String(status.stats.requests || 0),
                        String(status.stats.notModified || 0),
                        String(status.stats.cached || 0),
                        String(status.stats.rateLimited || 0)),
                    )
                    : null,
                  audit.items.length
                    ? audit.items
                        .slice()
                        .reverse()
                        .map((entry, index) => h(AuditRow, { key: `${entry.at || ''}-${index}`, entry }))
                    : h('p', { style: S.notice }, t('没有匹配的审计记录')),
                )
                : h('p', { style: S.notice }, t('点一个筛选按钮读取本机的审计记录')),
            ),
          )
          : null,
      )
    }

    // [client-src/80-page-apply.js] — assembled into client.js by scripts/build-client.mjs
    const Page = () => h('div', { style: S.page }, h(Console))

    function SidebarIcon() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 36 36', 'aria-hidden': true, style: { display: 'block', color: 'currentColor' } },
        h('g', { fill: 'currentColor' },
          h('path', { d: 'M18 17.2 22.9 22.1 18 27 13.1 22.1Z' }),
          h('rect', { x: 16.6, y: 11.8, width: 2.8, height: 6.6, rx: 1 }),
          h('path', { d: 'M18 9.4 21.9 13.5 14.1 13.5Z' }),
        ),
      )
    }

    function SettingsIcon() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 36 36', 'aria-hidden': true, style: { display: 'block', color: 'currentColor' } },
        h('g', { fill: 'currentColor' },
          h('path', { d: 'M18 17.2 22.9 22.1 18 27 13.1 22.1Z' }),
          h('rect', { x: 16.6, y: 11.8, width: 2.8, height: 6.6, rx: 1 }),
          h('path', { d: 'M18 9.4 21.9 13.5 14.1 13.5Z' }),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // Locale setup must never be able to take the panel down with it.
        try {
          installLocale(ctx)
        } catch {
          /* keep the Chinese source text */
        }
        // One bad slot must not hide the whole panel, so each registration is
        // isolated and reports itself to the console instead of throwing.
        const inject = (name, run) => {
          try {
            ctx.slots.inject(name, run)
          } catch (error) {
            console.error('[github-console] slot inject failed:', name, error)
          }
        }
        inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: 'github-console', order: 31, label: t('GitHub 控制台') }, SidebarIcon),
        )
        inject('main', () => ctx.slots.register({ name: 'main', key: 'github-console' }, Page))
        inject('settings.section', () =>
          ctx.slots.register({ name: 'settings.section', id: 'github-console', order: 31, label: t('GitHub 控制台') }, Console),
        )
        inject('settings.section.icon', () =>
          ctx.slots.register({ name: 'settings.section.icon', id: 'github-console' }, SettingsIcon),
        )
        console.info('[github-console] client applied')
      },
    }
  },
})
