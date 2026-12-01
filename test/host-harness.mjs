/**
 * 共享的 host-half 测试夹具。
 *
 * `lib/index.js` imports '@deepseek-ai/schemastery' 和 '@deepseek-ai/dsh-tools'，
 * 这两个包只存在于 DSH 桌面版的 asar 里。要在 node 里加载**真的**模块，就把它
 * 拷进一个带 stub node_modules 的临时目录——被测源码仍然是真源码。
 *
 * stub 只保留宿主强制的形状（defineTool 的 name/description/parameters/
 * output.schema+render/execute），并拒掉真实编译器会拒的错误写法。
 *
 * @module test/host-harness
 */
import { mkdirSync, mkdtempSync, writeFileSync, copyFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after } from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const SRC = join(here, '..', 'lib')
const ROOT = join(tmpdir(), `zn-host-${process.pid}-${Math.random().toString(36).slice(2, 8)}`)
mkdirSync(join(ROOT, 'lib'), { recursive: true })
mkdirSync(join(ROOT, 'node_modules', '@deepseek-ai', 'schemastery'), { recursive: true })
mkdirSync(join(ROOT, 'node_modules', '@deepseek-ai', 'dsh-tools'), { recursive: true })

writeFileSync(
  join(ROOT, 'node_modules', '@deepseek-ai', 'schemastery', 'package.json'),
  JSON.stringify({ name: '@deepseek-ai/schemastery', version: '0.0.0-stub', type: 'module', main: 'index.js', exports: { '.': './index.js' } }),
)
writeFileSync(
  join(ROOT, 'node_modules', '@deepseek-ai', 'schemastery', 'index.js'),
  `const chain = () => { const o = {}; o.default = (v) => { o._d = v; return o }; o.description = () => o; return o }
export default { object: (shape) => ({ shape }), number: chain, string: chain, boolean: chain }`,
)

// defineTool stub: keeps the shape the host enforces (name/description/
// parameters/output.schema+render/execute) and rejects the mistakes that the
// real compiler would reject, without pulling in the asar.
writeFileSync(
  join(ROOT, 'node_modules', '@deepseek-ai', 'dsh-tools', 'package.json'),
  JSON.stringify({ name: '@deepseek-ai/dsh-tools', version: '0.0.0-stub', type: 'module', main: 'index.js', exports: { '.': './index.js' } }),
)
writeFileSync(
  join(ROOT, 'node_modules', '@deepseek-ai', 'dsh-tools', 'index.js'),
  `export function defineTool(options) {
  if (!options || typeof options.name !== 'string' || options.name.length === 0) throw new Error('defineTool: name required')
  if (typeof options.description !== 'string' || options.description.length === 0) throw new Error('defineTool: description required')
  if (typeof options.execute !== 'function') throw new Error('defineTool: execute required')
  if (!options.parameters || typeof options.parameters !== 'object') throw new Error('defineTool: parameters required')
  for (const [key, spec] of Object.entries(options.parameters)) {
    if (typeof spec?.type !== 'string') throw new Error('defineTool: parameter ' + key + ' needs a type')
    if (spec.required === true && spec.type === 'string' && typeof spec.description !== 'string') throw new Error('defineTool: required parameter ' + key + ' needs a description')
  }
  if (!options.output || typeof options.output.render !== 'function') throw new Error('defineTool: output.render required')
  // The real host compiles the output schema with assertSupportedJsonSchema,
  // which accepts ANY root: an object root OR a oneOf union (exactly one
  // branch must match). Requiring an object root here would be stricter than
  // the host and would reject a legitimate discriminated-union output.
  const schema = options.output.schema
  if (!schema || typeof schema !== 'object') throw new Error('defineTool: output.schema required')
  const hasObjectRoot = schema.type === 'object'
  const hasOneOfRoot = Array.isArray(schema.oneOf) && schema.oneOf.length >= 2
  if (!hasObjectRoot && !hasOneOfRoot) throw new Error('defineTool: output.schema must be an object root or a oneOf union')
  return options
}`,
)

writeFileSync(join(ROOT, 'package.json'), JSON.stringify({ name: 'zn-host-test', type: 'module', private: true }))
for (const f of ['index.js', 'status.js', 'cdp.js', 'ask.js', 'provider.js', 'launch.js', 'cli.js', 'app-server.js', 'checklist.js', 'checklist.md', 'sessions.js', 'channels.js']) {
  copyFileSync(join(SRC, f), join(ROOT, 'lib', f))
}

// POST /ask 会碰到两个对外说话的叶子模块：CDP（lib/ask.js）与真实的
// `node <zcode.cjs>` 子进程（lib/cli.js）。两者都不属于单元测试。真实实现原样
// 留在 *-impl.js，同名入口换成一个记账的壳：路由本身（index.js）、provider 接线
// 仍然是真源码，壳只让「选了哪个后端、传了什么参数、回了什么响应体」可观测。
for (const leaf of ['ask', 'cli', 'app-server']) {
  copyFileSync(join(ROOT, 'lib', `${leaf}.js`), join(ROOT, 'lib', `${leaf}-impl.js`))
}
writeFileSync(join(ROOT, 'lib', 'ask.js'), `export * from './ask-impl.js'
export const calls = []
export const state = { next: null }
export async function ask(config, prompt, deps) {
  calls.push({ config, prompt, deps })
  if (state.next instanceof Error) throw state.next
  return state.next ?? { status: 'ok', answer: 'fake cdp answer', elapsedMs: 1 }
}`)
writeFileSync(join(ROOT, 'lib', 'cli.js'), `export * from './cli-impl.js'
export const calls = []
export const state = { next: null }
export function runCliPrompt(config, prompt, deps) {
  calls.push({ config, prompt, deps })
  if (state.next instanceof Error) return Promise.reject(state.next)
  return Promise.resolve(state.next ?? { status: 'ok', text: 'fake cli answer', exitCode: 0, elapsedMs: 1 })
}`)
// app-server 后端同样不该在路由测试里真的拉起 ZCode：壳只记账。
writeFileSync(join(ROOT, 'lib', 'app-server.js'), `export * from './app-server-impl.js'
export const calls = []
export const state = { next: null }
export function runAppServerPrompt(options) {
  calls.push({ options })
  if (state.next instanceof Error) return Promise.reject(state.next)
  return Promise.resolve(state.next ?? { status: 'ok', text: 'fake app-server answer', sessionId: 'sess-fake', elapsedMs: 1 })
}`)

