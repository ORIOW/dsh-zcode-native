/**
 * 模型钉选（session/setModel）的测试。
 *
 * 钉选是「用户显式指定用哪个模型」——所以它的失败必须**响亮**：
 * 钉不上就报 `app-model-pin-failed`，绝不静默换回默认模型（那正是用户
 * 想避免的：默认的 GLM-5.4 是按量付费的高消耗模型）。
 *
 * 活体实测（2026-12-06，ZCode 4.0.0.10870）：
 *   - 钉 `available` **内**的模型 → 成功，`settings.model.current` 跟着变；
 *   - 钉 `account:zai-start-plan/*`（available **外**）→ 失败，
 *     原文 `-32603 Provider Registry 中不存在 Model: [object Object]`。
 *   详见 docs/zcode-native/APP-SERVER-CHANNEL.md §7B。
 *
 * @module test/app-server-model.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

import {
  AppServer,
  AppServerBackend,
  findCurrentModel,
  parseModelPin,
  runAppServerPrompt,
  saveSessionMap,
} from '../lib/app-server.js'

// ---- 假子进程 --------------------------------------------------------------

class FakeChild extends EventEmitter {
  constructor() {
    super()
    this.frames = []
    this.onFrame = null
    const write = (line) => {
      const frame = JSON.parse(line)
      this.frames.push(frame)
      this.onFrame?.(frame)
      return true
    }
    this.stdin = { destroyed: false, write, end: () => {}, on: () => {} }
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
  }

  kill() {
    this.killed = true
    return true
  }
}

function respond(child, id, result) {
  child.stdout.emit('data', Buffer.from(`${JSON.stringify({ id, result })}\n`))
}

function writeError(child, id, code, message) {
  child.stdout.emit('data', Buffer.from(
    `${JSON.stringify({ id, error: { code, message } })}\n`,
  ))
}

/**
 * A scripted backend.
 *
 * `onRequest` sees every frame; `reply`/`replyError` answer it. The dispatch
 * lives on the **child**, so a backend that respawns is scripted too.
 */
function scriptedBackend(script = {}) {
  const mapFile = join(mkdtempSync(join(tmpdir(), 'zn-model-')), 'map.json')
  const children = []
  let child = new FakeChild()
  const dispatch = (target, frame) => {
    const reply = (result) => respond(target, frame.id, result)
    const replyError = (code, message) => writeError(target, frame.id, code, message)
    const notify = (method, params) => {
      target.stdout.emit('data', Buffer.from(`${JSON.stringify({ method, params })}\n`))
    }
    if (script.onRequest) {
      script.onRequest({ method: frame.method, params: frame.params ?? {}, frame, reply, replyError, notify, child: target })
    }
  }
  const spawn = () => {
    child = new FakeChild()
    child.onFrame = (frame) => dispatch(child, frame)
    children.push(child)
    return child
  }
  const server = new AppServer({ entryPath: '/fake/zcode.cjs', nodeBin: '/fake/node', env: {}, spawn })
  const backend = new AppServerBackend({
    entryPath: '/fake/zcode.cjs',
    nodeBin: '/fake/node',
    sessionMapFile: mapFile,
    spawn,
    exists: () => true,
    handshakeTimeoutMs: 1000,
    ...(script.backendOptions ?? {}),
  })
  backend.server = server
  backend.availability = { ok: true, at: Date.now() }
  server.start()
  backend.sessions = new Map()
  if (script.mapped) saveSessionMap(script.mapped, mapFile)
  return { backend, child, children, server, mapFile }
}

/** The frames of one method, in order. */
function framesOf(child, method) {
  return child.frames.filter((frame) => frame.method === method)
}

// ---- parseModelPin ---------------------------------------------------------

test('parseModelPin splits on the FIRST slash', () => {
  // providerId 里可以带冒号（account:zai-start-plan），所以分隔符是首个 /。
  assert.deepEqual(parseModelPin('account:zai-start-plan/GLM-5.4'), {
    providerId: 'account:zai-start-plan',
    modelId: 'GLM-5.4',
  })
  assert.deepEqual(parseModelPin('zai-standard-api/GLM-4.7-Flash'), {
    providerId: 'zai-standard-api',
    modelId: 'GLM-4.7-Flash',
  })
  // 多个斜杠：后面的算 modelId 的一部分。
  assert.deepEqual(parseModelPin('a/b/c'), { providerId: 'a', modelId: 'b/c' })
  // 空白被裁掉。
  assert.deepEqual(parseModelPin('  a / b  '), { providerId: 'a', modelId: 'b' })
})

