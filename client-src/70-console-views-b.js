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

