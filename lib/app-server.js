/**
 * dsh-zcode-native — the app-server backend (host side).
 *
 * ZCode ships a JSON-RPC backend that speaks line-delimited JSON over stdio:
 *
 *     node <ZCode>/resources/glm/zcode.cjs app-server --stdio
 *
 * It needs no GUI and no debug port, so it works on the ZCode builds where CDP
 * is refused (3.17.2+). Unlike the one-shot CLI channel it is a **persistent**
 * backend: it holds sessions, streams events, and can stop a running turn.
 *
 * Wire format (verified against the live backend and cross-checked with
 * `.dsh/ref/zcode-acp-main/docs/PROTOCOL.md`):
 *
 *   - line-delimited JSON, **no `jsonrpc` field**
 *   - `{ id, no method }`            → Response
 *   - `{ id, method }`               → Request (either direction)
 *   - `{ method, no id }`            → Notification (either direction)
 *   - errors: `{ id, error: { message, code } }`
 *
 * This module owns:
 *
 *   - the stdio JSON-RPC transport (line framing, id allocation, a pending
 *     request map, notification dispatch, server→client request handling);
 *   - the **plugin-level singleton** backend process (lazily spawned, kept
 *     alive, restarted when it dies unexpectedly);
 *   - the **session map** (`~/.dsh/dsh-zcode-native/app-server-sessions.json`),
 *     one persistent ZCode session per workspace directory, written atomically;
 *   - the **three-level timeout** ladder: normal completion → graceful
 *     "summarise and pause" → hard stop plus a re-sent summary;
 *   - the **interaction policy**: an unexpected permission/user-input request
 *     is denied automatically (never left hanging).
 *
 * The design reference for this channel is the public project
 * `william0wang/zcode-acp` (Apache-2.0) — the protocol facts were taken from
 * its `docs/PROTOCOL.md`, and the transport shape from its
 * `src/backend/jsonrpc-child.ts`. This file is a zero-dependency rewrite in
 * plain ESM: no code was copied from it, and none of its dependencies
 * (@agentclientprotocol/sdk, TypeScript, vitest) were adopted.
 *
 * @module dsh-zcode-native/app-server
 */
import { spawn as spawnProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, platform as osPlatform } from 'node:os'
import { dirname, join, win32 as pathWin32 } from 'node:path'
import { builtinProviderConfigPath, candidateCliEntries } from './cli.js'

/** How long a single JSON-RPC request may take before it is given up on. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30000

/** The longest stdout line the transport will buffer before giving up on it. */
export const MAX_LINE_BYTES = 4 * 1024 * 1024

/** How long the backend may take to boot and answer the `session/list` handshake. */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 60000

/** How long a graceful summary may take after the summary prompt was queued. */
export const DEFAULT_SUMMARY_BACKSTOP_MS = 120000

/** The fixed summary prompt — the user's own wording, verbatim. */
export const SUMMARY_PROMPT = '请总结当前进度并暂停执行'

/** Where the session map lives, relative to the user's home directory. */
export const SESSION_MAP_RELATIVE_PATH = Object.freeze([
  '.dsh', 'dsh-zcode-native', 'app-server-sessions.json',
])

/** Error with a stable machine code (app-server-*). */
export class AppServerError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AppServerError'
    this.code = code
  }
}

/**
 * The session map's absolute path.
 *
 * @param {string} [home] - override the home directory (tests).
 * @returns {string}
 */
export function sessionMapPath(home = homedir()) {
  return join(home, ...SESSION_MAP_RELATIVE_PATH)
}

/**
 * Read the session map. A missing or broken file reads as an empty map — the
 * plugin must survive a corrupt user file by starting a fresh session.
 *
 * @param {string} [file] - map file path.
 * @returns {{ ok: true, map: Record<string, object> } | { ok: false, error: string }}
 */
export function loadSessionMap(file = sessionMapPath()) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, map: {} }
    return { ok: false, error: `session map unreadable (${error?.message ?? error})` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { ok: false, error: `session map is not valid JSON (${error?.message ?? error})` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'session map is not an object' }
  }
  const map = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const sessionId = typeof value.sessionId === 'string' ? value.sessionId.trim() : ''
    if (!sessionId) continue
    map[key] = {
      sessionId,
      createdAt: Number(value.createdAt) || 0,
      updatedAt: Number(value.updatedAt) || 0,
    }
  }
  return { ok: true, map }
}

/**
 * Write the session map **atomically**: a temp file next to the target, then a
 * rename. A crash mid-write leaves the old map intact instead of a truncated
 * one that would strand every workspace's session.
 *
 * @param {Record<string, object>} map
 * @param {string} [file]
 * @returns {void}
 */
