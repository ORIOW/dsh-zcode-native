/**
 * 通道策略测试 —— 纯逻辑 + /channels 路由。
 *
 * 策略模型（lib/channels.js）：
 *   { order: ['app-server','cli','manual','cdp'], enabled: { … } }
 * order 是四通道 id 的**全排列**，索引 0 = 最高优先级；selected = order 里
 * 第一条 enabled[id]===true 的；一条都没启用 → null。
 *
 * 默认形态（2026-12-01 用户裁定）：app-server 排第一且启用，CDP 默认**禁用**
 * （3.17.2+ 的打包版直接拒调试端口，留着默认开启只会误导）。
 *
 * 存量策略（三通道形态）会被**迁移**：app-server 追加到 order 末尾并默认启用，
 * 既有顺序与开关一律不动。
 *
 * 路由（/plugins/dsh-zcode-native/channels）：
 *   GET  → { at, order, enabled, selected }
 *   POST → body { order?, enabled? }，校验+合并+写盘 → 新的 { at, order, enabled, selected }
 *
 * 策略文件路径由 config.channelPolicyFile 注入到临时目录：测试绝不能碰用户
 * 真实的 ~/.dsh/dsh-zcode-native/channel-policy.json。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

import {
  CHANNEL_IDS,
  DEFAULT_ENABLED,
  DEFAULT_ORDER,
  LEGACY_CHANNEL_IDS,
  POLICY_RELATIVE_PATH,
  ZCODE_CHANNELS_TOOL_NAME,
  ZCODE_DISPATCH_TOOL_NAME,
  applyPolicyPatch,
  defaultPolicy,
  loadPolicy,
  mergePolicy,
  migratePolicy,
  policyPath,
  readPatch,
  resolveChannel,
  savePolicy,
  validateEnabled,
  validateOrder,
} from '../lib/channels.js'
import {
  boot,
  call,
  channelsRouteOf,
  fakeCtx,
  mod,
  policyModule,
  tempPolicyFile,
} from './host-harness.mjs'

/** 四条通道的一个全排列（测试里改顺序时从这里派生）。 */
const ALL = ['app-server', 'cdp', 'cli', 'manual']

// ---- 纯函数：order 校验 ----------------------------------------------------

test('order must be a permutation of the four channel ids', () => {
  const ok = validateOrder(['cli', 'manual', 'cdp', 'app-server'])
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.order, ['cli', 'manual', 'cdp', 'app-server'])
})

test('order rejects anything that is not a full permutation', () => {
  const cases = [
    [['cdp', 'cli'], 'too short'],
    [['cdp', 'cli', 'manual', 'cdp'], 'too long'],
    [['cdp', 'cdp', 'manual'], 'duplicate'],
    [['cdp', 'cli', 'nope'], 'unknown id'],
    [['cdp', 'cli', 'manual', 'manual'], 'duplicate'],
    [['app-server', 'cdp', 'cli', 'manual', 'extra'], 'five ids'],
  ]
  for (const [order, label] of cases) {
    const result = validateOrder(order)
    assert.equal(result.ok, false, `${label} must be rejected`)
    assert.equal(typeof result.error, 'string')
  }
})

test('order rejects non-arrays', () => {
  for (const order of ['cdp', null, undefined, 42, { 0: 'cdp' }]) {
    assert.equal(validateOrder(order).ok, false, `${JSON.stringify(order)} must be rejected`)
  }
})

// ---- 纯函数：enabled 校验 --------------------------------------------------

test('enabled accepts a subset of known channels with boolean values', () => {
  const result = validateEnabled({ cdp: false })
  assert.equal(result.ok, true)
  assert.deepEqual(result.enabled, { cdp: false })
})

test('enabled rejects non-boolean values and unknown channel ids', () => {
  assert.equal(validateEnabled({ cdp: 'yes' }).ok, false)
  assert.equal(validateEnabled({ cdp: 1 }).ok, false)
  assert.equal(validateEnabled({ nope: true }).ok, false)
  assert.equal(validateEnabled(null).ok, false)
  assert.equal(validateEnabled([]).ok, false)
  assert.equal(validateEnabled('cdp').ok, false)
})

test('enabled accepts the app-server channel', () => {
  const result = validateEnabled({ 'app-server': true })
  assert.equal(result.ok, true)
  assert.deepEqual(result.enabled, { 'app-server': true })
})

// ---- 纯函数：resolve -------------------------------------------------------

