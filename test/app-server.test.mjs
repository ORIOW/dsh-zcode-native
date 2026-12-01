/**
 * app-server 通道测试 —— 传输 / 会话映射 / 三级超时 / 交互自动拒绝。
 *
 * 全部用**假子进程**：一个实现了 `spawn` 契约的 EventEmitter，它把 JSON-RPC
 * 帧按脚本回话。真实后端不在单元测试里跑（那需要装 ZCode、联网、消耗配额），
 * 活体事实记在 docs/zcode-native/APP-SERVER-CHANNEL.md 的 P1 实现笔记里。
 *
 * 被测的协议事实（2026-12-01 在本机 ZCode 4.0.0 上实测）：
 *   - 线格式：行分隔 JSON，**无 `jsonrpc` 字段**
 *   - 判别：`{id, 无 method}` = Response；`{id, method}` = Request；
 *     `{method, 无 id}` = Notification
 *   - `session/send` 在回合运行中会被**拒绝**（-32010），不是排队
 *   - 排队要走 `v4/command` + `type:"sendText"` + `payload.requestedDelivery:"queue"`
 *   - 回合结束后排队的输入 drain 成持久 USER 消息（`turn.steerDrained`），
 *     总结由**后续的** `turn.completed` 带回
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  AppServer,
  AppServerBackend,
  AppServerError,
  DEFAULT_SUMMARY_BACKSTOP_MS,
  SUMMARY_PROMPT,
  applyEvent,
  buildBackendEnv,
  nodeBinaryCandidates,
  createTurnState,
  hardStopAndResend,
  lastAssistantText,
  loadSessionMap,
  queueSummary,
  resolveAppServerEntry,
  runAppServerPrompt,
  saveSessionMap,
  sessionMapPath,
  textFromEvent,
} from '../lib/app-server.js'

// ---- 假子进程 --------------------------------------------------------------

/**
 * 一个实现了 spawn 契约的假子进程。
 *
 * `handler(method, params, frame)` 决定这一帧怎么回：
 *   - 返回一个对象 → 作为 `{ id, result }` 应答
 *   - 返回 `{ __error: { code, message } }` → 作为 `{ id, error }` 应答
 *   - 返回 `undefined` → 不应答（用来测超时）
 *   - 额外可以调用 `server.push(method, params)` 推通知
 */
class FakeChild extends EventEmitter {
  constructor() {
    super()
    this.frames = []
    this.stdin = {
      destroyed: false,
      write: (line) => {
        this.frames.push(JSON.parse(line))
        return true
      },
      end: () => {},
      on: () => {},
    }
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.killed = false
  }

  kill() {
    this.killed = true
    return true
  }
}

/** 建一个假子进程 + 一个把它包起来的 AppServer。 */
function fakeServer(options = {}) {
  const child = new FakeChild()
  const server = new AppServer({
    entryPath: '/fake/zcode.cjs',
    nodeBin: '/fake/node',
    env: {},
    spawn: () => child,
    ...options,
  })
  return { child, server }
}

/** 把一帧写进假子进程的 stdout（模拟后端回话）。 */
function respond(child, id, result) {
  child.stdout.emit('data', Buffer.from(`${JSON.stringify({ id, result })}\n`))
}

/** 推一条通知（无 id）。 */
function notify(child, method, params) {
  child.stdout.emit('data', Buffer.from(`${JSON.stringify({ method, params })}\n`))
}

/** 推一条服务端→客户端请求（有 id + method）。 */
function serverRequest(child, id, method, params = {}) {
  child.stdout.emit('data', Buffer.from(`${JSON.stringify({ id, method, params })}\n`))
}

// ---- 传输：行分隔解析 ------------------------------------------------------