export function saveSessionMap(map, file = sessionMapPath()) {
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(map, null, 2)}\n`, 'utf8')
  try {
    renameSync(temp, file)
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {
      /* the temp file is already gone */
    }
    throw error
  }
}

/**
 * Candidate Node binaries for the backend process, most likely first.
 *
 * ZCode's backend hard-depends on `node:sqlite` (Node 22+) and `node:sea`
 * (statically imported by the 4.0 CLI), so a bare `node` from PATH is not
 * necessarily good enough. The plugin's own runtime comes first: the host
 * ships a modern Node, and a GUI-launched plugin is exactly the case where
 * `node` is missing from PATH.
 *
 * This is an **ordered preference list**: the backend tries each entry in turn
 * and moves on when one fails to start (see `AppServerBackend.ensureStarted`).
 *
 * @param {{ platform?: string, env?: object }} [options]
 * @returns {string[]}
 */
export function nodeBinaryCandidates(options = {}) {
  const platform = options.platform ?? osPlatform()
  const env = options.env ?? process.env
  const out = []
  if (typeof env.ZCODE_NODE === 'string' && env.ZCODE_NODE.length > 0) out.push(env.ZCODE_NODE)
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
    out.push(join(programFiles, 'nodejs', 'node.exe'))
  } else {
    out.push('/opt/homebrew/bin/node', '/usr/local/bin/node')
  }
  out.push(process.execPath)
  const seen = new Set()
  return out.filter((candidate) => {
    if (!candidate || seen.has(candidate)) return false
    seen.add(candidate)
    return true
  })
}

/**
 * Find `zcode.cjs`. Delegates to the CLI channel's own discovery so both
 * channels agree on where ZCode lives — no second candidate table.
 *
 * @param {{ entryPath?: string, platform?: string, env?: object, home?: string }} [options]
 * @param {{ exists?: Function }} [deps]
 * @returns {{ entryPath: string, searched: string[] }}
 * @throws {AppServerError} `app-server-not-found`
 */
export function resolveAppServerEntry(options = {}, deps = {}) {
  const exists = deps.exists ?? existsSync
  const platform = options.platform ?? osPlatform()
  if (typeof options.entryPath === 'string' && options.entryPath.length > 0) {
    if (exists(options.entryPath)) return { entryPath: options.entryPath, searched: [options.entryPath] }
    throw new AppServerError(
      'app-server-not-found',
      `zcode app-server: no zcode.cjs at the configured path (${options.entryPath})`,
    )
  }
  const searched = candidateCliEntries({ ...options, platform })
  for (const candidate of searched) {
    if (exists(candidate)) return { entryPath: candidate, searched }
  }
  throw new AppServerError(
    'app-server-not-found',
    `zcode app-server: could not find zcode.cjs (searched: ${searched.join(', ')})`,
  )
}

/**
 * The provider tables the backend needs, as environment variables.
 *
 * All three are required on 4.0:
 *   - `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` — the built-in model table
 *   - `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` — the user's personal table
 *     (without it, account models fail with "Provider Registry 中不存在 Model")
 *   - `ZCODE_APP_VERSION` — the Start Plan gateway rejects requests without it
 *
 * @param {string} entryPath - the resolved `zcode.cjs`.
 * @param {{ platform?: string, home?: string, appVersion?: string, env?: object }} [options]
 * @param {{ exists?: Function }} [deps]
 * @returns {Record<string, string>}
 */
export function buildBackendEnv(entryPath, options = {}, deps = {}) {
  const exists = deps.exists ?? existsSync
  const platform = options.platform ?? osPlatform()
  const home = options.home ?? homedir()
  const env = { ...(options.env ?? process.env) }

  const builtin = builtinProviderConfigPath(entryPath, platform)
  if (exists(builtin)) env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin

  // The env belongs to that platform's backend, so the personal path must use
  // its separator too — the builtin path already does (builtinProviderConfigPath).
  const personalPath = platform === 'win32' ? pathWin32.join : join
  const personal = personalPath(home, '.zcode', 'v2', 'provider_config.json')
  if (exists(personal)) env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personal

  const appVersion = typeof options.appVersion === 'string' ? options.appVersion.trim() : ''
  if (appVersion) env.ZCODE_APP_VERSION = appVersion

  return env
}

/**
 * One persistent app-server backend process.
 *
 * The transport is deliberately small: a line reader, a pending-request map, a
 * notification fan-out, and an auto-answer path for the server→client requests
 * the backend makes (without an answer the backend hangs).
 */
export class AppServer {
  /**
   * @param {{ entryPath: string, nodeBin?: string, env?: object, cwd?: string,
   *           spawn?: Function, onLog?: Function, requestTimeoutMs?: number }} options
   */
  constructor(options = {}) {
    this.entryPath = options.entryPath
    this.nodeBin = options.nodeBin || nodeBinaryCandidates()[0]
    this.env = options.env ?? process.env
    this.cwd = options.cwd ?? process.cwd()
    this.spawn = options.spawn ?? spawnProcess
    this.onLog = options.onLog ?? (() => {})
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

    this.child = null
    this.nextId = 1
    /** @type {Map<number, { resolve: Function, timer: any }>} */
    this.pending = new Map()
    /** @type {Map<string, Set<Function>>} */
    this.listeners = new Map()
    this.buffer = ''
    this.dead = false
    this.exitInfo = null
    /** Interaction requests we auto-answered, kept for the log + diagnostics. */
    this.autoDenied = []
  }

  /**
   * Spawn the backend process. The process is a plain `node zcode.cjs
   * app-server --stdio` child with piped stdio.
   *
   * @returns {void}
   */
  start() {
    if (this.child) return
    const args = [this.entryPath, 'app-server', '--stdio']
    this.child = this.spawn(this.nodeBin, args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    this.child.on('error', (error) => {
      this.markDead(`spawn failed: ${error?.message ?? error}`)
    })
    this.child.stdin?.on('error', () => {
      this.markDead('stdin closed')
    })
    this.child.stdout?.on('data', (chunk) => this.onStdout(chunk))
    this.child.stderr?.on('data', (chunk) => {
      this.onLog(`app-server stderr: ${String(chunk).trim().slice(0, 300)}`)
    })
    this.child.on('exit', (code, signal) => {
      this.markDead(`backend exited (code=${code} signal=${signal})`)
    })
  }

  /**
   * Split the stdout stream into lines and route each JSON frame.
   *
   * 缓冲区有上限：一个永远不吐换行的后端不该把内存吃光。超限时丢弃这一段
   * 并记一条日志（那一帧本来也解析不出来）。
   */
  onStdout(chunk) {
    this.buffer += String(chunk)
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.onLog(`app-server: dropping an oversized stdout line (>${MAX_LINE_BYTES} bytes)`)
      this.buffer = ''
      return
    }
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '')
      this.buffer = this.buffer.slice(index + 1)
      if (!line.trim()) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        this.onLog(`app-server: unparseable line (${line.slice(0, 120)})`)
        continue
      }
      this.route(message)
    }
  }

  /**
   * Route one inbound frame.
   *
   * @param {object} message
   */
  route(message) {
    const { id, method } = message
    if (id !== undefined && method === undefined) {
      const entry = this.pending.get(id)
      if (!entry) return
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.resolve(message)
      return
    }
    if (id !== undefined && method !== undefined) {
      // A server→client request. Answer it so the backend never waits forever.
      this.answerServerRequest(id, method, message.params ?? {})
      return
    }
    if (method !== undefined) {
      this.emit(method, message.params ?? {})
    }
  }

  /**
   * Answer the server→client requests the backend makes.
   *
   * - `session/requestRuntimePreferences` — newer app-servers block
   *   `session/create` until this is answered; without it, create hangs.
   * - `session/readReplyLanguage` — asked before attachment collection.
   * - `interaction/requestPermission` — **auto-denied** (see the design:
   *   a headless client must never block on a human).
   * - `interaction/requestUserInput` — **auto-rejected**.
   * - `interaction/requestOfficialMcpAuthHeaders` — the official cloud MCP
   *   identity headers. We do not hold that credential, so we decline with
   *   the documented failure reason; those MCP servers then stay unavailable,
   *   which is strictly better than leaving the backend waiting.
   * - `interaction/requestProviderRuntimeHeaders` — the Start Plan captcha
   *   session. Also declined, with the documented `headersApplied:false`
   *   shape, so the turn fails with the backend's own clear error instead of
   *   hanging for its 180 s cap.
   *
   * Anything else gets an error reply, which is better than silence: an
   * unanswered request stalls the backend until its own timeout.
   */
  answerServerRequest(id, method, params) {
    if (method === 'session/requestRuntimePreferences') {
      this.write({ id, result: {
        nativeSearchEnhancementsEnabled: false,
        memoryEnabled: false,
        askUserQuestionAutoResolutionEnabled: false,
      } })
      return
    }
    if (method === 'session/readReplyLanguage') {
      this.write({ id, result: { language: 'zh' } })
      return
    }
    if (method === 'interaction/requestPermission') {
      const deny = (params?.options ?? []).find((option) => option?.kind === 'deny_once')
      this.write({ id, result: { optionId: deny?.optionId ?? 'deny' } })
      this.autoDenied.push({ method, params, at: Date.now() })
      this.onLog(`app-server: auto-denied a permission request (${params?.toolName ?? 'unknown tool'})`)
      this.emit('interaction-denied', { method, params })
      return
    }
    if (method === 'interaction/requestUserInput') {
      this.write({ id, result: { action: 'reject' } })
      this.autoDenied.push({ method, params, at: Date.now() })
      this.onLog('app-server: auto-rejected a user-input request')
      this.emit('interaction-denied', { method, params })
      return
    }
    if (method === 'interaction/requestOfficialMcpAuthHeaders') {
      this.write({ id, result: { ok: false, reason: 'official_auth_unavailable' } })
      this.onLog('app-server: declined the official MCP auth headers (not held by this plugin)')
      return
    }
    if (method === 'interaction/requestProviderRuntimeHeaders') {
      this.write({
        id,
        result: {
          headersApplied: false,
          errorMessage: 'zcode app-server: a headless plugin cannot provide the Start Plan captcha session',
        },
      })
      this.onLog('app-server: declined the provider runtime headers (no captcha session)')
      return
    }
    this.write({ id, error: { code: -32601, message: `unsupported request: ${method}` } })
  }

  /**
   * Subscribe to a notification method.
   *
   * @param {string} method - e.g. `session/event`.
   * @param {(params: object) => void} listener
   * @returns {() => void} unsubscribe
   */
  on(method, listener) {
    let set = this.listeners.get(method)
    if (!set) {
      set = new Set()
      this.listeners.set(method, set)
    }
    set.add(listener)
    return () => {
      set.delete(listener)
      if (set.size === 0) this.listeners.delete(method)
    }
  }

  /** Dispatch a notification to its listeners. */
  emit(method, params) {
    const set = this.listeners.get(method)
    if (!set) return
    for (const listener of [...set]) {
      try {
        listener(params)
      } catch (error) {
        this.onLog(`app-server: listener threw (${error?.message ?? error})`)
      }
    }
  }

  /** Write one frame as a line. */
  write(frame) {
    const stdin = this.child?.stdin
    if (!stdin || stdin.destroyed) return false
    try {
      stdin.write(`${JSON.stringify(frame)}\n`)
      return true
    } catch {
      return false
    }
  }

  /**
   * Send a request and wait for its response.
   *
   * @param {string} method
   * @param {object} [params]
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<{ result?: object, error?: { message?: string, code?: number } }>}
   */
  request(method, params = {}, options = {}) {
    if (this.dead) {
      return Promise.resolve({ error: { message: `zcode app-server: ${this.exitInfo ?? 'backend is dead'}`, code: -1 } })
    }
    const id = this.nextId++
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          resolve({ id, error: { message: `timeout after ${timeoutMs}ms`, code: -1 } })
        }
      }, timeoutMs)
      this.pending.set(id, { resolve, timer })
      if (!this.write({ id, method, params })) {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve({ id, error: { message: 'zcode app-server: the backend pipe is broken', code: -1 } })
      }
    })
  }

  /**
   * Send a fire-and-forget notification (no id, no response). `session/stop`
   * is such a call.
   *
   * @param {string} method
   * @param {object} [params]
   * @returns {boolean} whether the frame was written
   */
  notify(method, params = {}) {
    return this.write({ method, params })
  }

  /** Mark the backend dead and fail every pending request. */
  markDead(reason) {
    if (this.dead) return
    this.dead = true
    this.exitInfo = reason
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.resolve({ error: { message: `zcode app-server: ${reason}`, code: -1 } })
    }
    this.pending.clear()
    this.onLog(`app-server: ${reason}`)
  }

  /** Stop the backend process. */
  async close() {
    const child = this.child
    if (!child) return
    this.dead = true
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.resolve({ error: { message: 'zcode app-server: the backend was closed', code: -1 } })
    }
    this.pending.clear()
    try {
      child.stdin?.end()
    } catch {
      /* the pipe is already gone */
    }
    try {
      child.kill('SIGTERM')
    } catch {
      /* the process is already gone */
    }
    this.child = null
  }
}

/**
 * Parse a model pin of the form `providerId/modelId`.
 *
 * The provider id may itself contain a colon (`account:zai-start-plan`), so the
 * separator is the **first** slash, not the last.
 *
 * @param {string} value - e.g. `account:zai-start-plan/GLM-5.4`.
 * @returns {{ providerId: string, modelId: string }}
 * @throws {AppServerError} `app-model-pin-invalid`
 */
export function parseModelPin(value) {
  if (typeof value !== 'string') {
    throw new AppServerError('app-model-pin-invalid', 'zcode app-server: the model pin must be a string')
  }
  const trimmed = value.trim()
  if (!trimmed) {
    throw new AppServerError('app-model-pin-invalid', 'zcode app-server: the model pin is empty')
  }
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new AppServerError(
      'app-model-pin-invalid',
      `zcode app-server: the model pin must be "providerId/modelId" (got ${JSON.stringify(value)})`,
    )
  }
  const providerId = trimmed.slice(0, slash).trim()
  const modelId = trimmed.slice(slash + 1).trim()
  // modelId 不能只是斜杠（`a//` 不是模型 id）。
  if (!providerId || !modelId || !modelId.replace(/\//g, '').trim()) {
    throw new AppServerError(
      'app-model-pin-invalid',
      `zcode app-server: the model pin must be "providerId/modelId" (got ${JSON.stringify(value)})`,
    )
  }
  return { providerId, modelId }
}