test('resolve picks the first enabled channel in the priority order', () => {
  assert.equal(resolveChannel({ order: ALL, enabled: { 'app-server': true, cdp: true, cli: true, manual: true } }), 'app-server')
  assert.equal(resolveChannel({ order: ALL, enabled: { 'app-server': false, cdp: true, cli: true, manual: true } }), 'cdp')
  assert.equal(resolveChannel({ order: ALL, enabled: { 'app-server': false, cdp: false, cli: true, manual: true } }), 'cli')
  assert.equal(resolveChannel({ order: ALL, enabled: { 'app-server': false, cdp: false, cli: false, manual: true } }), 'manual')
})

test('resolve follows the order, not the enabled map key order', () => {
  // 优先级完全由 order 决定：manual 排第一时它就是选中的那条。
  const policy = { order: ['manual', 'cli', 'cdp', 'app-server'], enabled: { 'app-server': true, cdp: true, cli: true, manual: true } }
  assert.equal(resolveChannel(policy), 'manual')
})

test('resolve returns null when no channel is enabled', () => {
  assert.equal(resolveChannel({ order: ALL, enabled: { 'app-server': false, cdp: false, cli: false, manual: false } }), null)
})

test('resolve tolerates a missing/incomplete policy', () => {
  assert.equal(resolveChannel(undefined), null)
  assert.equal(resolveChannel({}), null)
  assert.equal(resolveChannel({ order: [], enabled: {} }), null)
})

// ---- 纯函数：merge ---------------------------------------------------------

test('merge replaces only the side that was given', () => {
  const current = { order: ALL, enabled: { 'app-server': true, cdp: true, cli: true, manual: true } }
  const onlyOrder = mergePolicy(current, { order: ['cli', 'cdp', 'manual', 'app-server'] })
  assert.equal(onlyOrder.ok, true)
  assert.deepEqual(onlyOrder.policy.order, ['cli', 'cdp', 'manual', 'app-server'])
  assert.deepEqual(onlyOrder.policy.enabled, current.enabled, 'enabled keeps its value')

  const onlyEnabled = mergePolicy(current, { enabled: { cli: false } })
  assert.equal(onlyEnabled.ok, true)
  assert.deepEqual(onlyEnabled.policy.order, current.order, 'order keeps its value')
  assert.deepEqual(onlyEnabled.policy.enabled, { 'app-server': true, cdp: true, cli: false, manual: true })
})

test('merge with an empty patch changes nothing', () => {
  const current = defaultPolicy()
  const merged = mergePolicy(current, {})
  assert.equal(merged.ok, true)
  assert.deepEqual(merged.policy, current)
})

test('merge rejects an invalid patch and leaves the current policy alone', () => {
  const current = defaultPolicy()
  const bad = mergePolicy(current, { order: ['cdp', 'cdp', 'manual'] })
  assert.equal(bad.ok, false)
  assert.equal(bad.policy, undefined, 'a rejected merge must not return a policy')
})

// ---- 纯函数：共享的补丁校验（路由与工具共用同一份） ------------------------

test('readPatch only accepts order and enabled', () => {
  const ok = readPatch({ order: ALL, enabled: { cdp: true } })
  assert.equal(ok.ok, true)
  assert.deepEqual(Object.keys(ok.patch).sort(), ['enabled', 'order'])
})

test('readPatch rejects unknown fields instead of silently ignoring them', () => {
  // 拼错成 enable 时如果被静默忽略，用户会以为改成功了。
  const result = readPatch({ enable: { cdp: false } })
  assert.equal(result.ok, false)
  assert.match(result.error, /unknown field/)
})

test('applyPolicyPatch is the single validation path for route and tool', () => {
  const current = defaultPolicy()
  const applied = applyPolicyPatch(current, { enabled: { cli: false } })
  assert.equal(applied.ok, true)
  assert.deepEqual(applied.policy.enabled, { 'app-server': true, cdp: false, cli: false, manual: true })
  assert.equal(applyPolicyPatch(current, { order: ['cdp', 'cli'] }).ok, false)
})

// ---- 纯函数：存量策略迁移 --------------------------------------------------

test('a legacy three-channel policy migrates with app-server appended and enabled', () => {
  const migrated = migratePolicy({
    order: ['manual', 'cli', 'cdp'],
    enabled: { cdp: true, cli: true, manual: true },
  })
  assert.equal(migrated.ok, true)
  assert.equal(migrated.migrated, true)
  // 新通道**追加到末尾**：用户现行的 manual 首位保持原样。
  assert.deepEqual(migrated.order, ['manual', 'cli', 'cdp', 'app-server'])
  // 新通道默认启用；既有开关一个都不动（cdp 仍开着）。
  assert.deepEqual(migrated.enabled, { cdp: true, cli: true, manual: true, 'app-server': true })
})

