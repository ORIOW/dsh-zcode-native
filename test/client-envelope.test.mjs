/**
 * M2 client-envelope checks for lib/client.js.
 *
 * The client half is injected as a CLASSIC script (no type="module"), so the
 * tests here assert the envelope contract with node:vm instead of importing
 * the file — importing would either fail on the top-level
 * `window.__ModuleLoader__` reference or, worse, pass silently after a
 * transpiler rewrote the ESM syntax the host would choke on.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const PACKAGE_ID = 'dsh-zcode-native'
const TAB_ID = 'zcode-native'
const STORAGE_KEY = 'dsh-zcode-native:sidebar'

function makeReactStub() {
  return {
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (initial) => ({ current: initial }),
  }
}

/** vm sandbox with a recording __ModuleLoader__ and a react-only require. */
function makeSandbox({ pref = null } = {}) {
  const loads = []
  const window = {
    __ModuleLoader__: { load: (definition) => loads.push(definition) },
    localStorage: { getItem: () => pref, setItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  }
  const sandbox = { window, console }
  sandbox.require = (id) => {
    if (id === 'react') return makeReactStub()
    throw new Error(`unexpected require(${id})`)
  }
  vm.createContext(sandbox)
  return { sandbox, loads }
}

function run(loads, sandbox) {
  vm.runInContext(source, sandbox, { filename: 'lib/client.js' })
  assert.equal(loads.length, 1, 'exactly one __ModuleLoader__.load call')
  return loads[0].factory(sandbox.require)
}

/** Recording ctx mock; ctx.effect runs the setup eagerly like cordis does. */
function makeCtx() {
  const injected = []
  const registered = []
  const tabRegistrations = []
  const ctx = {
    slots: {
      inject: (name, factory) => {
        injected.push({ name, factory })
        return () => {}
      },
      register: (spec, component) => {
        registered.push({ spec, component })
        return () => {}
      },
    },
    sidebarRightTabs: {
      register: (spec) => {
        tabRegistrations.push(spec)
        return () => {}
      },
    },
    effect: (setup) => setup(),
    logger: { info: () => {} },
  }
  return { ctx, injected, registered, tabRegistrations }
}

test('client.js contains no ESM syntax (classic script)', () => {
  assert.doesNotMatch(source, /^\s*(?:import|export)\b/m)
})

test('__ModuleLoader__.load is called exactly once with the package id', () => {
  const { sandbox, loads } = makeSandbox()
  vm.runInContext(source, sandbox, { filename: 'lib/client.js' })
  assert.equal(loads.length, 1)
  assert.equal(loads[0].id, PACKAGE_ID)
})

test('exports: inject = [slots, sidebarRightTabs], apply is a function', () => {
  const { sandbox, loads } = makeSandbox()
  const mod = run(loads, sandbox)
  // mod.inject is an Array from the vm realm; copy it for cross-realm deepEqual.
  assert.deepEqual(Array.from(mod.inject), ['slots', 'sidebarRightTabs'])
  assert.equal(typeof mod.apply, 'function')
})

test('apply (default pref) registers the tab; all three keys match TAB_ID', () => {
  const { sandbox, loads } = makeSandbox()
  const mod = run(loads, sandbox)
  const { ctx, injected, registered, tabRegistrations } = makeCtx()

  mod.apply(ctx)

  assert.equal(tabRegistrations.length, 1, 'sidebarRightTabs.register called once')
  assert.equal(tabRegistrations[0].id, TAB_ID)
  assert.equal(tabRegistrations[0].kind, 'zcode-native')
  assert.equal(tabRegistrations[0].guide?.[0]?.id, TAB_ID, 'guide entries need an id on DSH 0.3.0-rc.2')
  assert.notEqual(tabRegistrations[0].kind, 'plan')
  assert.notEqual(tabRegistrations[0].kind, 'files')

  for (const { factory } of injected) factory()

  const panes = registered.filter((entry) => entry.spec.name === 'sidebar.right.pane.tab')
  const titles = registered.filter((entry) => entry.spec.name === 'sidebar.right.pane.tab.title')
  assert.equal(panes.length, 1)
  assert.equal(titles.length, 1)
  assert.equal(panes[0].spec.key, TAB_ID)
  assert.equal(titles[0].spec.key, TAB_ID)
  assert.equal(typeof panes[0].component, 'function')
  assert.equal(typeof titles[0].component, 'function')

  assert.equal(
    registered.filter((entry) => entry.spec.name === 'settings.section').length,
    0,
    'settings card must be gone from the registration surface',
  )

  const bundleConfigs = registered.filter((entry) => entry.spec.name === 'plugins.bundle.config')
  assert.equal(bundleConfigs.length, 1, 'exactly one bundle-config registration')
  assert.equal(bundleConfigs[0].spec.key, PACKAGE_ID, 'keyed by the package name')
})

/** Resolve one stub level: function components are invoked, hosts pass through. */
function renderNode(node) {
  return typeof node.tag === 'function' ? node.tag(node.props) : node
}

test('bundle-config component renders only the page view (toggle button + status card)', () => {
  const { sandbox, loads } = makeSandbox()
  const mod = run(loads, sandbox)
  const { ctx, injected, registered } = makeCtx()

  mod.apply(ctx)
  for (const { factory } of injected) factory()

  const entry = registered.find((e) => e.spec.name === 'plugins.bundle.config')
  assert.ok(entry, 'bundle-config registration must exist after apply')

  const page = entry.component({ view: 'page' })
  assert.equal(typeof page.tag, 'string', 'page view renders an element tree')
  assert.ok(Array.isArray(page.children) && page.children.length > 0, 'page view has children')

  const toggle = renderNode(page.children[0])
  assert.equal(toggle.tag, 'button', 'the sidebar switch is a real <button>')
  assert.equal(toggle.props['aria-pressed'], true, 'default pref (absent) is pressed/on')
  assert.ok(String(toggle.children.at(-1)).includes('已开启'), 'visible state text is a non-color indicator')

  const card = renderNode(page.children[1])
  assert.equal(card.tag, 'article', 'the status board is an <article> card')
  assert.ok(Array.isArray(card.children) && card.children.length > 0, 'card has regions')

  assert.equal(entry.component({ view: 'summary' }), null, 'summary view paints nothing')
  assert.equal(entry.component({}), null, 'unknown/absent view paints nothing')
})

test('pref=off: tab NOT registered, bundle-config page still registered', () => {
  const { sandbox, loads } = makeSandbox({ pref: 'off' })
  const mod = run(loads, sandbox)
  const { ctx, injected, registered, tabRegistrations } = makeCtx()

  mod.apply(ctx)
  for (const { factory } of injected) factory()

  assert.equal(tabRegistrations.length, 0)
  assert.equal(registered.filter((entry) => entry.spec.name.startsWith('sidebar.right.pane')).length, 0)
  assert.ok(
    registered.some((entry) => entry.spec.name === 'plugins.bundle.config'),
    'bundle-config page must survive the off state (it holds the switch to come back)',
  )
})

test('storage event with pref=off disposes all three registrations in reverse order, on re-registers', () => {
  // Sandbox with MUTABLE storage so the storage-listener path can be driven.
  let pref = null
  const loads = []
  const windowListeners = []
  const window = {
    __ModuleLoader__: { load: (definition) => loads.push(definition) },
    localStorage: { getItem: () => pref, setItem: (key, value) => { pref = value } },
    addEventListener: (type, fn) => windowListeners.push([type, fn]),
    removeEventListener: () => {},
  }
  const sandbox = { window, console }
  sandbox.require = (id) => (id === 'react' ? makeReactStub() : undefined)
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'lib/client.js' })
  const mod = loads[0].factory(sandbox.require)

  const disposed = []
  const tabRegistrations = []
  const ctx = {
    slots: {
      inject: (name, factory) => {
        factory() // the real host runs the factory eagerly; its disposer is the inject's return
        return () => disposed.push(`inject:${name}`)
      },
      register: () => () => disposed.push('register:???'),
    },
    sidebarRightTabs: {
      register: (spec) => {
        tabRegistrations.push(spec)
        return () => disposed.push(`tab:${spec.id}`)
      },
    },
    effect: (setup) => setup(),
  }

  mod.apply(ctx)
  assert.equal(tabRegistrations.length, 1, 'default pref (absent) is ON')

  const storageListener = windowListeners.find(([type]) => type === 'storage')
  assert.ok(storageListener, 'a storage listener must be attached')

  pref = 'off'
  storageListener[1]({ key: STORAGE_KEY })
  assert.deepEqual(disposed, [
    'inject:sidebar.right.pane.tab.title',
    'inject:sidebar.right.pane.tab',
    'tab:zcode-native',
  ], 'dispose must run in reverse registration order and cover all three')

  pref = 'on'
  storageListener[1]({ key: STORAGE_KEY })
  assert.equal(tabRegistrations.length, 2, 'toggling back on re-registers the tab')
})