test('parseModelPin rejects a malformed pin with a coded error', () => {
  for (const bad of ['', '   ', 'no-slash', '/model', 'provider/', 'a//']) {
    assert.throws(
      () => parseModelPin(bad),
      (error) => {
        assert.equal(error.code, 'app-model-pin-invalid')
        assert.match(error.message, /providerId\/modelId|empty/)
        return true
      },
      `${JSON.stringify(bad)} must be rejected`,
    )
  }
  assert.throws(() => parseModelPin(null), (error) => error.code === 'app-model-pin-invalid')
  assert.throws(() => parseModelPin(42), (error) => error.code === 'app-model-pin-invalid')
})

test('a malformed configured pin is not swallowed — it surfaces on the dispatch', async () => {
  const { backend } = scriptedBackend({
    backendOptions: { modelPin: 'no-slash-here' },
    onRequest: () => {},
  })
  await assert.rejects(
    () => runAppServerPrompt({ backend, workspacePath: '/w', prompt: 'p', askTimeoutMs: 1000 }),
    (error) => {
      assert.equal(error.code, 'app-model-pin-invalid')
      return true
    },
  )
})

// ---- setModel 的参数形状 ----------------------------------------------------

test('the setModel request carries the model, the level, and persistAsWorkspaceLastUsed:false', async () => {
  const { backend, child } = scriptedBackend({
    backendOptions: { modelPin: 'zai-standard-api/GLM-4.7-Flash', modelReasoningLevel: 'disabled' },
    onRequest: ({ method, reply, notify }) => {
      if (method === 'session/list') reply({ sessions: [] })
      if (method === 'session/create') reply({ session: { sessionId: 'sess-1' } })
      if (method === 'session/subscribe') reply({ eventSeq: 0 })
      if (method === 'session/setModel') reply({ ok: true })
      if (method === 'session/read') {
        reply({
          session: { sessionId: 'sess-1' },
          settings: { model: { current: { providerId: 'zai-standard-api', modelId: 'GLM-4.7-Flash' } } },
        })
      }
      if (method === 'session/send') {
        reply({ accepted: true })
        setImmediate(() => notify('session/event', {
          sessionId: 'sess-1',
          type: 'turn.completed',
          payload: { response: 'ok' },
        }))
      }
      return undefined
    },
  })

  await runAppServerPrompt({ backend, workspacePath: '/w', prompt: 'p', askTimeoutMs: 2000 })
  const [setModel] = framesOf(child, 'session/setModel')
  assert.ok(setModel, 'the pin must actually be sent')
  assert.deepEqual(setModel.params.model, {
    providerId: 'zai-standard-api',
    modelId: 'GLM-4.7-Flash',
    options: { reasoningLevel: 'disabled' },
  })
  // 恒定 false：不改动 GUI 侧的「工作区上次用的模型」。
  assert.equal(setModel.params.persistAsWorkspaceLastUsed, false)
})

test('no reasoningLevel means no options key at all', async () => {
  const { backend, child } = scriptedBackend({
    backendOptions: { modelPin: 'some-provider/some-model' },
    onRequest: ({ method, reply, notify }) => {
      if (method === 'session/list') reply({ sessions: [] })
      if (method === 'session/create') reply({ session: { sessionId: 'sess-1' } })
      if (method === 'session/subscribe') reply({ eventSeq: 0 })
      if (method === 'session/setModel') reply({ ok: true })
      if (method === 'session/read') reply({ session: { sessionId: 'sess-1' }, settings: { model: {} } })
      if (method === 'session/send') {
        reply({ accepted: true })
        setImmediate(() => notify('session/event', {
          sessionId: 'sess-1',
          type: 'turn.completed',
          payload: { response: 'ok' },
        }))
      }
      return undefined
    },
  })

  await runAppServerPrompt({ backend, workspacePath: '/w', prompt: 'p', askTimeoutMs: 2000 })
  const [setModel] = framesOf(child, 'session/setModel')
  assert.deepEqual(setModel.params.model, { providerId: 'some-provider', modelId: 'some-model' })
  assert.equal('options' in setModel.params.model, false, 'a non-level model must not carry options')
})

// ---- create / resume 双路径 ------------------------------------------------