test('migration refuses anything that is not a legacy policy', () => {
  assert.equal(migratePolicy({ order: ALL, enabled: {} }).ok, false)
  assert.equal(migratePolicy({ order: ['cdp', 'cdp'], enabled: {} }).ok, false)
  assert.equal(migratePolicy({ order: ['cdp', 'cli', 'nope'], enabled: {} }).ok, false)
  assert.equal(migratePolicy({}).ok, false)
})

test('loadPolicy migrates a legacy policy file instead of falling back to the defaults', () => {
  const file = tempPolicyFile('legacy')
  savePolicy({ order: ['manual', 'cli', 'cdp'], enabled: { cdp: true, cli: true, manual: true } }, file)
  const loaded = loadPolicy(file)
  assert.equal(loaded.warning, undefined, 'a legacy file is not a broken file')
  assert.equal(loaded.migrated, true)
  assert.deepEqual(loaded.policy.order, ['manual', 'cli', 'cdp', 'app-server'])
  assert.equal(loaded.policy.enabled['app-server'], true)
  assert.equal(loaded.policy.enabled.cdp, true, 'the existing cdp switch is untouched')
  assert.equal(loaded.policy.enabled.manual, true)
})

// ---- 纯函数：持久化 --------------------------------------------------------

test('the default policy file lives under the user home, not the repo', () => {
  const path = policyPath()
  assert.ok(path.endsWith('channel-policy.json'))
  for (const segment of POLICY_RELATIVE_PATH) {
    assert.ok(path.includes(segment), `${segment} must be part of the path`)
  }
})

test('savePolicy writes the policy as readable JSON and loadPolicy reads it back', () => {
  const file = tempPolicyFile('roundtrip')
  const policy = { order: ['cli', 'cdp', 'manual', 'app-server'], enabled: { 'app-server': true, cdp: true, cli: false, manual: true } }
  savePolicy(policy, file)
  assert.equal(existsSync(file), true)

  const raw = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(raw, policy)

  const loaded = loadPolicy(file)
  assert.equal(loaded.warning, undefined)
  assert.deepEqual(loaded.policy, policy)
})

test('savePolicy creates the missing directory', () => {
  const file = tempPolicyFile('mkdir')
  savePolicy(defaultPolicy(), file)
  assert.equal(existsSync(file), true)
})

test('loadPolicy falls back to defaults for a missing / broken file', () => {
  const missing = loadPolicy(tempPolicyFile('missing'))
  assert.deepEqual(missing.policy, defaultPolicy())
  assert.equal(missing.warning, undefined)

  const broken = tempPolicyFile('broken')
  writeFileSync(broken, '{ not json', 'utf8')
  const brokenResult = loadPolicy(broken)
  assert.deepEqual(brokenResult.policy, defaultPolicy())
  assert.match(brokenResult.warning, /not valid JSON/)

  const invalid = tempPolicyFile('invalid')
  writeFileSync(invalid, JSON.stringify({ order: ['cdp', 'cdp'], enabled: {} }), 'utf8')
  const invalidResult = loadPolicy(invalid)
  assert.deepEqual(invalidResult.policy, defaultPolicy())
  assert.match(invalidResult.warning, /invalid/)
})

test('the default policy puts app-server first, cdp last, and disables CDP', () => {
  assert.deepEqual(DEFAULT_ORDER, ['app-server', 'cli', 'manual', 'cdp'])
  assert.deepEqual(DEFAULT_ENABLED, { 'app-server': true, cdp: false, cli: true, manual: true })
  assert.deepEqual(defaultPolicy(), {
    order: ['app-server', 'cli', 'manual', 'cdp'],
    enabled: { 'app-server': true, cdp: false, cli: true, manual: true },
  })
})

// ---- 路由：GET -------------------------------------------------------------

test('GET /channels returns the current policy', async () => {
  const file = tempPolicyFile('get')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)
  assert.ok(route, 'the /channels route must be registered')
  assert.equal(route.kind, 'exact')

  const res = await call(route, { method: 'GET' })
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.deepEqual(Object.keys(body).sort(), ['at', 'enabled', 'order', 'selected'])
  assert.deepEqual(body.order, ['app-server', 'cli', 'manual', 'cdp'])
  assert.deepEqual(body.enabled, { 'app-server': true, cdp: false, cli: true, manual: true })
  assert.equal(body.selected, 'app-server')
  assert.equal(typeof body.at, 'string')
})