// ---- 三通道选择器（ZCode 通道面板）------------------------------------------
//
// 上面的用例证明 client.js 仍是合法经典脚本包络；下面这组证明它**渲染出来的是
// 三通道选择器**：三行、按策略顺序、每行一个启用开关、序号随重排更新、可拖放，
// 以及「只跟 loopback 路由说话」这条纪律。

/**
 * 一个够用的迷你 React：真 useState（能 setState 并重渲染）、真 useEffect
 * （能跑副作用并拿到 cleanup）、useCallback 直接透传。
 *
 * 不引第三方依赖，且只实现 client.js 用到的那几个 API。
 */
function makeMiniReact() {
  const hooks = []
  let hookIndex = 0
  let renderFn = null

  const React = {
    createElement: (tag, props, ...children) => ({ tag, props: props ?? {}, children }),
    useState(initial) {
      const index = hookIndex++
      if (!(index in hooks)) {
        hooks[index] = typeof initial === 'function' ? initial() : initial
      }
      const setter = (next) => {
        hooks[index] = typeof next === 'function' ? next(hooks[index]) : next
        if (renderFn) renderFn()
      }
      return [hooks[index], setter]
    },
    useEffect(fn, deps) {
      const index = hookIndex++
      const previous = hooks[index]
      const changed = previous === undefined || !deps || !previous.deps
        || deps.length !== previous.deps.length
        || deps.some((dep, i) => dep !== previous.deps[i])
      if (!changed) return
      if (previous && typeof previous.cleanup === 'function') previous.cleanup()
      hooks[index] = { deps, cleanup: fn() }
    },
    useCallback(fn, deps) {
      const index = hookIndex++
      const previous = hooks[index]
      const changed = previous === undefined || !deps || !previous.deps
        || deps.length !== previous.deps.length
        || deps.some((dep, i) => dep !== previous.deps[i])
      if (!changed) return previous.fn
      hooks[index] = { deps, fn }
      return fn
    },
    useRef(initial) {
      const index = hookIndex++
      if (!(index in hooks)) hooks[index] = { current: initial }
      return hooks[index]
    },
  }

  // The latest rendered tree: a state update re-renders into a NEW tree,
  // so the caller must read latest() after the update, not the value
  // the first render call returned.
  let latest = null
  const render = (Component, props = {}) => {
    hookIndex = 0
    latest = Component(props)
    renderFn = () => { render(Component, props) }
    return latest
  }

  return { React, render, latest: () => latest }
}

