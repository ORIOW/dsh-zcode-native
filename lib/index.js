import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { collectStatus } from './status.js'
import { ask } from './ask.js'
import { DEFAULT_LAUNCH_TIMEOUT_MS, ZCODE_LAUNCH_TOOL_NAME, launch } from './launch.js'
import { resolveSessionForCwd } from './sessions.js'
import { ZCODE_CHECKLIST_TOOL_NAME, checklistFor } from './checklist.js'
import {
  CHANNEL_PROVIDERS,
  ZCODE_APP_SERVER_PROVIDER_NAME,
  ZCODE_APP_SERVER_TOOL_NAME,
  ZCODE_CLI_PROVIDER_NAME,
  ZCODE_CLI_TOOL_NAME,
  ZCODE_PROVIDER_NAME,
  ZCODE_TOOL_NAME,
  ZcodeAppServerSubagentProvider,
  ZcodeCliSubagentProvider,
  ZcodeSubagentProvider,
} from './provider.js'
import { DEFAULT_CLI_TIMEOUT_MS, runCliPrompt } from './cli.js'
import {
  DEFAULT_SUMMARY_BACKSTOP_MS,
  appServerBackend,
  parseModelPin,
  resetAppServerBackend,
  runAppServerPrompt,
} from './app-server.js'
import {
  CHANNEL_IDS,
  ZCODE_CHANNELS_TOOL_NAME,
  ZCODE_DISPATCH_TOOL_NAME,
  applyPolicyPatch,
  loadPolicy,
  policyPath,
  resolveChannel,
  savePolicy,
} from './channels.js'

export const name = 'zcode-native'

/** webServer is optional to the host: routes attach whenever the carrier is up. */
export const inject = ['webServer']

export const Config = Schema.object({
  debugPort: Schema.number().default(9222).description('ZCode 调试端口（CDP）'),
  cacheMs: Schema.number().default(15000).description('状态缓存有效期（毫秒）'),
  askTimeoutMs: Schema.number().default(600000).description('ask 等待答案的超时（毫秒）'),
  autoLaunch: Schema.boolean().default(true)
    .description('调试端口连不上时，自动查找本地 ZCode 并以 --remote-debugging-port 启动它'),
  zcodeExecutable: Schema.string().default('')
    .description('ZCode 可执行文件的绝对路径；留空则按平台常见安装位置、PATH、目录扫描依次自动查找'),
  launchTimeoutMs: Schema.number().default(DEFAULT_LAUNCH_TIMEOUT_MS)
    .description('启动 ZCode 后等待调试端口就绪的超时（毫秒）'),
  cliEnabled: Schema.boolean().default(true)
    .description('注册 ZCode 内置 CLI 后端：不需要调试端口，每次派活起一个无头 CLI 进程'),
  cliEntry: Schema.string().default('')
    .description('zcode.cjs 的绝对路径；留空则按平台安装位置自动查找'),
  cliTimeoutMs: Schema.number().default(DEFAULT_CLI_TIMEOUT_MS)
    .description('一次 CLI 派活的超时（毫秒）'),
  cliSessionId: Schema.string().default('')
    .description('要复用的 ZCode 会话 id（在 ZCode 界面里复制）；CLI 只认会话级的模型选择，留空则每次新建会话'),
  channelPolicyFile: Schema.string().default('')
    .description('通道策略文件路径；留空则用 ~/.dsh/dsh-zcode-native/channel-policy.json'),
  appServerEnabled: Schema.boolean().default(true)
    .description('注册 app-server 后端：常驻 ZCode JSON-RPC 后端，不需要调试端口，按工作目录复用同一个会话'),
  appServerEntry: Schema.string().default('')
    .description('zcode.cjs 的绝对路径；留空则按平台安装位置自动查找（与 cliEntry 共用同一套发现逻辑）'),
  appServerNode: Schema.string().default('')
    .description('跑 app-server 的 Node 可执行文件；留空则自动挑选一个带 node:sqlite 的 Node'),
  summaryBackstopMs: Schema.number().default(DEFAULT_SUMMARY_BACKSTOP_MS)
    .description('超时后请 ZCode 总结并暂停，再等多久还拿不到总结就强停并重发（毫秒）'),
  appServerModel: Schema.string().default('')
    .description('钉选 app-server 会话用的模型，格式 providerId/modelId（如 zai-standard-api/GLM-4.7-Flash；分隔符是首个 /）。留空 = 不钉选（用 ZCode 的默认模型）'),
  appServerReasoningLevel: Schema.string().default('')
    .description('钉选模型的 options.reasoningLevel（low/high/max/disabled…）。只对声明了 reasoning levels 的模型填；非 level-bearing 模型填了会被 ZCode 拒绝'),
})

export const STATUS_ROUTE = '/plugins/dsh-zcode-native/status'
export const ASK_ROUTE = '/plugins/dsh-zcode-native/ask'
export const CHANNELS_ROUTE = '/plugins/dsh-zcode-native/channels'

/** /ask request bodies are tiny prompts, not uploads. */
const MAX_BODY_BYTES = 64 * 1024

/** loopback (127.0.0.0/8 + ::1, including the ::ffff: mapped form) or nothing. */
function isLoopback(address) {
  if (typeof address !== 'string' || address.length === 0) return false
  const normalised = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
  return normalised === '::1' || normalised === '127.0.0.1' || normalised.startsWith('127.')
}

function send(response, status, body) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  response.end(payload)
}

/** Read the request body up to maxBytes; reject with { code:'too-large' } beyond that. */
function readRequestBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    let settled = false
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        settle(reject, Object.assign(new Error(`body exceeds ${maxBytes} bytes`), { code: 'too-large' }))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => settle(resolve, Buffer.concat(chunks).toString('utf8')))
    request.on('error', (error) => settle(reject, error))
  })
}