/**
 * Find the current model in a `session/read` payload.
 *
 * The shape of `settings.model` varies between builds, so this looks in the
 * documented place first and then falls back to a walk.
 *
 * @param {object} model - `settings.model` (or the whole payload).
 * @returns {object|null}
 */
export function findCurrentModel(model) {
  if (!model || typeof model !== 'object') return null
  if (model.current && typeof model.current === 'object') return model.current
  let found = null
  ;(function walk(node) {
    if (found || !node || typeof node !== 'object') return
    if (node.current && typeof node.current === 'object'
      && typeof node.current.modelId === 'string') {
      found = node.current
      return
    }
    for (const value of Object.values(node)) walk(value)
  })(model)
  return found
}

/**
 * The plugin-level singleton backend.
 *
 * One process serves every workspace; sessions are per workspace on top of it.
 * The backend is spawned lazily (the first app-server dispatch), kept alive
 * between dispatches, and restarted automatically when it dies unexpectedly.
 */
export class AppServerBackend {
  /**
   * @param {{ entryPath?: string, nodeBin?: string, env?: object, cwd?: string,
   *           spawn?: Function, onLog?: Function, sessionMapFile?: string,
   *           handshakeTimeoutMs?: number, requestTimeoutMs?: number }} [options]
   */
  constructor(options = {}) {
    this.options = options
    this.sessionMapFile = options.sessionMapFile ?? sessionMapPath()
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.server = null
    this.starting = null
    /** @type {{ ok: boolean, reason?: string, at?: number }} */
    this.availability = { ok: false, reason: 'not started yet' }
    this.sessions = new Map()
    /** Session ids already subscribed to the event push (re-subscribing replays history). */
    this.subscribed = new Set()
    /**
     * The configured model pin: `{providerId, modelId, reasoningLevel?}` or null.
     *
     * Parsed from `options.modelPin` (a `providerId/modelId` string). A
     * malformed value is **not** swallowed: it surfaces on the first dispatch
     * as `app-model-pin-invalid`.
     */
    this.modelPin = null
    this.modelPinError = null
    /** The last model the backend saw in effect (best-effort; for /status). */
    this.lastCurrentModel = null
    const rawPin = typeof options.modelPin === 'string' ? options.modelPin.trim() : ''
    if (rawPin) {
      try {
        const parsed = parseModelPin(rawPin)
        const reasoningLevel = typeof options.modelReasoningLevel === 'string'
          ? options.modelReasoningLevel.trim()
          : ''
        this.modelPin = reasoningLevel ? { ...parsed, reasoningLevel } : parsed
      } catch (error) {
        this.modelPinError = error
      }
    }
  }