/** A sandbox whose fetch is a recording stub, plus the mini React. */
function makeSelectorSandbox({ policy, status = { client: { reachable: true, appVersion: '4.0.0' } } } = {}) {
  const loads = []
  const requests = []
  const listeners = []
  const window = {
    __ModuleLoader__: { load: (definition) => loads.push(definition) },
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: (type, fn) => listeners.push([type, fn]),
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  }
  const sandbox = { window, console }
  const { React, render, latest } = makeMiniReact()
  sandbox.require = (id) => {
    if (id === 'react') return React
    throw new Error('unexpected require(' + id + ')')
  }
  sandbox.fetch = (url, options = {}) => {
    requests.push({ url, method: options.method ?? 'GET', body: options.body })
    const payload = url.endsWith('/channels') ? policy : status
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(payload),
      text: () => Promise.resolve(''),
    })
  }
  vm.createContext(sandbox)
  return { sandbox, loads, requests, render, latest }
}

/**
 * Let every pending promise settle.
 *
 * A macrotask tick drains the whole microtask queue, which is what the panel
 * needs: the write path is a promise chain (queue -> fetch -> read back), and
 * a fixed number of microtask ticks is not enough to reach the end of it.
 */
async function settle() {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** Collect every element in a rendered tree. */
function collect(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out)
    return out
  }
  out.push(node)
  for (const child of node.children ?? []) collect(child, out)
  return out
}