test('the transport parses line-delimited JSON and answers a request', async () => {
  const { child, server } = fakeServer()
  server.start()
  const pending = server.request('session/list', { workspace: { workspacePath: '/w' } })

  assert.equal(child.frames.length, 1)
  const frame = child.frames[0]
  assert.equal(frame.method, 'session/list')
  assert.equal(typeof frame.id, 'number')
  assert.equal(frame.jsonrpc, undefined, 'the zcode wire format has no jsonrpc field')

  respond(child, frame.id, { sessions: [] })
  const answer = await pending
  assert.deepEqual(answer.result, { sessions: [] })
})

test('a frame split across chunks is still parsed as one line', async () => {
  const { child, server } = fakeServer()
  server.start()
  const pending = server.request('session/list', {})
  const id = child.frames[0].id
  const payload = JSON.stringify({ id, result: { ok: true } })
  child.stdout.emit('data', Buffer.from(payload.slice(0, 10)))
  child.stdout.emit('data', Buffer.from(payload.slice(10) + '\n'))
  const answer = await pending
  assert.deepEqual(answer.result, { ok: true })
})

test('an unparseable line is ignored instead of killing the transport', async () => {
  const { child, server } = fakeServer()
  server.start()
  const pending = server.request('session/list', {})
  child.stdout.emit('data', Buffer.from('not json\n'))
  const id = child.frames[0].id
  respond(child, id, { sessions: [] })
  const answer = await pending
  assert.deepEqual(answer.result, { sessions: [] })
})

test('a request times out instead of hanging forever', async () => {
  const { server } = fakeServer({ requestTimeoutMs: 30 })
  server.start()
  const answer = await server.request('session/list', {})
  assert.equal(answer.error.message.includes('timeout'), true)
})

test('a dead backend fails every pending request instead of hanging', async () => {
  const { child, server } = fakeServer()
  server.start()
  const pending = server.request('session/list', {})
  child.emit('exit', 1, null)
  const answer = await pending
  assert.equal(typeof answer.error.message, 'string')
  assert.match(answer.error.message, /exited/)
})

test('notifications reach the subscribers of their method', () => {
  const { child, server } = fakeServer()
  server.start()
  const seen = []
  server.on('session/event', (params) => seen.push(params))
  notify(child, 'session/event', { sessionId: 's1', type: 'turn.started' })
  notify(child, 'startup/storageState', { phase: 'ready' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].type, 'turn.started')
})

// ---- 传输：服务端 → 客户端请求 ---------------------------------------------

test('the runtime-preferences handshake is answered so session/create cannot hang', () => {
  const { child, server } = fakeServer()
  server.start()
  serverRequest(child, 100, 'session/requestRuntimePreferences', {})
  const frame = child.frames.at(-1)
  assert.equal(frame.id, 100)
  assert.equal(frame.result.askUserQuestionAutoResolutionEnabled, false)
})

test('a permission request is auto-denied and never left hanging', () => {
  const { child, server } = fakeServer()
  server.start()
  serverRequest(child, 101, 'interaction/requestPermission', {
    toolName: 'Bash',
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'deny_once' }],
  })
  const frame = child.frames.at(-1)
  assert.equal(frame.id, 101)
  // 明确回 deny_once，而不是不回——不回会让后端一直等到它自己的超时。
  assert.equal(frame.result.optionId, 'deny')
  assert.equal(server.autoDenied.length, 1)
})

test('a user-input request is auto-rejected', () => {
  const { child, server } = fakeServer()
  server.start()
  serverRequest(child, 102, 'interaction/requestUserInput', { schema: { interaction: 'plan_approval' } })
  const frame = child.frames.at(-1)
  assert.equal(frame.id, 102)
  assert.equal(frame.result.action, 'reject')
  assert.equal(server.autoDenied.length, 1)
})

test('an unknown server request gets an error reply rather than silence', () => {
  const { child, server } = fakeServer()
  server.start()
  serverRequest(child, 103, 'interaction/somethingNew', {})
  const frame = child.frames.at(-1)
  assert.equal(frame.error.code, -32601)
})

// ---- 发现与环境 -----------------------------------------------------------