test('GET /channels reflects a policy file written before startup', async () => {
  const file = tempPolicyFile('preexisting')
  savePolicy({ order: ['manual', 'cli', 'cdp', 'app-server'], enabled: { 'app-server': true, cdp: false, cli: true, manual: true } }, file)
  const ctx = boot({ channelPolicyFile: file })
  const res = await call(channelsRouteOf(ctx), { method: 'GET' })
  const body = JSON.parse(res.body)
  assert.deepEqual(body.order, ['manual', 'cli', 'cdp', 'app-server'])
  // order[0] 是 manual 且 manual 被启用 ⇒ 选中的就是 manual（不是 app-server）。
  assert.equal(body.selected, 'manual')
})

test('GET /channels serves a migrated legacy policy with app-server appended', async () => {
  const file = tempPolicyFile('legacy-served')
  savePolicy({ order: ['manual', 'cli', 'cdp'], enabled: { cdp: true, cli: true, manual: true } }, file)
  const ctx = boot({ channelPolicyFile: file })
  const body = JSON.parse((await call(channelsRouteOf(ctx), { method: 'GET' })).body)
  assert.deepEqual(body.order, ['manual', 'cli', 'cdp', 'app-server'])
  assert.equal(body.enabled['app-server'], true)
  assert.equal(body.enabled.cdp, true, 'the existing cdp switch survives the migration')
  assert.equal(body.selected, 'manual')
})

// ---- 路由：POST ------------------------------------------------------------

test('POST /channels writes the policy and returns the new state', async () => {
  const file = tempPolicyFile('post')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  const res = await call(route, { method: 'POST', json: { enabled: { cli: false } } })
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.deepEqual(body.enabled, { 'app-server': true, cdp: false, cli: false, manual: true })
  assert.equal(body.selected, 'app-server')

  // 落盘了：下一次读回还是同一份。
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    order: ['app-server', 'cli', 'manual', 'cdp'],
    enabled: { 'app-server': true, cdp: false, cli: false, manual: true },
  })
  const reread = JSON.parse((await call(route, { method: 'GET' })).body)
  assert.deepEqual(reread.enabled, body.enabled)
})

test('POST /channels merges the side that was not given', async () => {
  const file = tempPolicyFile('merge')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  await call(route, { method: 'POST', json: { order: ['cli', 'cdp', 'manual', 'app-server'] } })
  const res = await call(route, { method: 'POST', json: { enabled: { manual: false } } })
  const body = JSON.parse(res.body)
  assert.deepEqual(body.order, ['cli', 'cdp', 'manual', 'app-server'], 'order keeps the earlier change')
  assert.deepEqual(body.enabled, { 'app-server': true, cdp: false, cli: true, manual: false })
})

test('POST /channels refuses an invalid order with 400 and changes nothing', async () => {
  const file = tempPolicyFile('bad-order')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  for (const order of [['cdp', 'cli'], ['cdp', 'cdp', 'manual'], ['nope', 'cli', 'manual']]) {
    const res = await call(route, { method: 'POST', json: { order } })
    assert.equal(res.status, 400, `order=${JSON.stringify(order)} must be refused`)
    assert.equal(typeof JSON.parse(res.body).error, 'string')
  }
  // 拒绝之后策略必须还是原样：文件根本没被创建（没有半写进去）。
  assert.equal(existsSync(file), false, 'a rejected write must not create the policy file')
})

test('POST /channels refuses a non-boolean enabled value with 400', async () => {
  const file = tempPolicyFile('bad-enabled')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  const res = await call(route, { method: 'POST', json: { enabled: { cli: 'yes' } } })
  assert.equal(res.status, 400)
  assert.equal(typeof JSON.parse(res.body).error, 'string')
})

test('POST /channels refuses an unknown field instead of ignoring it', async () => {
  const file = tempPolicyFile('unknown-field')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  const res = await call(route, { method: 'POST', json: { enable: { cdp: false } } })
  assert.equal(res.status, 400)
  assert.match(JSON.parse(res.body).error, /unknown field/)
})

test('POST /channels refuses a malformed JSON body with 400', async () => {
  const file = tempPolicyFile('bad-json')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  const res = await call(route, { method: 'POST', json: '{ nope' })
  assert.equal(res.status, 400)
  assert.match(JSON.parse(res.body).error, /invalid JSON/)
})