  /**
   * Resolve the backend's environment (provider tables + app version).
   *
   * @returns {{ entryPath: string, env: object }}
   */
  resolveEnvironment() {
    const { entryPath } = resolveAppServerEntry(this.options, this.options)
    const env = buildBackendEnv(entryPath, this.options, this.options)
    return { entryPath, env }
  }

  /**
   * Start the backend if it is not running, and prove it works with a live
   * `session/list` handshake.
   *
   * A static version gate is deliberately **not** used: the CLI's internal
   * version line (0.14.8 / 0.15 / 0.16) does not map onto the GUI version, so
   * the only reliable test is whether the backend answers.
   *
   * @returns {Promise<{ ok: boolean, reason?: string, sessionId?: string }>}
   */
  async ensureStarted() {
    if (this.server && !this.server.dead) {
      return this.availability
    }
    if (this.starting) return this.starting

    this.starting = (async () => {
      let entryPath
      let env
      try {
        const resolved = this.resolveEnvironment()
        entryPath = resolved.entryPath
        env = resolved.env
      } catch (error) {
        this.availability = { ok: false, reason: error?.message ?? String(error), at: Date.now() }
        return this.availability
      }

      // 候选链是真的链：每个候选都试一次，握手失败就换下一个。
      // 只用第一个候选的话，Node 装在别处（或者那个 Node 太老、带不动
      // node:sqlite）就会整条通道不可用——而后面的候选本来是能用的。
      const candidates = this.options.nodeBin
        ? [this.options.nodeBin]
        : nodeBinaryCandidates({ platform: this.options.platform, env: this.options.env })
      let lastReason = 'no candidate node binary was found'
      for (const nodeBin of candidates) {
        const server = new AppServer({
          entryPath,
          nodeBin,
          env,
          cwd: this.options.cwd,
          spawn: this.options.spawn,
          onLog: this.options.onLog,
          requestTimeoutMs: this.options.requestTimeoutMs,
        })
        try {
          server.start()
        } catch (error) {
          lastReason = `spawn failed: ${error?.message ?? error}`
          this.options.onLog?.(`app-server: ${lastReason} (node: ${nodeBin})`)
          continue
        }
        this.server = server
        // 新的后端进程**没有任何订阅**：不清掉这组 id，subscribe() 就会跳过
        // 「已经订阅过」那条路，于是新进程一条事件都不推——而事件是整个通道
        // 的命根子（回合结束、drain、失败，全靠它）。
        this.subscribed.clear()

        const handshake = await server.request('session/list', {}, { timeoutMs: this.handshakeTimeoutMs })
        if (!handshake?.error) {
          this.availability = { ok: true, at: Date.now() }
          return this.availability
        }
        lastReason = `handshake failed: ${handshake.error.message ?? 'unknown error'}`
        this.options.onLog?.(`app-server: ${lastReason} (node: ${nodeBin})`)
        const died = server.dead
        await server.close()
        this.server = null
        if (!died) {
          // 进程活着却不应答 —— 那是**后端**的问题（启动慢、被卡住、协议不对），
          // 换一个 Node 候选也解决不了。别把 60 秒的握手超时乘上候选个数。
          this.availability = { ok: false, reason: lastReason, at: Date.now() }
          return this.availability
        }
        // 进程死了（Node 不存在/太老）—— 换下一个候选试试。
      }

      this.availability = { ok: false, reason: lastReason, at: Date.now() }
      return this.availability
    })()

    try {
      return await this.starting
    } finally {
      this.starting = null
    }
  }

  /**
   * The live backend, starting it if needed.
   *
   * @returns {Promise<AppServer>}
   * @throws {AppServerError} when the backend cannot be started.
   */
  async requireServer() {
    const availability = await this.ensureStarted()
    if (!availability.ok) {
      throw new AppServerError('app-server-unavailable', `zcode app-server: ${availability.reason}`)
    }
    return this.server
  }

