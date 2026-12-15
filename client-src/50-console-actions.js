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
