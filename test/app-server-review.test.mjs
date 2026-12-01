/**
 * app-server 通道的**复核用例**。
 *
 * 这些用例来自一次独立的 code review：它们钉住的是「实现看起来对，但顺序错了
 * 就会出错」的那几处——排队的完成事件与 drain 的先后、被停掉回合的完成事件、
 * 重复订阅、订阅失败、session/list 失败。
 *
 * 单独成文件是为了让它们读起来是「一组同源的断言」，而不是散落在主测试文件里。
 *
 * @module test/app-server-review.test.mjs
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
  SUMMARY_PROMPT,
  loadSessionMap,
  runAppServerPrompt,
  saveSessionMap,
} from '../lib/app-server.js'

// ---- 假子进程 --------------------------------------------------------------

class FakeChild extends EventEmitter {
  constructor() {
    super()
    this.frames = []
    /** Set by the harness: called with every frame the transport writes. */
    this.onFrame = null
    const write = (line) => {
      const frame = JSON.parse(line)
      this.frames.push(frame)
      // 同步分派：后端的应答与请求在同一块数据里也可能挨着（这正是
      // hardStopAndResend 里那个微任务顺序 bug 的成因）。
      this.onFrame?.(frame)
      return true
    }
    this.stdin = {
      destroyed: false,
      write,
      end: () => {},
      on: () => {},
    }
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

function writeError(child, id, message) {
  child.stdout.emit('data', Buffer.from(
    `${JSON.stringify({ id, error: { code: -32000, message } })}\n`,
  ))
}

/**
 * 一个脚本化的后端：`onRequest({ method, params, reply, replyError, notify })`。
 * `reply(result)` 应答这一帧，`replyError(message)` 报错应答。
 */
function scriptedBackend(script = {}) {
  const mapFile = join(mkdtempSync(join(tmpdir(), 'zn-rev-')), 'map.json')
  // 每次 spawn 给一个**新**的子进程：后端死掉后重拉时，测试要能看见那是
  // 一个新进程（它一个订阅都没有）。
  const children = []
  let child = new FakeChild()
  // 分派挂在**子进程**上，而不是某一个 server 实例上：后端重拉出来的是全新
  // 的 AppServer，它的请求同样要被脚本接管。
  const dispatch = (target, frame) => {
    const reply = (result) => respond(target, frame.id, result)
    const replyError = (message) => writeError(target, frame.id, message)
    const notify = (method, params) => {
      target.stdout.emit('data', Buffer.from(`${JSON.stringify({ method, params })}\n`))
    }
    if (script.onRequest) {
      script.onRequest({
        method: frame.method,
        params: frame.params ?? {},
        frame,
        reply,
        replyError,
        notify,
        child: target,
        server,
        backend,
      })
    }
  }
  const spawn = () => {
    child = new FakeChild()
    child.onFrame = (frame) => dispatch(child, frame)
    children.push(child)
    return child
  }
  const server = new AppServer({
    entryPath: '/fake/zcode.cjs',
    nodeBin: '/fake/node',
    env: {},
    spawn,
  })
  const backend = new AppServerBackend({
    entryPath: '/fake/zcode.cjs',
    nodeBin: '/fake/node',
    sessionMapFile: mapFile,
    spawn,
    // 入口路径在本机不存在：让它「存在」，这样重拉时能走到 spawn。
    exists: () => true,
    handshakeTimeoutMs: 1000,
  })

  backend.server = server
  backend.availability = { ok: true, at: Date.now() }
  server.start()
  backend.sessions = new Map()
  if (script.sessions) {
    const map = {}
    for (const [workspacePath, sessionId] of Object.entries(script.mapped ?? {})) {
      map[workspacePath] = { sessionId, createdAt: 1, updatedAt: 1 }
    }
    saveSessionMap(map, mapFile)
  }
  return { backend, child, children, spawn, server, mapFile }
}