  /**
   * The session id bound to a workspace, creating or resuming it as needed.
   *
   * The map holds one persistent session per workspace directory. On a hit the
   * session is verified with `session/list` and resumed; if the user deleted
   * it in the GUI, a new session is created instead.
   *
   * @param {string} workspacePath - absolute directory path.
   * @returns {Promise<{ sessionId: string, created: boolean }>}
   */
  async sessionFor(workspacePath, pinOverride = null) {
    const server = await this.requireServer()
    const workspace = { workspacePath, workspaceKey: workspacePath }
    // 钉选来源的优先级：**per-request override > 配置钉选 > 不钉**。
    const pin = pinOverride ?? this.modelPin

    const loaded = loadSessionMap(this.sessionMapFile)
    const map = loaded.ok ? loaded.map : {}
    const known = map[workspacePath]

    if (known?.sessionId) {
      const existence = await this.sessionExists(server, known.sessionId, workspacePath)
      if (existence.failed) {
        // 查不到 ≠ 没了。查失败时**不新建**会话（那会覆盖映射、丢掉旧会话的
        // 对话历史），而是把原因报出去。
        throw new AppServerError(
          'app-server-unavailable',
          'zcode app-server: cannot verify the mapped session (session/list failed) — '
          + 'not replacing it, because the session may still exist',
        )
      }
      if (existence.alive) {
        const resumed = await server.request('session/resume', { sessionId: known.sessionId, workspace })
        if (!resumed?.error) {
          this.sessions.set(workspacePath, known.sessionId)
          this.rememberSession(workspacePath, known.sessionId, known.createdAt)
          // resume 出来的会话 current model 可能是上次遗留的，所以**两条路径都钉**。
          await this.pinModel(server, known.sessionId, pin)
          await this.subscribe(server, known.sessionId)
          return { sessionId: known.sessionId, created: false }
        }
      }
    }

    const created = await server.request('session/create', { workspace, mode: 'yolo' })
    if (created?.error) {
      throw new AppServerError(
        'app-session-create-failed',
        `zcode app-server: session/create failed: ${created.error.message ?? 'unknown error'}`,
      )
    }
    const sessionId = created?.result?.session?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new AppServerError('app-session-create-failed', 'zcode app-server: session/create returned no sessionId')
    }
    this.sessions.set(workspacePath, sessionId)
    this.rememberSession(workspacePath, sessionId, known?.createdAt ?? Date.now())
    await this.pinModel(server, sessionId, pin)
    await this.subscribe(server, sessionId)
    return { sessionId, created: true }
  }

  /**
   * Pin the session's model, if a pin is configured.
   *
   * 时机：create/resume 之后、subscribe/send 之前——不改变回合状态机。
   *
   * **钉选失败 = 明确报错，不回退默认模型。** 用户显式钉了一个模型，结果被
   * 静默丢掉、换回按量付费的默认 GLM-5.4——那正好违背钉选的目的（省额度）。
   * 所以这里抛 `app-model-pin-failed`，让调用方看到「钉没生效」。
   *
   * @param {AppServer} server
   * @param {string} sessionId
   * @param {{ providerId: string, modelId: string, reasoningLevel?: string }|null} pin
   * @returns {Promise<{ pinned: boolean, current?: object|null }>}
   * @throws {AppServerError} `app-model-pin-failed` / `app-model-pin-invalid`
   */
  async pinModel(server, sessionId, pin = this.modelPin) {
    if (!pin) return { pinned: false, current: null }

    const request = {
      sessionId,
      model: {
        providerId: pin.providerId,
        modelId: pin.modelId,
        // level-bearing 模型必须带 options.reasoningLevel（缺失会 hard-fail）；
        // 非 level-bearing 模型带了 options 会被拒。所以只在配了 level 时才带。
        ...(pin.reasoningLevel ? { options: { reasoningLevel: pin.reasoningLevel } } : {}),
      },
      // 恒定 false：不改动 GUI 侧「工作区上次用的模型」。这是设计决定——
      // 插件的钉选是**它自己**的事，不该顺手改用户在 GUI 里看到的偏好。
      persistAsWorkspaceLastUsed: false,
    }
    const response = await server.request('session/setModel', request, { timeoutMs: 20000 })
    if (response?.error) {
      throw new AppServerError(
        'app-model-pin-failed',
        `zcode app-server: cannot pin the model ${pin.providerId}/${pin.modelId}: `
        + `${response.error.message ?? 'unknown error'}`,
      )
    }
    // best-effort 读回实际生效的模型（验证 + 可观测）。
    const read = await server.request('session/read', { sessionId }, { timeoutMs: 10000 })
    const current = findCurrentModel(read?.result?.settings?.model)
    if (current) this.lastCurrentModel = current
    this.options.onLog?.(`app-server: pinned the model to ${pin.providerId}/${pin.modelId}`)
    return { pinned: true, current: current ?? null }
  }

  /**
   * Subscribe to a session's event push.
   *
   * **必需**：后端只在订阅之后才推 `session/event`（实测：不订阅就一条事件都收不到）。
   * 没有它，一级判定（`turn.completed`）永远等不到，turn 也只会一直 running。
   *
   * 订阅失败**抛错**：不订阅就等于这条通道收不到任何事件，等下去只是白等一个
   * `askTimeoutMs`（默认十分钟）再报一个说不清的错。快速失败并说清原因才对。
   *
   * 重复订阅会重放历史事件（`afterSeq: 0`），所以每条会话只订阅一次。
   *
   * @param {AppServer} server
   * @param {string} sessionId
   * @returns {Promise<void>}
   * @throws {AppServerError} `app-server-subscribe-failed`
   */
  async subscribe(server, sessionId) {
    if (this.subscribed.has(sessionId)) return
    const subscribed = await server.request('session/subscribe', {
      sessionId,
      deliveryKind: 'desktop-continuous',
      includeSnapshot: true,
      afterSeq: 0,
    }, { timeoutMs: 20000 })
    if (subscribed?.error) {
      throw new AppServerError(
        'app-server-subscribe-failed',
        `zcode app-server: cannot subscribe to the session (${subscribed.error.message ?? 'unknown error'})`,
      )
    }
    this.subscribed.add(sessionId)
  }

  /**
   * Is a session still alive? `session/list` is the authority.
   *
   * 三态，不是一个布尔：「查不到」与「查失败」是两件事——
   * 一次暂时的 `session/list` 失败被当成「用户删了会话」，就会新建一条会话
   * 并覆盖映射，把旧会话的对话历史丢掉。
   *
   * @param {AppServer} server
   * @param {string} sessionId
   * @param {string} [workspacePath] - scope the list to one workspace.
   * @returns {Promise<{ alive: boolean, failed?: boolean }>}
   */
  async sessionExists(server, sessionId, workspacePath) {
    // 带 workspace 的 session/list 是**按工作区作用域**的；不带的话返回的是
    // 「跨所有工作区最近 50 条」——工作区多了会把我们要找的那条挤出去。
    const listed = await server.request(
      'session/list',
      workspacePath ? { workspace: { workspacePath, workspaceKey: workspacePath } } : {},
      { timeoutMs: this.handshakeTimeoutMs },
    )
    if (listed?.error) return { alive: false, failed: true }
    const sessions = listed?.result?.sessions
    if (!Array.isArray(sessions)) return { alive: false, failed: true }
    return { alive: sessions.some((entry) => entry?.sessionId === sessionId), failed: false }
  }

  /**
   * Record a session in the map and persist it atomically.
   *
   * 映射文件坏了的时候**不直接覆盖**：先把它改名成 `.corrupt` 备份，再写新
   * 文件。直接覆盖会把用户可能还能救回来的内容一起抹掉。
   */
  rememberSession(workspacePath, sessionId, createdAt = Date.now()) {
    const loaded = loadSessionMap(this.sessionMapFile)
    const map = loaded.ok ? loaded.map : {}
    map[workspacePath] = { sessionId, createdAt, updatedAt: Date.now() }
    if (!loaded.ok) {
      try {
        renameSync(this.sessionMapFile, `${this.sessionMapFile}.corrupt`)
        this.options.onLog?.(`app-server: the session map was unreadable (${loaded.error}); kept a copy as .corrupt`)
      } catch {
        this.options.onLog?.('app-server: the session map was unreadable and could not be backed up')
      }
    }
    try {
      saveSessionMap(map, this.sessionMapFile)
    } catch (error) {
      this.options.onLog?.(`app-server: cannot persist the session map (${error?.message ?? error})`)
    }
  }

  /**
   * The last model seen in effect, without touching the backend.
   *
   * `/status` must not *start* the backend as a side effect of a status
   * request, so this only reports what a previous dispatch learned.
   *
   * @returns {object|null}
   */
  currentModel() {
    return this.lastCurrentModel
  }

  /** Stop the backend (plugin unload / shutdown). */
  async close() {
    const server = this.server
    this.server = null
    this.availability = { ok: false, reason: 'closed', at: Date.now() }
    // 后端没了，订阅关系也没了：重开后要重新订阅。
    this.subscribed.clear()
    await server?.close()
  }
}