/** The three channel rows of the selector, in render order. */
function channelRows(tree) {
  return collect(tree).filter((node) => node.props?.className === 'zkn-chan')
}

/** The enable/disable switch of one row. */
function toggleOf(row) {
  return collect(row).find((node) => node.tag === 'button' && node.props?.className === 'zkn-toggle')
}

/** The visible text of a node. */
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

/** Boot the client in a selector sandbox and return the panel component. */
async function mountSelector(sandboxOptions) {
  const { sandbox, loads, requests, render, latest } = makeSelectorSandbox(sandboxOptions)
  vm.runInContext(source, sandbox, { filename: 'lib/client.js' })
  const mod = loads[0].factory(sandbox.require)
  const { ctx, injected, registered } = makeCtx()
  mod.apply(ctx)
  for (const { factory } of injected) factory()
  const pane = registered.find((entry) => entry.spec.name === 'sidebar.right.pane.tab')
  assert.ok(pane, 'the sidebar pane slot must be registered')
  render(pane.component)
  await settle()
  // The policy arrives over fetch -> setState -> re-render: read the tree now.
  return { tree: latest(), requests, render, latest }
}

test('the sidebar panel renders the four channels in the policy order', async () => {
  const { tree } = await mountSelector({
    policy: {
      at: '2026-11-30T00:00:00.000Z',
      order: ['cli', 'cdp', 'manual', 'app-server'],
      enabled: { 'app-server': true, cdp: true, cli: false, manual: true },
      selected: 'cdp',
    },
  })

  const rows = channelRows(tree)
  assert.equal(rows.length, 4, 'exactly four channel rows')
  // 顺序跟着策略走（这里策略把 cli 排到了第一）。
  const names = rows.map((row) => textOf(collect(row).find((n) => n.props?.className === 'zkn-chan-name')))
  assert.deepEqual(names, ['CLI', 'CDP', '手动派单', 'App Server'])
})

test('the refresh control is a word, and it shows the wait while a read is in flight', async () => {
  const { tree, latest } = await mountSelector({
    policy: {
      at: '2026-11-30T00:00:00.000Z',
      order: ['app-server', 'cli', 'manual', 'cdp'],
      enabled: { 'app-server': true, cdp: true, cli: true, manual: true },
      selected: 'app-server',
    },
  })

  const refreshOf = (node) => collect(node).find((n) => n.props?.className === 'zkn-refresh')

  const idle = refreshOf(tree)
  assert.equal(idle.tag, 'button', 'the refresh control is a real button')
  assert.equal(textOf(idle), '刷新', 'it reads as a word, not a drawn glyph')
  assert.equal(idle.props.disabled, false, 'an idle control is clickable')

  idle.props.onClick()
  // setState 同步重渲染：请求还在飞时，界面就必须已经进入「刷新中」。
  const busy = refreshOf(latest())
  assert.equal(busy.props.disabled, true, 'a read in flight disables the control')
  assert.equal(busy.props['aria-busy'], true, 'the busy state is announced')
  assert.equal(textOf(busy), '刷新中…')

  await settle()
  const done = refreshOf(latest())
  assert.equal(done.props.disabled, false, 'the control comes back when the read lands')
  assert.equal(textOf(done), '刷新')
})

test('every channel row carries an enable/disable switch and a priority rank', async () => {
  const { tree } = await mountSelector({
    policy: {
      at: '2026-11-30T00:00:00.000Z',
      order: ['cdp', 'cli', 'manual', 'app-server'],
      enabled: { 'app-server': true, cdp: true, cli: false, manual: true },
      selected: 'cdp',
    },
  })

  const rows = channelRows(tree)
  assert.equal(rows.length, 4)

  rows.forEach((row, index) => {
    const toggle = toggleOf(row)
    assert.ok(toggle, 'row ' + index + ' must have a switch button')
    assert.equal(toggle.tag, 'button', 'the switch is a real <button>, not a checkbox')
    assert.equal(typeof toggle.props['aria-pressed'], 'boolean')
    // 可见文案是非颜色的状态指示。
    assert.match(textOf(toggle), /已启用|已禁用/)

    // 序号：1 / 2 / 3，随重排更新。
    const rank = collect(row).find((node) => node.props?.className === 'zkn-rank')
    assert.ok(rank, 'row ' + index + ' must show its priority rank')
    assert.equal(textOf(rank), String(index + 1))
  })

  // enabled 状态要反映在开关上：cdp 启用、cli 禁用、app-server 启用。
  const toggles = rows.map(toggleOf)
  assert.equal(toggles[0].props['aria-pressed'], true)
  assert.equal(toggles[1].props['aria-pressed'], false)
  assert.equal(toggles[2].props['aria-pressed'], true)
  assert.equal(toggles[3].props['aria-pressed'], true)
  assert.match(textOf(toggles[0]), /已启用/)
  assert.match(textOf(toggles[1]), /已禁用/)
})