/** 一个只回答 list/resume 的脚本，其余自己接（subscribe 也交给调用方，好数次数）。 */
function withSession(handler, extra = {}) {
  return scriptedBackend({
    sessions: [{ sessionId: 'sess-1' }],
    mapped: { '/w/one': 'sess-1' },
    onRequest: (context) => {
      const { method, reply } = context
      if (method === 'session/list') {
        reply({ sessions: [{ sessionId: 'sess-1' }] })
        return undefined
      }
      if (method === 'session/resume') {
        reply({ session: { sessionId: 'sess-1' } })
        return undefined
      }
      if (method === 'session/subscribe' && !extra.handleSubscribe) {
        reply({ eventSeq: 0, snapshot: null })
        return undefined
      }
      return handler(context)
    },
    ...extra,
  })
}

// ---- 复核用例 --------------------------------------------------------------

test('a completion that arrives BEFORE the drain is not mistaken for the summary', async () => {
  // 这是三级策略最容易错的地方：自然结束的回合**自己**也会发一个
  // `turn.completed`，那带着的是**原任务的答案**，不是总结。
  // 二级判定必须等「drain 之后」的完成事件。
  const { backend, child } = withSession(({ method, params, reply, notify }) => {
    if (method === 'session/send') {
      reply({ accepted: true })
      // 回合开始但不结束 → 一级等不到 → 走二级（排队）。
      setImmediate(() => notify('session/event', {
        sessionId: params.sessionId,
        type: 'turn.started',
        payload: {},
      }))
      return undefined
    }
    if (method === 'v4/command') {
      // 三段事件必须落在**不同的 tick** 里：落在同一个 tick 的话，等待者醒来时
      // 状态已经是最后那个了，这个用例就分不出对错（也就钉不住那个 bug）。
      setImmediate(() => {
        // 排队之后，运行中的回合**自己**结束并发一个完成事件（那是原任务的
        // 答案，不是总结）。
        notify('session/event', {
          sessionId: params.sessionId,
          type: 'turn.completed',
          payload: { response: 'the ORIGINAL answer, not a summary' },
        })
        setImmediate(() => {
          notify('session/event', { sessionId: params.sessionId, type: 'turn.steerQueued', payload: {} })
          notify('session/event', {
            sessionId: params.sessionId,
            type: 'turn.steerDrained',
            payload: { drainedInputs: [{ text: SUMMARY_PROMPT }] },
          })
          setImmediate(() => {
            notify('session/event', {
              sessionId: params.sessionId,
              type: 'turn.completed',
              payload: { response: 'the actual summary' },
            })
          })
        })
      })
      reply({ status: 'accepted', result: { type: 'inputAccepted', delivery: 'queue' } })
      return undefined
    }
    if (method === 'session/read') {
      reply({ projection: { status: 'running' }, messages: [] })
      return undefined
    }
    return undefined
  })

  const outcome = await runAppServerPrompt({
    backend,
    workspacePath: '/w/one',
    prompt: 'long task',
    askTimeoutMs: 40,
    summaryBackstopMs: 5000,
  })
  assert.equal(outcome.status, 'timeout-summary')
  // 关键：拿到的必须是**总结**，不是原来那个答案。
  assert.equal(outcome.summary, 'the actual summary')
  assert.notEqual(outcome.summary, 'the ORIGINAL answer, not a summary')
  // 排队走的是 v4/command，**不是** session/send。
  const sends = child.frames.filter((frame) => frame.method === 'session/send')
  assert.equal(sends.length, 1, 'only the original prompt may go through session/send')
  const queues = child.frames.filter((frame) => frame.method === 'v4/command')
  assert.equal(queues.length, 1, 'the summary must be queued exactly once')
  assert.equal(queues[0].params.payload.requestedDelivery, 'queue')
})