export const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
// The very same module instances index.js was just wired against.
export const askStub = await import(pathToFileURL(join(ROOT, 'lib', 'ask.js')).href)
export const cliStub = await import(pathToFileURL(join(ROOT, 'lib', 'cli.js')).href)
export const appServerStub = await import(pathToFileURL(join(ROOT, 'lib', 'app-server.js')).href)
export const policyModule = await import(pathToFileURL(join(ROOT, 'lib', 'channels.js')).href)

after(() => rmSync(ROOT, { recursive: true, force: true }))

/** Minimal cordis-ish ctx: records injects/effects, wires fake services. */
export function fakeCtx() {
  const routes = []
  const injects = []
  const subagents = {
    providers: [],
    activations: [],
    registerProvider(provider) {
      // 契约：单参数，收 provider 对象本身。
      if (arguments.length !== 1) throw new Error('registerProvider takes exactly one argument')
      this.providers.push(provider)
      return () => {}
    },
    async startActivation(spec) {
      this.activations.push(spec)
      return { childId: 'zcode-test-child' }
    },
  }
  const tools = {
    definitions: [],
    register(definition) {
      this.definitions.push(definition)
      return () => {}
    },
  }
  return {
    routes,
    injects,
    subagents,
    tools,
    inject(deps, cb) {
      injects.push([...deps])
      if (deps.includes('webServer')) {
        cb({ webServer: { register: (route) => { routes.push(route); return () => {} } } })
        return
      }
      cb({ subagents, tools })
    },
    effect(fn) { fn(); return () => {} },
  }
}

/**
 * A fake request whose body arrives asynchronously, the way a socket delivers it:
 * readRequestBody() only resolves after the 'end' event, so a synchronously
 * prepopulated object would not exercise the handler's await.
 */
export function fakeRequest(method, socket, json) {
  const handlers = new Map()
  const payload = Buffer.from(typeof json === 'string' ? json : JSON.stringify(json))
  const request = {
    method,
    socket,
    destroys: 0,
    on(event, handler) {
      handlers.set(event, handler)
      return request
    },
    destroy() { request.destroys += 1 },
  }
  setImmediate(() => {
    handlers.get('data')?.(payload)
    handlers.get('end')?.()
  })
  return request
}

/** Drive the registered handler with a fake req/res pair. */
export async function call(route, options = {}) {
  const method = options.method ?? 'GET'
  // Deliberately NOT a destructuring default: `undefined` must reach the handler
  // as-is, otherwise the helper would mask the very case under test.
  const remoteAddress = 'remoteAddress' in options ? options.remoteAddress : '127.0.0.1'
  let status = 0
  let headers = {}
  let body = ''
  // 真实的 http.ServerResponse 是 EventEmitter：路由的 cli 分支靠 `close` 事件判断
  // 客户端是否已经走了，所以假 res 也得能发事件，否则那条路径永远测不到。
  const listeners = new Map()
  const res = {
    writableEnded: false,
    writeHead(s, h) { status = s; headers = h },
    end(p) { body = p ?? ''; res.writableEnded = true },
    on(event, handler) { listeners.set(event, handler); return res },
    emit(event, value) { listeners.get(event)?.(value); return res },
  }
  const socket = options.noSocket ? undefined : { remoteAddress }
  const request = options.json === undefined
    ? { method, socket }
    : fakeRequest(method, socket, options.json)
  await route.handler(request, res)
  return { status, headers, body, res }
}

/** The /ask route the plugin registered (routes are exact-kind, matched by path). */
export function askRouteOf(ctx) {
  return ctx.routes.find((route) => route.path === '/plugins/dsh-zcode-native/ask')
}

/** The /channels route the plugin registered. */
export function channelsRouteOf(ctx) {
  return ctx.routes.find((route) => route.path === '/plugins/dsh-zcode-native/channels')
}

/** Clear what the recording backends saw; called by every /ask route test. */
export function resetBackends() {
  askStub.calls.length = 0
  askStub.state.next = null
  cliStub.calls.length = 0
  cliStub.state.next = null
  appServerStub.calls.length = 0
  appServerStub.state.next = null
}

/**
 * 一个临时策略文件路径。测试**绝不能**写到真实的
 * ~/.dsh/dsh-zcode-native/channel-policy.json —— 那是用户的配置。
 */
export function tempPolicyFile(tag = 'policy') {
  return join(mkdtempSync(join(tmpdir(), `zn-policy-${tag}-`)), 'channel-policy.json')
}

/** Apply the plugin once with the given config. */
export function boot(config = { debugPort: 9333, cacheMs: 15000 }) {
  const ctx = fakeCtx()
  mod.apply(ctx, config)
  return ctx
}