test('the app-server entry is found through the CLI channel own discovery', () => {
  // lib/cli.js 的 candidateCliEntries 是唯一的候选表：两个通道必须指向同一个 zcode.cjs。
  const resolved = resolveAppServerEntry(
    { platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' } },
    { exists: (candidate) => candidate === 'C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs' },
  )
  assert.equal(resolved.entryPath, 'C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs')
})

test('a missing app-server entry reports what was searched', () => {
  assert.throws(
    () => resolveAppServerEntry({ platform: 'win32', env: {} }, { exists: () => false }),
    (error) => {
      assert.equal(error.code, 'app-server-not-found')
      assert.match(error.message, /searched/)
      return true
    },
  )
})

test('the backend env carries all three provider variables', () => {
  const env = buildBackendEnv(
    'C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs',
    { platform: 'win32', home: 'C:\\Users\\tester', appVersion: '4.0.0.10870' },
    { exists: () => true },
  )
  // 缺 personal 表会让账号模型报「Provider Registry 中不存在 Model」。
  assert.equal(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, 'C:\\Program Files\\ZCode\\resources\\config\\provider\\zcode-builtin.json')
  assert.equal(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, 'C:\\Users\\tester\\.zcode\\v2\\provider_config.json')
  assert.equal(env.ZCODE_APP_VERSION, '4.0.0.10870')
})

test('the node candidates include a real node before the bare PATH name', () => {
  const candidates = nodeBinaryCandidates({ platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' } })
  // 本机上 process.execPath 恰好就是 Program Files 里的那个 node —— 去重之后
  // 只剩一条，这是**正确**的行为（同一个二进制不用列两遍）。
  assert.ok(candidates.length >= 1, `expected at least one candidate, got ${JSON.stringify(candidates)}`)
  assert.ok(candidates[0].endsWith(join('nodejs', 'node.exe')), 'the Program Files node comes first')
  assert.equal(new Set(candidates).size, candidates.length, 'no duplicates')
  // ZCODE_NODE 显式指定时它排第一。
  const pinned = nodeBinaryCandidates({ platform: 'linux', env: { ZCODE_NODE: '/opt/node' } })
  assert.equal(pinned[0], '/opt/node')
  // 非 win32 平台给的是 posix 的候选链。
  const posix = nodeBinaryCandidates({ platform: 'darwin', env: {} })
  assert.ok(posix.includes('/opt/homebrew/bin/node'))
  assert.ok(posix.includes('/usr/local/bin/node'))
})

// ---- 会话映射文件 ----------------------------------------------------------

test('the session map path lives under the user home', () => {
  const path = sessionMapPath('C:\\Users\\tester')
  assert.ok(path.endsWith(join('app-server-sessions.json')))
  assert.ok(path.includes('.dsh'))
  assert.ok(path.includes('dsh-zcode-native'))
})

test('the session map round-trips through disk', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'zn-map-')), 'app-server-sessions.json')
  const map = { '/w/one': { sessionId: 's1', createdAt: 1, updatedAt: 2 } }
  saveSessionMap(map, file)
  const loaded = loadSessionMap(file)
  assert.equal(loaded.ok, true)
  assert.deepEqual(loaded.map, map)
})

test('the session map is written atomically (no truncated file left behind)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zn-map-'))
  const file = join(dir, 'app-server-sessions.json')
  saveSessionMap({ '/w/one': { sessionId: 's1', createdAt: 1, updatedAt: 2 } }, file)
  // 写完之后目录里**只有**目标文件：临时文件是被 rename 掉的，不是留在盘上。
  assert.deepEqual(readdirSync(dir), ['app-server-sessions.json'])
})

test('a missing or broken session map reads as empty instead of throwing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zn-map-'))
  const missing = loadSessionMap(join(dir, 'nope.json'))
  assert.deepEqual(missing, { ok: true, map: {} })

  const broken = join(dir, 'broken.json')
  writeFileSync(broken, '{ not json', 'utf8')
  const result = loadSessionMap(broken)
  assert.equal(result.ok, false)
  assert.match(result.error, /not valid JSON/)
})