test('a session is subscribed to only once, even across dispatches', async () => {
  // 重复订阅会重放历史事件（afterSeq: 0），那会让上一轮的回答被当成本轮的答案。
  let subscribeCount = 0
  const { backend } = withSession(({ method, params, reply, notify }) => {
    if (method === 'session/subscribe') {
      subscribeCount += 1
      reply({ eventSeq: 0, snapshot: null })
      return undefined
    }
    if (method === 'session/send') {
      reply({ accepted: true })
      setImmediate(() => notify('session/event', {
        sessionId: params.sessionId,
        type: 'turn.completed',
        payload: { response: 'ok' },
      }))
    }
    return undefined
  }, { handleSubscribe: true })

  await runAppServerPrompt({ backend, workspacePath: '/w/one', prompt: 'p', askTimeoutMs: 5000 })
  await runAppServerPrompt({ backend, workspacePath: '/w/one', prompt: 'p', askTimeoutMs: 5000 })
  assert.equal(subscribeCount, 1, 'a session must be subscribed to exactly once')
})

test('a failed subscribe fails fast instead of hanging for the whole timeout', async () => {
  // 不订阅就一条事件都收不到 —— 等下去只是白等一个 askTimeoutMs（十分钟）。
  const { backend, child } = scriptedBackend({
    sessions: [{ sessionId: 'sess-1' }],
    mapped: { '/w/one': 'sess-1' },
    onRequest: ({ method, reply, replyError }) => {
      if (method === 'session/list') {
        reply({ sessions: [{ sessionId: 'sess-1' }] })
        return undefined
      }
      if (method === 'session/resume') {
        reply({ session: { sessionId: 'sess-1' } })
        return undefined
      }
      if (method === 'session/subscribe') {
        replyError('subscribe refused')
        return undefined
      }
      return undefined
    },
  })

  await assert.rejects(
    () => runAppServerPrompt({ backend, workspacePath: '/w/one', prompt: 'p', askTimeoutMs: 600000 }),
    (error) => {
      assert.equal(error.code, 'app-server-subscribe-failed')
      return true
    },
  )
})

test('a session/list failure does not replace a possibly-existing session', async () => {
  // 「查不到」与「查失败」是两件事。查失败时新建会话会覆盖映射、把旧会话的
  // 对话历史丢掉。
  const { backend } = scriptedBackend({
    sessions: [{ sessionId: 'sess-1' }],
    mapped: { '/w/one': 'sess-1' },
    onRequest: ({ method, reply, replyError }) => {
      if (method === 'session/list') {
        replyError('session/list is temporarily unavailable')
        return undefined
      }
      return undefined
    },
  })

  await assert.rejects(
    () => runAppServerPrompt({ backend, workspacePath: '/w/one', prompt: 'p', askTimeoutMs: 5000 }),
    (error) => {
      assert.equal(error.code, 'app-server-unavailable')
      assert.match(error.message, /not replacing it/)
      return true
    },
  )
  // 映射还在：没有新建会话把它覆盖掉。
  const mapped = loadSessionMap(backend.sessionMapFile)
  assert.equal(mapped.map['/w/one'].sessionId, 'sess-1')
})

test('a failed session/read is not reported as a finished turn', async () => {
  // 读失败说明「什么都不知道」，不是「回合结束了」。报成 ok 会把一个空答案
  // 当成成功交出去。
  const { backend } = withSession(({ method, params, reply, replyError, notify }) => {
    if (method === 'session/send') {
      reply({ accepted: true })
      // 回合开始但不结束 → 事件路径等不到 → 走 session/read 兜底。
      setImmediate(() => notify('session/event', {
        sessionId: params.sessionId,
        type: 'turn.started',
        payload: {},
      }))
      return undefined
    }
    if (method === 'session/read') {
      replyError('read failed')
      return undefined
    }
    return undefined
  })

  await assert.rejects(
    () => runAppServerPrompt({
      backend,
      workspacePath: '/w/one',
      prompt: 'p',
      askTimeoutMs: 40,
      summaryBackstopMs: 40,
      stopDelayMs: 10,
    }),
    (error) => {
      assert.equal(error.code, 'app-session-read-failed')
      return true
    },
  )
})