// ---- 路由：loopback 与方法限制 ---------------------------------------------

test('/channels refuses non-loopback callers', async () => {
  const file = tempPolicyFile('loopback')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  for (const addr of ['10.0.0.5', '192.168.1.9', undefined, null, '']) {
    const res = await call(route, { method: 'GET', remoteAddress: addr })
    assert.equal(res.status, 403, `addr=${addr} must be refused`)
  }
  const noSocket = await call(route, { method: 'GET', noSocket: true })
  assert.equal(noSocket.status, 403)
})

test('/channels refuses non-loopback callers for POST too', async () => {
  const file = tempPolicyFile('loopback-post')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  const res = await call(route, { method: 'POST', remoteAddress: '10.0.0.5', json: { enabled: { cdp: false } } })
  assert.equal(res.status, 403)
})

test('/channels accepts the loopback forms', async () => {
  const file = tempPolicyFile('loopback-ok')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  for (const addr of ['127.0.0.1', '127.5.6.7', '::1', '::ffff:127.0.0.1']) {
    const res = await call(route, { method: 'GET', remoteAddress: addr })
    assert.equal(res.status, 200, `addr=${addr} must be allowed`)
  }
})

test('/channels refuses other methods with 405', async () => {
  const file = tempPolicyFile('method')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    const res = await call(route, { method })
    assert.equal(res.status, 405, `method=${method} must be refused`)
  }
})

// ---- 工具：zcode_channels --------------------------------------------------

test('zcode_channels is registered next to the existing tools', () => {
  const ctx = boot({ channelPolicyFile: tempPolicyFile('tool-reg') })
  const names = ctx.tools.definitions.map((entry) => entry.name)
  assert.ok(names.includes(ZCODE_CHANNELS_TOOL_NAME))
  assert.ok(names.includes(ZCODE_DISPATCH_TOOL_NAME))
  // 既有工具一个都不能少。
  for (const legacy of ['subagent_zcode', 'subagent_zcode_cli', 'zcode_launch', 'zcode_dispatch_checklist']) {
    assert.ok(names.includes(legacy), `${legacy} must still be registered`)
  }
  // 第 5 个工具：app-server 通道。
  assert.ok(names.includes('subagent_zcode_appserver'))
})

test('zcode_channels with no arguments reads the current policy', async () => {
  const file = tempPolicyFile('tool-read')
  const ctx = boot({ channelPolicyFile: file })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)

  const value = await tool.execute({}, { signal: new AbortController().signal })
  assert.deepEqual(value.order, ['app-server', 'cli', 'manual', 'cdp'])
  assert.deepEqual(value.enabled, { 'app-server': true, cdp: false, cli: true, manual: true })
  assert.equal(value.selected, 'app-server')
})

test('zcode_channels writes the policy and persists it', async () => {
  const file = tempPolicyFile('tool-write')
  const ctx = boot({ channelPolicyFile: file })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)

  const value = await tool.execute(
    { order: ['manual', 'cdp', 'cli', 'app-server'], enabled: { manual: true, cli: false } },
    { signal: new AbortController().signal },
  )
  assert.deepEqual(value.order, ['manual', 'cdp', 'cli', 'app-server'])
  assert.deepEqual(value.enabled, { 'app-server': true, cdp: false, cli: false, manual: true })
  assert.equal(value.selected, 'manual')

  // 落盘了，而且与路由看到的是同一份策略。
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    order: ['manual', 'cdp', 'cli', 'app-server'],
    enabled: { 'app-server': true, cdp: false, cli: false, manual: true },
  })
  const viaRoute = JSON.parse((await call(channelsRouteOf(ctx), { method: 'GET' })).body)
  assert.deepEqual(viaRoute.order, value.order)
  assert.deepEqual(viaRoute.enabled, value.enabled)
})

test('zcode_channels refuses an invalid policy instead of returning a broken one', async () => {
  const file = tempPolicyFile('tool-invalid')
  const ctx = boot({ channelPolicyFile: file })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)

  await assert.rejects(
    () => tool.execute({ order: ['cdp', 'cdp', 'manual'] }, { signal: new AbortController().signal }),
    /invalid channel policy/,
  )
  // 拒绝之后策略文件必须还是原样：根本没被创建。
  assert.equal(existsSync(file), false, 'a rejected write must not create the policy file')
})

