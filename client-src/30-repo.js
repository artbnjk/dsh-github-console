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