/**
 * The plugin-level singleton. One backend process per plugin instance.
 *
 * @type {AppServerBackend|null}
 */
let singleton = null

/**
 * The plugin's app-server backend, created on first use.
 *
 * @param {object} [options] - forwarded to `AppServerBackend`.
 * @returns {AppServerBackend}
 */
export function appServerBackend(options = {}) {
  // 单例**只认第一次**传进来的 options：插件的 Config 在一个插件实例的生命
  // 周期里是固定的，所以后来的 options（不同的 entryPath 之类）不生效。
  if (!singleton) singleton = new AppServerBackend(options)
  return singleton
}

/**
 * Close the backend and drop the singleton (plugin unload / shutdown).
 *
 * 只把单例丢掉是不够的：那样**孤儿进程**会留在机器上（它不随宿主退出）。
 * 所以这里先把后端关掉再丢掉引用。
 *
 * @returns {Promise<void>}
 */
export async function resetAppServerBackend() {
  const backend = singleton
  singleton = null
  await backend?.close()
}

/**
 * Extract the assistant's answer text from the event stream.
 *
 * The backend streams the answer as `model.streaming` text deltas and repeats
 * the whole answer in the `turn.completed` payload (`response`). The completed
 * payload is authoritative; the deltas are only a fallback for turns that end
 * without one.
 *
 * @param {{ type: string, payload?: object }} event
 * @returns {string} the text this event contributes
 */
export function textFromEvent(event) {
  const payload = event?.payload ?? {}
  if (event?.type === 'turn.completed' && typeof payload.response === 'string') return payload.response
  if (event?.type === 'model.streaming' && payload.kind === 'text_delta' && typeof payload.delta === 'string') {
    return payload.delta
  }
  if (event?.type === 'session.updated' && typeof payload.content === 'string') return payload.content
  return ''
}

/**
 * The turn-level state one dispatch watches.
 *
 * Kept as a plain object so the dispatch logic can be unit-tested without a
 * process.
 */
export function createTurnState() {
  return {
    started: false,
    completed: false,
    failed: false,
    aborted: false,
    error: null,
    steerQueued: false,
    steerDrained: false,
    drainedText: '',
    text: '',
    resultType: null,
    /**
     * How many turns have completed. The measured backend does **not** emit a
     * second `turn.started` for the drained follow-up turn — the drained input
     * continues the *same* turn, so the count of `turn.completed` events is
     * what tells the two results apart.
     */
    completedCount: 0,
    /**
     * How many queued inputs have drained. The drained input is injected as a
     * persistent USER message, so the turn that follows it produces the
     * summary — and the completion carrying that summary comes **after** the
     * drain.
     */
    drainCount: 0,
    /**
     * How many turns had completed when the last drain arrived. The summary
     * lives in the completion that follows the drain, so this is the
     * baseline a "did the summary arrive?" check compares against.
     */
    completedAtDrain: 0,
  }
}

/**
 * Fold one `session/event` into a turn state.
 *
 * @param {object} state - from `createTurnState`.
 * @param {object} event - the `session/event` params.
 * @returns {object} the same state
 */
export function applyEvent(state, event) {
  const type = event?.type
  if (type === 'turn.started') {
    state.started = true
    return state
  }
  if (type === 'turn.completed') {
    state.completed = true
    state.completedCount += 1
    state.resultType = event?.payload?.resultType ?? null
    const text = textFromEvent({ type, payload: event?.payload })
    if (text) state.text = text
    return state
  }
  if (type === 'turn.failed') {
    state.failed = true
    state.error = event?.payload?.error ?? null
    return state
  }
  if (type === 'turn.steerQueued') {
    state.steerQueued = true
    return state
  }
  if (type === 'turn.steerDrained') {
    state.steerDrained = true
    state.drainCount += 1
    state.completedAtDrain = state.completedCount
    const drained = event?.payload?.drainedInputs
    if (Array.isArray(drained) && drained.length > 0) {
      state.drainedText = drained.map((entry) => entry?.text ?? '').join('\n').trim()
    }
    return state
  }
  if (type === 'model.streaming') {
    const delta = textFromEvent({ type, payload: event?.payload })
    if (delta) state.text += delta
    return state
  }
  if (type === 'session.updated') {
    // `session.updated` carries the assistant's current message in `content`
    // (the whole message, not a delta) — measured on the live backend. It
    // **replaces** the text, so a follow-up turn's content supersedes the
    // previous turn's.
    const content = event?.payload?.content
    if (typeof content === 'string' && content) state.text = content
    return state
  }
  return state
}

/**
 * Ask ZCode one question through the persistent app-server backend.
 *
 * The three-level ladder (the design's ruling):
 *
 *   1. **normal** — `turn.completed` (event path) or an idle `session/read`
 *      (fallback) ends the turn; the answer is returned.
 *   2. **graceful summary** — at `askTimeoutMs` the turn is still running, so
 *      the fixed summary prompt is queued behind it; when the running turn
 *      ends, the queued input drains into a new turn and the summary comes
 *      back from there.
 *   3. **hard backstop** — the queued summary still has not produced a result
 *      after `summaryBackstopMs`; the turn is stopped and the summary prompt
 *      is **re-sent** (a stop discards queued inputs) so a summary is still
 *      produced.
 *
 * @param {{ workspacePath: string, prompt: string, askTimeoutMs?: number,
 *           summaryBackstopMs?: number, backend?: AppServerBackend,
 *           signal?: AbortSignal, now?: Function, setTimeout?: Function,
 *           clearTimeout?: Function }} options
 * @returns {Promise<{ status: 'ok'|'timeout-summary'|'aborted', text: string,
 *   summary?: string, hardStopped?: boolean, sessionId?: string, elapsedMs?: number,
 *   created?: boolean }>}
 */