test('zcode_channels exposes both order and enabled as optional', () => {
  const ctx = boot({ channelPolicyFile: tempPolicyFile('tool-params') })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)
  assert.deepEqual(Object.keys(tool.parameters).sort(), ['enabled', 'order'])
  for (const spec of Object.values(tool.parameters)) {
    assert.notEqual(spec.required, true)
    assert.equal(typeof spec.description, 'string')
  }
})

test('zcode_channels exposes the app-server channel in its order/enabled schema', () => {
  const ctx = boot({ channelPolicyFile: tempPolicyFile('tool-params-as') })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)
  assert.deepEqual(tool.parameters.order.items.enum, [...CHANNEL_IDS])
  assert.ok('app-server' in tool.parameters.enabled.properties)
  assert.ok('app-server' in tool.output.schema.properties.enabled.properties)
})

// ---- 工具：zcode_dispatch 的通道选择 ---------------------------------------

test('zcode_dispatch activates the app-server provider by default', async () => {
  const file = tempPolicyFile('dispatch-appserver')
  const ctx = boot({ channelPolicyFile: file })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_DISPATCH_TOOL_NAME)

  const value = await tool.execute(
    { description: '读 README', prompt: '读 README.md 第一行' },
    { agent: { id: 'agent-1' }, signal: new AbortController().signal },
  )
  assert.deepEqual(value, { kind: 'activation', channel: 'app-server', subagentId: 'zcode-test-child' })
  assert.equal(ctx.subagents.activations.length, 1)
  assert.equal(ctx.subagents.activations[0].provider, 'zcode-app-server')
})

test('zcode_dispatch activates the cdp provider when cdp is the selected channel', async () => {
  const file = tempPolicyFile('dispatch-cdp')
  const ctx = boot({ channelPolicyFile: file })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_DISPATCH_TOOL_NAME)
  const channels = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)
  await channels.execute(
    { order: ['cdp', 'app-server', 'cli', 'manual'], enabled: { 'app-server': false, cdp: true } },
    { signal: new AbortController().signal },
  )

  const value = await tool.execute(
    { description: '读 README', prompt: '读 README.md 第一行' },
    { agent: { id: 'agent-1' }, signal: new AbortController().signal },
  )
  assert.deepEqual(value, { kind: 'activation', channel: 'cdp', subagentId: 'zcode-test-child' })
  assert.equal(ctx.subagents.activations.length, 1)
  assert.equal(ctx.subagents.activations[0].provider, 'zcode')
})

test('zcode_dispatch activates the cli provider when cli outranks cdp', async () => {
  const file = tempPolicyFile('dispatch-cli')
  const ctx = boot({ channelPolicyFile: file })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_DISPATCH_TOOL_NAME)
  // 改策略：cli 排到最前、其余禁用。
  const channels = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)
  await channels.execute(
    { order: ['cli', 'cdp', 'manual', 'app-server'], enabled: { 'app-server': false, cdp: false, cli: true } },
    { signal: new AbortController().signal },
  )

  const value = await tool.execute(
    { description: 'd', prompt: 'p' },
    { agent: { id: 'agent-2' }, signal: new AbortController().signal },
  )
  assert.deepEqual(value, { kind: 'activation', channel: 'cli', subagentId: 'zcode-test-child' })
  assert.equal(ctx.subagents.activations.at(-1).provider, 'zcode-cli')
})

test('zcode_dispatch returns the manual checklist when manual is selected', async () => {
  const file = tempPolicyFile('dispatch-manual')
  const ctx = boot({ channelPolicyFile: file })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_DISPATCH_TOOL_NAME)
  const channels = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)
  await channels.execute(
    { order: ['manual', 'cdp', 'cli', 'app-server'], enabled: { 'app-server': false, cdp: false, cli: false, manual: true } },
    { signal: new AbortController().signal },
  )

  const value = await tool.execute(
    { description: 'd', prompt: 'p' },
    { agent: { id: 'agent-3' }, signal: new AbortController().signal },
  )
  assert.equal(value.kind, 'checklist')
  assert.equal(value.channel, 'manual')
  assert.match(value.guide, /ZCode 派活人工清单/)
  assert.equal(ctx.subagents.activations.length, 0, 'manual must not start a subagent')
})

test('zcode_dispatch returns no-channel when every channel is disabled', async () => {
  const file = tempPolicyFile('dispatch-none')
  const ctx = boot({ channelPolicyFile: file })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_DISPATCH_TOOL_NAME)
  const channels = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)
  await channels.execute(
    { enabled: { 'app-server': false, cdp: false, cli: false, manual: false } },
    { signal: new AbortController().signal },
  )

  const value = await tool.execute(
    { description: 'd', prompt: 'p' },
    { agent: { id: 'agent-4' }, signal: new AbortController().signal },
  )
  // 关键：**不替用户挑一条通道**。
  assert.deepEqual(value, { kind: 'no-channel', channel: null, error: 'no channel is enabled' })
  assert.equal(ctx.subagents.activations.length, 0)
})

