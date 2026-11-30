/**
 * dsh-zcode-native — client half (M2/UI).
 *
 * Registers exactly two surfaces:
 *   · a right-sidebar tab (`sidebarRightTabs.register` + the
 *     `sidebar.right.pane.tab` / `sidebar.right.pane.tab.title` slots) rendering
 *     the CHANNEL SELECTOR: the three dispatch channels (CDP / CLI / manual),
 *     which ones the agent may use, and their priority order. The panel is fed
 *     ONLY by the local loopback routes
 *     GET/POST /plugins/dsh-zcode-native/channels (policy) and
 *     GET /plugins/dsh-zcode-native/status (one reachability hint line). It
 *     never talks to the ZCode CDP endpoint or zcode.z.ai directly — that is
 *     the host half's job.
 *   · a bundle-config slot (BUNDLE_CONFIG_SLOT below) keyed by THIS PACKAGE'S
 *     NAME, which the DSH 0.14.0 plugin manager renders on the bundle detail page
 *     (插件 → 已安装 → dsh-zcode-native). It answers ONLY the 'page' view:
 *     the host also queries the 'summary' view, and any element returned
 *     there is painted into the summary strip, so summary/unknown → null.
 *     The page holds the sidebar toggle (above) and the channel selector
 *     (below). The toggle itself is registered UNCONDITIONALLY: if it lived
 *     inside the toggle's own registration, switching off would hide the only
 *     switch that could turn the tab back on. A pref=off sidebar (all three
 *     tab registrations disposed) therefore still renders this page, which shows
 *     the toggle so the tab can be re-enabled from the plugin page.
 *
 * There is deliberately no separate panel module: the client half is NOT
 * bundled, and the host injects only the bytes that `exports["./client"]`
 * resolves to, so any other file under lib/ would never reach the page.
 *
 * WHY THE `__ModuleLoader__.load` ENVELOPE IS MANDATORY
 * ----------------------------------------------------
 * `dsh-client-modules` reads the file at the path `exports["./client"]`
 * resolves to, strips only the sourceMappingURL tail, and injects it as a
 * plain <script> with no `type="module"`. The bytes therefore run as a
 * CLASSIC SCRIPT. Measured consequences of an `import`/`export` statement
 * here: `SyntaxError: Cannot use import statement outside a module`, the
 * entry never calls `__ModuleLoader__.load`, and the whole web plugin
 * startup fails (`web boot: N entries did not activate`) — not just this
 * card. `require` is legal only as the `factory` argument.
 *
 * CONTRACTS
 * ---------
 * 1. `inject: ['slots', 'sidebarRightTabs']` — the two services this half
 *    touches. `ctx.effect` is a cordis built-in verb (not a service); React
 *    comes from the platform seed. `dsh.client.inject` in package.json is a
 *    DIFFERENT mechanism and does not replace this runtime list.
 * 2. `ctx.slots.register(spec, Component)` — the component is the SECOND
 *    argument; the spec has no `render` key.
 * 3. The three sidebar-tab registrations share ONE key (TAB_ID), matching the
 *    contract recovered from the host asar.
 * 4. The bundle-config slot's key is the PACKAGE NAME (`dsh-zcode-native`),
 *    not the module id and not a locale namespace — measured against the
 *    shipped dshmarket client (profiles/desktop/node_modules). `plugins.row.
 *    config` needs a patch-declared row, which this single-line bundle does
 *    not have, so it is NOT used.
 * 5. Styling: one <style> element injected in apply() (guarded — the vm test
 *    sandbox has no document). Colors come from host tokens, currentColor,
 *    color-mix(), and light-dark(oklch…) pairs — no literal hex values, no
 *    box-shadow, no backdrop-filter, no external fonts.
 *
 * @module dsh-zcode-native/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-zcode-native',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')

    const TAB_ID = 'zcode-native'
    const PACKAGE_ID = 'dsh-zcode-native'
    const STATUS_ROUTE = '/plugins/dsh-zcode-native/status'
    const CHANNELS_ROUTE = '/plugins/dsh-zcode-native/channels'
    const STORAGE_KEY = 'dsh-zcode-native:sidebar'
    const BUNDLE_CONFIG_SLOT = 'plugins.bundle.config'
    const POLICY_REFRESH_MS = 10 * 1000
    const STYLE_ID = 'dsh-zcode-native-style'

    /**
     * 通道 id → 显示名与一句话说明。**顺序不在这儿**：优先级由 host 的策略
     * 决定，界面按策略里的 order 渲染。
     */
    const CHANNEL_META = {
      cdp: { name: 'CDP', hint: '驱动 ZCode 窗口，需要调试端口' },
      cli: { name: 'CLI', hint: 'ZCode 内置 CLI，无头进程' },
      manual: { name: '手动派单', hint: '人工照清单执行，终端兜底' },
    }

    /** 三条通道的 id。顺序只是书写顺序，优先级由策略里的 order 决定。 */
    const CHANNEL_IDS = Object.freeze(['cdp', 'cli', 'manual'])

    /**
     * 拿不到合法 order 时的兜底顺序（与 host 的默认策略一致）。
     * 只是为了让界面别空白着——用户改一次就能把服务端状态纠正回来。
     */
    const DEFAULT_ORDER = Object.freeze(['cdp', 'cli', 'manual'])

    /** Sidebar visibility preference; anything but 'off' (incl. absent) is on. */
    function readSidebarPref() {
      try {
        return window.localStorage.getItem(STORAGE_KEY) !== 'off'
      } catch {
        return true
      }
    }

    /** Applied by the bundle-page toggle; reassigned inside apply(). */
    let syncSidebarRef = () => {}

    /** Set by the mounted PanelBody so the tab title can trigger a refresh. */
    let sharedRefresh = null
    let lastTabClickFetch = 0

    // ---- styling ------------------------------------------------------------
    // All colors derive from host tokens / currentColor / system-adaptive
    // functions; the two status hues use light-dark(oklch…) pairs declared on
    // the card root (with `color-scheme: light dark`) so they track the host
    // theme instead of hardcoding a paint for one mode.

    const CSS_TEXT = `
.zkn-stack { display: flex; flex-direction: column; gap: var(--dsh-sidebar-label-gap); }
.zkn-card {
  --zkn-bad: light-dark(oklch(55% 0.18 27), oklch(68% 0.16 27));
  color-scheme: light dark;
  display: flex;
  flex-direction: column;
  gap: var(--dsh-sidebar-label-gap);
  padding: var(--dsh-sidebar-paint-inset);
  font-size: var(--dsh-content-font-size-secondary);
}
.zkn-head { display: flex; align-items: center; gap: calc(var(--dsh-sidebar-label-gap) * 0.75); }
.zkn-head > .zkn-refresh { margin-left: auto; }
.zkn-title { margin: 0; font-size: var(--dsh-content-font-size); font-weight: 600; }
.zkn-body { display: flex; flex-direction: column; }
.zkn-num { font-size: var(--dsh-code-font-size); font-variant-numeric: tabular-nums; }
.zkn-dim { opacity: 0.72; }
.zkn-error { color: var(--zkn-bad); }
.zkn-alert, .zkn-empty { margin: 0; }
.zkn-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--dsh-sidebar-label-gap);
  font-size: calc(var(--dsh-content-font-size-secondary) * var(--dsh-content-font-delta));
  opacity: 0.65;
}
.zkn-toggle, .zkn-refresh {
  font: inherit;
  color: inherit;
  cursor: pointer;
  background: color-mix(in oklab, currentColor 6%, transparent);
  border: 1px solid color-mix(in oklab, currentColor 20%, transparent);
  border-radius: 6px;
  padding: 2px 10px;
}
.zkn-toggle:hover, .zkn-refresh:hover { background: color-mix(in oklab, currentColor 12%, transparent); }
.zkn-toggle[aria-pressed='true'] {
  background: color-mix(in oklab, currentColor 14%, transparent);
  border-color: color-mix(in oklab, currentColor 35%, transparent);
}
.zkn-toggle:focus-visible, .zkn-refresh:focus-visible {
  outline: 2px solid var(--dsh-button-outline-color);
  outline-offset: 2px;
}
/* --- 三通道选择器 --- */
.zkn-chan {
  display: flex;
  align-items: center;
  gap: var(--dsh-sidebar-label-gap);
  padding: var(--dsh-sidebar-row-padding);
}
.zkn-chan + .zkn-chan { border-top: 1px solid color-mix(in oklab, currentColor 14%, transparent); }
.zkn-chan[data-enabled='false'] { opacity: 0.55; }
.zkn-chan[data-drag-over='true'] {
  outline: 2px solid var(--dsh-button-outline-color);
  outline-offset: -2px;
}
.zkn-grip {
  cursor: grab;
  user-select: none;
  padding: 0 2px;
  opacity: 0.6;
  font-size: var(--dsh-code-font-size);
}
.zkn-rank {
  min-width: 1.5em;
  text-align: center;
  font-size: var(--dsh-code-font-size);
  font-variant-numeric: tabular-nums;
  opacity: 0.7;
}
.zkn-chan-body { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; flex: 1 1 auto; min-width: 0; }
.zkn-chan-name { font-size: var(--dsh-content-font-size); }
.zkn-chan-hint {
  font-size: calc(var(--dsh-content-font-size-secondary) * var(--dsh-content-font-delta));
  opacity: 0.72;
}
@media (prefers-reduced-motion: no-preference) {
  .zkn-toggle, .zkn-refresh, .zkn-status, .zkn-body { transition: opacity 150ms ease, transform 150ms ease; }
  .zkn-toggle:active, .zkn-refresh:active { transform: translateY(1px); }
}
`

    /** Inject the stylesheet once; the sidebar tab mounts/unmounts repeatedly. */
    function injectStyles() {
      if (typeof document === 'undefined') return
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS_TEXT
      document.head.appendChild(style)
    }

    function el(tag, props, ...children) {
      return React.createElement(tag, props, ...children)
    }

    // ---- rendering ----------------------------------------------------------

    function errorText(error) {
      if (!error) return ''
      return error.message ? error.message : String(error)
    }

    /**
     * 三通道选择器。
     *
     * 数据源只有一个：`GET /plugins/dsh-zcode-native/channels`。
     * 开关与拖放都先乐观更新本地 state，再 POST 给 host；POST 失败就回到
     * **服务端**的状态（权威），并把原因显示出来（不静默吞掉）。
     */
    function PanelBody() {
      const [state, setState] = React.useState(() => ({
        phase: 'loading',
        policy: null,
        client: null,
        error: null,
        at: null,
        dragIndex: null,
        dragOver: null,
      }))

      // 最近一次已知的策略（服务端返回的，或乐观更新后的）。放进 ref 是为了
      // 让异步回调能读到**最新**值，而不是渲染那一刻的快照。
      const policyRef = React.useRef(null)
      // 正在飞行的写请求数：轮询在有写请求时不许覆盖乐观状态。
      const inflightRef = React.useRef(0)
      // 写请求串行化的链：两次快速点击必须排队，否则后一次会盖掉前一次。
      const queueRef = React.useRef(Promise.resolve())

      /**
       * 本地算一遍生效通道。乐观更新时服务端还没回，footer 的「当前通道」
       * 不能等那时候才变。
       */
      const resolveSelected = (policy) => {
        const list = Array.isArray(policy?.order) ? policy.order : []
        const flags = policy?.enabled ?? {}
        for (const id of list) {
          if (flags[id] === true) return id
        }
        return null
      }

      const applyPolicy = React.useCallback((policy) => {
        policyRef.current = policy
        setState((prev) => ({
          ...prev,
          phase: 'ready',
          policy,
          error: null,
          at: new Date(),
        }))
      }, [])

      /** 读一次服务端策略。失败就抛，由调用方决定怎么办。 */
      const readPolicy = React.useCallback(async () => {
        const response = await fetch(CHANNELS_ROUTE, { headers: { accept: 'application/json' } })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json()
      }, [])

      const refresh = React.useCallback(() => {
        setState((prev) => ({ ...prev, phase: prev.policy ? 'refreshing' : 'loading' }))
        readPolicy()
          .then((policy) => {
            // 有写请求在飞时不覆盖：服务端此刻还没收到改动，用旧值盖掉乐观
            // 更新会让界面闪一下又跳回去。写请求自己的响应会更新界面。
            if (inflightRef.current > 0) return
            applyPolicy(policy)
          })
          .catch((error) => {
            setState((prev) => ({
              ...prev,
              phase: prev.policy ? 'ready' : 'error',
              error: `通道策略读取失败：${errorText(error)}`,
            }))
          })
        // 客户端可达性只是提示，失败不影响选择器本身。
        fetch(STATUS_ROUTE, { headers: { accept: 'application/json' } })
          .then((response) => (response.ok ? response.json() : null))
          .then((status) => {
            if (!status) return
            setState((prev) => ({ ...prev, client: status.client ?? null }))
          })
          .catch(() => {})
      }, [applyPolicy, readPolicy])

      /**
       * 乐观更新 + 落盘。
       *
       * 写请求**串行**执行：两次快速点击排队，后一次在前一次的结果上改。
       * 失败时回到**服务端**读到的状态（权威），而不是当时那份本地快照——
       * 本地快照可能已经过期，用它回滚会把别的改动一起抹掉。
       */
      const commit = React.useCallback((patch) => {
        const run = queueRef.current.then(async () => {
          const previous = policyRef.current
          const optimistic = { ...previous, ...patch }
          optimistic.selected = resolveSelected(optimistic)
          policyRef.current = optimistic
          setState((prev) => ({ ...prev, policy: optimistic, error: null }))
          inflightRef.current += 1
          try {
            const response = await fetch(CHANNELS_ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify(patch),
            })
            if (!response.ok) {
              const body = await response.text().catch(() => '')
              throw new Error(`HTTP ${response.status}${body ? ` — ${body}` : ''}`)
            }
            const saved = await response.json()
            policyRef.current = saved
            setState((prev) => ({ ...prev, phase: 'ready', policy: saved, error: null, at: new Date() }))
          } catch (error) {
            // 回滚到服务端的状态：只有它才是权威。读都读不到就退回本地快照，
            // 至少别把界面停在一个「看起来保存成功」的状态上。
            let restored = previous
            try {
              restored = await readPolicy()
            } catch {
              restored = previous
            }
            policyRef.current = restored
            setState((prev) => ({
              ...prev,
              policy: restored,
              error: `保存失败，已回滚：${errorText(error)}`,
            }))
          } finally {
            inflightRef.current -= 1
          }
        })
        // 队列本身不能因为一次失败而中断后续排队。
        queueRef.current = run.catch(() => {})
        return run
      }, [readPolicy])

      React.useEffect(() => {
        sharedRefresh = refresh
        refresh()
        const policyTimer = window.setInterval(refresh, POLICY_REFRESH_MS)
        return () => {
          window.clearInterval(policyTimer)
          if (sharedRefresh === refresh) sharedRefresh = null
        }
      }, [refresh])

      const policy = state.policy
      // order 必须是三条通道的全排列。服务端保证这一点，但万一拿到一份坏
      // 数据，界面不能就此变成空白、让用户连开关都点不了——退回默认顺序，
      // 用户改一次就能把服务端的状态纠正回来。
      const order = Array.isArray(policy?.order) && policy.order.length === CHANNEL_IDS.length
        ? policy.order
        : [...DEFAULT_ORDER]
      const enabled = policy?.enabled ?? {}
      const selected = policy?.selected ?? null

      const onToggle = (id) => () => {
        if (!policy) return
        commit({ enabled: { ...enabled, [id]: enabled[id] !== true } })
      }

      const onDragStart = (index) => (event) => {
        setState((prev) => ({ ...prev, dragIndex: index, dragOver: index }))
        if (event && event.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move'
          try { event.dataTransfer.setData('text/plain', String(index)) } catch { /* not a real drag */ }
        }
      }

      const onDragOver = (index) => (event) => {
        if (event && event.preventDefault) event.preventDefault()
        if (event && event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        setState((prev) => (prev.dragOver === index ? prev : { ...prev, dragOver: index }))
      }

      const onDrop = (index) => (event) => {
        if (event && event.preventDefault) event.preventDefault()
        const source = state.dragIndex
        setState((prev) => ({ ...prev, dragIndex: null, dragOver: null }))
        if (!policy || source === null || source === undefined || source === index) return
        const next = [...order]
        const [moved] = next.splice(source, 1)
        // 落点用**拖动前**的下标：source < index 时元素移除后目标左移一格，
        // 不减一就会差一位（拖到哪条就插到那条**后面**而不是它的位置）。
        next.splice(source < index ? index - 1 : index, 0, moved)
        commit({ order: next })
      }

      const onDragEnd = () => {
        setState((prev) => ({ ...prev, dragIndex: null, dragOver: null }))
      }

      const rows = order.map((id, index) => {
        const meta = CHANNEL_META[id]
        const name = meta ? meta.name : id
        const hint = meta ? meta.hint : ''
        const on = enabled[id] === true
        return el(
          'div',
          {
            className: 'zkn-chan',
            key: id,
            draggable: true,
            'data-enabled': on ? 'true' : 'false',
            'data-drag-over': state.dragOver === index ? 'true' : 'false',
            onDragStart: onDragStart(index),
            onDragOver: onDragOver(index),
            onDrop: onDrop(index),
            onDragEnd,
          },
          el('span', { className: 'zkn-grip', title: '拖动排序', 'aria-hidden': 'true' }, '⋮⋮'),
          el('span', { className: 'zkn-rank' }, String(index + 1)),
          el(
            'div',
            { className: 'zkn-chan-body' },
            el('span', { className: 'zkn-chan-name' }, name),
            hint ? el('span', { className: 'zkn-chan-hint' }, hint) : null,
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'zkn-toggle',
              'aria-pressed': on,
              // accessible name 必须**包含**可见文字（WCAG 2.5.3 Label in
              // Name），所以把「已启用/已禁用」也写进去。
              'aria-label': `${name} 通道：${on ? '已启用' : '已禁用'}`,
              onClick: onToggle(id),
            },
            on ? '已启用' : '已禁用',
          ),
        )
      })

      const client = state.client
      const clientText = client === null
        ? '客户端：—'
        : client.reachable
          ? `客户端可达${client.appVersion ? `（${client.appVersion}）` : ''}`
          : `客户端不可达${client.reason ? `：${client.reason}` : ''}`
      const selectedText = selected ? `当前通道：${(CHANNEL_META[selected] || {}).name || selected}` : '当前通道：无'
      const stamp = state.at ? `更新于 ${state.at.toTimeString().slice(0, 8)}` : '尚未获取到策略'

      return el(
        'article',
        { className: 'zkn-card' },
        el(
          'header',
          { className: 'zkn-head' },
          el('h3', { className: 'zkn-title' }, 'ZCode 通道'),
          el(
            'button',
            { type: 'button', className: 'zkn-refresh', onClick: refresh },
            '刷新',
          ),
        ),
        state.error
          ? el(
              'p',
              // role=alert：出错时读屏要**读出来**，不能只靠视觉。
              { className: 'zkn-alert zkn-error', key: 'alert', role: 'alert' },
              state.error,
            )
          : null,
        state.phase === 'loading' && !policy
          ? el('p', { className: 'zkn-empty zkn-dim', key: 'loading' }, '读取中…')
          : null,
        el(
          'div',
          { className: 'zkn-body', key: 'body' },
          rows.length > 0
            ? rows
            : el('p', { className: 'zkn-empty zkn-dim' }, '没有可用的通道配置'),
        ),
        el(
          'footer',
          { className: 'zkn-foot', key: 'foot' },
          el('span', null, selectedText),
          el('span', null, clientText),
          el('span', { className: 'zkn-num' }, stamp),
        ),
      )
    }
    /**
     * The host renders this inside its own tab button, so a click on the tab
     * fires here too — use it as the "tab became visible" hint (throttled).
     */
    function PanelTitle() {
      return el(
        'span',
        {
          onClick: () => {
            const now = Date.now()
            if (sharedRefresh && now - lastTabClickFetch > 2000) {
              lastTabClickFetch = now
              sharedRefresh()
            }
          },
        },
        'ZCode',
      )
    }

    /** The bundle-page toggle: a real <button aria-pressed>, no checkbox. */
    function ZcodeNativeSection() {
      const [enabled, setEnabled] = React.useState(readSidebarPref)

      React.useEffect(() => {
        const onStorage = (event) => {
          if (event.key === STORAGE_KEY) setEnabled(readSidebarPref())
        }
        window.addEventListener('storage', onStorage)
        return () => window.removeEventListener('storage', onStorage)
      }, [])

      const onToggle = () => {
        const next = !enabled
        setEnabled(next)
        try {
          window.localStorage.setItem(STORAGE_KEY, next ? 'on' : 'off')
        } catch {
          /* private mode etc. — the in-memory toggle still works for this window */
        }
        // Same page, same node: focus stays on the button across re-render.
        syncSidebarRef(next)
      }

      // The visible 开/关 text is the non-color state indicator; aria-pressed
      // carries the same fact to assistive technology.
      return el(
        'button',
        { type: 'button', className: 'zkn-toggle', 'aria-pressed': enabled, onClick: onToggle },
        `侧栏通道：${enabled ? '已开启' : '已关闭'}`,
      )
    }

    /**
     * Bundle-config component. The host asks for BOTH views; only
     * 'page' may paint — a summary-view element lands in the bundle list
     * strip, which is the wrong place.
     */
    function BundleConfigPage(ownerProps) {
      if (!ownerProps || ownerProps.view !== 'page') return null
      return el(
        'section',
        { className: 'zkn-stack' },
        el(ZcodeNativeSection, null),
        el(PanelBody, null),
      )
    }

    // ---- assembly -----------------------------------------------------------

    function apply(ctx) {
      let disposeTab = null

      injectStyles()

      const registerSidebarTab = () => {
        const disposers = []
        const push = (disposer) => {
          if (typeof disposer === 'function') disposers.push(disposer)
        }

        push(
          ctx.sidebarRightTabs.register({
            id: TAB_ID,
            kind: 'zcode-native',
            priority: 'extension',
            title: () => 'ZCode',
            guide: [{ order: 80, title: () => 'ZCode 通道', description: () => 'CDP / CLI / 手动派单：启用与优先级' }],
          }),
        )
        push(
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, PanelBody)),
        )
        push(
          ctx.slots.inject('sidebar.right.pane.tab.title', () =>
            ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, PanelTitle)),
        )

        // Reverse order: inner registrations before the inject that produced them.
        // `slots.inject` itself returns the disposer for its registration (same
        // pattern the shipped dsh-zcode-connect uses) — pushing the register
        // disposer separately would dispose the same slot twice.
        return () => {
          for (let i = disposers.length - 1; i >= 0; i--) {
            try {
              disposers[i]()
            } catch (error) {
              console.log(`[zcode-native] tab disposer failed: ${error && error.message}`)
            }
          }
        }
      }

      const syncSidebar = (enabled) => {
        if (enabled && disposeTab === null) {
          disposeTab = registerSidebarTab()
        } else if (!enabled && disposeTab !== null) {
          const dispose = disposeTab
          disposeTab = null
          dispose()
        }
      }
      syncSidebarRef = syncSidebar

      // Default is ON — a missing preference must not hide the tab.
      syncSidebar(readSidebarPref())

      ctx.slots.inject(BUNDLE_CONFIG_SLOT, () =>
        ctx.slots.register({ name: BUNDLE_CONFIG_SLOT, key: PACKAGE_ID }, BundleConfigPage))

      // Cross-window sync: another DSH window flipping the toggle fires 'storage'.
      ctx.effect(() => {
        const onStorage = (event) => {
          if (event.key === STORAGE_KEY || event.key === null) syncSidebar(readSidebarPref())
        }
        window.addEventListener('storage', onStorage)
        return () => window.removeEventListener('storage', onStorage)
      }, 'zcode-native: sidebar toggle storage listener')

      console.log('[zcode-native] client active (M2/UI)')
    }

    exports.inject = ['slots', 'sidebarRightTabs']
    exports.apply = apply
    return module.exports
  },
})