export async function runAppServerPrompt(options = {}) {
  const workspacePath = options.workspacePath
  const prompt = typeof options.prompt === 'string' ? options.prompt.trim() : ''
  if (!workspacePath) {
    throw new AppServerError('app-server-no-workspace', 'zcode app-server: no workspace path was given')
  }
  if (!prompt) {
    throw new AppServerError('app-server-empty-prompt', 'zcode app-server: the delegated prompt was empty')
  }

  const askTimeoutMs = Number.isFinite(options.askTimeoutMs) ? options.askTimeoutMs : 600000
  const summaryBackstopMs = Number.isFinite(options.summaryBackstopMs)
    ? options.summaryBackstopMs
    : DEFAULT_SUMMARY_BACKSTOP_MS
  const now = options.now ?? (() => Date.now())
  const backend = options.backend ?? appServerBackend(options.backendOptions ?? {})
  const startedAt = now()

  const server = await backend.requireServer()
  // 钉选：per-request override > 配置钉选 > 不钉。
  //
  // 配置里的钉选写错了要在**派活时**就说清楚，不能等到发送之后才发现
  // 用的还是默认模型（那正好是用户想避免的）。但 **override 优先**：请求自带
  // 了合法的钉选时，那条写错的配置根本用不上，不该把这次派活一起搞挂
  // （它仍然会出现在 /status 的 pinError 里）。
  if (backend.modelPinError && !options.modelOverride) throw backend.modelPinError
  const { sessionId, created } = await backend.sessionFor(workspacePath, options.modelOverride ?? null)

  const state = createTurnState()
  /** The waiters that are still watching for a state change. */
  const listeners = new Set()

  const notify = () => {
    for (const listener of [...listeners]) listener()
  }

  const unsubscribe = server.on('session/event', (params) => {
    if (params?.sessionId && params.sessionId !== sessionId) return
    applyEvent(state, params)
    notify()
  })

  /**
   * Wait until `predicate(state)` holds, or the deadline passes.
   *
   * The waiter stays registered until the predicate is satisfied: an event that
   * does not satisfy it must NOT consume the waiter (the interesting event is
   * usually the *second* one — `turn.started` arrives long before
   * `turn.completed`).
   */
  const waitFor = (predicate, timeoutMs) => new Promise((resolve) => {
    if (predicate(state)) {
      resolve(state)
      return
    }
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      listeners.delete(check)
      resolve(state)
    }
    const check = () => {
      if (predicate(state)) finish()
    }
    const timer = setTimeout(finish, timeoutMs)
    listeners.add(check)
  })

  const onAbort = () => {
    server.notify('session/stop', { sessionId })
    state.aborted = true
    notify()
  }
  options.signal?.addEventListener?.('abort', onAbort, { once: true })

  try {
    const sent = await server.request('session/send', { sessionId, content: prompt })
    if (sent?.error) {
      throw new AppServerError(
        'app-session-send-failed',
        `zcode app-server: session/send failed: ${sent.error.message ?? 'unknown error'}`,
      )
    }

    // ---- level 1: the normal path -----------------------------------------
    //
    // `turn.completed` is the primary end signal. `session/read`'s
    // `projection.status` is the fallback: measured on the live backend it is
    // "running" while the turn runs and "idle" once it is done.
    const first = await waitFor(
      (current) => current.completed || current.failed || current.aborted === true,
      askTimeoutMs,
    )
    if (first.completed && !first.failed) {
      return {
        status: 'ok',
        text: first.text ?? '',
        sessionId,
        created,
        elapsedMs: now() - startedAt,
      }
    }
    if (first.failed) {
      throw new AppServerError(
        'app-turn-failed',
        `zcode app-server: the turn failed: ${first.error?.message ?? 'unknown error'}`,
      )
    }
    if (options.signal?.aborted) {
      return { status: 'aborted', text: '', sessionId, created, elapsedMs: now() - startedAt }
    }

    // The event path did not fire within askTimeoutMs: ask the projection
    // whether the turn actually finished while the events were quiet.
    //
    // A **failed** read (dead backend / timeout / protocol error) is NOT
    // "the turn finished" — it says nothing about the turn at all. Only an
    // explicit non-running projection counts as done; anything else falls
    // through to tier 2 rather than reporting a bogus empty success.
    const read = await server.request('session/read', { sessionId }, { timeoutMs: 15000 })
    const status = read?.result?.projection?.status
    if (read?.error) {
      throw new AppServerError(
        'app-session-read-failed',
        `zcode app-server: session/read failed: ${read.error.message ?? 'unknown error'}`,
      )
    }
    if (typeof status === 'string' && status !== 'running') {
      const text = lastAssistantText(read?.result?.messages)
      return {
        status: 'ok',
        text: text || state.text || '',
        sessionId,
        created,
        elapsedMs: now() - startedAt,
      }
    }

    // ---- level 2: graceful summary ----------------------------------------
    //
    // The turn is genuinely still running. Queue the fixed summary prompt
    // behind it; when the running turn ends, the queued input drains into the
    // session as a persistent USER message and the summary comes back from
    // the turn that follows.
    const queued = await queueSummary(server, sessionId)
    if (!queued) {
      // The queue was refused: go straight to level 3.
      const hard = await hardStopAndResend(server, sessionId, state, summaryBackstopMs, options.stopDelayMs)
      return {
        status: 'timeout-summary',
        text: hard.text,
        summary: hard.text,
        hardStopped: true,
        sessionId,
        created,
        elapsedMs: now() - startedAt,
      }
    }

    // The drained follow-up does NOT emit its own `turn.started` — measured:
    // the backend continues the *same* turn, so the summary arrives as the
    // completion that follows the drain (`turn.steerDrained` marks the moment
    // the queued input was injected as a persistent USER message).
    //
    // The completion must come **after the drain**: the running turn can
    // finish on its own before the queued input is drained, and that
    // completion carries the ORIGINAL answer — not a summary. Waiting for
    // "any completion after the queue" would hand that original answer back
    // labelled as a summary.
    //
    // The baseline is captured BEFORE the wait: `state` is mutated in place,
    // so reading it inside the predicate would compare against itself.
    const grace = await waitFor(
      (current) => (
        current.drainCount > 0 && current.completedCount > current.completedAtDrain
      ) || current.failed,
      summaryBackstopMs,
    )
    if (grace.drainCount > 0 && grace.completedCount > grace.completedAtDrain && !grace.failed) {
      const summary = grace.text || ''
      if (summary) {
        return {
          status: 'timeout-summary',
          text: summary,
          summary,
          hardStopped: false,
          sessionId,
          created,
          elapsedMs: now() - startedAt,
        }
      }
    }

    // ---- level 3: hard backstop -------------------------------------------
    //
    // The queued summary still has not produced anything. Stop the turn and
    // **re-send** the summary prompt: a stop discards the queued input, so
    // without the re-send there would be no summary at all.
    const hard = await hardStopAndResend(server, sessionId, state, summaryBackstopMs, options.stopDelayMs)
    return {
      status: 'timeout-summary',
      text: hard.text,
      summary: hard.text,
      hardStopped: true,
      sessionId,
      created,
      elapsedMs: now() - startedAt,
    }
  } finally {
    unsubscribe()
    options.signal?.removeEventListener?.('abort', onAbort)
  }
}