test('the rows are draggable and carry the drop handlers that reorder them', async () => {
  const { tree } = await mountSelector({
    policy: {
      at: '2026-11-30T00:00:00.000Z',
      order: ['cdp', 'cli', 'manual', 'app-server'],
      enabled: { 'app-server': true, cdp: true, cli: true, manual: true },
      selected: 'cdp',
    },
  })

  for (const row of channelRows(tree)) {
    assert.equal(row.props.draggable, true, 'a row must be draggable')
    for (const handler of ['onDragStart', 'onDragOver', 'onDrop', 'onDragEnd']) {
      assert.equal(typeof row.props[handler], 'function', 'row must expose ' + handler)
    }
    // 抓手的可读说明。
    const grip = collect(row).find((node) => node.props?.className === 'zkn-grip')
    assert.ok(grip, 'each row needs a drag grip')
  }
})

test('the footer reports the active channel', async () => {
  const { tree } = await mountSelector({
    policy: {
      at: '2026-11-30T00:00:00.000Z',
      order: ['cdp', 'cli', 'manual', 'app-server'],
      enabled: { 'app-server': true, cdp: true, cli: false, manual: true },
      selected: 'cdp',
    },
  })

  const footer = collect(tree).find((node) => node.props?.className === 'zkn-foot')
  assert.ok(footer, 'the panel needs a footer with the active channel')
  assert.match(textOf(footer), /当前通道：CDP/)
})

test('the footer says "no channel" when every channel is disabled', async () => {
  const { tree } = await mountSelector({
    policy: {
      at: '2026-11-30T00:00:00.000Z',
      order: ['cdp', 'cli', 'manual', 'app-server'],
      enabled: { 'app-server': false, cdp: false, cli: false, manual: false },
      selected: null,
    },
  })

  const footer = collect(tree).find((node) => node.props?.className === 'zkn-foot')
  assert.match(textOf(footer), /当前通道：无/)
})

test('the selector only talks to the plugin loopback routes', async () => {
  const { requests } = await mountSelector({
    policy: {
      at: '2026-11-30T00:00:00.000Z',
      order: ['cdp', 'cli', 'manual', 'app-server'],
      enabled: { 'app-server': true, cdp: true, cli: true, manual: true },
      selected: 'cdp',
    },
  })

  assert.ok(requests.length > 0, 'the panel must load the policy')
  for (const request of requests) {
    assert.ok(
      request.url.startsWith('/plugins/dsh-zcode-native/'),
      'unexpected request target: ' + request.url,
    )
    // 绝不直接打 ZCode / CDP：那是 host 半身的事。
    assert.doesNotMatch(request.url, /zcode\.z\.ai|127\.0\.0\.1|:9222|localhost/)
  }
  const policyRequests = requests.filter((request) => request.url.endsWith('/channels'))
  assert.ok(policyRequests.length >= 1, 'the policy must come from GET /channels')
  assert.equal(policyRequests[0].method, 'GET')
})