test('zcode_dispatch refuses to run without a calling agent', async () => {
  const ctx = boot({ channelPolicyFile: tempPolicyFile('dispatch-noagent') })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_DISPATCH_TOOL_NAME)
  await assert.rejects(
    () => tool.execute({ description: 'd', prompt: 'p' }, { signal: new AbortController().signal }),
    /requires a calling agent/,
  )
})

test('zcode_dispatch honours an aborted exec signal', async () => {
  const ctx = boot({ channelPolicyFile: tempPolicyFile('dispatch-abort') })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_DISPATCH_TOOL_NAME)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => tool.execute({ description: 'd', prompt: 'p' }, { agent: { id: 'a' }, signal: controller.signal }),
  )
  assert.equal(ctx.subagents.activations.length, 0)
})

test('zcode_dispatch reports the cli/channel-policy conflict instead of a cryptic error', async () => {
  const file = tempPolicyFile('dispatch-cli-disabled')
  // cliEnabled:false ⇒ 没有 zcode-cli provider，但策略仍可以选中 cli。
  const ctx = boot({ channelPolicyFile: file, cliEnabled: false })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_DISPATCH_TOOL_NAME)
  const channels = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)
  await channels.execute(
    { order: ['cli', 'cdp', 'manual', 'app-server'], enabled: { 'app-server': false, cdp: false, cli: true } },
    { signal: new AbortController().signal },
  )

  await assert.rejects(
    () => tool.execute(
      { description: 'd', prompt: 'p' },
      { agent: { id: 'a' }, signal: new AbortController().signal },
    ),
    /cliEnabled: false/,
  )
})

test('zcode_dispatch reports the app-server/channel-policy conflict instead of a cryptic error', async () => {
  const file = tempPolicyFile('dispatch-as-disabled')
  const ctx = boot({ channelPolicyFile: file, appServerEnabled: false })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_DISPATCH_TOOL_NAME)
  const channels = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)
  await channels.execute(
    { order: ['app-server', 'cdp', 'cli', 'manual'], enabled: { 'app-server': true } },
    { signal: new AbortController().signal },
  )

  await assert.rejects(
    () => tool.execute(
      { description: 'd', prompt: 'p' },
      { agent: { id: 'a' }, signal: new AbortController().signal },
    ),
    /appServerEnabled: false/,
  )
})

test('zcode_dispatch hands startActivation the host spec (external backend rules)', async () => {
  const ctx = boot({ channelPolicyFile: tempPolicyFile('dispatch-spec') })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_DISPATCH_TOOL_NAME)
  const parent = { id: 'agent-1' }
  await tool.execute(
    { description: '读 README', prompt: '读 README.md 第一行' },
    { agent: parent, signal: new AbortController().signal },
  )
  const spec = ctx.subagents.activations[0]
  assert.equal(spec.label, '读 README')
  assert.equal(spec.delivery, 'parent')
  // Top-level shape (host contract since 0.2.1-rc.2) plus the legacy nested
  // request for ≤0.2.1-rc.1 hosts.
  assert.deepEqual(spec.prompt, [{ type: 'text', text: '读 README.md 第一行' }])
  assert.equal(spec.parent, parent)
  assert.deepEqual(spec.request.prompt, [{ type: 'text', text: '读 README.md 第一行' }])
  assert.equal(spec.request.parent, parent)
  for (const key of ['agentOptions', 'agentPreset', 'outputSchema', 'maxDepth']) {
    assert.equal(spec[key], undefined, `${key} must not be forwarded to an external backend`)
    assert.equal(spec.request[key], undefined, `${key} must not be forwarded to an external backend`)
  }
})

test('the two new tools are described as the policy-aware default and the policy reader', () => {
  const ctx = boot({ channelPolicyFile: tempPolicyFile('tool-desc') })
  const dispatch = ctx.tools.definitions.find((entry) => entry.name === ZCODE_DISPATCH_TOOL_NAME)
  const channels = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)
  assert.match(dispatch.description, /DEFAULT way/)
  assert.match(dispatch.description, /no-channel/)
  assert.match(channels.description, /priority order/)
  assert.equal(dispatch.isConcurrencySafe(), true)
  assert.equal(channels.isConcurrencySafe(), true)
})

