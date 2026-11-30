/**
 * 通道策略测试 —— 纯逻辑 + /channels 路由。
 *
 * 策略模型（lib/channels.js）：
 *   { order: ['cdp','cli','manual'], enabled: { cdp, cli, manual } }
 * order 是三通道 id 的**全排列**，索引 0 = 最高优先级；selected = order 里
 * 第一条 enabled[id]===true 的；一条都没启用 → null。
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
  DEFAULT_ORDER,
  POLICY_RELATIVE_PATH,
  ZCODE_CHANNELS_TOOL_NAME,
  ZCODE_DISPATCH_TOOL_NAME,
  applyPolicyPatch,
  defaultPolicy,
  loadPolicy,
  mergePolicy,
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

// ---- 纯函数：order 校验 ----------------------------------------------------

test('order must be a permutation of the three channel ids', () => {
  const ok = validateOrder(['cli', 'manual', 'cdp'])
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.order, ['cli', 'manual', 'cdp'])
})

test('order rejects anything that is not a full permutation', () => {
  const cases = [
    [['cdp', 'cli'], 'too short'],
    [['cdp', 'cli', 'manual', 'cdp'], 'too long'],
    [['cdp', 'cdp', 'manual'], 'duplicate'],
    [['cdp', 'cli', 'nope'], 'unknown id'],
    [['cdp', 'cli', 'manual', 'manual'], 'duplicate'],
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

// ---- 纯函数：resolve -------------------------------------------------------

test('resolve picks the first enabled channel in the priority order', () => {
  assert.equal(resolveChannel({ order: ['cdp', 'cli', 'manual'], enabled: { cdp: true, cli: true, manual: true } }), 'cdp')
  assert.equal(resolveChannel({ order: ['cdp', 'cli', 'manual'], enabled: { cdp: false, cli: true, manual: true } }), 'cli')
  assert.equal(resolveChannel({ order: ['cdp', 'cli', 'manual'], enabled: { cdp: false, cli: false, manual: true } }), 'manual')
})

test('resolve follows the order, not the enabled map key order', () => {
  // 优先级完全由 order 决定：manual 排第一时它就是选中的那条。
  const policy = { order: ['manual', 'cli', 'cdp'], enabled: { cdp: true, cli: true, manual: true } }
  assert.equal(resolveChannel(policy), 'manual')
})

test('resolve returns null when no channel is enabled', () => {
  assert.equal(resolveChannel({ order: ['cdp', 'cli', 'manual'], enabled: { cdp: false, cli: false, manual: false } }), null)
})

test('resolve tolerates a missing/incomplete policy', () => {
  assert.equal(resolveChannel(undefined), null)
  assert.equal(resolveChannel({}), null)
  assert.equal(resolveChannel({ order: [], enabled: {} }), null)
})

// ---- 纯函数：merge ---------------------------------------------------------

test('merge replaces only the side that was given', () => {
  const current = { order: ['cdp', 'cli', 'manual'], enabled: { cdp: true, cli: true, manual: true } }
  const onlyOrder = mergePolicy(current, { order: ['cli', 'cdp', 'manual'] })
  assert.equal(onlyOrder.ok, true)
  assert.deepEqual(onlyOrder.policy.order, ['cli', 'cdp', 'manual'])
  assert.deepEqual(onlyOrder.policy.enabled, current.enabled, 'enabled keeps its value')

  const onlyEnabled = mergePolicy(current, { enabled: { cli: false } })
  assert.equal(onlyEnabled.ok, true)
  assert.deepEqual(onlyEnabled.policy.order, current.order, 'order keeps its value')
  assert.deepEqual(onlyEnabled.policy.enabled, { cdp: true, cli: false, manual: true })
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
  const ok = readPatch({ order: ['cdp', 'cli', 'manual'], enabled: { cdp: true } })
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
  assert.deepEqual(applied.policy.enabled, { cdp: true, cli: false, manual: true })
  assert.equal(applyPolicyPatch(current, { order: ['cdp', 'cli'] }).ok, false)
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
  const policy = { order: ['cli', 'cdp', 'manual'], enabled: { cdp: true, cli: false, manual: true } }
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

test('the default policy is neutral: cdp first, everything enabled', () => {
  assert.deepEqual(DEFAULT_ORDER, ['cdp', 'cli', 'manual'])
  assert.deepEqual(defaultPolicy(), {
    order: ['cdp', 'cli', 'manual'],
    enabled: { cdp: true, cli: true, manual: true },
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
  assert.deepEqual(body.order, ['cdp', 'cli', 'manual'])
  assert.deepEqual(body.enabled, { cdp: true, cli: true, manual: true })
  assert.equal(body.selected, 'cdp')
  assert.equal(typeof body.at, 'string')
})

test('GET /channels reflects a policy file written before startup', async () => {
  const file = tempPolicyFile('preexisting')
  savePolicy({ order: ['manual', 'cli', 'cdp'], enabled: { cdp: false, cli: true, manual: true } }, file)
  const ctx = boot({ channelPolicyFile: file })
  const res = await call(channelsRouteOf(ctx), { method: 'GET' })
  const body = JSON.parse(res.body)
  assert.deepEqual(body.order, ['manual', 'cli', 'cdp'])
  // order[0] 是 manual 且 manual 被启用 ⇒ 选中的就是 manual（不是 cli）。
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
  assert.deepEqual(body.enabled, { cdp: true, cli: false, manual: true })
  assert.equal(body.selected, 'cdp')

  // 落盘了：下一次读回还是同一份。
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    order: ['cdp', 'cli', 'manual'],
    enabled: { cdp: true, cli: false, manual: true },
  })
  const reread = JSON.parse((await call(route, { method: 'GET' })).body)
  assert.deepEqual(reread.enabled, body.enabled)
})

test('POST /channels merges the side that was not given', async () => {
  const file = tempPolicyFile('merge')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  await call(route, { method: 'POST', json: { order: ['cli', 'cdp', 'manual'] } })
  const res = await call(route, { method: 'POST', json: { enabled: { manual: false } } })
  const body = JSON.parse(res.body)
  assert.deepEqual(body.order, ['cli', 'cdp', 'manual'], 'order keeps the earlier change')
  assert.deepEqual(body.enabled, { cdp: true, cli: true, manual: false })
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

test('zcode_channels is registered next to the four existing tools', () => {
  const ctx = boot({ channelPolicyFile: tempPolicyFile('tool-reg') })
  const names = ctx.tools.definitions.map((entry) => entry.name)
  assert.ok(names.includes(ZCODE_CHANNELS_TOOL_NAME))
  assert.ok(names.includes(ZCODE_DISPATCH_TOOL_NAME))
  // 既有 4 个工具一个都不能少。
  for (const legacy of ['subagent_zcode', 'subagent_zcode_cli', 'zcode_launch', 'zcode_dispatch_checklist']) {
    assert.ok(names.includes(legacy), `${legacy} must still be registered`)
  }
})

test('zcode_channels with no arguments reads the current policy', async () => {
  const file = tempPolicyFile('tool-read')
  const ctx = boot({ channelPolicyFile: file })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)

  const value = await tool.execute({}, { signal: new AbortController().signal })
  assert.deepEqual(value.order, ['cdp', 'cli', 'manual'])
  assert.deepEqual(value.enabled, { cdp: true, cli: true, manual: true })
  assert.equal(value.selected, 'cdp')
})

test('zcode_channels writes the policy and persists it', async () => {
  const file = tempPolicyFile('tool-write')
  const ctx = boot({ channelPolicyFile: file })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)

  const value = await tool.execute(
    { order: ['manual', 'cdp', 'cli'], enabled: { manual: true, cli: false } },
    { signal: new AbortController().signal },
  )
  assert.deepEqual(value.order, ['manual', 'cdp', 'cli'])
  assert.deepEqual(value.enabled, { cdp: true, cli: false, manual: true })
  assert.equal(value.selected, 'manual')

  // 落盘了，而且与路由看到的是同一份策略。
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    order: ['manual', 'cdp', 'cli'],
    enabled: { cdp: true, cli: false, manual: true },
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

// ---- 工具：zcode_dispatch 的通道选择 ---------------------------------------

test('zcode_dispatch activates the cdp provider when cdp is the selected channel', async () => {
  const file = tempPolicyFile('dispatch-cdp')
  const ctx = boot({ channelPolicyFile: file })
  const tool = ctx.tools.definitions.find((entry) => entry.name === ZCODE_DISPATCH_TOOL_NAME)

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
  await tool.execute(
    { description: 'd', prompt: 'p' },
    { agent: { id: 'agent-1' }, signal: new AbortController().signal },
  )
  // 改策略：cli 排到最前、cdp 禁用。
  const channels = ctx.tools.definitions.find((entry) => entry.name === ZCODE_CHANNELS_TOOL_NAME)
  await channels.execute(
    { order: ['cli', 'cdp', 'manual'], enabled: { cdp: false, cli: true } },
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
    { order: ['manual', 'cdp', 'cli'], enabled: { cdp: false, cli: false, manual: true } },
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
    { enabled: { cdp: false, cli: false, manual: false } },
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
    { order: ['cli', 'cdp', 'manual'], enabled: { cdp: false, cli: true } },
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
  assert.deepEqual(spec.request.prompt, [{ type: 'text', text: '读 README.md 第一行' }])
  assert.equal(spec.request.parent, parent)
  for (const key of ['agentOptions', 'agentPreset', 'outputSchema', 'maxDepth']) {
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

test('the channel ids are exactly cdp, cli and manual', () => {
  assert.deepEqual([...CHANNEL_IDS], ['cdp', 'cli', 'manual'])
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
    call(route, { method: 'POST', json: { enabled: { cdp: false } } }),
    call(route, { method: 'POST', json: { order: ['manual', 'cdp', 'cli'] } }),
  ])
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)

  // BOTH changes must be on disk: cdp disabled AND the new order.
  const onDisk = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(onDisk.enabled.cdp, false, 'the disable must not be lost')
  assert.deepEqual(onDisk.order, ['manual', 'cdp', 'cli'], 'the reorder must not be lost')
})

test('a write failure answers 500 and leaves the served policy unchanged', async () => {
  // The policy file path is made unwritable: its parent is a FILE, so the
  // mkdir inside savePolicy cannot succeed.
  const blocker = join(mkdtempSync(join(tmpdir(), 'zn-blocked-')), 'blocker')
  writeFileSync(blocker, 'not a directory', 'utf8')
  const file = join(blocker, 'channel-policy.json')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)

  const res = await call(route, { method: 'POST', json: { enabled: { cdp: false } } })
  assert.equal(res.status, 500, 'a failed write must not answer success')
  assert.match(JSON.parse(res.body).error, /cannot persist channel policy/)

  // The in-memory policy must still be the old one (a failed write must not
  // half-apply), and the served view must agree.
  const after = JSON.parse((await call(route, { method: 'GET' })).body)
  assert.deepEqual(after.enabled, { cdp: true, cli: true, manual: true })
  assert.equal(after.selected, 'cdp')
})

test('the persisted file holds only order and enabled — never the derived selection', async () => {
  // The selection is derived from order+enabled. Persisting it would let the
  // file disagree with itself after the next edit.
  const file = tempPolicyFile('derived')
  const ctx = boot({ channelPolicyFile: file })
  const route = channelsRouteOf(ctx)
  await call(route, { method: 'POST', json: { order: ['manual', 'cdp', 'cli'], enabled: { cdp: false } } })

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
    json: { enabled: { cdp: false }, file: '/tmp/evil.json', path: '/tmp/evil.json' },
  })
  // Unknown fields are refused outright.
  assert.equal(res.status, 400)
  assert.match(JSON.parse(res.body).error, /unknown field/)
})