test('the client stylesheet obeys the host-token discipline', () => {
  // Only the real stylesheet (the CSS_TEXT template) is checked: the file
  // header deliberately NAMES the forbidden things, so scanning the whole
  // file would report false positives.
  const start = source.indexOf('const CSS_TEXT =')
  assert.ok(start >= 0, 'the stylesheet must be a named constant')
  const css = source.slice(start, source.indexOf('CSS_TEXT = `', start) + 40)
  // Literal hex, box-shadow, backdrop-filter and external fonts are banned.
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/)
  assert.doesNotMatch(css, /box-shadow/)
  assert.doesNotMatch(css, /backdrop-filter/)
  assert.doesNotMatch(css, /@import\s+url/)
  assert.doesNotMatch(css, /url\(\s*['"]?https?:/)
  // Colours may only come from host tokens / currentColor / color-mix / light-dark.
  assert.doesNotMatch(css, /:\s*(?:rgb|rgba|hsl|hsla)\(\s/);
})

test('a failed save rolls back to the SERVER state, not to a stale local snapshot', async () => {
  // The bug this pins: rolling back to the snapshot taken at click time wipes
  // any OTHER change made in between. The server is the only authority.
  const responses = []
  const { sandbox, loads, render, latest } = makeSelectorSandbox({
    policy: {
      at: '2026-11-30T00:00:00.000Z',
      order: ['cdp', 'cli', 'manual', 'app-server'],
      enabled: { 'app-server': true, cdp: true, cli: true, manual: true },
      selected: 'cdp',
    },
  })
  // The POST fails; the follow-up GET reports the server's real state.
  sandbox.fetch = (url, options = {}) => {
    if (options.method === 'POST') {
      return Promise.resolve({
        ok: false,
        status: 500,
        json: () => Promise.reject(new Error('nope')),
        text: () => Promise.resolve('boom'),
      })
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        at: '2026-11-30T00:00:00.000Z',
        order: ['cdp', 'cli', 'manual', 'app-server'],
        enabled: { 'app-server': true, cdp: true, cli: false, manual: true },
        selected: 'cdp',
      }),
      text: () => Promise.resolve(''),
    })
  }

  vm.runInContext(source, sandbox, { filename: 'lib/client.js' })
  const mod = loads[0].factory(sandbox.require)
  const { ctx, injected, registered } = makeCtx()
  mod.apply(ctx)
  for (const { factory } of injected) factory()
  const pane = registered.find((entry) => entry.spec.name === 'sidebar.right.pane.tab')
  render(pane.component)
  await settle()

  const before = channelRows(latest())
  toggleOf(before[1]).props.onClick()
  await settle()
  await settle()

  // The server's state (cli disabled) wins, and the failure is visible.
  const after = channelRows(latest())
  assert.equal(toggleOf(after[1]).props['aria-pressed'], false, 'the rollback follows the server')
  const error = collect(latest()).find((node) => node.props?.role === 'alert')
  assert.ok(error, 'a failed save must be announced (role=alert)')
  assert.match(textOf(error), /保存失败/)
  assert.match(textOf(error), /已回滚/)
})

test('a dropped row lands ON the target position, not one past it', async () => {
  // The bug this pins: removing the dragged row shifts every later row left,
  // so dropping below needs the index decremented. Without that the row ends
  // up one slot too low.
  const posted = []
  const { sandbox, loads, render, latest } = makeSelectorSandbox({
    policy: {
      at: '2026-11-30T00:00:00.000Z',
      order: ['cdp', 'cli', 'manual', 'app-server'],
      enabled: { 'app-server': true, cdp: true, cli: true, manual: true },
      selected: 'cdp',
    },
  })
  const realFetch = sandbox.fetch
  sandbox.fetch = (url, options = {}) => {
    if (options.method === 'POST') {
      posted.push(JSON.parse(options.body))
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          at: '2026-11-30T00:00:00.000Z',
          order: JSON.parse(options.body).order ?? ['cdp', 'cli', 'manual', 'app-server'],
          enabled: { 'app-server': true, cdp: true, cli: true, manual: true },
          selected: 'cdp',
        }),
        text: () => Promise.resolve(''),
      })
    }
    return realFetch(url, options)
  }

  vm.runInContext(source, sandbox, { filename: 'lib/client.js' })
  const mod = loads[0].factory(sandbox.require)
  const { ctx, injected, registered } = makeCtx()
  mod.apply(ctx)
  for (const { factory } of injected) factory()
  const pane = registered.find((entry) => entry.spec.name === 'sidebar.right.pane.tab')
  render(pane.component)
  await settle()

  const rows = channelRows(latest())
  // Drag the FIRST row onto the THIRD one.
  rows[0].props.onDragStart({ dataTransfer: { setData() {}, effectAllowed: '' } })
  await settle()
  const fresh = channelRows(latest())
  fresh[2].props.onDrop({ preventDefault() {} })
  await settle()

  assert.equal(posted.length, 1, 'the drop must POST the new order')
  // cdp dragged onto the manual slot (index 2) => cdp takes that slot.
  assert.deepEqual(posted[0].order, ['cli', 'cdp', 'manual', 'app-server'])
})