test('both the create and the resume path pin the model', async () => {
  const { backend, child } = scriptedBackend({
    backendOptions: { modelPin: 'zai-standard-api/GLM-4.7-Flash', modelReasoningLevel: 'disabled' },
    mapped: { '/w': { sessionId: 'sess-old', createdAt: 1, updatedAt: 1 } },
    onRequest: ({ method, reply, notify }) => {
      if (method === 'session/list') reply({ sessions: [{ sessionId: 'sess-old' }] })
      if (method === 'session/resume') reply({ session: { sessionId: 'sess-old' } })
      if (method === 'session/subscribe') reply({ eventSeq: 0 })
      if (method === 'session/setModel') reply({ ok: true })
      if (method === 'session/read') reply({ session: { sessionId: 'sess-old' }, settings: { model: {} } })
      if (method === 'session/send') {
        reply({ accepted: true })
        setImmediate(() => notify('session/event', {
          sessionId: 'sess-old',
          type: 'turn.completed',
          payload: { response: 'ok' },
        }))
      }
      return undefined
    },
  })

  await runAppServerPrompt({ backend, workspacePath: '/w', prompt: 'p', askTimeoutMs: 2000 })
  const pins = framesOf(child, 'session/setModel')
  assert.equal(pins.length, 1, 'the resumed session must be pinned too')
  assert.equal(pins[0].params.sessionId, 'sess-old')
  // 钉选发生在 subscribe 之前。
  const order = child.frames.map((frame) => frame.method)
  assert.ok(order.indexOf('session/setModel') < order.indexOf('session/subscribe'))
})

// ---- 失败路径 --------------------------------------------------------------

test('a failed pin reports app-model-pin-failed and does NOT send the prompt', async () => {
  // 用户显式钉了模型，钉不上却静默换回默认（按量付费的 GLM-5.4）——那正好
  // 违背钉选的目的。所以必须**报错**，而且**不发起 send**。
  const { backend, child } = scriptedBackend({
    backendOptions: { modelPin: 'account:zai-start-plan/GLM-5.4', modelReasoningLevel: 'max' },
    onRequest: ({ method, reply, replyError }) => {
      if (method === 'session/list') reply({ sessions: [] })
      if (method === 'session/create') reply({ session: { sessionId: 'sess-1' } })
      if (method === 'session/setModel') {
        // 活体实测的原文（2026-12-06）。
        replyError(-32603, 'Provider Registry 中不存在 Model: [object Object]')
      }
      return undefined
    },
  })

  await assert.rejects(
    () => runAppServerPrompt({ backend, workspacePath: '/w', prompt: 'p', askTimeoutMs: 2000 }),
    (error) => {
      assert.equal(error.code, 'app-model-pin-failed')
      assert.match(error.message, /account:zai-start-plan\/GLM-5\.4/)
      assert.match(error.message, /Provider Registry 中不存在 Model/)
      return true
    },
  )
  assert.equal(framesOf(child, 'session/send').length, 0, 'a failed pin must not send the prompt')
  assert.equal(framesOf(child, 'session/subscribe').length, 0, 'a failed pin must not subscribe')
})

test('a failed pin does not fall back to the default model silently', async () => {
  const { backend, child } = scriptedBackend({
    backendOptions: { modelPin: 'account:zai-start-plan/GLM-5.4' },
    onRequest: ({ method, reply, replyError }) => {
      if (method === 'session/list') reply({ sessions: [] })
      if (method === 'session/create') reply({ session: { sessionId: 'sess-1' } })
      if (method === 'session/setModel') replyError(-32603, 'Provider Registry 中不存在 Model: [object Object]')
      return undefined
    },
  })
  await assert.rejects(
    () => runAppServerPrompt({ backend, workspacePath: '/w', prompt: 'p', askTimeoutMs: 1000 }),
    (error) => error.code === 'app-model-pin-failed',
  )
  // 一次 setModel 就够了：失败后不再重试（额度保护 + 不刷后端）。
  assert.equal(framesOf(child, 'session/setModel').length, 1)
})

// ---- override 优先级 --------------------------------------------------------

test('the per-request override wins over the configured pin', async () => {
  const { backend, child } = scriptedBackend({
    backendOptions: { modelPin: 'configured-provider/configured-model' },
    onRequest: ({ method, reply, notify }) => {
      if (method === 'session/list') reply({ sessions: [] })
      if (method === 'session/create') reply({ session: { sessionId: 'sess-1' } })
      if (method === 'session/subscribe') reply({ eventSeq: 0 })
      if (method === 'session/setModel') reply({ ok: true })
      if (method === 'session/read') reply({ session: { sessionId: 'sess-1' }, settings: { model: {} } })
      if (method === 'session/send') {
        reply({ accepted: true })
        setImmediate(() => notify('session/event', {
          sessionId: 'sess-1',
          type: 'turn.completed',
          payload: { response: 'ok' },
        }))
      }
      return undefined
    },
  })

  await runAppServerPrompt({
    backend,
    workspacePath: '/w',
    prompt: 'p',
    askTimeoutMs: 2000,
    modelOverride: { providerId: 'override-provider', modelId: 'override-model' },
  })
  const [setModel] = framesOf(child, 'session/setModel')
  assert.equal(setModel.params.model.providerId, 'override-provider')
  assert.equal(setModel.params.model.modelId, 'override-model')
})