export function apply(ctx, config) {
  console.log('[zcode-native] loaded')

  const resolved = {
    debugPort: config?.debugPort ?? 9222,
    cacheMs: config?.cacheMs ?? 15000,
    askTimeoutMs: config?.askTimeoutMs ?? 600000,
    autoLaunch: config?.autoLaunch ?? true,
    zcodeExecutable: config?.zcodeExecutable || '',
    launchTimeoutMs: config?.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS,
    cliEnabled: config?.cliEnabled ?? true,
    cliEntry: config?.cliEntry || '',
    // 0 或负数会被 Number.isFinite 当成合法超时，让每次派活立刻超时，等于把这条
    // 后端关掉却不报错。下界压到 1s，配置写错时行为可读。
    cliTimeoutMs: Math.max(1000, config?.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS),
    cliSessionId: (config?.cliSessionId ?? '').trim(),
    // 空串 = 用默认路径（~/.dsh/dsh-zcode-native/channel-policy.json）。
    channelPolicyFile: (config?.channelPolicyFile ?? '').trim(),
    appServerEnabled: config?.appServerEnabled ?? true,
    appServerEntry: (config?.appServerEntry ?? '').trim(),
    appServerNode: (config?.appServerNode ?? '').trim(),
    // 0 或负数会让「等总结」立刻超时，等于把三级策略的第二级关掉。
    summaryBackstopMs: Math.max(1000, config?.summaryBackstopMs ?? DEFAULT_SUMMARY_BACKSTOP_MS),
    appServerModel: (config?.appServerModel ?? '').trim(),
    appServerReasoningLevel: (config?.appServerReasoningLevel ?? '').trim(),
  }

  // 通道策略：apply 时读一次进内存，每次变更写回盘上。内存态与盘上态不允许
  // 长期背离——所以写盘失败要报错，而不是假装改成功。
  const policyFile = resolved.channelPolicyFile || policyPath()
  const loadedPolicy = loadPolicy(policyFile)
  if (loadedPolicy.warning) {
    console.log(`[zcode-native] ${loadedPolicy.warning}`)
  }
  let policy = loadedPolicy.policy

  /** 当前的策略视图：路由与工具共用同一份响应体形状。 */
  const policyView = () => ({
    at: new Date().toISOString(),
    order: [...policy.order],
    enabled: { ...policy.enabled },
    selected: resolveChannel(policy),
  })

  /**
   * 校验 + 合并 + 写盘。校验/合并逻辑在 lib/channels.js（与 agent 工具共用），
   * 这里只负责「落盘 + 更新内存态」：先落盘再改内存态，所以写盘失败时内存态
   * 保持原样，两者不会背离。
   */
  const commitPolicy = (patch) => {
    const merged = applyPolicyPatch(policy, patch)
    if (!merged.ok) return merged
    savePolicy(merged.policy, policyFile)
    policy = merged.policy
    return { ok: true, policy }
  }

  // 启动器只描述「怎么找、怎么起」，不自己决定何时起：ask() 在 CDP 连不上时
  // 才调它，工具则允许模型/用户显式调。restart 永远不由这里预设——杀掉用户的
  // ZCode 必须是一次显式决定。
  const launcher = {
    port: resolved.debugPort,
    executablePath: resolved.zcodeExecutable || undefined,
    timeoutMs: resolved.launchTimeoutMs,
  }
  const ensureRunning = resolved.autoLaunch ? async () => launch(launcher) : undefined

  let cache = { at: 0, value: null }
  const status = async () => {
    const now = Date.now()
    if (cache.value !== null && now - cache.at < resolved.cacheMs) return cache.value
    const snapshot = await collectStatus(resolved)
    // app-server 的模型信息：配置的钉选值 + 后端实际在用的模型。
    // `currentModel` 是 best-effort 的——只报**之前那次派活**看到的值，
    // 绝不为了一次 /status 去把后端拉起来。
    const backend = appServerBackend({
      entryPath: resolved.appServerEntry || undefined,
      nodeBin: resolved.appServerNode || undefined,
      modelPin: resolved.appServerModel || undefined,
      modelReasoningLevel: resolved.appServerReasoningLevel || undefined,
    })
    snapshot.appServer = {
      enabled: resolved.appServerEnabled !== false,
      modelPin: resolved.appServerModel || null,
      reasoningLevel: resolved.appServerReasoningLevel || null,
      currentModel: backend.currentModel(),
      pinError: backend.modelPinError ? backend.modelPinError.message : null,
    }
    cache = { at: now, value: snapshot }
    return cache.value
  }

  // Deferred on purpose: the web carrier is not up at composition time — ctx.get
  // ('webServer') measured undefined on the predecessor plugin and the route
  // silently vanished. ctx.inject waits for it.
  ctx.inject(['webServer'], (webCtx) => {
    ctx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: STATUS_ROUTE,
        handler: async (request, response) => {
          if (request.method !== 'GET' && request.method !== 'HEAD') {
            return send(response, 405, { error: 'GET only' })
          }
          if (!isLoopback(request.socket?.remoteAddress)) {
            return send(response, 403, { error: 'loopback only' })
          }
          try {
            send(response, 200, await status())
          } catch (error) {
            send(response, 500, { error: error.message })
          }
        },
      }),
      `zcode-native: GET ${STATUS_ROUTE}`,
    )

    // POST /ask — drives the ZCode composer. Serialized inside ask(); errors
    // surface as { status:'error', error } rather than a 5xx so the caller can
    // read the stable AskError code.
    ctx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: ASK_ROUTE,
        handler: async (request, response) => {
          if (request.method !== 'POST') return send(response, 405, { error: 'POST only' })
          if (!isLoopback(request.socket?.remoteAddress)) {
            return send(response, 403, { error: 'loopback only' })
          }
          let body
          try {
            body = JSON.parse((await readRequestBody(request, MAX_BODY_BYTES)) || '{}')
          } catch (error) {
            if (error.code === 'too-large') return send(response, 413, { error: `body exceeds ${MAX_BODY_BYTES} bytes` })
            return send(response, 400, { error: 'invalid JSON body' })
          }
          const prompt = body?.prompt
          if (typeof prompt !== 'string' || prompt.trim().length === 0) {
            return send(response, 400, { error: 'prompt must be a non-empty string' })
          }
          // `backend` 只是「走哪条通道」的选择器，不是新语义：缺省/`cdp` 与加这个
          // 字段之前是同一条路径、同一个响应体。要它的原因很具体——macOS 上的
          // ZCode 3.17.2 打包版根本不带调试端口，CDP 在这类机器上直接够不到；内置
          // CLI 是同机另一条可用通道。默认留在 cdp 上，老调用方零改动。
          const backend = body.backend === undefined ? 'cdp' : body.backend
          if (backend !== 'cdp' && backend !== 'cli' && backend !== 'app-server') {
            return send(response, 400, { error: 'backend must be "cdp", "cli" or "app-server"' })
          }
          if (backend === 'app-server') {
            // app-server 通道：常驻 JSON-RPC 后端。工作目录 = workspacePath，
            // 与 cli 分支同约定（**必填且绝对路径**）：会话是 per-workspace 的，
            // 相对路径会让「同一条会话」这件事失去意义。
            if (resolved.appServerEnabled === false) {
              return send(response, 200, {
                status: 'error',
                error: 'app-server-disabled: the app-server backend is turned off (appServerEnabled: false)',
                elapsedMs: null,
                backend: 'app-server',
              })
            }
            // cwd **必填**：它是会话的工作目录，也是持久映射的键。缺了就回落到
            // 宿主进程的 cwd（桌面版的 launch-root，一个空目录）——那样每次都
            // 绑到同一个毫无意义的目录上，还共用一条会话。
            if (typeof body.cwd !== 'string' || body.cwd.length === 0 || !isAbsolute(body.cwd)) {
              return send(response, 400, { error: 'cwd must be an absolute path (required by the app-server backend)' })
            }
            let appCwd = body.cwd
            {
              let stat
              try {
                stat = statSync(appCwd)
              } catch {
                return send(response, 400, { error: `cwd does not exist: ${appCwd}` })
              }
              if (!stat.isDirectory()) {
                return send(response, 400, { error: `cwd is not a directory: ${appCwd}` })
              }
            }
            // 可选的**per-request** 钉选：providerId/modelId + reasoningLevel。
            // 优先级 = per-request override > Config 钉选 > 不钉。
            let modelOverride = null
            if (body.model !== undefined && body.model !== null && body.model !== '') {
              if (typeof body.model !== 'string') {
                return send(response, 400, { error: 'model must be a "providerId/modelId" string' })
              }
              let parsed
              try {
                parsed = parseModelPin(body.model)
              } catch (error) {
                return send(response, 400, { error: error.message })
              }
              const level = typeof body.reasoningLevel === 'string' ? body.reasoningLevel.trim() : ''
              if (body.reasoningLevel !== undefined && typeof body.reasoningLevel !== 'string') {
                return send(response, 400, { error: 'reasoningLevel must be a string' })
              }
              modelOverride = level ? { ...parsed, reasoningLevel: level } : parsed
            }
            const controller = new AbortController()
            response.on('close', () => {
              if (!response.writableEnded) controller.abort()
            })
            try {
              const outcome = await runAppServerPrompt({
                workspacePath: appCwd,
                prompt,
                askTimeoutMs: resolved.askTimeoutMs,
                summaryBackstopMs: resolved.summaryBackstopMs,
                modelOverride,
                backendOptions: {
                  entryPath: resolved.appServerEntry || undefined,
                  nodeBin: resolved.appServerNode || undefined,
                  modelPin: resolved.appServerModel || undefined,
                  modelReasoningLevel: resolved.appServerReasoningLevel || undefined,
                },
                signal: controller.signal,
              })
              send(response, 200, { ...outcome, backend: 'app-server' })
            } catch (error) {
              send(response, 200, {
                status: 'error',
                error: error.code ? `${error.code}: ${error.message}` : (error.message || 'unknown app-server failure'),
                elapsedMs: null,
                backend: 'app-server',
              })
            }
            return
          }
          if (backend === 'cli') {
            // 显式拒绝而不是偷偷回落到 CDP：调用方选 cli 就是为了不碰 ZCode 窗口，
            // 回落会把「界面里的答案」冒充成「无头进程的答案」。
            if (resolved.cliEnabled === false) {
              return send(response, 200, {
                status: 'error',
                error: 'cli-disabled: the CLI backend is turned off (cliEnabled: false)',
                elapsedMs: null,
                backend: 'cli',
              })
            }
            // `--cwd` 决定 CLI 看得见哪个项目。工具路径有宿主的 request.cwd
            // （父代理工作目录），HTTP 路径没有这层信息：宿主进程自己的 cwd 是
            // 桌面版的 launch-root，一个空目录。所以这里必须由调用方显式给。
            let cliCwd = process.cwd()
            if (body.cwd !== undefined) {
              if (typeof body.cwd !== 'string' || body.cwd.length === 0 || !isAbsolute(body.cwd)) {
                return send(response, 400, { error: 'cwd must be an absolute path' })
              }
              let stat
              try {
                stat = statSync(body.cwd)
              } catch {
                return send(response, 400, { error: `cwd does not exist: ${body.cwd}` })
              }
              if (!stat.isDirectory()) {
                return send(response, 400, { error: `cwd is not a directory: ${body.cwd}` })
              }
              cliCwd = body.cwd
            }
            // 会话决定模型，而且每个 DSH 会话该用哪条 ZCode 会话不一样：调用方可以
            // 在 body 里点一条，否则按工作目录认领 ZCode 里在同目录干活的那条会话。
            const bodySession = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
            const cliSessionId = bodySession || resolved.cliSessionId || resolveSessionForCwd(cliCwd)?.id || undefined
            // 客户端中途走了就别让 CLI 跑满 cliTimeoutMs：CLI 调用是全局串行的，
            // 一次被放弃的请求会把后面所有 subagent_zcode_cli 一起堵住。
            const controller = new AbortController()
            response.on('close', () => {
              if (!response.writableEnded) controller.abort()
            })
            try {
              const outcome = await runCliPrompt({
                entryPath: resolved.cliEntry || undefined,
                cwd: cliCwd,
                timeoutMs: resolved.cliTimeoutMs,
                sessionId: cliSessionId,
                signal: controller.signal,
              }, prompt)
              // 与工具路径对齐：退出码 0 但一个字都没印，不算答案。CLI 有时把
              // 结论写进 stderr，直接回 `{status:'ok', text:''}` 会让调用方以为
              // 它答了「空」。
              if (!String(outcome?.text ?? '').trim()) {
                return send(response, 200, {
                  status: 'error',
                  error: 'cli-empty-output: the cli printed no answer (the reason is usually in stderr)',
                  elapsedMs: outcome?.elapsedMs ?? null,
                  backend: 'cli',
                })
              }
              send(response, 200, { ...outcome, backend: 'cli' })
            } catch (error) {
              send(response, 200, {
                status: 'error',
                error: error.code ? `${error.code}: ${error.message}` : (error.message || 'unknown cli failure'),
                elapsedMs: null,
                backend: 'cli',
              })
            }
            return
          }
          try {
            send(response, 200, await ask(resolved, prompt, { ensureRunning }))
          } catch (error) {
            send(response, 200, {
              status: 'error',
              error: error.code ? `${error.code}: ${error.message}` : (error.message || 'unknown ask failure'),
              elapsedMs: null,
            })
          }
        },
      }),
      `zcode-native: POST ${ASK_ROUTE}`,
    )

    // GET/POST /channels —— 通道策略的读写入口。
    //
    // 注册成**一条** exact 路由而不是两条：宿主的 webServer 对重复的
    // (kind, path) 直接抛错（路由表是组合层契约，撞了就是配置错了），
    // 所以 GET 与 POST 必须共用一个 path，handler 内部按 method 分派。
    //
    // loopback-only：策略决定「agent 能用哪条通道」，能让局域网里的机器改它
    // 就等于能让它们改 agent 的行为，不行。
    ctx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: CHANNELS_ROUTE,
        handler: async (request, response) => {
          const method = request.method
          if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
            return send(response, 405, { error: 'GET or POST only' })
          }
          if (!isLoopback(request.socket?.remoteAddress)) {
            return send(response, 403, { error: 'loopback only' })
          }
          if (method === 'GET' || method === 'HEAD') {
            return send(response, 200, policyView())
          }
          let body
          try {
            body = JSON.parse((await readRequestBody(request, MAX_BODY_BYTES)) || '{}')
          } catch (error) {
            if (error.code === 'too-large') {
              return send(response, 413, { error: `body exceeds ${MAX_BODY_BYTES} bytes` })
            }
            return send(response, 400, { error: 'invalid JSON body' })
          }
          let committed
          try {
            committed = commitPolicy(body)
          } catch (error) {
            // 写盘失败：内存态保持原样（commitPolicy 先落盘再改内存态），
            // 把真实原因报出来，而不是回一个「成功」骗调用方。
            return send(response, 500, { error: `cannot persist channel policy: ${error.message}` })
          }
          if (!committed.ok) {
            return send(response, 400, { error: committed.error })
          }
          send(response, 200, policyView())
        },
      }),
      `zcode-native: GET/POST ${CHANNELS_ROUTE}`,
    )
  })

  // ---- M4: ZCode 作为原生子代理后端 ----------------------------------------
  //
  // provider 与工具都走 ctx.inject：subagents / tools 在本插件 apply 时未就绪，
  // 直接 ctx.get 会拿到 undefined（M0 的 webServer 已踩过同一个坑）。
  const provider = new ZcodeSubagentProvider(ZCODE_PROVIDER_NAME, {
    debugPort: resolved.debugPort,
    askTimeoutMs: resolved.askTimeoutMs,
    // ask() 在 attach 失败时会调它：找到本地 ZCode 并用调试端口启动，然后重连。
    // provider.start() 会把 options 原样透传给 ask，所以这里加一个键就够了。
    ensureRunning,
  })

  // CLI 后端：ZCode 3.17.2 在 macOS 上关掉了 CDP，这是同一台机器上另一条可用
  // 通道——驱动 ZCode 自带的无头 CLI（`Resources/glm/zcode.cjs`）。两条后端并存，
  // 模型按需挑 `subagent_zcode`（驱动窗口）或 `subagent_zcode_cli`（无头进程）。
  // 关掉 cliEnabled 就只剩 CDP 后端，与加这个功能之前完全一致。
  const cliProvider = resolved.cliEnabled
    ? new ZcodeCliSubagentProvider(ZCODE_CLI_PROVIDER_NAME, {
      entryPath: resolved.cliEntry || undefined,
      timeoutMs: resolved.cliTimeoutMs,
      sessionId: resolved.cliSessionId || undefined,
    })
    : null

  // app-server 后端：常驻 `zcode app-server --stdio` JSON-RPC 后端。它不需要
  // 调试端口、不需要 ZCode 窗口，而且按工作目录**复用同一个会话**（第二次派活
  // 是同一条对话的下一个回合）。后端进程是插件级单例：首次派活时拉起，常驻到
  // 插件卸载；意外死掉后下次派活自动重拉。
  const appServerProvider = resolved.appServerEnabled
    ? new ZcodeAppServerSubagentProvider(ZCODE_APP_SERVER_PROVIDER_NAME, {
      askTimeoutMs: resolved.askTimeoutMs,
      summaryBackstopMs: resolved.summaryBackstopMs,
      backendOptions: {
        entryPath: resolved.appServerEntry || undefined,
        nodeBin: resolved.appServerNode || undefined,
        modelPin: resolved.appServerModel || undefined,
        modelReasoningLevel: resolved.appServerReasoningLevel || undefined,
      },
    })
    : null

  // 插件卸载时关掉常驻后端。
  //
  // 后端是**插件级单例**的子进程：不关的话它会变成孤儿进程留在机器上
  // （它不随宿主进程退出）。effect 的返回值就是 disposer，宿主卸载插件时会调它。
  ctx.effect(
    () => () => {
      // close() 里的 kill 是同步的，所以这里不必 await。
      void resetAppServerBackend()
    },
    'zcode-native: close the app-server backend',
  )

  // startActivation 的 prompt/parent 从 0.2.1-rc.2 起就在 spec 顶层（破坏性
  // 变更，见宿主 upgrade-guide）；嵌套 request 是 ≤0.2.1-rc.1 的旧形状。
  // 两处都传：新宿主忽略多余的 request，老宿主忽略多余的顶层字段。不要删掉
  // 任何一边，否则会在跨版本升级时整条派活断裂。
  ctx.inject(['subagents', 'tools'], (subCtx) => {
    // 先 provider 后工具：工具的 execute 要 startActivation，而它会
    // expectProvider 查表，provider 不在册就直接 UNKNOWN_PROVIDER。
    ctx.effect(
      () => subCtx.subagents.registerProvider(provider),
      `zcode-native: subagent provider "${ZCODE_PROVIDER_NAME}"`,
    )
    if (cliProvider) {
      ctx.effect(
        () => subCtx.subagents.registerProvider(cliProvider),
        `zcode-native: subagent provider "${ZCODE_CLI_PROVIDER_NAME}"`,
      )
    }
    if (appServerProvider) {
      ctx.effect(
        () => subCtx.subagents.registerProvider(appServerProvider),
        `zcode-native: subagent provider "${ZCODE_APP_SERVER_PROVIDER_NAME}"`,
      )
    }

    const definition = defineTool({
      name: ZCODE_TOOL_NAME,
      description:
        `Delegate a self-contained task to ZCode — the Z.ai desktop coding agent — and return its answer. `
        + `ZCode runs in its own app, on whatever project it currently has open, and does not see this conversation, `
        + `so the prompt must be complete on its own. It cannot receive follow-up messages: the completion notice carries its final answer. `
        + `Requires the ZCode app to be running with remote debugging enabled; delegations are serialized because ZCode has a single composer.`,
      parameters: {
        description: {
          type: 'string',
          required: true,
          description: 'A short (3-5 word) description of the delegated task, for display.',
        },
        prompt: {
          type: 'string',
          required: true,
          description: 'The complete, self-contained task for ZCode. It does not share this conversation context, so include everything it needs — file paths, the repo, and what "done" looks like.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'activation' },
            subagentId: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: `started subagent ${value.subagentId}` }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec.agent
        if (!parent) throw new Error(`${ZCODE_TOOL_NAME} requires a calling agent (exec.agent was undefined)`)
        exec.signal.throwIfAborted()
        // 刻意不传 cwd：ZCode 只认自己打开的项目，传一个它不会用的目录是假支持。
        // 也不传 agentPreset/agentOptions/outputSchema/maxDepth —— provider 的
        // capabilities 全 false（外部后端），传了 assertCapabilities 直接抛。
        const activation = await subCtx.subagents.startActivation({
          provider: ZCODE_PROVIDER_NAME,
          label: args.description,
          prompt: [{ type: 'text', text: args.prompt }],
          parent,
          request: { prompt: [{ type: 'text', text: args.prompt }], parent },
          signal: exec.signal,
          delivery: 'parent',
        })
        return { kind: 'activation', subagentId: activation.childId }
      },
    })

    ctx.effect(
      () => subCtx.tools.register(definition),
      `zcode-native: tool "${ZCODE_TOOL_NAME}"`,
    )

    // ---- CLI 后端工具 ------------------------------------------------------
    //
    // 与 subagent_zcode 的区别是通道，不是语义：同样是「派一个自包含任务，拿一段
    // 最终文本」。CLI 后端不碰 ZCode 窗口，所以不受「ZCode 停在哪个会话」影响，
    // 但每次都是新会话（拿不到续聊），而且必须先 `zcode login` 过。
    if (cliProvider) {
      const cliDefinition = defineTool({
        name: ZCODE_CLI_TOOL_NAME,
        description:
          `Delegate a self-contained task to ZCode through its bundled CLI and return the answer. `
          + `Unlike ${ZCODE_TOOL_NAME} this needs no debug port and no ZCode window: it starts a headless `
          + `node <ZCode>/Resources/glm/zcode.cjs -p <prompt> process per dispatch, in the workspace directory. `
          + `Each dispatch is a new CLI session (no follow-ups) and requires a prior \`zcode login\` in that ZCode install. `
          + `Dispatches are serialized because every CLI run shares one local database.`,
        parameters: {
          description: {
            type: 'string',
            required: true,
            description: 'A short (3-5 word) description of the delegated task, for display.',
          },
          prompt: {
            type: 'string',
            required: true,
            description: 'The complete, self-contained task for ZCode. It does not share this conversation context, so include everything it needs — file paths, the repo, and what "done" looks like.',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'activation' },
              subagentId: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: `started subagent ${value.subagentId}` }],
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const parent = exec.agent
          if (!parent) throw new Error(`${ZCODE_CLI_TOOL_NAME} requires a calling agent (exec.agent was undefined)`)
          exec.signal.throwIfAborted()
          const activation = await subCtx.subagents.startActivation({
            provider: ZCODE_CLI_PROVIDER_NAME,
            label: args.description,
            prompt: [{ type: 'text', text: args.prompt }],
            parent,
            request: { prompt: [{ type: 'text', text: args.prompt }], parent },
            signal: exec.signal,
            delivery: 'parent',
          })
          return { kind: 'activation', subagentId: activation.childId }
        },
      })

      ctx.effect(
        () => subCtx.tools.register(cliDefinition),
        `zcode-native: tool "${ZCODE_CLI_TOOL_NAME}"`,
      )
    }

    // ---- app-server 后端工具 ----------------------------------------------
    //
    // 与 subagent_zcode / subagent_zcode_cli 的区别是通道，不是语义：同样是
    // 「派一个自包含任务，拿一段最终文本」。这条通道不需要调试端口，也不需要
    // ZCode 窗口；它按工作目录复用同一条 ZCode 会话，所以后续派活是同一条对话
    // 的下一个回合。长任务超时时不会硬停，而是先请 ZCode 总结并暂停。
    if (appServerProvider) {
      const appServerDefinition = defineTool({
        name: ZCODE_APP_SERVER_TOOL_NAME,
        description:
          `Delegate a self-contained task to ZCode through its persistent app-server backend and return the answer. `
          + `Unlike ${ZCODE_TOOL_NAME} this needs no debug port and no ZCode window: it keeps one headless `
          + `\`zcode app-server --stdio\` JSON-RPC backend alive and reuses one ZCode session per workspace, so a `
          + `later dispatch continues the same conversation. A long task that exceeds the timeout is not killed: `
          + `ZCode is asked to summarise its progress and pause, and only if no summary arrives is the turn stopped. `
          + `The delegated task must be self-contained — ZCode does not see this conversation.`,
        parameters: {
          description: {
            type: 'string',
            required: true,
            description: 'A short (3-5 word) description of the delegated task, for display.',
          },
          prompt: {
            type: 'string',
            required: true,
            description: 'The complete, self-contained task for ZCode. It does not share this conversation context, so include everything it needs — file paths, the repo, and what "done" looks like.',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'activation' },
              subagentId: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: `started subagent ${value.subagentId}` }],
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const parent = exec.agent
          if (!parent) throw new Error(`${ZCODE_APP_SERVER_TOOL_NAME} requires a calling agent (exec.agent was undefined)`)
          exec.signal.throwIfAborted()
          const activation = await subCtx.subagents.startActivation({
            provider: ZCODE_APP_SERVER_PROVIDER_NAME,
            label: args.description,
            prompt: [{ type: 'text', text: args.prompt }],
            parent,
            request: { prompt: [{ type: 'text', text: args.prompt }], parent },
            signal: exec.signal,
            delivery: 'parent',
          })
          return { kind: 'activation', subagentId: activation.childId }
        },
      })

      ctx.effect(
        () => subCtx.tools.register(appServerDefinition),
        `zcode-native: tool "${ZCODE_APP_SERVER_TOOL_NAME}"`,
      )
    }

    // ---- 启动 ZCode（issue #1）-------------------------------------------
    //
    // 派活前 ZCode 必须已经在跑、而且带着 --remote-debugging-port。以前这一步是
    // 用户手动做的（退出 ZCode → 终端里带参数重启），Windows 上尤其别扭。这个
    // 工具让「在会话里让 ZCode 跑起来」成为一次正常调用：用户说一句、模型调一次，
    // 之后再 subagent_zcode 就有后端了。ask() 另有同一条兜底（autoLaunch）。
    const launchDefinition = defineTool({
      name: ZCODE_LAUNCH_TOOL_NAME,
      description:
        `Find the local ZCode app and start it with the remote debugging port this plugin drives, then wait until `
        + `ZCode answers on that port. Use it when ZCode is not running, or after a dispatch failed because nothing `
        + `answered on 127.0.0.1:${resolved.debugPort}. It reuses an already-wired instance. `
        + `A ZCode that is running WITHOUT the debug port cannot be fixed by starting a second copy (Electron focuses `
        + `the first one), so pass restart:true to quit it and relaunch — that loses unsaved work in ZCode.`,
      parameters: {
        restart: {
          type: 'boolean',
          description: 'Quit a running ZCode that has no debug port and relaunch it. Unsaved work in ZCode is lost.',
        },
        executablePath: {
          type: 'string',
          description: 'Explicit ZCode executable path, when auto-discovery misses it (e.g. C:\\Program Files\\ZCode\\ZCode.exe).',
        },
        plainFallback: {
          type: 'boolean',
          description: 'When the debug port cannot be opened (version-no-cdp, or the port times out), start ZCode again with no arguments at all, so the window is available for manual dispatch via zcode_dispatch_checklist. CDP stays down. Default false.'
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            launched: { type: 'boolean', required: true },
            alreadyRunning: { type: 'boolean', required: true },
            restarted: { type: 'boolean', required: true },
            port: { type: 'number', required: true },
            executablePath: { type: 'string' },
            browser: { type: 'string' },
            plainFallback: { type: 'boolean' },
            fallbackReason: { type: 'string' },
            version: { type: 'string' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.plainFallback
            ? `started ZCode WITHOUT the debug port${value.version ? ` (version ${value.version} — ${value.fallbackReason || 'unknown'})` : ` (${value.fallbackReason || 'unknown'})`}`
              + ' — CDP is down; the window is open for manual dispatch via zcode_dispatch_checklist'
            : value.alreadyRunning
            ? `ZCode already answers on 127.0.0.1:${value.port}${value.browser ? ` (${value.browser})` : ''}`
            : `started ZCode with CDP on 127.0.0.1:${value.port}${value.browser ? ` (${value.browser})` : ''}`
              + `${value.restarted ? ' — the previous instance was quit and relaunched' : ''}`
              + `${value.executablePath ? `\nexecutable: ${value.executablePath}` : ''}`,
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        const outcome = await launch({
          ...launcher,
          executablePath: typeof args.executablePath === 'string' && args.executablePath.length > 0
            ? args.executablePath
            : launcher.executablePath,
          restart: args.restart === true,
          plainFallback: args.plainFallback === true,
        })
        return {
          launched: outcome.launched === true,
          alreadyRunning: outcome.alreadyRunning === true,
          restarted: outcome.restarted === true,
          port: outcome.port,
          executablePath: outcome.executablePath ?? '',
          browser: outcome.browser ?? '',
          plainFallback: outcome.plainFallback === true,
          fallbackReason: typeof outcome.fallbackReason === 'string' ? outcome.fallbackReason : '',
          version: typeof outcome.version === 'string' ? outcome.version : ''
        }
      },
    })

    ctx.effect(
      () => subCtx.tools.register(launchDefinition),
      `zcode-native: tool "${ZCODE_LAUNCH_TOOL_NAME}"`,
    )

    // 第三条路：前两条（CDP / 内置 CLI）都要机器条件，够不到时退回人工清单。
    // 这里不新增 provider：拿回清单的是父代理自己，没必要造一个假装干活的子代理。
    const checklistDefinition = defineTool({
      name: ZCODE_CHECKLIST_TOOL_NAME,
      description:
        `Hand back the manual procedure for driving ZCode when neither automated backend can serve you: `
        + `no debug port (${ZCODE_TOOL_NAME} cannot reach ZCode), or the CLI has no model it can use `
        + `(${ZCODE_CLI_TOOL_NAME} reports [1113] / "Select a model"). The text carries the channel check `
        + `(call ${ZCODE_CHANNELS_TOOL_NAME} first and work through the enabled channels in policy order), `
        + `the DOM project guard, the composer and answer selectors that actually work, and the failure `
        + `modes measured on ZCode 3.17.2. Follow it together with the user instead of retrying the same call.`,
      parameters: {
        reason: {
          type: 'string',
          description: 'Why the automated paths are unavailable, e.g. "CDP port 9222 refuses connections".',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'checklist' },
            guide: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.guide }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        return {
          kind: 'checklist',
          guide: checklistFor({ reason: args.reason }),
        }
      },
    })

    ctx.effect(
      () => subCtx.tools.register(checklistDefinition),
      `zcode-native: tool "${ZCODE_CHECKLIST_TOOL_NAME}"`,
    )

    // ---- 通道策略感知入口（zcode_dispatch）--------------------------------
    //
    // 这是**默认**派发入口：读当前策略，选中优先级最高且被启用的那条通道，
    // 然后按那条通道派活。既有四个工具保留为「就用这条通道」的显式 override。
    //
    // 刻意**不做**跨通道的异步自动回退：子代理 activation 是异步的
    // （startActivation 立刻返回 subagentId，答案稍后经子代理框架回投），
    // 工具内无法 await 到某条通道失败再换下一条。优先级因此只决定
    // 「激活哪一条」；激活后那条通道若失败，走 provider 里既有的
    // withChecklistHint() 提示 agent 转人工清单（manual 通道）。
    const dispatchDefinition = defineTool({
      name: ZCODE_DISPATCH_TOOL_NAME,
      description:
        `Delegate a self-contained task to ZCode through the channel the user configured — this is the DEFAULT way `
        + `to reach ZCode. The plugin keeps a channel policy with four channels: app-server (a persistent headless `
        + `ZCode backend that reuses one session per workspace), cdp (drives the ZCode window), cli (headless ZCode `
        + `CLI), and manual (a checklist the agent follows together with the user). The policy has an order `
        + `(priority) plus per-channel enabled flags; this tool activates the highest-priority channel that is enabled `
        + `and reports which one it picked. If every channel is disabled it returns kind=no-channel, and you must ask `
        + `the user to enable one instead of picking one yourself. Before you dispatch, call ${ZCODE_CHANNELS_TOOL_NAME} `
        + `to read the live order and enabled set — the order lives in the user's policy, so never assume it from memory. `
        + `Use ${ZCODE_TOOL_NAME} / ${ZCODE_CLI_TOOL_NAME} / `
        + `${ZCODE_APP_SERVER_TOOL_NAME} / ${ZCODE_CHECKLIST_TOOL_NAME} only when the user explicitly asks for that `
        + `one channel.`,
      parameters: {
        description: {
          type: 'string',
          required: true,
          description: 'A short (3-5 word) description of the delegated task, for display.',
        },
        prompt: {
          type: 'string',
          required: true,
          description: 'The complete, self-contained task for ZCode. It does not share this conversation context, so include everything it needs — file paths, the repo, and what "done" looks like.',
        },
      },
      output: {
        // 三种结局各是一支 oneOf 分支，kind 是判别字段：宿主按 JSON Schema
        // 子集校验返回值，三支必须**恰好命中一支**。
        schema: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'activation' },
                channel: { type: 'string', required: true, enum: ['app-server', 'cdp', 'cli'] },
                subagentId: { type: 'string', required: true },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'checklist' },
                channel: { type: 'string', required: true, const: 'manual' },
                guide: { type: 'string', required: true },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'no-channel' },
                channel: { type: 'null', required: true },
                error: { type: 'string', required: true },
              },
            },
          ],
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.kind === 'activation'
            ? `started subagent ${value.subagentId} on the ${value.channel} channel`
            : value.kind === 'checklist'
              ? value.guide
              : `no ZCode channel is enabled: ${value.error}`,
        }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec.agent
        if (!parent) throw new Error(`${ZCODE_DISPATCH_TOOL_NAME} requires a calling agent (exec.agent was undefined)`)
        exec.signal.throwIfAborted()
        const selected = resolveChannel(policy)
        if (selected === null) {
          // 一条都没启用：**不替用户挑一条**。让 agent 去告诉用户去开通道。
          return { kind: 'no-channel', channel: null, error: 'no channel is enabled' }
        }
        if (selected === 'manual') {
          return {
            kind: 'checklist',
            channel: 'manual',
            guide: checklistFor({ reason: 'channel policy selected manual dispatch' }),
          }
        }
        const providerName = CHANNEL_PROVIDERS[selected]
        // 策略说「用 cli」但插件配置把 CLI 后端关了（cliEnabled: false）时，
        // provider 根本没注册，startActivation 会报 UNKNOWN_PROVIDER。
        // 与其让宿主抛一个看不懂的错，不如说清楚是哪两处配置打架了。
        if (selected === 'cli' && !cliProvider) {
          throw new Error(
            'the cli channel is selected by the channel policy but the CLI backend is turned off '
            + '(cliEnabled: false) — enable the CLI backend or pick another channel',
          )
        }
        if (selected === 'app-server' && !appServerProvider) {
          throw new Error(
            'the app-server channel is selected by the channel policy but the app-server backend is turned off '
            + '(appServerEnabled: false) — enable the app-server backend or pick another channel',
          )
        }
        const activation = await subCtx.subagents.startActivation({
          provider: providerName,
          label: args.description,
          prompt: [{ type: 'text', text: args.prompt }],
          parent,
          request: { prompt: [{ type: 'text', text: args.prompt }], parent },
          signal: exec.signal,
          delivery: 'parent',
        })
        return { kind: 'activation', channel: selected, subagentId: activation.childId }
      },
    })

    ctx.effect(
      () => subCtx.tools.register(dispatchDefinition),
      `zcode-native: tool "${ZCODE_DISPATCH_TOOL_NAME}"`,
    )

    // ---- 会话侧读写策略（zcode_channels）----------------------------------
    //
    // 与 POST /channels 走**同一套**校验/合并/落盘逻辑（lib/channels.js +
    // 上面的 commitPolicy），所以「网页改的」与「会话改的」永远是同一份策略。
    const channelsDefinition = defineTool({
      name: ZCODE_CHANNELS_TOOL_NAME,
      description:
        `Read or update the ZCode channel policy — which channels the agent may use (app-server / cdp / cli / `
        + `manual) and in which priority order. Call it with no arguments to read the current policy, or pass order and/or `
        + `enabled to change it; the change is persisted immediately and shows up in the sidebar selector. `
        + `Use this when the user asks which channel is active, or says something like "use the CLI from now on" `
        + `or "put manual dispatch first".`,
      parameters: {
        order: {
          type: 'array',
          items: { type: 'string', enum: [...CHANNEL_IDS] },
          description: 'The four channel ids in priority order (highest priority first). Must list each of app-server, cdp, cli and manual exactly once.',
        },
        enabled: {
          type: 'object',
          additionalProperties: false,
          properties: {
            'app-server': { type: 'boolean', description: 'Allow the app-server channel (persistent headless ZCode backend).' },
            cdp: { type: 'boolean', description: 'Allow the CDP channel (drives the ZCode window).' },
            cli: { type: 'boolean', description: 'Allow the CLI channel (headless ZCode CLI).' },
            manual: { type: 'boolean', description: 'Allow the manual dispatch channel (checklist).' },
          },
          description: 'Which channels the agent may use. Omitted channels keep their current value.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            order: { type: 'array', required: true, items: { type: 'string', enum: [...CHANNEL_IDS] } },
            enabled: {
              type: 'object',
              required: true,
              additionalProperties: false,
              properties: {
                'app-server': { type: 'boolean', required: true },
                cdp: { type: 'boolean', required: true },
                cli: { type: 'boolean', required: true },
                manual: { type: 'boolean', required: true },
              },
            },
            selected: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `channels: ${value.order.join(' > ')} | enabled: `
            + `${value.order.filter((id) => value.enabled[id]).join(', ') || 'none'} | active: `
            + `${value.selected ?? 'none'}`,
        }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        // 两个都没传 = 读当前策略（GET 语义）。
        if (args.order === undefined && args.enabled === undefined) {
          const view = policyView()
          return { order: view.order, enabled: view.enabled, selected: view.selected }
        }
        const committed = commitPolicy({ order: args.order, enabled: args.enabled })
        if (!committed.ok) {
          // 校验不过要**报错**，不能返回一份看着像成功的策略。
          throw new Error(`invalid channel policy: ${committed.error}`)
        }
        const view = policyView()
        return { order: view.order, enabled: view.enabled, selected: view.selected }
      },
    })

    ctx.effect(
      () => subCtx.tools.register(channelsDefinition),
      `zcode-native: tool "${ZCODE_CHANNELS_TOOL_NAME}"`,
    )
  })
}