test('the footer follows the optimistic update before the server answers', async () => {
  // Disabling the active channel must update 「当前通道」 right away, not
  // only once the POST comes back. The POST here never answers, so the
  // assertion can only pass if the update is genuinely optimistic.
  const { sandbox, loads, render, latest } = makeSelectorSandbox({
    policy: {
      at: '2026-11-30T00:00:00.000Z',
      order: ['cdp', 'cli', 'manual', 'app-server'],
      enabled: { 'app-server': true, cdp: true, cli: true, manual: true },
      selected: 'cdp',
    },
  })
  // The POST hangs: the server never answers.
  sandbox.fetch = (url, options = {}) => {
    if (options.method === 'POST') return new Promise(() => {})
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        at: '2026-11-30T00:00:00.000Z',
        order: ['cdp', 'cli', 'manual', 'app-server'],
        enabled: { 'app-server': true, cdp: true, cli: true, manual: true },
        selected: 'cdp',
      }),
      text: () => Promise.resolve(''),
    })
  }

  vm.runInContext(source, sandbox, { filename: 'lib/client.js' })
  const mod = loads[0].factory(sandbox.require)
  const { ctx, injected, registered } = makeCtx()
  mod.apply(ctx)
  for (const { factory } of injected) factory()
  const pane = registered.find((entry) => entry.spec.name === 'sidebar.right.pane.tab')
  render(pane.component)
  await settle()

  assert.match(textOf(collect(latest()).find((n) => n.props?.className === 'zkn-foot')), /当前通道：CDP/)

  // Turn cdp off: the next enabled channel takes over immediately.
  const rows = channelRows(latest())
  toggleOf(rows[0]).props.onClick()
  await settle()
  const footer = collect(latest()).find((n) => n.props?.className === 'zkn-foot')
  assert.match(textOf(footer), /当前通道：CLI/, 'the active channel follows the optimistic update')
})

test('a broken policy does not leave the panel blank and unusable', async () => {
  // If the server ever hands back a policy without a usable order, the panel
  // must still show the four channels so the user can fix it.
  const { sandbox, loads, render, latest } = makeSelectorSandbox({
    policy: { at: '2026-11-30T00:00:00.000Z', order: [], enabled: {}, selected: null },
  })
  vm.runInContext(source, sandbox, { filename: 'lib/client.js' })
  const mod = loads[0].factory(sandbox.require)
  const { ctx, injected, registered } = makeCtx()
  mod.apply(ctx)
  for (const { factory } of injected) factory()
  const pane = registered.find((entry) => entry.spec.name === 'sidebar.right.pane.tab')
  render(pane.component)
  await settle()

  const rows = channelRows(latest())
  assert.equal(rows.length, 4, 'a broken order must not blank the panel')
  for (const row of rows) {
    assert.ok(toggleOf(row), 'every row still needs a switch so the user can fix it')
  }
})

test('the switch carries the visible text inside its accessible name', async () => {
  // WCAG 2.5.3 (Label in Name): the accessible name must contain the visible
  // label, otherwise speech control breaks.
  const { sandbox, loads, render, latest } = makeSelectorSandbox({
    policy: {
      at: '2026-11-30T00:00:00.000Z',
      order: ['cdp', 'cli', 'manual', 'app-server'],
      enabled: { 'app-server': true, cdp: true, cli: false, manual: true },
      selected: 'cdp',
    },
  })
  vm.runInContext(source, sandbox, { filename: 'lib/client.js' })
  const mod = loads[0].factory(sandbox.require)
  const { ctx, injected, registered } = makeCtx()
  mod.apply(ctx)
  for (const { factory } of injected) factory()
  const pane = registered.find((entry) => entry.spec.name === 'sidebar.right.pane.tab')
  render(pane.component)
  await settle()

  for (const row of channelRows(latest())) {
    const toggle = toggleOf(row)
    const visible = textOf(toggle)
    assert.ok(toggle.props['aria-label'].includes(visible), 'the accessible name must contain the visible text')
  }
})