test('with neither an override nor a configured pin, no setModel is sent at all', async () => {
  const { backend, child } = scriptedBackend({
    onRequest: ({ method, reply, notify }) => {
      if (method === 'session/list') reply({ sessions: [] })
      if (method === 'session/create') reply({ session: { sessionId: 'sess-1' } })
      if (method === 'session/subscribe') reply({ eventSeq: 0 })
      if (method === 'session/read') reply({ session: { sessionId: 'sess-1' }, settings: { model: {} } })
      if (method === 'session/send') {
        reply({ accepted: true })
        setImmediate(() => notify('session/event', {
          sessionId: 'sess-1',
          type: 'turn.completed',
          payload: { response: 'ok' },
        }))
      }
      return undefined
    },
  })

  const outcome = await runAppServerPrompt({ backend, workspacePath: '/w', prompt: 'p', askTimeoutMs: 2000 })
  assert.equal(outcome.status, 'ok')
  assert.equal(framesOf(child, 'session/setModel').length, 0, 'no pin means no setModel')
})

test('the override wins over the configured pin even when the configured one is broken', async () => {
  // 配置写错了但请求带了 override → override 优先，不该被配置的错误连累。
  const { backend, child } = scriptedBackend({
    backendOptions: { modelPin: 'no-slash' },
    onRequest: ({ method, reply, notify }) => {
      if (method === 'session/list') reply({ sessions: [] })
      if (method === 'session/create') reply({ session: { sessionId: 'sess-1' } })
      if (method === 'session/subscribe') reply({ eventSeq: 0 })
      if (method === 'session/setModel') reply({ ok: true })
      if (method === 'session/read') reply({ session: { sessionId: 'sess-1' }, settings: { model: {} } })
      if (method === 'session/send') {
        reply({ accepted: true })
        setImmediate(() => notify('session/event', {
          sessionId: 'sess-1',
          type: 'turn.completed',
          payload: { response: 'ok' },
        }))
      }
      return undefined
    },
  })

  const outcome = await runAppServerPrompt({
    backend,
    workspacePath: '/w',
    prompt: 'p',
    askTimeoutMs: 2000,
    modelOverride: { providerId: 'p', modelId: 'm' },
  })
  assert.equal(outcome.status, 'ok')
  assert.equal(framesOf(child, 'session/setModel').length, 1)
})

// ---- 可观测性 --------------------------------------------------------------

test('the current model is read back and cached for /status', async () => {
  const { backend } = scriptedBackend({
    backendOptions: { modelPin: 'zai-standard-api/GLM-4.7-Flash', modelReasoningLevel: 'disabled' },
    onRequest: ({ method, reply, notify }) => {
      if (method === 'session/list') reply({ sessions: [] })
      if (method === 'session/create') reply({ session: { sessionId: 'sess-1' } })
      if (method === 'session/subscribe') reply({ eventSeq: 0 })
      if (method === 'session/setModel') reply({ ok: true })
      if (method === 'session/read') {
        reply({
          session: { sessionId: 'sess-1' },
          settings: {
            model: {
              current: { providerId: 'zai-standard-api', modelId: 'GLM-4.7-Flash', options: { reasoningLevel: 'disabled' } },
            },
          },
        })
      }
      if (method === 'session/send') {
        reply({ accepted: true })
        setImmediate(() => notify('session/event', {
          sessionId: 'sess-1',
          type: 'turn.completed',
          payload: { response: 'ok' },
        }))
      }
      return undefined
    },
  })

  await runAppServerPrompt({ backend, workspacePath: '/w', prompt: 'p', askTimeoutMs: 2000 })
  const current = backend.currentModel()
  assert.ok(current, 'the current model must be cached')
  assert.equal(current.modelId, 'GLM-4.7-Flash')
  assert.equal(current.providerId, 'zai-standard-api')
})

test('findCurrentModel digs the current model out of a session/read payload', () => {
  assert.equal(findCurrentModel({ current: { modelId: 'GLM-5.4' } })?.modelId, 'GLM-5.4')
  assert.equal(findCurrentModel({ available: [], current: { modelId: 'X' } })?.modelId, 'X')
  assert.equal(findCurrentModel({}), null)
  assert.equal(findCurrentModel(null), null)
  assert.equal(findCurrentModel(undefined), null)
})
