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