test('session map entries without a session id are dropped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zn-map-'))
  const file = join(dir, 'map.json')
  writeFileSync(file, JSON.stringify({ '/w/one': { sessionId: 's1' }, '/w/two': { createdAt: 1 } }), 'utf8')
  const loaded = loadSessionMap(file)
  assert.deepEqual(Object.keys(loaded.map), ['/w/one'])
})

// ---- 事件折叠 --------------------------------------------------------------

test('the turn state folds the lifecycle events', () => {
  const state = createTurnState()
  applyEvent(state, { type: 'turn.started' })
  assert.equal(state.started, true)

  applyEvent(state, { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'he' } })
  applyEvent(state, { type: 'model.streaming', payload: { kind: 'text_delta', delta: 'llo' } })
  assert.equal(state.text, 'hello')

  applyEvent(state, { type: 'turn.completed', payload: { response: 'hello world', resultType: 'success' } })
  assert.equal(state.completed, true)
  assert.equal(state.completedCount, 1)
  assert.equal(state.text, 'hello world', 'the completed payload is authoritative')
})

test('the drain is counted and the completion baseline is remembered', () => {
  const state = createTurnState()
  applyEvent(state, { type: 'turn.steerQueued' })
  assert.equal(state.steerQueued, true)
  applyEvent(state, { type: 'turn.steerDrained', payload: { drainedInputs: [{ text: SUMMARY_PROMPT }] } })
  assert.equal(state.steerDrained, true)
  assert.equal(state.drainCount, 1)
  assert.equal(state.drainedText, SUMMARY_PROMPT)
  assert.equal(state.completedAtDrain, 0)
})

test('a session.updated content replaces the text (it is the whole message)', () => {
  const state = createTurnState()
  applyEvent(state, { type: 'session.updated', payload: { content: 'first turn answer' } })
  assert.equal(state.text, 'first turn answer')
  applyEvent(state, { type: 'session.updated', payload: { content: 'the summary' } })
  assert.equal(state.text, 'the summary')
})

test('the text is read out of the three shapes the backend uses', () => {
  assert.equal(textFromEvent({ type: 'turn.completed', payload: { response: 'a' } }), 'a')
  assert.equal(textFromEvent({ type: 'model.streaming', payload: { kind: 'text_delta', delta: 'b' } }), 'b')
  assert.equal(textFromEvent({ type: 'model.streaming', payload: { kind: 'reasoning_delta', delta: 'c' } }), '')
  assert.equal(textFromEvent({ type: 'unknown' }), '')
})

test('the last assistant text is picked out of a session/read message list', () => {
  const messages = [
    { info: { role: 'user' }, parts: [{ type: 'text', text: 'ask' }] },
    { info: { role: 'assistant' }, parts: [{ type: 'text', text: 'the answer' }] },
  ]
  assert.equal(lastAssistantText(messages), 'the answer')
  assert.equal(lastAssistantText([]), '')
  assert.equal(lastAssistantText(undefined), '')
})

// ---- 排队与硬停 ------------------------------------------------------------

test('the summary is queued through the v4 command channel, not session/send', async () => {
  const { child, server } = fakeServer()
  server.start()
  const pending = queueSummary(server, 'sess-1')
  const frame = child.frames.at(-1)
  assert.equal(frame.method, 'v4/command')
  assert.equal(frame.params.type, 'sendText')
  assert.equal(frame.params.payload.requestedDelivery, 'queue')
  assert.equal(frame.params.payload.text, SUMMARY_PROMPT)
  respond(child, frame.id, { status: 'accepted', result: { type: 'inputAccepted', delivery: 'queue' } })
  assert.equal(await pending, true)
})

test('a refused queue reports false so the caller can fall back to the hard stop', async () => {
  const { child, server } = fakeServer()
  server.start()
  const pending = queueSummary(server, 'sess-1')
  const frame = child.frames.at(-1)
  respond(child, frame.id, { error: { message: 'nope' } })
  assert.equal(await pending, false)
})