// ---- 模块表面 --------------------------------------------------------------

test('the plugin exports the channels route next to the existing ones', () => {
  assert.equal(mod.CHANNELS_ROUTE, '/plugins/dsh-zcode-native/channels')
  assert.equal(mod.STATUS_ROUTE, '/plugins/dsh-zcode-native/status')
  assert.equal(mod.ASK_ROUTE, '/plugins/dsh-zcode-native/ask')
})

test('the channel ids are exactly app-server, cdp, cli and manual', () => {
  assert.deepEqual([...CHANNEL_IDS], ['app-server', 'cdp', 'cli', 'manual'])
})

test('the legacy channel ids are still cdp, cli and manual', () => {
  assert.deepEqual([...LEGACY_CHANNEL_IDS], ['cdp', 'cli', 'manual'])
})

test('the harness copy of lib/channels.js is the same module under test', () => {
  // 夹具拷的是真源码，所以两边的导出必须一致（是两个模块实例，比内容不比引用）。
  assert.deepEqual([...policyModule.CHANNEL_IDS], [...CHANNEL_IDS])
  assert.equal(policyModule.ZCODE_DISPATCH_TOOL_NAME, ZCODE_DISPATCH_TOOL_NAME)
  assert.equal(policyModule.ZCODE_CHANNELS_TOOL_NAME, ZCODE_CHANNELS_TOOL_NAME)
})

test('a fake ctx can be built for ad-hoc wiring checks', () => {
  const ctx = fakeCtx()
  assert.deepEqual(ctx.routes, [])
  assert.equal(typeof ctx.inject, 'function')
})

test('two concurrent POSTs do not lose an update', async () => {
  // The merge is a read-modify-write, so it COULD lose an update if the two
  // requests interleaved. It does not: commitPolicy is fully synchronous, so
  // the event loop runs one whole commit before the other starts.
  const file = tempPolicyFile('concurrent')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  const [first, second] = await Promise.all([
    call(route, { method: 'POST', json: { enabled: { cdp: true } } }),
    call(route, { method: 'POST', json: { order: ['manual', 'cdp', 'cli', 'app-server'] } }),
  ])
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)

  // BOTH changes must be on disk: cdp enabled AND the new order.
  const onDisk = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(onDisk.enabled.cdp, true, 'the enable must not be lost')
  assert.deepEqual(onDisk.order, ['manual', 'cdp', 'cli', 'app-server'], 'the reorder must not be lost')
})

test('a write failure answers 500 and leaves the served policy unchanged', async () => {
  // The policy file path is made unwritable: its parent is a FILE, so the
  // mkdir inside savePolicy cannot succeed.
  const blocker = join(mkdtempSync(join(tmpdir(), 'zn-blocked-')), 'blocker')
  writeFileSync(blocker, 'not a directory', 'utf8')
  const file = join(blocker, 'channel-policy.json')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  const res = await call(route, { method: 'POST', json: { enabled: { cdp: true } } })
  assert.equal(res.status, 500, 'a failed write must not answer success')
  assert.match(JSON.parse(res.body).error, /cannot persist channel policy/)

  // The in-memory policy must still be the old one (a failed write must not
  // half-apply), and the served view must agree.
  const after = JSON.parse((await call(route, { method: 'GET' })).body)
  assert.deepEqual(after.enabled, { 'app-server': true, cdp: false, cli: true, manual: true })
  assert.equal(after.selected, 'app-server')
})

test('the persisted file holds only order and enabled — never the derived selection', async () => {
  // The selection is derived from order+enabled. Persisting it would let the
  // file disagree with itself after the next edit.
  const file = tempPolicyFile('derived')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)
  await call(route, { method: 'POST', json: { order: ['manual', 'cdp', 'cli', 'app-server'], enabled: { cdp: true } } })

  const onDisk = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(onDisk).sort(), ['enabled', 'order'])
  assert.equal(onDisk.selected, undefined)
})

test('the policy path comes from the plugin config, never from the request', async () => {
  // A caller must not be able to redirect the policy file.
  const file = tempPolicyFile('injection')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  const res = await call(route, {
    method: 'POST',
    json: { enabled: { cdp: true }, file: '/tmp/evil.json', path: '/tmp/evil.json' },
  })
  // Unknown fields are refused outright.
  assert.equal(res.status, 400)
  assert.match(JSON.parse(res.body).error, /unknown field/)
})
