/**
 * 通道策略（channel policy）：哪条通道可用、按什么顺序用。
 *
 * 三条通道固定为 `cdp` / `cli` / `manual`：
 *   · `cdp`    —— 驱动 ZCode 窗口（CDP 调试端口）
 *   · `cli`    —— ZCode 内置 CLI 无头进程
 *   · `manual` —— 人工派活清单（终端兜底，不起子代理）
 *
 * 策略对象只有两个字段：
 *
 *   { order: ['cdp','cli','manual'], enabled: { cdp:true, cli:true, manual:true } }
 *
 * `order` 是**全排列**（三条通道各出现一次），索引 0 = 最高优先级；`enabled` 决定
 * 哪几条通道被允许使用。选中的通道 = `order` 里第一条 `enabled[id] === true` 的；
 * 一条都没启用时是 `null`（= 没有可用通道）。
 *
 * 这个模块刻意不碰网络、不碰 DOM：校验、合并、解析全是纯函数，落盘也只有
 * 「读一个 JSON / 写一个 JSON」两件事，因此可以脱离 DSH 宿主单测。
 *
 * @module dsh-zcode-native/channels
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 三条通道的 id。顺序只是书写顺序，优先级由 `order` 决定。 */
export const CHANNEL_IDS = Object.freeze(['cdp', 'cli', 'manual'])

/** 首次运行（没有策略文件）时的中性默认：CDP 优先，全启用。 */
export const DEFAULT_ORDER = Object.freeze(['cdp', 'cli', 'manual'])
export const DEFAULT_ENABLED = Object.freeze({ cdp: true, cli: true, manual: true })

/** 策略文件在用户主目录下的相对位置。 */
export const POLICY_RELATIVE_PATH = Object.freeze(['.dsh', 'dsh-zcode-native', 'channel-policy.json'])

/**
 * 策略文件的绝对路径。默认落在 `~/.dsh/dsh-zcode-native/channel-policy.json`：
 * 按用户隔离、不在仓库里、重启后稳定。
 *
 * @param {string} [home] - 覆盖主目录（测试用）。
 * @returns {string}
 */
export function policyPath(home = homedir()) {
  return join(home, ...POLICY_RELATIVE_PATH)
}

/**
 * 校验并规范化 `order`：必须是三条通道 id 的全排列。
 *
 * @param {unknown} order
 * @returns {{ ok: true, order: string[] } | { ok: false, error: string }}
 */
export function validateOrder(order) {
  if (!Array.isArray(order)) return { ok: false, error: 'order must be an array of channel ids' }
  if (order.length !== CHANNEL_IDS.length) {
    return { ok: false, error: `order must list every channel exactly once (${CHANNEL_IDS.join(', ')})` }
  }
  const seen = new Set()
  for (const id of order) {
    if (!CHANNEL_IDS.includes(id)) return { ok: false, error: `unknown channel id: ${String(id)}` }
    if (seen.has(id)) return { ok: false, error: `duplicate channel id in order: ${id}` }
    seen.add(id)
  }
  return { ok: true, order: [...order] }
}

/**
 * 校验并规范化 `enabled`：必须是对象，值必须是布尔，键必须是已知通道。
 *
 * @param {unknown} enabled
 * @returns {{ ok: true, enabled: Record<string, boolean> } | { ok: false, error: string }}
 */
export function validateEnabled(enabled) {
  if (enabled === null || typeof enabled !== 'object' || Array.isArray(enabled)) {
    return { ok: false, error: 'enabled must be an object of channel -> boolean' }
  }
  const out = {}
  for (const [key, value] of Object.entries(enabled)) {
    if (!CHANNEL_IDS.includes(key)) return { ok: false, error: `unknown channel id: ${key}` }
    if (typeof value !== 'boolean') return { ok: false, error: `enabled.${key} must be a boolean` }
    out[key] = value
  }
  return { ok: true, enabled: out }
}

/**
 * 中性默认策略。返回新对象，调用方随便改都不会污染常量。
 *
 * @returns {{ order: string[], enabled: Record<string, boolean> }}
 */
export function defaultPolicy() {
  return { order: [...DEFAULT_ORDER], enabled: { ...DEFAULT_ENABLED } }
}

/**
 * 把一份可能不完整的补丁合并进当前策略。
 *
 * 只给了 `order` 就只换 `order`（`enabled` 保持原样）；只给了 `enabled` 同理。
 * 两边都没给 → 策略不变。
 *
 * @param {{ order?: string[], enabled?: Record<string, boolean> }} current
 * @param {{ order?: unknown, enabled?: unknown }} patch
 * @returns {{ ok: true, policy: { order: string[], enabled: Record<string, boolean> } } | { ok: false, error: string }}
 */
