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
