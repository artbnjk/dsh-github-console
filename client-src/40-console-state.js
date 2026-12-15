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