export function mergePolicy(current, patch = {}) {
  const base = current ?? defaultPolicy()
  const next = { order: [...base.order], enabled: { ...base.enabled } }
  if (patch.order !== undefined) {
    const checked = validateOrder(patch.order)
    if (!checked.ok) return checked
    next.order = checked.order
  }
  if (patch.enabled !== undefined) {
    const checked = validateEnabled(patch.enabled)
    if (!checked.ok) return checked
    next.enabled = { ...next.enabled, ...checked.enabled }
  }
  return { ok: true, policy: next }
}

/**
 * 解析当前生效的通道。
 *
 * @param {{ order?: string[], enabled?: Record<string, boolean> }} policy
 * @returns {'cdp'|'cli'|'manual'|null} 没有任何通道被启用时是 `null`。
 */
export function resolveChannel(policy) {
  const order = Array.isArray(policy?.order) ? policy.order : []
  const enabled = policy?.enabled ?? {}
  for (const id of order) {
    if (enabled[id] === true) return id
  }
  return null
}

/**
 * 读策略文件。文件不存在 / 坏掉 / 内容不合法时退回默认策略，不抛错——
 * 插件启动时不该因为一个用户文件挂掉。
 *
 * @param {string} [file] - 策略文件路径。
 * @returns {{ policy: { order: string[], enabled: Record<string, boolean> }, warning?: string }}
 */
export function loadPolicy(file = policyPath()) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { policy: defaultPolicy() }
    return { policy: defaultPolicy(), warning: `channel policy unreadable (${error?.message ?? error}); using defaults` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { policy: defaultPolicy(), warning: `channel policy is not valid JSON (${error?.message ?? error}); using defaults` }
  }
  const order = parsed && typeof parsed === 'object' ? validateOrder(parsed.order) : { ok: false, error: 'missing order' }
  const enabled = parsed && typeof parsed === 'object' ? validateEnabled(parsed.enabled) : { ok: false, error: 'missing enabled' }
  if (!order.ok || !enabled.ok) {
    return {
      policy: defaultPolicy(),
      warning: `channel policy is invalid (${order.ok ? enabled.error : order.error}); using defaults`,
    }
  }
  return { policy: { order: order.order, enabled: { ...DEFAULT_ENABLED, ...enabled.enabled } } }
}

/**
 * 写策略文件。目录不存在就建。写失败**抛错**：内存态与盘上态不能长期背离，
 * 宁可让调用方把错误报出来，也不要静默丢一次改动。
 *
 * @param {{ order: string[], enabled: Record<string, boolean> }} policy
 * @param {string} [file] - 策略文件路径。
 * @returns {void}
 */
export function savePolicy(policy, file = policyPath()) {
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(file, `${JSON.stringify({ order: policy.order, enabled: policy.enabled }, null, 2)}\n`, 'utf8')
}

/** 工具名：策略感知的默认派发入口。 */
export const ZCODE_DISPATCH_TOOL_NAME = 'zcode_dispatch'

/** 工具名：会话侧读写通道策略。 */
export const ZCODE_CHANNELS_TOOL_NAME = 'zcode_channels'

/**
 * 从一个请求体里挑出策略补丁。
 *
 * 只认 `order` 与 `enabled` 两个键，**未知键直接报错**：拼错成 `enable` 之类
 * 的键如果被静默忽略，用户会以为改成功了，其实什么都没变。
 *
 * @param {unknown} body - 请求体（POST body / 工具参数）。
 * @returns {{ ok: true, patch: { order?: unknown, enabled?: unknown } } | { ok: false, error: string }}
 */
export function readPatch(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'body must be an object with optional "order" and/or "enabled"' }
  }
  for (const key of Object.keys(body)) {
    if (key !== 'order' && key !== 'enabled') {
      return { ok: false, error: `unknown field "${key}" (expected "order" and/or "enabled")` }
    }
  }
  const patch = {}
  if (body.order !== undefined) patch.order = body.order
  if (body.enabled !== undefined) patch.enabled = body.enabled
  return { ok: true, patch }
}

/**
 * 校验 + 合并一条策略补丁。**HTTP 路由与 agent 工具共用这一份逻辑**，
 * 免得「网页能改、会话不能改」，或者两边校验口径不一致。
 *
 * @param {{ order?: string[], enabled?: Record<string, boolean> }} current - 当前策略。
 * @param {unknown} body - 请求体 / 工具参数。
 * @returns {{ ok: true, policy: { order: string[], enabled: Record<string, boolean> } } | { ok: false, error: string }}
 */
export function applyPolicyPatch(current, body) {
  const read = readPatch(body)
  if (!read.ok) return read
  return mergePolicy(current, read.patch)
}
