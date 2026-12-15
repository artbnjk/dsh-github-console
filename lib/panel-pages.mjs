/**
 * The `/github-console` page surface: every route that answers a browser with
 * HTML or a static file instead of JSON — the App manifest setup and callback
 * pages, the OAuth callback, the two device-flow pages, the locale dictionary,
 * the icon and the anonymous market index.
 *
 * Why this is its own module: lib/panel.mjs had reached 950/950 lines with both
 * the page routes and the `/api/*` dispatch table inside it, and five route
 * batches (V-05, V-07, N-01, Z-04, G-06) all landed in that one file. Raising the
 * ceiling only moves the problem one batch later, so the surface splits instead:
 * the host route auth (WebServer), the bridge token and the `/api/*` credential
 * check stay in lib/panel.mjs because they cannot be judged from over here, and
 * this module holds no credential and no admission decision — only the bodies
 * the host route auth admits.
 *
 * Every page reaches GitHub only through `gh` (the `call()` gate). The factory
 * takes what apply() used to close over as parameters, so no module boundary
 * holds a second, hidden owner for shared state (D-03 S0).
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { APP_CRED, INDEX_CRED, PLUGIN_DIR, PREFIX } from './context.mjs'
import { appendAudit } from './gh.mjs'
import { errorMessage, escapeHtml, requestOrigin, sendHtml, sendJson } from './http.mjs'

export function createPanelPages(deps) {
  const { gh, cfg } = deps

  async function handleSetup(request, response) {
    const state = gh.beginManifest()
    const origin = requestOrigin(request)
    const manifest = buildManifestFor(origin)
    const action = `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`
    const html = `<!doctype html><meta charset="utf-8"><title>注册 GitHub App</title>
<body style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:#f6f7f9;margin:0;padding:48px 16px">
<div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e3e6ea;border-radius:12px;padding:26px 30px">
<h2 style="margin:0 0 10px;font-size:19px">正在跳转到 GitHub 创建 App</h2>
<p style="color:#57606a;font-size:13px;line-height:1.7">GitHub 页面上只需点一次 <b>Create GitHub App</b>，回调地址已预填为 <code>${escapeHtml(origin + PREFIX + '/callback')}</code>。若页面没有自动跳转，点下面的按钮。</p>
<form id="dgh-form" method="post" action="${escapeHtml(action)}">
  <input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
  <button type="submit" style="margin-top:16px;padding:9px 18px;border:0;border-radius:8px;background:#3E6FD8;color:#fff;font-size:14px;cursor:pointer">打开 GitHub 创建页</button>
</form>
<script>document.getElementById('dgh-form').submit()</script>
</div></body>`
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    response.end(html)
  }

  function buildManifestFor(origin) {
    const suffix = crypto.randomBytes(3).toString('hex')
    return {
      name: cfg.appName || `DSH GitHub Console ${suffix}`,
      url: 'https://github.com/deepseek-ai/deepseek-harness',
      description: 'DeepSeek Harness GitHub console: repository tools and plugin publishing.',
      redirect_url: `${origin}${PREFIX}/callback`,
      public: false,
      request_oauth_on_install: false,
      default_permissions: {
        metadata: 'read',
        contents: 'write',

        pull_requests: 'write',
        issues: 'write',
        actions: 'write',
        workflows: 'write',
      },
      default_events: [],
    }
  }

  async function handleCallback(request, response, url) {
    const code = url.searchParams.get('code')
    const state = url.searchParams.get('state')
    const error = url.searchParams.get('error')
    if (error || !code) {
      sendHtml(response, 400, '注册中断', error || '没有收到 code，请回到侧栏重新发起注册。')
      return
    }
    try {
      const result = await gh.completeManifest(code, state)
      const installUrl = result.slug ? `https://github.com/apps/${result.slug}/installations/new` : 'https://github.com/apps'
      sendHtml(
        response,
        200,
        'GitHub App 已创建',
        '私钥已写入 DSH 凭据服务。下一步把 App 安装到你的账号或组织，安装完成后回到 DSH 侧栏。',
        `<p style="margin:14px 0 0"><a href="${escapeHtml(installUrl)}" style="display:inline-block;padding:8px 16px;border-radius:8px;background:#3E6FD8;color:#fff;text-decoration:none;font-size:13px">安装 App</a></p>` +
          `<p style="color:#8c959f;font-size:12px;margin-top:12px">App ID ${escapeHtml(result.appId)}</p>`,
      )
    } catch (failure) {
      sendHtml(response, 400, '换取 App 凭据失败', errorMessage(failure))
    }
  }

  /**
   * Answers one page route, or returns false so the caller keeps walking its own
   * chain. The host's WebServer route auth has already admitted the request, and
   * `/bridge` plus `/api/*` are checked after this — their order relative to the
   * host route auth is the panel's security property and is owned there, not here.
   */
  async function page(request, response, url) {
    if (url.pathname === `${PREFIX}/setup`) {
      await handleSetup(request, response)
      return true
    }
    if (url.pathname === `${PREFIX}/callback`) {
      await handleCallback(request, response, url)
      return true
    }
    if (url.pathname === `${PREFIX}/oauth/callback`) {
      const code = url.searchParams.get('code')
      const state = url.searchParams.get('state')
      if (!code) {
        sendHtml(response, 400, '授权失败', url.searchParams.get('error_description') || '没有收到 code')
        return true
      }
      try {
        await gh.completeOAuth(code, state, requestOrigin(request))
        await appendAudit({ action: 'auth.oauth', account: '', ok: true })
        sendHtml(response, 200, '已授权', 'App 的用户授权已保存到「OAuth 回调」槽，可以关闭此页面回到 DSH：现在可以读取通知与做代码搜索了。')
      } catch (failure) {
        sendHtml(response, 400, '授权未完成', errorMessage(failure))
      }
      return true
    }
    if (url.pathname === `${PREFIX}/device`) {
      // A plain HTML page: the panel may be stale or a popup blocked, but this
      // URL always shows the code and the verification link.
      try {
        const started = await gh.deviceStart()
        const checkUrl = `${PREFIX}/device/check?code=${encodeURIComponent(started.deviceCode)}`
        sendHtml(
          response,
          200,
          'GitHub 设备码授权',
          `在 GitHub 打开下面的页面，输入这个码并确认（${Math.round(started.expiresIn / 60)} 分钟内有效）：`,
          `<p style="font:600 30px/1.3 ui-monospace,Consolas,monospace;letter-spacing:3px;margin:14px 0 6px">` +
            `${escapeHtml(started.userCode)}</p>` +
            `<p style="margin:0 0 16px"><a href="${escapeHtml(started.verificationUri)}" target="_blank" rel="noreferrer" ` +
            `style="display:inline-block;padding:9px 18px;border-radius:8px;background:#3E6FD8;color:#fff;text-decoration:none;font-size:14px">` +
            `打开 ${escapeHtml(started.verificationUri)}</a></p>` +
            `<p style="font-size:13px;color:#57606a">输入码并点 Authorize 之后，回到这里点下面的按钮确认：</p>` +
            `<p><a href="${escapeHtml(checkUrl)}" style="display:inline-block;padding:8px 16px;border:1px solid #3E6FD8;` +
            `border-radius:8px;color:#3E6FD8;text-decoration:none;font-size:13px">我已授权，检查状态</a></p>`,
        )
      } catch (failure) {
        const appRecord = await gh.readRecord(APP_CRED).catch(() => undefined)
        const appSlug = appRecord && appRecord.slug ? appRecord.slug : ''
        sendHtml(
          response,
          200,
          '拿不到设备码',
          errorMessage(failure),
          `<p style="font-size:13px;color:#57606a;line-height:1.8">· 若是「App 没有启用 Device Flow」：到 ` +
            `<a href="${escapeHtml(appSlug ? `https://github.com/settings/apps/${appSlug}` : 'https://github.com/settings/apps')}">` +
            `GitHub App 设置页</a> 勾选 Enable Device Flow → 底部 Save changes。<br>` +
            `· 若是网络错误：这台机器连 GitHub 不稳定，请在网络正常时重试。</p>`,
        )
      }
      return true
    }
    if (url.pathname === `${PREFIX}/device/check`) {
      const code = url.searchParams.get('code') || ''
      try {
        const result = await gh.devicePoll(code)
        if (result.status === 'ok') {
          sendHtml(response, 200, '授权成功', '已保存用户令牌到「设备码」槽，并切换为「App 用户授权（设备码）」连接。可以关闭此页面。')
        } else if (result.status === 'pending') {
          sendHtml(response, 200, '还在等待确认', 'GitHub 那边还没点 Authorize，稍等几秒再点一次检查。')
        } else if (result.status === 'expired') {
          sendHtml(response, 200, '设备码已过期', '重新打开 /github-console/device 生成新码。')
        } else {
          sendHtml(response, 200, '授权被拒绝', '你在 GitHub 上取消了授权。')
        }
      } catch (failure) {
        sendHtml(response, 200, '检查失败', errorMessage(failure))
      }
      return true
    }
    if (url.pathname === `${PREFIX}/locale/panel-en.json`) {
      // UI copy for the Client locale service; no secrets, so no bearer.
      try {
        const file = await fs.readFile(path.join(PLUGIN_DIR, 'locale', 'panel-en.json'), 'utf8')
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
        response.end(file)
      } catch {
        sendJson(response, 404, { error: 'no dictionary' })
      }
      return true
    }
    if (url.pathname === `${PREFIX}/icon.svg`) {
      // The index references ../icon.svg relative to /github-console/market/index.json.
      const svg = await fs.readFile(path.join(PLUGIN_DIR, 'icon.svg')).catch(() => null)
      if (!svg) {
        sendJson(response, 404, { error: 'icon.svg 不存在' })
        return true
      }
      response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' })
      response.end(svg)
      return true
    }
    if (url.pathname === `${PREFIX}/market/index.json`) {
      // Anonymous by design: a market reader fetches its index without
      // credentials. Only the generated index document is served here. The route
      // is in lib/panel.mjs's PUBLIC_ROUTES set, which is the single source of
      // index.js's WebServer route-auth selector (`anonymous`) — the host's
      // Connection Host/Origin source policy still applies to anonymous routes.
      const record = await gh.readRecord(INDEX_CRED).catch(() => undefined)
      if (!record || typeof record.body !== 'string') {
        sendJson(response, 404, { error: '还没有生成市场索引：在面板「市场」页点「生成 / 更新市场索引」' })
        return true
      }
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      response.end(record.body)
      return true
    }
    return false
  }

  return { page }
}
