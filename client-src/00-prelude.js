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