test('the hard stop waits for the turn to end before re-sending the summary', async () => {
  // 被停掉的回合自己也会发 `turn.completed`（那是它的收尾，不是总结）。
  // 所以要先等回合真的结束（projection.status 不再是 running），再发总结。
  //
  // 第一次读报 'running'：只有继续等、读到 'idle' 之后才允许发总结。
  // 这条断言就是「确实等了」的证明——去掉那个等待，这个用例就会失败。
  let reads = 0
  const { child, server } = scriptedBackend({
    sessions: [],
    onRequest: ({ method, params, reply, notify }) => {
      if (method === 'session/read') {
        reads += 1
        reply({ projection: { status: reads === 1 ? 'running' : 'idle' }, messages: [] })
        return undefined
      }
      if (method === 'session/send') {
        reply({ accepted: true })
        setImmediate(() => notify('session/event', {
          sessionId: params.sessionId,
          type: 'turn.completed',
          payload: { response: 'the summary' },
        }))
        return undefined
      }
      return undefined
    },
  })

  const { hardStopAndResend } = await import('../lib/app-server.js')
  const pending = hardStopAndResend(server, 'sess-1', { text: 'partial' }, 2000, 2000)
  await new Promise((resolve) => setTimeout(resolve, 400))
  // 至少读了两次：第一次说还在跑，第二次才说停了。
  assert.ok(reads >= 2, `the stop must wait for the turn to end (reads=${reads})`)
  const resendIndex = child.frames.findIndex((frame) => frame.method === 'session/send')
  assert.ok(resendIndex >= 0, 'the summary must be re-sent after the stop')
  // 发总结之前，那两次读都已经发生了。
  const readsBefore = child.frames.slice(0, resendIndex).filter((frame) => frame.method === 'session/read').length
  assert.ok(readsBefore >= 2, `the summary must not be sent before the turn ended (reads=${readsBefore})`)
  const resend = child.frames[resendIndex]
  assert.equal(resend.params.content, SUMMARY_PROMPT)
  const outcome = await pending
  assert.equal(outcome.text, 'the summary')
})

test('a restarted backend subscribes again — a fresh process has no subscriptions', async () => {
  // 后端意外死掉后，下一次派活会自动重拉。新进程**一个订阅都没有**：
  // 如果「已订阅」的记录跟着后端活下来了，新进程就一条事件都不推，
  // 派活会一路挂到超时。这正是「意外死亡下次派发自动重拉」这条要求的核心。
  let subscribeCount = 0
  let generation = 0
  const { backend, child } = scriptedBackend({
    sessions: [{ sessionId: 'sess-1' }],
    mapped: { '/w/one': 'sess-1' },
    onRequest: ({ method, params, reply, notify }) => {
      if (method === 'session/list') reply({ sessions: [{ sessionId: 'sess-1' }] })
      if (method === 'session/resume') reply({ session: { sessionId: 'sess-1' } })
      if (method === 'session/subscribe') {
        subscribeCount += 1
        reply({ eventSeq: 0, snapshot: null })
      }
      if (method === 'session/send') {
        reply({ accepted: true })
        setImmediate(() => notify('session/event', {
          sessionId: params.sessionId,
          type: 'turn.completed',
          payload: { response: 'ok' },
        }))
      }
      return undefined
    },
  })

  const first = await runAppServerPrompt({ backend, workspacePath: '/w/one', prompt: 'p', askTimeoutMs: 5000 })
  assert.equal(first.status, 'ok')
  assert.equal(subscribeCount, 1)

  // 后端死了。
  generation += 1
  child.emit('exit', 1, null)
  backend.server = null

  const second = await runAppServerPrompt({ backend, workspacePath: '/w/one', prompt: 'p', askTimeoutMs: 5000 })
  assert.equal(second.status, 'ok')
  assert.equal(subscribeCount, 2, 'a fresh backend process must subscribe again')
})
