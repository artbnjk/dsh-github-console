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