/**
 * The last assistant text in a `session/read` result.
 *
 * `session/read` returns the whole conversation as `messages`, each with an
 * `info.role` and a `parts` array whose text parts carry the content.
 *
 * @param {Array<{ info?: { role?: string }, parts?: Array<{ type?: string, text?: string }> }>} messages
 * @returns {string}
 */
export function lastAssistantText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.info?.role !== 'assistant') continue
    const text = (message.parts ?? [])
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
    if (text) return text
  }
  return ''
}

/**
 * Queue the summary prompt behind the running turn.
 *
 * The v3 `session/send` surface **rejects** a send while a turn is running.
 * Measured on the live 4.0.0 backend (2026-12-01):
 *
 *     session/send while running ->
 *       { "error": { "code": -32010, "message": "A prompt is already running for this session" } }
 *
 * so the send is refused outright — it is **not** queued, and it does not
 * produce a `turn.steerQueued` event either.
 *
 * The queue path is the v4 command channel: `v4/command` with
 * `type: "sendText"` and `payload.requestedDelivery`. Measured:
 *
 *   - `requestedDelivery: "queue"` → accepted, `result.delivery === "queue"`,
 *     and a `turn.steerQueued` event fires with the queued input id.
 *   - `requestedDelivery: "guide"` → accepted, but the backend **demotes it
 *     to `queue`** on a running turn of this kind (measured: the ack still
 *     said `delivery: "queue"`), so "guide" buys nothing here.
 *
 * When the running turn ends, the queued input drains: a `turn.steerDrained`
 * event fires and the queued text becomes a persistent USER message that
 * starts the follow-up turn, whose `turn.completed` carries the summary.
 *
 * @param {AppServer} server
 * @param {string} sessionId
 * @returns {Promise<boolean>} whether the summary was accepted for delivery
 */
export async function queueSummary(server, sessionId) {
  const queued = await server.request('v4/command', {
    commandId: `dsh-summary-${randomUUID()}`,
    clientId: 'dsh-zcode-native',
    sessionId,
    type: 'sendText',
    payload: { text: SUMMARY_PROMPT, requestedDelivery: 'queue' },
    issuedAt: Date.now(),
  }, { timeoutMs: 20000 })
  if (queued?.error) return false
  const result = queued?.result?.result ?? queued?.result
  const delivery = result?.delivery
  // "queue" is the queued case; "guide" means it joined the live turn (the
  // summary then arrives as part of the running turn's output); "startNow"
  // means the turn had already ended and the summary became its own turn.
  return delivery === 'queue' || delivery === 'guide' || delivery === 'startNow'
}

/**
 * Stop the running turn and re-send the summary prompt.
 *
 * A stop discards queued inputs, so the summary has to be sent again — that
 * is the whole reason this path re-sends instead of reusing the queue.
 *
 * @param {AppServer} server
 * @param {string} sessionId
 * @param {object} state - the turn state so far (its text is the fallback).
 * @param {number} backstopMs - how long to wait for the summary turn.
 * @returns {Promise<{ text: string }>}
 */
export async function hardStopAndResend(server, sessionId, state, backstopMs = DEFAULT_SUMMARY_BACKSTOP_MS, stopDelayMs = 1500) {
  server.notify('session/stop', { sessionId })

  // 等被停掉的那个回合**真的结束**，再发总结。
  //
  // `session/stop` 是 fire-and-forget：后端按自己的节奏收尾。如果不等它收完就
  // 发总结，会有两个问题：(1) 发的时候回合还在跑，被 -32010 拒掉；(2) 被停掉
  // 的回合自己的 `turn.completed`（它的收尾，不是总结）可能落在总结之前，
  // 被当成总结交出去。
  //
  // 判据用 `session/read` 的 `projection.status`：实测回合运行中是 "running"，
  // 结束后是 "idle" —— 这是唯一能把「回合结束了」和「总结到了」区分开的信号。
  await waitForTurnIdle(server, sessionId, stopDelayMs)

  // 订阅**先于**发送：总结回合的 `turn.completed` 可能比 send 的应答先到，
  // 先订阅才不会漏掉它。
  const answer = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      unsubscribe()
      resolve(null)
    }, backstopMs)
    // 完成事件的计数**同步**记：解析 stdout 的循环是同步的，ack 帧与完成帧
    // 落在同一块数据里时会被**连着**解析掉——ack 的应答只是一个微任务，
    // 那时 `summarySent` 还没翻转，完成事件就被漏掉了。所以这里用「计数」
    // 而不是布尔：基线在发送**之前**同步捕获，与帧的解析顺序无关。
    let completions = 0
    let baseline = -1
    const unsubscribe = server.on('session/event', (params) => {
      if (params?.sessionId && params.sessionId !== sessionId) return
      if (params?.type === 'turn.completed') {
        completions += 1
        // 基线还没捕获（发送还没出去）→ 这个完成事件不是总结回合的。
        if (baseline < 0 || completions <= baseline) return
        clearTimeout(timer)
        unsubscribe()
        resolve(textFromEvent({ type: params.type, payload: params.payload }))
      }
      if (params?.type === 'turn.failed') {
        if (baseline < 0) return
        clearTimeout(timer)
        unsubscribe()
        resolve(null)
      }
    })
    // 基线：发送之前有多少个完成事件。同步捕获。
    baseline = completions
    // 重发总结：stop 会丢弃排队输入，所以这里必须**再发一次**。
    // 发的时候回合可能还没停下来（-32010），所以带一次退避重试。
    sendSummaryWithRetry(server, sessionId).then((sent) => {
      if (sent) return
      clearTimeout(timer)
      unsubscribe()
      resolve(null)
    })
  })
  return { text: answer || state?.text || '' }
}

/**
 * Wait until the session is no longer running a turn.
 *
 * @param {AppServer} server
 * @param {string} sessionId
 * @param {number} timeoutMs - how long to wait.
 * @returns {Promise<boolean>} whether the session became idle in time
 */
export async function waitForTurnIdle(server, sessionId, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const read = await server.request('session/read', { sessionId }, { timeoutMs: 5000 })
    const status = read?.result?.projection?.status
    if (typeof status === 'string' && status !== 'running') return true
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return false
}

/**
 * Send the summary prompt, retrying once if the turn is still stopping.
 *
 * `session/stop` is fire-and-forget: the backend finishes stopping on its own
 * schedule. If the summary arrives while the old turn is still alive it is
 * rejected with -32010 — so a single retry (after a short pause) is the
 * difference between "the summary was asked for" and "the summary was lost".
 *
 * @param {AppServer} server
 * @param {string} sessionId
 * @returns {Promise<boolean>} whether the summary was accepted
 */
export async function sendSummaryWithRetry(server, sessionId) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const sent = await server.request('session/send', { sessionId, content: SUMMARY_PROMPT })
    if (!sent?.error) return true
    // -32010 = the turn is still running; anything else will not fix itself.
    if (sent.error.code !== -32010) return false
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  return false
}