test('the hard stop re-sends the summary, because a stop discards queued inputs', async () => {
  const { child, server } = fakeServer()
  server.start()
  // session/read：停完之后回合不再 running（waitForTurnIdle 的判据）。
  const originalRequest = server.request.bind(server)
  server.request = (method, params, options) => {
    const promise = originalRequest(method, params, options)
    if (method === 'session/read') {
      // 帧已经写出去了（request 的执行器是同步的），所以现在能拿到它的 id。
      const frame = child.frames.at(-1)
      respond(child, frame.id, { projection: { status: 'idle' }, messages: [] })
    }
    return promise
  }
  const pending = hardStopAndResend(server, 'sess-1', { text: 'partial' }, 1000, 500)
  await new Promise((resolve) => setTimeout(resolve, 60))
  // 第一帧是 stop（通知，无 id）。
  const stop = child.frames[0]
  assert.equal(stop.method, 'session/stop')
  assert.equal(stop.id, undefined, 'session/stop is fire-and-forget')
  // 之后是重发的总结。
  const resend = child.frames.find((frame) => frame.method === 'session/send')
  assert.ok(resend, 'the summary must be re-sent after the stop')
  assert.equal(resend.params.content, SUMMARY_PROMPT)
  // 后端应答这一发，然后给出总结。
  respond(child, resend.id, { accepted: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  notify(child, 'session/event', { sessionId: 'sess-1', type: 'turn.completed', payload: { response: 'the summary' } })
  const outcome = await pending
  assert.equal(outcome.text, 'the summary')
})

// ---- 派活内核 --------------------------------------------------------------

/**
 * 一个脚本化的后端：按方法给出应答，并在收到 send 时推一条 turn.completed。
 *
 * `onRequest({ method, params, id, reply, notify })` 里：
 *   - `reply(result)` 应答 `{ id, result }`
 *   - `replyError(code, message)` 应答 `{ id, error }`
 *   - 返回 `undefined` = 不接管这一帧（走默认传输）
 */
function scriptedBackend(script = {}) {
  const mapFile = join(mkdtempSync(join(tmpdir(), 'zn-as-')), 'map.json')
  const child = new FakeChild()
  const server = new AppServer({
    entryPath: '/fake/zcode.cjs',
    nodeBin: '/fake/node',
    env: {},
    spawn: () => child,
  })
  const backend = new AppServerBackend({
    entryPath: '/fake/zcode.cjs',
    nodeBin: '/fake/node',
    sessionMapFile: mapFile,
    spawn: () => child,
    handshakeTimeoutMs: 1000,
  })

  const originalRequest = server.request.bind(server)
  server.request = (method, params, options) => {
    // 先发帧（request 的执行器是同步的，发完 child.frames 里就有这一帧），
    // 再让脚本决定要不要应答它。**只发一次**——发两次会留下一个没人应答的孤儿帧。
    const promise = originalRequest(method, params, options)
    const frame = child.frames.at(-1)
    const reply = (result) => respond(child, frame.id, result)
    const replyError = (code, message) => {
      child.stdout.emit('data', Buffer.from(`${JSON.stringify({ id: frame.id, error: { code, message } })}\n`))
    }
    const notify = (method, params) => notifyChild(child, method, params)
    if (script.onRequest) {
      script.onRequest({ method, params, frame, reply, replyError, notify, child, server })
    }
    return promise
  }

  // 让 requireServer() 直接给出这个假后端（跳过真实的 spawn/握手）。
  backend.server = server
  backend.availability = { ok: true, at: Date.now() }
  // start() 接上 stdout 的读循环与 id 表——没有它，回话没人解析。
  server.start()
  // backend.sessions 是 DSH 侧的会话缓存（workspacePath -> sessionId）。
  backend.sessions = new Map()
  // 预置的会话映射：{ workspacePath: { sessionId, createdAt, updatedAt } }
  // `sessions` 列出后端里活着的会话（session/list 的答案），
  // `mapped` 指出 DSH 侧映射文件里记着哪一条。
  if (script.sessions) {
    const map = {}
    for (const [workspacePath, sessionId] of Object.entries(script.mapped ?? {})) {
      map[workspacePath] = { sessionId, createdAt: 1, updatedAt: 1 }
    }
    saveSessionMap(map, mapFile)
  }

  return { backend, child, server, mapFile }
}

/** 推一条通知（假后进程里没有 id）。 */
function notifyChild(child, method, params) {
  child.stdout.emit('data', Buffer.from(`${JSON.stringify({ method, params })}\n`))
}

test('the session is subscribed to — without it the backend pushes no events', async () => {
  // 实测：后端只在 session/subscribe 之后才推 session/event。不订阅的话
  // 一条事件都收不到，一级判定（turn.completed）永远等不到。
  const { backend, child } = scriptedBackend({
    sessions: [{ sessionId: 'sess-1' }],
    mapped: { '/w/one': 'sess-1' },
    onRequest: ({ method, params, reply, notify }) => {
      if (method === 'session/list') reply({ sessions: [{ sessionId: 'sess-1' }] })
      if (method === 'session/resume') reply({ session: { sessionId: 'sess-1' } })
      if (method === 'session/subscribe') reply({ eventSeq: 0, snapshot: null })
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

  await runAppServerPrompt({ backend, workspacePath: '/w/one', prompt: 'p', askTimeoutMs: 5000 })
  const subscribe = child.frames.find((frame) => frame.method === 'session/subscribe')
  assert.ok(subscribe, 'the dispatch must subscribe to the session')
  assert.equal(subscribe.params.sessionId, 'sess-1')
  assert.equal(subscribe.params.deliveryKind, 'desktop-continuous')
})

test('a dispatch returns the answer of a normal turn', async () => {
  const { backend } = scriptedBackend({
    sessions: [{ sessionId: 'sess-existing' }],
    mapped: { '/w/one': 'sess-existing' },
    onRequest: ({ method, params, reply, notify }) => {
      if (method === 'session/list') {
        reply({ sessions: [{ sessionId: 'sess-existing' }] })
      }
      if (method === 'session/resume') {
        reply({ session: { sessionId: 'sess-existing' } })
      }
      if (method === 'session/subscribe') {
        reply({ eventSeq: 0, snapshot: null })
      }
      if (method === 'session/send') {
        reply({ accepted: true })
        setImmediate(() => notify('session/event', {
          sessionId: params.sessionId,
          type: 'turn.completed',
          payload: { response: 'DSH-AS-OK', resultType: 'success' },
        }))
      }
      return undefined
    },
  })

  const outcome = await runAppServerPrompt({
    backend,
    workspacePath: '/w/one',
    prompt: 'say hi',
    askTimeoutMs: 5000,
  })
  assert.equal(outcome.status, 'ok')
  assert.equal(outcome.text, 'DSH-AS-OK')
  assert.equal(outcome.sessionId, 'sess-existing')
})

test('the workspace is bound to a persistent session and the mapping is persisted', async () => {
  const { backend, mapFile } = scriptedBackend({
    sessions: [],
    onRequest: ({ method, params, reply, notify }) => {
      if (method === 'session/list') {
        reply({ sessions: [] })
      }
      if (method === 'session/create') {
        reply({ session: { sessionId: 'sess-new' } })
      }
      if (method === 'session/subscribe') {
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

  await runAppServerPrompt({ backend, workspacePath: '/w/one', prompt: 'p', askTimeoutMs: 5000 })
  const mapped = loadSessionMap(mapFile)
  assert.equal(mapped.map['/w/one'].sessionId, 'sess-new')
})

test('a session deleted in the GUI is re-created instead of failing', async () => {
  let created = 0
  const { backend } = scriptedBackend({
    sessions: [],
    onRequest: ({ method, params, reply, notify }) => {
      if (method === 'session/list') {
        // 列出来是空的：用户在 GUI 里删了那条会话。
        reply({ sessions: [] })
      }
      if (method === 'session/create') {
        created += 1
        reply({ session: { sessionId: `sess-${created}` } })
      }
      if (method === 'session/subscribe') {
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
  // 映射里有一条已经死掉的会话。
  saveSessionMap({ '/w/one': { sessionId: 'sess-dead', createdAt: 1, updatedAt: 1 } }, backend.sessionMapFile)

  const outcome = await runAppServerPrompt({ backend, workspacePath: '/w/one', prompt: 'p', askTimeoutMs: 5000 })
  assert.equal(outcome.status, 'ok')
  assert.equal(outcome.sessionId, 'sess-1', 'a dead session must be replaced by a new one')
})

test('the timeout queues the summary and returns the summary when it drains', async () => {
  let queued = false
  const { backend } = scriptedBackend({
    sessions: [{ sessionId: 'sess-1' }],
    mapped: { '/w/one': 'sess-1' },
    onRequest: ({ method, params, reply, notify }) => {
      if (method === 'session/list') {
        reply({ sessions: [{ sessionId: 'sess-1' }] })
      }
      if (method === 'session/resume') {
        reply({ session: { sessionId: 'sess-1' } })
      }
      if (method === 'session/subscribe') {
        reply({ eventSeq: 0, snapshot: null })
      }
      if (method === 'session/send') {
        if (queued) {
          // 重发的总结（硬停路径）。
          reply({ accepted: true })
          setImmediate(() => notify('session/event', {
            sessionId: params.sessionId,
            type: 'turn.completed',
            payload: { response: 'hard summary' },
          }))
          }
        // 第一发：回合开始但不结束。
        reply({ accepted: true })
        setImmediate(() => notify('session/event', {
          sessionId: params.sessionId,
          type: 'turn.started',
          payload: {},
        }))
      }
      if (method === 'v4/command') {
        queued = true
        setImmediate(() => {
          notify('session/event', { sessionId: params.sessionId, type: 'turn.steerQueued', payload: {} })
          // 回合自然结束 → 排队输入 drain → 总结回合完成。
          notify('session/event', { sessionId: params.sessionId, type: 'turn.steerDrained', payload: { drainedInputs: [{ text: SUMMARY_PROMPT }] } })
          notify('session/event', { sessionId: params.sessionId, type: 'turn.completed', payload: { response: 'the summary' } })
        })
        reply({ status: 'accepted', result: { type: 'inputAccepted', delivery: 'queue' } })
      }
      if (method === 'session/read') {
        reply({ projection: { status: 'running' }, messages: [] })
      }
      return undefined
    },
  })

  const outcome = await runAppServerPrompt({
    backend,
    workspacePath: '/w/one',
    prompt: 'long task',
    askTimeoutMs: 50,
    summaryBackstopMs: 5000,
  })
  assert.equal(outcome.status, 'timeout-summary')
  assert.equal(outcome.summary, 'the summary')
  assert.equal(outcome.hardStopped, false, 'the graceful path must not stop the turn')
})

test('the hard backstop stops the turn and re-sends the summary', async () => {
  let sendCount = 0
  const { backend, child } = scriptedBackend({
    sessions: [{ sessionId: 'sess-1' }],
    mapped: { '/w/one': 'sess-1' },
    onRequest: ({ method, params, reply, notify }) => {
      if (method === 'session/list') {
        reply({ sessions: [{ sessionId: 'sess-1' }] })
      }
      if (method === 'session/resume') {
        reply({ session: { sessionId: 'sess-1' } })
      }
      if (method === 'session/subscribe') {
        reply({ eventSeq: 0, snapshot: null })
      }
      if (method === 'session/send') {
        sendCount += 1
        reply({ accepted: true })
        if (sendCount === 1) {
          // 第一发：回合开始，但永远不结束。
          setImmediate(() => notify('session/event', {
            sessionId: params.sessionId,
            type: 'turn.started',
            payload: {},
          }))
          return undefined
        }
        // 重发的总结。
        setImmediate(() => notify('session/event', {
          sessionId: params.sessionId,
          type: 'turn.completed',
          payload: { response: 'summary after the stop' },
        }))
      }
      if (method === 'v4/command') {
        // 排队被接受，但回合永远不结束。
        reply({ status: 'accepted', result: { type: 'inputAccepted', delivery: 'queue' } })
      }
      if (method === 'session/read') {
        reply({ projection: { status: 'running' }, messages: [] })
      }
      return undefined
    },
  })

  const outcome = await runAppServerPrompt({
    backend,
    workspacePath: '/w/one',
    prompt: 'long task',
    askTimeoutMs: 50,
    summaryBackstopMs: 120,
    stopDelayMs: 10,
  })
  assert.equal(outcome.status, 'timeout-summary')
  assert.equal(outcome.hardStopped, true)
  assert.equal(outcome.summary, 'summary after the stop')
  // 停过：session/stop 通知必须真的发出去过。
  assert.ok(child.frames.some((frame) => frame.method === 'session/stop'))
  // 总结被**重发**过一次（stop 会丢弃排队输入）。
  assert.equal(sendCount, 2)
})

test('an empty prompt is refused before any backend work happens', async () => {
  const { backend } = scriptedBackend({ sessions: [] })
  await assert.rejects(
    () => runAppServerPrompt({ backend, workspacePath: '/w', prompt: '   ' }),
    (error) => {
      assert.equal(error.code, 'app-server-empty-prompt')
      return true
    },
  )
})

test('a missing workspace is refused', async () => {
  const { backend } = scriptedBackend({ sessions: [] })
  await assert.rejects(
    () => runAppServerPrompt({ backend, workspacePath: '', prompt: 'p' }),
    (error) => {
      assert.equal(error.code, 'app-server-no-workspace')
      return true
    },
  )
})

test('a failed turn surfaces the backend error code', async () => {
  const { backend } = scriptedBackend({
    sessions: [{ sessionId: 'sess-1' }],
    mapped: { '/w/one': 'sess-1' },
    onRequest: ({ method, params, reply, notify }) => {
      if (method === 'session/list') {
        reply({ sessions: [{ sessionId: 'sess-1' }] })
      }
      if (method === 'session/resume') {
        reply({ session: { sessionId: 'sess-1' } })
      }
      if (method === 'session/subscribe') {
        reply({ eventSeq: 0, snapshot: null })
      }
      if (method === 'session/send') {
        reply({ accepted: true })
        setImmediate(() => notify('session/event', {
          sessionId: params.sessionId,
          type: 'turn.failed',
          payload: { error: { code: 1308, message: 'quota exhausted' } },
        }))
      }
      return undefined
    },
  })

  await assert.rejects(
    () => runAppServerPrompt({ backend, workspacePath: '/w/one', prompt: 'p', askTimeoutMs: 5000 }),
    (error) => {
      assert.equal(error.code, 'app-turn-failed')
      assert.match(error.message, /quota exhausted/)
      return true
    },
  )
})

test('an unusable backend reports why, instead of hanging', async () => {
  const backend = new AppServerBackend({
    entryPath: '/nowhere/zcode.cjs',
    spawn: () => new FakeChild(),
  })
  const availability = await backend.ensureStarted()
  assert.equal(availability.ok, false)
  assert.match(availability.reason, /not found|no zcode\.cjs/)
  await assert.rejects(
    () => backend.requireServer(),
    (error) => {
      assert.equal(error.code, 'app-server-unavailable')
      return true
    },
  )
})

test('the summary backstop default is the documented 120s', () => {
  assert.equal(DEFAULT_SUMMARY_BACKSTOP_MS, 120000)
})
