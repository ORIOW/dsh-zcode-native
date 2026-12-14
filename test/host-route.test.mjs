/**
 * Host-half wiring test — no DSH runtime, no network, no ZCode.
 *
 * `lib/index.js` imports '@deepseek-ai/schemastery' and '@deepseek-ai/dsh-tools',
 * which only exist inside the Desktop asar. To load the real module bare we copy
 * the host files into a temp dir that has stub node_modules — the source under
 * test is the real one. That setup lives in ./host-harness.mjs so this file and
 * channels.test.mjs share one copy of it.
 *
 * Proves:
 *   - M1/M3: the routes register through ctx.inject(['webServer']) (ctx.get
 *     measured undefined on the predecessor plugin and the route vanished),
 *     answer JSON with no-store, refuse non-loopback callers, cache for cacheMs;
 *   - M4: the provider registers through ctx.inject(['subagents', 'tools']) with
 *     a single-argument registerProvider, and subagent_zcode hands startActivation
 *     exactly the spec the host expects.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  appServerStub,
  askRouteOf,
  askStub,
  boot,
  call,
  channelsRouteOf,
  cliStub,
  fakeRequest,
  mod,
  resetBackends,
} from './host-harness.mjs'

test('inject is ["webServer"] and both service groups register through ctx.inject', () => {
  assert.deepEqual(mod.inject, ['webServer'])
  const ctx = boot()
  // webServer first (routes), then the M4 pair (provider + tool). 延后注册是刻意的：
  // ctx.get 在 apply 时刻拿不到这些服务。
  assert.deepEqual(ctx.injects, [['webServer'], ['subagents', 'tools']])
  // M3 added POST /ask next to the M1 status route; the channel selector
  // added GET/POST /channels (one exact route, method dispatched inside).
  assert.equal(ctx.routes.length, 3)
  assert.equal(ctx.routes[0].path, '/plugins/dsh-zcode-native/status')
  assert.equal(ctx.routes[1].path, '/plugins/dsh-zcode-native/ask')
  assert.equal(ctx.routes[2].path, '/plugins/dsh-zcode-native/channels')
})

test('route is exact-kind and answers JSON with no-store', async () => {
  const ctx = boot()
  const route = ctx.routes[0]
  assert.equal(route.kind, 'exact')
  const res = await call(route)
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /application\/json/)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.doesNotThrow(() => JSON.parse(res.body))
})

test('non-loopback callers get 403', async () => {
  for (const addr of ['10.0.0.5', '192.168.1.9', undefined, null, '']) {
    const res = await call(boot().routes[0], { remoteAddress: addr })
    assert.equal(res.status, 403, `addr=${addr} must be refused`)
  }
})

test('a request with no socket at all is refused (fail closed)', async () => {
  const res = await call(boot().routes[0], { noSocket: true })
  assert.equal(res.status, 403)
})

test('loopback forms are accepted', async () => {
  for (const addr of ['127.0.0.1', '127.5.6.7', '::1', '::ffff:127.0.0.1']) {
    const res = await call(boot().routes[0], { remoteAddress: addr })
    assert.equal(res.status, 200, `addr=${addr} must be allowed`)
  }
})

test('non-GET/HEAD methods get 405', async () => {
  assert.equal((await call(boot().routes[0], { method: 'POST' })).status, 405)
})

test('cacheMs serves the second call from cache', async () => {
  const ctx = boot({ debugPort: 9333, cacheMs: 60000 })
  const a = await call(ctx.routes[0])
  const b = await call(ctx.routes[0])
  assert.equal(a.body, b.body)
})

// ---- /channels: 通道策略路由的 loopback 与方法限制 ------------------------
//
// 路由本体与校验逻辑的完整用例在 channels.test.mjs；这里只钉住「谁能改
// 策略」这条安全边界——策略决定 agent 能用哪条通道，局域网里的机器不该能改。

test('/channels refuses non-loopback callers', async () => {
  const route = channelsRouteOf(boot())
  assert.ok(route, 'the /channels route must be registered')
  for (const addr of ['10.0.0.5', '192.168.1.9', undefined, null, '']) {
    const res = await call(route, { remoteAddress: addr })
    assert.equal(res.status, 403, `addr=${addr} must be refused`)
  }
  assert.equal((await call(route, { noSocket: true })).status, 403)
})

test('/channels accepts the loopback forms', async () => {
  const route = channelsRouteOf(boot())
  for (const addr of ['127.0.0.1', '127.5.6.7', '::1', '::ffff:127.0.0.1']) {
    const res = await call(route, { remoteAddress: addr })
    assert.equal(res.status, 200, `addr=${addr} must be allowed`)
  }
})

test('/channels refuses other methods with 405', async () => {
  const route = channelsRouteOf(boot())
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    const res = await call(route, { method })
    assert.equal(res.status, 405, `method=${method} must be refused`)
  }
})

test('/channels registers exactly ONE exact route for both methods', () => {
  // 宿主的 webServer 对重复的 (kind, path) 抛错，所以 GET 与 POST 必须共用
  // 一条路由、handler 内部分派。两条同 path 的注册会直接把宿主打挂。
  const ctx = boot()
  const channels = ctx.routes.filter((route) => route.path === '/plugins/dsh-zcode-native/channels')
  assert.equal(channels.length, 1)
  assert.equal(channels[0].kind, 'exact')
})

// ---- M4: 原生子代理接线 ----------------------------------------------------

test('M4: provider is registered as "zcode" and carries the config through', () => {
  const ctx = boot({ debugPort: 9222, cacheMs: 15000, askTimeoutMs: 12345 })
  assert.equal(ctx.subagents.providers.length, 3, 'CDP backend, CLI backend and app-server backend')
  const provider = ctx.subagents.providers.find((entry) => entry.name === 'zcode')
  assert.equal(provider.name, 'zcode')
  assert.equal(provider.prepareContinuable, undefined, '有 prepareContinuable 宿主会当 local 后端')
  assert.equal(provider.capabilities.depthLimit, false)
  // provider 的 options 来自插件 config —— debugPort/askTimeoutMs 必须真的透传。
  assert.equal(provider.options.debugPort, 9222)
  assert.equal(provider.options.askTimeoutMs, 12345)
})

test('M4: subagent_zcode is registered with a self-contained prompt contract', () => {
  const ctx = boot()
  assert.equal(ctx.tools.definitions.length, 7, 'the four original tools plus zcode_dispatch, zcode_channels and the app-server tool')
  const tool = ctx.tools.definitions.find((entry) => entry.name === 'subagent_zcode')
  assert.equal(tool.name, 'subagent_zcode')
  assert.deepEqual(Object.keys(tool.parameters).sort(), ['description', 'prompt'])
  assert.equal(tool.parameters.description.required, true)
  assert.equal(tool.parameters.prompt.required, true)
  // 不暴露 cwd：ZCode 只认自己打开的项目，传 cwd 是假支持。
  assert.equal(tool.parameters.cwd, undefined)
  assert.match(tool.description, /ZCode/)
  assert.match(tool.description, /does not see this conversation/)
  assert.deepEqual(tool.output.schema.properties.kind.const, 'activation')
  assert.deepEqual(tool.output.schema.required, undefined, 'schema 用 per-property required')
  assert.equal(tool.output.schema.properties.subagentId.type, 'string')
})

test('M4: execute refuses to run without a calling agent', async () => {
  const tool = boot().tools.definitions.find((entry) => entry.name === 'subagent_zcode')
  await assert.rejects(
    () => tool.execute({ description: 'd', prompt: 'p' }, { signal: new AbortController().signal }),
    /requires a calling agent/,
  )
})

test('M4: execute hands startActivation the exact host spec', async () => {
  const ctx = boot()
  const tool = ctx.tools.definitions.find((entry) => entry.name === 'subagent_zcode')
  const parent = { id: 'agent-1' }
  const value = await tool.execute(
    { description: '读 README', prompt: '读 README.md 第一行' },
    { agent: parent, signal: new AbortController().signal },
  )
  assert.deepEqual(value, { kind: 'activation', subagentId: 'zcode-test-child' })
  assert.equal(ctx.subagents.activations.length, 1)
  const spec = ctx.subagents.activations[0]
  assert.equal(spec.provider, 'zcode')
  assert.equal(spec.label, '读 README')
  assert.equal(spec.delivery, 'parent')
  // The host reads prompt/parent from the top level (since 0.2.1-rc.2); the
  // nested request is the legacy shape for ≤0.2.1-rc.1 hosts. Send both.
  assert.deepEqual(spec.prompt, [{ type: 'text', text: '读 README.md 第一行' }])
  assert.equal(spec.parent, parent)
  assert.deepEqual(spec.request.prompt, [{ type: 'text', text: '读 README.md 第一行' }])
  assert.equal(spec.request.parent, parent)
  // capabilities 全 false ⇒ 这些字段一个都不能出现，否则 assertCapabilities 抛。
  for (const key of ['agentOptions', 'agentPreset', 'outputSchema', 'maxDepth']) {
    assert.equal(spec[key], undefined, `${key} must not be forwarded to an external backend`)
    assert.equal(spec.request[key], undefined, `${key} must not be forwarded to an external backend`)
  }
})

test('M4: an aborted exec signal stops before startActivation', async () => {
  const ctx = boot()
  const tool = ctx.tools.definitions.find((entry) => entry.name === 'subagent_zcode')
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => tool.execute({ description: 'd', prompt: 'p' }, { agent: { id: 'a' }, signal: controller.signal }),
  )
  assert.equal(ctx.subagents.activations.length, 0)
})

// ---- issue #1: 从会话里启动 ZCode ------------------------------------------

test('launch: zcode_launch exposes the three optional knobs and no surprises', () => {
  const ctx = boot()
  const tool = ctx.tools.definitions.find((entry) => entry.name === 'zcode_launch')
  assert.ok(tool, 'zcode_launch must be registered next to subagent_zcode')
  assert.deepEqual(Object.keys(tool.parameters).sort(), ['executablePath', 'plainFallback', 'restart'])
  // Both are optional: the zero-arg call is the common one.
  for (const [key, spec] of Object.entries(tool.parameters)) {
    assert.notEqual(spec.required, true, `${key} must stay optional`)
    assert.equal(typeof spec.description, 'string')
  }
  assert.equal(tool.isConcurrencySafe(), false, 'starting an app is not concurrency safe')
  assert.deepEqual(
    Object.keys(tool.output.schema.properties).sort(),
    ['alreadyRunning', 'browser', 'executablePath', 'fallbackReason', 'launched', 'plainFallback', 'port', 'restarted', 'version'],
  )
  assert.equal(tool.output.schema.properties.port.type, 'number')
  assert.match(tool.description, /ZCode/)
})

// ---- CLI 后端（ZCode 3.17.2 没有 CDP 时的替代通道） -----------------------

test('cli backend: a second provider and a second delegation tool are registered', () => {
  const ctx = boot({ cliTimeoutMs: 4321 })
  const cli = ctx.subagents.providers.find((entry) => entry.name === 'zcode-cli')
  assert.ok(cli, 'zcode-cli provider must be registered')
  assert.equal(cli.prepareContinuable, undefined)
  assert.equal(cli.capabilities.depthLimit, false)
  assert.equal(cli.inheritsParentContext, false)
  assert.equal(cli.options.timeoutMs, 4321)
  assert.equal(cli.options.entryPath, undefined, 'empty cliEntry means discover')
})

test('cli backend: cliEnabled false removes the provider and its tool, leaving M4 untouched', () => {
  const ctx = boot({ cliEnabled: false })
  assert.deepEqual(ctx.subagents.providers.map((entry) => entry.name), ['zcode', 'zcode-app-server'])
  assert.deepEqual(
    ctx.tools.definitions.map((entry) => entry.name).sort(),
    ['subagent_zcode', 'subagent_zcode_appserver', 'zcode_channels', 'zcode_dispatch', 'zcode_dispatch_checklist', 'zcode_launch'],
  )
})

test('app-server backend: appServerEnabled false removes the provider and its tool', () => {
  const ctx = boot({ appServerEnabled: false })
  assert.deepEqual(ctx.subagents.providers.map((entry) => entry.name), ['zcode', 'zcode-cli'])
  assert.deepEqual(
    ctx.tools.definitions.map((entry) => entry.name).sort(),
    ['subagent_zcode', 'subagent_zcode_cli', 'zcode_channels', 'zcode_dispatch', 'zcode_dispatch_checklist', 'zcode_launch'],
  )
})

test('cli backend: subagent_zcode_cli routes to the zcode-cli provider', async () => {
  const ctx = boot()
  const tool = ctx.tools.definitions.find((entry) => entry.name === 'subagent_zcode_cli')
  assert.deepEqual(Object.keys(tool.parameters).sort(), ['description', 'prompt'])
  assert.match(tool.description, /no debug port/)
  assert.match(tool.description, /zcode login/)
  const parent = { id: 'agent-2' }
  const value = await tool.execute(
    { description: '跑一遍测试', prompt: '在本仓库跑 node --test' },
    { agent: parent, signal: new AbortController().signal },
  )
  assert.deepEqual(value, { kind: 'activation', subagentId: 'zcode-test-child' })
  const spec = ctx.subagents.activations[0]
  assert.equal(spec.provider, 'zcode-cli')
  assert.deepEqual(spec.prompt, [{ type: 'text', text: '在本仓库跑 node --test' }])
  assert.equal(spec.parent, parent)
  assert.deepEqual(spec.request.prompt, [{ type: 'text', text: '在本仓库跑 node --test' }])
  assert.equal(spec.request.parent, parent)
  for (const key of ['agentOptions', 'agentPreset', 'outputSchema', 'maxDepth']) {
    assert.equal(spec[key], undefined, `${key} must not be forwarded to an external backend`)
    assert.equal(spec.request[key], undefined, `${key} must not be forwarded to an external backend`)
  }
})

test('app-server backend: subagent_zcode_appserver hands startActivation the full spec', async () => {
  const ctx = boot()
  const tool = ctx.tools.definitions.find((entry) => entry.name === 'subagent_zcode_appserver')
  assert.deepEqual(Object.keys(tool.parameters).sort(), ['description', 'prompt'])
  const parent = { id: 'agent-3' }
  const value = await tool.execute(
    { description: '跑一遍测试', prompt: '在本仓库跑 node --test' },
    { agent: parent, signal: new AbortController().signal },
  )
  assert.deepEqual(value, { kind: 'activation', subagentId: 'zcode-test-child' })
  const spec = ctx.subagents.activations[0]
  assert.equal(spec.provider, 'zcode-app-server')
  assert.deepEqual(spec.prompt, [{ type: 'text', text: '在本仓库跑 node --test' }])
  assert.equal(spec.parent, parent)
  assert.deepEqual(spec.request.prompt, [{ type: 'text', text: '在本仓库跑 node --test' }])
  assert.equal(spec.request.parent, parent)
  for (const key of ['agentOptions', 'agentPreset', 'outputSchema', 'maxDepth']) {
    assert.equal(spec[key], undefined, `${key} must not be forwarded to an external backend`)
    assert.equal(spec.request[key], undefined, `${key} must not be forwarded to an external backend`)
  }
})

test('checklist: zcode_dispatch_checklist hands back the manual procedure', async () => {
  const ctx = boot()
  const tool = ctx.tools.definitions.find((entry) => entry.name === 'zcode_dispatch_checklist')
  assert.ok(tool, 'the third path must be registered next to the two backends')
  assert.deepEqual(Object.keys(tool.parameters), ['reason'])
  assert.equal(tool.parameters.reason.required, undefined, 'reason is optional')
  assert.equal(tool.isConcurrencySafe(), true)
  assert.deepEqual(Object.keys(tool.output.schema.properties).sort(), ['guide', 'kind'])

  const value = await tool.execute(
    { reason: 'CDP 端口不可用，CLI 也没有可用模型' },
    { signal: new AbortController().signal },
  )
  assert.equal(value.kind, 'checklist')
  assert.match(value.guide, /CDP 端口不可用，CLI 也没有可用模型/)
  assert.match(value.guide, /DOM 项目守卫/)
  assert.match(value.guide, /subagent_zcode/)

  const rendered = tool.output.render({}, value)
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0].type, 'text')
  assert.equal(rendered[0].text, value.guide, '渲染就是整份清单，不要截断')
})

// ---- POST /ask: backend 选择器（缺省 cdp / 显式 cli） -----------------------
//
// 这一层只证明「路由把活交给了谁、给了什么参数、回了什么」。CDP 与真实 CLI
// 子进程由上面那两个记账壳代替，见文件顶部 fixture 的说明。

test('ask route: omitting backend (or "cdp") keeps the old path byte-for-byte', async () => {
  const ctx = boot({ debugPort: 9333, cacheMs: 15000 })
  const route = askRouteOf(ctx)
  const sentinel = { status: 'ok', answer: '老路径的答案 ✓', elapsedMs: 42 }

  for (const body of [{ prompt: '你好' }, { prompt: '你好', backend: 'cdp' }]) {
    resetBackends()
    askStub.state.next = sentinel
    const res = await call(route, { method: 'POST', json: body })

    assert.equal(res.status, 200)
    // 逐字节：handler 不得重塑 ask() 的结果（不补字段、不改键序、不加 backend）。
    assert.equal(res.body, JSON.stringify(sentinel), `body=${JSON.stringify(body)} must pass through untouched`)
    assert.deepEqual(Object.keys(JSON.parse(res.body)).sort(), ['answer', 'elapsedMs', 'status'])
    assert.equal(cliStub.calls.length, 0, 'the cli backend must not run for the cdp path')

    assert.equal(askStub.calls.length, 1)
    const [{ config, prompt, deps }] = askStub.calls
    assert.equal(prompt, '你好')
    assert.equal(config.debugPort, 9333)
    // 第三参数与加这个字段之前一样：恰好一个 ensureRunning。
    assert.deepEqual(Object.keys(deps), ['ensureRunning'])
    assert.equal(typeof deps.ensureRunning, 'function')
  }
})

test('ask route: backend "cli" drives the CLI backend with the configured knobs', async () => {
  const ctx = boot({ cliEntry: '/opt/zcode/glm/zcode.cjs', cliTimeoutMs: 2222, cliSessionId: 'sess-42' })
  const route = askRouteOf(ctx)
  resetBackends()
  const outcome = { status: 'ok', text: '来自无头进程的答案', exitCode: 0, elapsedMs: 11 }
  cliStub.state.next = outcome

  const res = await call(route, { method: 'POST', json: { prompt: '跑一遍测试', backend: 'cli' } })

  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body), { ...outcome, backend: 'cli' })
  assert.equal(askStub.calls.length, 0, 'the cdp backend must not be touched')

  assert.equal(cliStub.calls.length, 1)
  assert.equal(cliStub.calls[0].prompt, '跑一遍测试')
  const config = cliStub.calls[0].config
  assert.equal(config.entryPath, '/opt/zcode/glm/zcode.cjs')
  assert.equal(config.cwd, process.cwd())
  assert.equal(config.timeoutMs, 2222)
  assert.equal(config.sessionId, 'sess-42')
  // 客户端断开要能中止子进程，所以这里必须是一个真实的 AbortSignal。
  assert.ok(config.signal instanceof AbortSignal, 'the cli call carries an abort signal')
})

test('ask route: backend "cli" with cliEnabled:false answers an error and spawns nothing', async () => {
  const ctx = boot({ cliEnabled: false })
  const route = askRouteOf(ctx)
  resetBackends()

  const res = await call(route, { method: 'POST', json: { prompt: '跑一遍测试', backend: 'cli' } })

  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body), {
    status: 'error',
    error: 'cli-disabled: the CLI backend is turned off (cliEnabled: false)',
    elapsedMs: null,
    backend: 'cli',
  })
  assert.equal(cliStub.calls.length, 0, 'a disabled backend must not reach the CLI process')
  assert.equal(askStub.calls.length, 0)
})

test('ask route: a failing CLI backend answers 200 with the stable error shape', async () => {
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()
  cliStub.state.next = Object.assign(new Error('no answer within 600000ms'), { code: 'cli-timeout' })

  const res = await call(route, { method: 'POST', json: { prompt: 'p', backend: 'cli' } })

  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body), {
    status: 'error',
    error: 'cli-timeout: no answer within 600000ms',
    elapsedMs: null,
    backend: 'cli',
  })
})

test('ask route: an unknown backend is a 400 and touches neither backend', async () => {
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()

  for (const backend of ['nope', '', null, 'CDP', 1]) {
    const res = await call(route, { method: 'POST', json: { prompt: 'p', backend } })
    assert.equal(res.status, 400, `backend=${JSON.stringify(backend)} must be refused`)
    assert.deepEqual(JSON.parse(res.body), { error: 'backend must be "cdp", "cli" or "app-server"' })
  }

  assert.equal(askStub.calls.length, 0, 'an invalid backend must not reach cdp')
  assert.equal(cliStub.calls.length, 0, 'an invalid backend must not reach the cli')
})

test('ask route: the cli backend runs where the caller says, not in the host cwd', async () => {
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()
  const workdir = mkdtempSync(join(tmpdir(), 'zn-cwd-'))
  try {
    const res = await call(route, {
      method: 'POST',
      json: { prompt: 'p', backend: 'cli', cwd: workdir },
    })
    assert.equal(res.status, 200)
    // 宿主进程的 cwd 是桌面版的 launch-root（空目录），拿它当工作目录等于让 CLI
    // 看不见任何项目。调用方给了 cwd 就必须原样传下去。
    assert.equal(cliStub.calls[0].config.cwd, workdir)
  } finally {
    rmSync(workdir, { recursive: true, force: true })
  }
})

test('ask route: a cwd that is not an absolute existing directory is a 400', async () => {
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()
  const workdir = mkdtempSync(join(tmpdir(), 'zn-cwd-bad-'))
  const file = join(workdir, 'a-file')
  writeFileSync(file, 'x')
  try {
    for (const [cwd, reason] of [
      ['relative/path', 'cwd must be an absolute path'],
      ['', 'cwd must be an absolute path'],
      [join(workdir, 'missing'), `cwd does not exist: ${join(workdir, 'missing')}`],
      [file, `cwd is not a directory: ${file}`],
    ]) {
      const res = await call(route, { method: 'POST', json: { prompt: 'p', backend: 'cli', cwd } })
      assert.equal(res.status, 400, `cwd=${JSON.stringify(cwd)} must be refused`)
      assert.deepEqual(JSON.parse(res.body), { error: reason })
    }
    assert.equal(cliStub.calls.length, 0, 'a bad cwd must not reach the CLI')
  } finally {
    rmSync(workdir, { recursive: true, force: true })
  }
})

test('ask route: an exit code 0 with nothing printed is an error, not an empty answer', async () => {
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()
  cliStub.state.next = { status: 'ok', text: '   ', exitCode: 0, elapsedMs: 3 }

  const res = await call(route, { method: 'POST', json: { prompt: 'p', backend: 'cli' } })

  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body), {
    status: 'error',
    error: 'cli-empty-output: the cli printed no answer (the reason is usually in stderr)',
    elapsedMs: 3,
    backend: 'cli',
  })
})

test('ask route: a client that hangs up aborts the cli run instead of holding the queue', async () => {
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()
  let release
  cliStub.state.next = new Promise((resolve) => {
    release = () => resolve({ status: 'ok', text: 'late', exitCode: 0, elapsedMs: 9 })
  })

  const listeners = new Map()
  let ended = false
  const res = {
    writableEnded: false,
    writeHead() {},
    end() { ended = true; res.writableEnded = true },
    on(event, handler) { listeners.set(event, handler); return res },
  }
  const request = fakeRequest('POST', { remoteAddress: '127.0.0.1' }, { prompt: 'p', backend: 'cli' })
  const pending = route.handler(request, res)
  await new Promise((resolve) => setImmediate(resolve))

  const { signal } = cliStub.calls[0].config
  assert.equal(signal.aborted, false, 'the run starts unaborted')
  // 客户端走了但 res 还没 end：这正是需要中止子进程的时刻。
  listeners.get('close')?.()
  assert.equal(signal.aborted, true, 'hanging up must abort the cli process')

  release()
  await pending
  assert.equal(ended, true)
})

// ---- app-server 后端：/ask 分支 -------------------------------------------

test('ask route: the app-server backend answers with the structured result', async () => {
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()

  const res = await call(route, {
    method: 'POST',
    json: { prompt: 'Reply with exactly one line: DSH-AS-OK', backend: 'app-server', cwd: process.cwd() },
  })
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.status, 'ok')
  assert.equal(body.text, 'fake app-server answer')
  assert.equal(body.backend, 'app-server')
})

test('ask route: the app-server backend runs where the caller says', async () => {
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()
  const workdir = mkdtempSync(join(tmpdir(), 'zn-as-cwd-'))
  try {
    const res = await call(route, { method: 'POST', json: { prompt: 'p', backend: 'app-server', cwd: workdir } })
    assert.equal(res.status, 200)
    // workspacePath = cwd：会话是 per-workspace 的。
    assert.equal(appServerStub.calls[0].options.workspacePath, workdir)
    assert.equal(appServerStub.calls[0].options.prompt, 'p')
  } finally {
    rmSync(workdir, { recursive: true, force: true })
  }
})

test('ask route: the app-server backend requires an absolute cwd', async () => {
  // cwd 是会话的工作目录，也是持久映射的键。缺了就回落到宿主进程的 cwd
  // （桌面版的 launch-root，一个空目录）——每次都绑到同一个没意义的目录上，
  // 还共用一条会话。所以这里**必填**。
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()

  for (const cwd of [undefined, '', 'relative/path']) {
    const res = await call(route, { method: 'POST', json: { prompt: 'p', backend: 'app-server', cwd } })
    assert.equal(res.status, 400, `cwd=${JSON.stringify(cwd)} must be refused`)
    assert.match(JSON.parse(res.body).error, /cwd must be an absolute path/)
  }
  assert.equal(appServerStub.calls.length, 0, 'a missing cwd must not reach the backend')
})

test('ask route: the app-server backend reports a timeout summary as it is', async () => {
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()
  appServerStub.state.next = {
    status: 'timeout-summary',
    text: 'the summary',
    summary: 'the summary',
    hardStopped: false,
    sessionId: 'sess-1',
    elapsedMs: 1234,
  }

  const res = await call(route, {
    method: 'POST',
    json: { prompt: 'p', backend: 'app-server', cwd: process.cwd() },
  })
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.status, 'timeout-summary')
  assert.equal(body.summary, 'the summary')
  assert.equal(body.hardStopped, false)
  assert.equal(body.backend, 'app-server')
})

test('ask route: the app-server backend accepts a per-request model pin', async () => {
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()

  const res = await call(route, {
    method: 'POST',
    json: {
      prompt: 'p',
      backend: 'app-server',
      cwd: process.cwd(),
      model: 'zai-standard-api/GLM-4.7-Flash',
      reasoningLevel: 'disabled',
    },
  })
  assert.equal(res.status, 200)
  const options = appServerStub.calls[0].options
  // per-request 的钉选原样传给派活内核（override > Config pin）。
  assert.deepEqual(options.modelOverride, {
    providerId: 'zai-standard-api',
    modelId: 'GLM-4.7-Flash',
    reasoningLevel: 'disabled',
  })
})

test('ask route: a malformed model pin is a 400', async () => {
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()

  for (const model of ['no-slash', '/model', 'provider/']) {
    const res = await call(route, {
      method: 'POST',
      json: { prompt: 'p', backend: 'app-server', cwd: process.cwd(), model },
    })
    assert.equal(res.status, 400, `model=${JSON.stringify(model)} must be refused`)
    assert.match(JSON.parse(res.body).error, /providerId\/modelId/)
  }
  assert.equal(appServerStub.calls.length, 0, 'a malformed pin must not reach the backend')
})

test('ask route: an app-server cwd that is not an absolute existing directory is a 400', async () => {
  const ctx = boot()
  const route = askRouteOf(ctx)
  resetBackends()
  const workdir = mkdtempSync(join(tmpdir(), 'zn-as-cwd-bad-'))
  const file = join(workdir, 'a-file')
  writeFileSync(file, 'x')
  try {
    for (const [cwd, reason] of [
      ['relative/path', 'cwd must be an absolute path'],
      ['', 'cwd must be an absolute path'],
      [join(workdir, 'missing'), `cwd does not exist: ${join(workdir, 'missing')}`],
      [file, `cwd is not a directory: ${file}`],
    ]) {
      const res = await call(route, { method: 'POST', json: { prompt: 'p', backend: 'app-server', cwd } })
      assert.equal(res.status, 400, `cwd=${cwd} must be refused`)
      // 路径里有反斜杠，用 includes 而不是正则（转义太容易写错）。
      assert.equal(JSON.parse(res.body).error.includes(reason), true, `reason must mention: ${reason}`)
    }
    assert.equal(appServerStub.calls.length, 0, 'a rejected cwd must not reach the backend')
  } finally {
    rmSync(workdir, { recursive: true, force: true })
  }
})

test('ask route: appServerEnabled false reports the backend as off', async () => {
  const ctx = boot({ appServerEnabled: false })
  const route = askRouteOf(ctx)
  resetBackends()

  const res = await call(route, { method: 'POST', json: { prompt: 'p', backend: 'app-server' } })
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.status, 'error')
  assert.match(body.error, /app-server-disabled/)
  assert.equal(appServerStub.calls.length, 0)
})
