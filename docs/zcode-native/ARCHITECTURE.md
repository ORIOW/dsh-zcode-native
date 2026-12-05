# dsh-zcode-native 架构参考

> 本文档面向 **AutoClaw 驱动作者**（AutoClaw 是 ZCode 的套壳、同为 Z.ai 出品，其 cdp / cli / app-server 很可能与 ZCode 同构）。
> 目的：把本插件（DSH 插件 `dsh-zcode-native`）的**大致架构**讲清楚，供你在另一个工作区写 AutoClaw 稳定驱动时参考，并为后续「是否把 AutoClaw 合并进本插件」提供对齐基础。
> 快照版本：**v0.5.6**（commit `0d400b3`，2026-12-02）。四通道 + 侧边栏选择器。
> 阅读方式：§1–§2 先建立「宿主/客户端拆分 + 模块图」的全局观；§3 逐通道拆解（**§3.1 app-server 是你要复刻的主力通道，写得最细**）；§5 是「如何新增一条通道」的扩展指南（对你最有用的操作手册）；§6 是踩坑清单（协议与环境的硬事实，能帮你少走弯路）。

---

## 1. 一句话总览

`dsh-zcode-native` 是一个 **DSH（DeepSeek Harness）插件**，作用是**从 DSH 的 agent 侧驱动本机的 ZCode 桌面应用**，完成「把一个自包含任务派给 ZCode、拿回结果」这件事。它对外提供：

- **4 条传输通道**：`app-server`（常驻 JSON-RPC 后端，主力）/ `cli`（一次性命令行）/ `cdp`（CDP DOM 自动化，3.17.2+ 已失效）/ `manual`（人工 checklist 兜底）。
- **1 个侧边栏「通道选择器」UI**：用户可以用开关控制 agent 能用哪些通道，用**拖放**调整通道优先级（谁被实际选中派发）。
- **一组 agent 工具**（subagent 派活 + 通道读写 + 启动器 + 手动兜底）。
- **3 个 loopback-only HTTP 路由**（`/status` `/ask` `/channels`），供 UI 与外部探测。

核心设计取向：**通道是「数据驱动的」**——UI、`zcode_dispatch` 路由器、`/ask` 后端选择器都读同一份通道策略（`order` + `enabled`），所以「加一条通道」≈ 在几个注册表里加一行 + 写一个传输实现（见 §5）。

---

## 2. 宿主/客户端拆分 + 模块图

DSH 插件分两半，**这是本插件最重要的架构约束，务必先懂**：

| 半 | 文件 | 运行环境 | 关键约束 |
| --- | --- | --- | --- |
| **宿主半（host）** | `lib/index.js` + `lib/*.js`（各通道/机制） | DSH 运行时（Node ESM） | 用 `export`/`import`；通过 `ctx.inject` 注册路由、subagent provider、工具 |
| **客户端半（client）** | `lib/client.js` | 浏览器（DSH Web GUI） | **经典脚本**：`window.__ModuleLoader__.load({id, factory:(require)=>{...}})`，**禁止 `import`/`export`**（会 SyntaxError 拖垮整个 web boot）；`React` 走 `require('react')`；**颜色只能用宿主 token**（`--dsw-*` 词表，见 §6） |

> 客户端半跑在别人的 DOM 里。它**只**负责渲染 + 调 loopback HTTP（`fetch` 到 `/status` `/channels`）。所有真正的「驱动 ZCode」逻辑都在宿主半。两半之间的**唯一契约是那 3 个 HTTP 路由的 JSON 形状**。

### 模块图（`lib/`）

```
index.js        宿主入口：Config schema + apply()。注册 3 路由 + 3 provider + 7 工具
client.js       客户端半：侧边栏「通道选择器」+ bundle 配置页（经典脚本，--dsw-* token）
channels.js     通道策略纯逻辑 + 落盘 IO（order/enabled/resolve/migrate/persist）
app-server.js   ★主力通道：app-server --stdio JSON-RPC 后端 + 会话映射 + 三级超时
cli.js          通道：一次性 `zcode.cjs -p`（进程退出即返回，无流式）
cdp.js          通道：CDP 连接（attach 到 debug 端口）
ask.js          通道：CDP DOM 自动化状态机（清→输→校验→发→读末轮）
checklist.js    通道：manual 人工 checklist 文本生成
provider.js     3 个 subagent provider + channel→provider 映射 + 结果整形
launch.js       启动器：版本探测/快失败/plainFallback 无端口回退
status.js       /status 数据源：account/client/plan/balance/catalog（各 try-catch 隔离）
sessions.js     CLI 通道用：从 ~/.zcode/cli/db/db.sqlite 解析 cwd→sessionId
checklist.md    manual 通道的兜底操作手册（被 checklist.js 读取）
```

依赖方向：`index.js` → 各通道/机制模块；各通道模块**互不依赖**（靠 `index.js` 在 `/ask` 里按 `backend` 分派）。`channels.js` 只被 `index.js` 和 `client.js`（通过 HTTP）消费。

---

## 3. 四条通道（逐条拆解）

每条通道的职责都是：**输入一个自包含 prompt（+ 工作区上下文），输出一个标准 outcome**（`{status, answer/text, elapsedMs, ...}`）。差异只在**传输层**和**生命周期**。

### 3.1 `app-server`（★主力，你要复刻的通道）— `lib/app-server.js`

**传输**：`spawn` 一个子进程 `node <zcode.cjs> app-server --stdio`，通过 **stdin/stdout 的「行分隔 JSON」** 做 JSON-RPC。这是 ZCode 官方支持的**常驻无头后端**，比 CDP（已死）和一次性 CLI 都稳：会话持久、有事件流、能真取消。

**为什么需要显式指定 node**：ZCode 硬依赖 `node:sqlite` + `node:sea`（Node 22+ 才齐）。GUI 启动的 shebang 在 headless 下会走错 node。所以插件**自己探测一个 sqlite-capable 的 node** 来 spawn（见 `nodeBinaryCandidates`）。

**JSON-RPC 线格式（关键，实测得出）**：
- 每行一个 JSON 对象，**没有 `jsonrpc` 字段**。
- 按 `id`/`method` 分类：
  - `{id, 无 method}` = **Response**（zcode→插件，对应我们发过的 request）
  - `{id, 有 method}` = **Request**（双向，server 也会发 request 给 client）
  - `{method, 无 id}` = **Notification**（双向，无回执）
- 我们发 request：`{id, method, params}`；发 notification：`{method, params}`。
- 错误形状：`{id, error:{message, code}}`（`1308`=额度，`1301`=内容安全）。

**核心方法（ZCode 侧 RPC）**：
- `session/create`：`{workspace:{workspacePath, workspaceKey}, mode:'yolo'}` → `{session:{sessionId, title, traceId}}`
- `session/list` / `session/resume` / `session/read`
- `session/send`：`{sessionId, content}` → `{accepted:true}`
- `session/stop`：fire-and-forget 通知
- `session/subscribe`：**订阅事件流（收事件的必要条件，见 §6）**
- server→client：`session/event` 通知（`{sessionId, seq, type, payload}`）

**两个类（分层）**：
- `AppServer`（`app-server.js:256`）= **底层 stdio 传输**：`start()` 起进程；`onStdout()` 按行缓冲（上限 `MAX_LINE_BYTES=4MB`）；`route(message)` 按上面的 id/method 分类分发；`answerServerRequest(id, method, params)` **自动应答** server 发来的 `interaction/*` 请求（`requestPermission`/`requestUserInput`/`requestOfficialMcpAuthHeaders`/`requestProviderRuntimeHeaders` 一律**明确拒绝**，见 §6）；`request(method, params, opts)` / `notify(method, params)` 发帧；`on(method, listener)`/`emit()` 事件订阅；`markDead`/`close`。
- `AppServerBackend`（`app-server.js:566`）= **单例管理器 + 会话逻辑**：`ensureStarted()` **懒启动**（第一次用时才 spawn，常驻，DSH 退出/进程死时重拉）；`sessionFor(workspacePath)` **每工作区一个会话**（查映射文件 → 有则 resume、无则 create，写回映射）；`subscribe()` 订阅该会话；`sessionExists()` 三态判存；`close()`。多工作区共享同一后端进程，同会话内部排队。

**会话映射（持久化）**：`workspacePath → sessionId`，存 `~/.dsh/dsh-zcode-native/session-map.json`（`SESSION_MAP_RELATIVE_PATH`）。这让 DSH 重启后 `resume` 还能接上同一个 ZCode 会话（GUI 里删了会话就自动新建）。

**三级超时（`runAppServerPrompt`，`app-server.js:1027`）——大任务的优雅收口**：
1. **一级（正常）**：等 `turn.completed`；用 `session/read` 的 `projection.status` 兜底判空闲。
2. **二级（优雅总结，600s 仍跑）**：向会话**排队**一个总结 prompt（`SUMMARY_PROMPT = '请总结当前进度并暂停执行'`），等当前回合**自然结束**后 drain 成新内容，返回 `{status:'timeout-summary', summary}`。
   - ⚠️ 排队**不是** `session/send`（运行中 send 会被拒 `-32010`），而是 **`v4/command` + `type:'sendText'` + `payload.requestedDelivery:'queue'`**（实测，见 §6）。
   - ⚠️ drain **不产生第二个 `turn.started`**——排队输入**继续同一条回合**，总结由 `turn.completed.response` 带回。所以实现里**数 `turn.completed` 次数**（`grace.drainCount>0 && grace.completedCount>grace.completedAtDrain`）来判「drain 后的新完成」。
3. **三级（硬兜底，排队后 +120s 仍卡死）**：`session/stop` 强停 → **重发**总结 prompt（`stop` 会丢弃排队输入，必须重发）→ 返回 `{…, hardStopped:true}`。

辅助：`createTurnState`/`applyEvent`（`app-server.js:911/953`）回合状态机（`turn.started/completed/failed/steerQueued/steerDrained/model.streaming/session.updated`）；`queueSummary`/`hardStopAndResend`/`waitForTurnIdle`/`sendSummaryWithRetry`。

**spawn 时的环境注入（`buildBackendEnv`，`app-server.js:231`）**：注入 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`（取捆绑的 `zcode-builtin.json` 与运行时激活副本里**较新的那个**）+ `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`（`~/.zcode/v2/provider_config.json`）+ `ZCODE_APP_VERSION`，且**覆盖**环境里的旧值（版本键控的运行时路径在 ZCode 自更新后会过期）。**两个 provider 文件必须同时给**，否则后端会重同步表、账号模型报「Provider Registry 中不存在 Model」。

### 3.2 `cli`（一次性）— `lib/cli.js`

`spawn` `node <zcode.cjs> [-p <prompt>] --cwd <ws> --no-color [--resume <sessionId>]`，prompt 走 **argv**（自包含、无 stdin、无流式），**进程退出即拿答案**。`DEFAULT_CLI_TIMEOUT_MS=600000`（CLI 内部会指数退避重试，可能很久）。已注入 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`（`builtinProviderConfigPath`）。会话解析走 `sessions.js`（读 `~/.zcode/cli/db/db.sqlite`）。**局限**：无流式、无持久会话、无真取消——这是 app-server 存在的理由。

### 3.3 `cdp`（DOM 自动化，3.17.2+ 已失效）— `lib/cdp.js` + `lib/ask.js`

`cdp.js` 只负责 `attach(port)` 连上 debug 端口。`ask.js` 是真正的状态机：把 ZCode 的**网页 composer 当 DOM 来驱动**（清空→输入→校验→点发送→读最后一轮），`expr` 里是页面侧选择器（`[contenteditable="true"]`、`group/assistant-turn` 等）。**为什么留着**：`3.17.2+` 的 ZCode 在 argv 解析阶段就拒绝 `--remote-debugging-port`（`bad option`，进程直接退出），CDP 已不可用；代码保留以便回退 3.17.1 或将来 ZCode 重新开放 debug 端口。**默认 `cdp:false`（禁用）**。

### 3.4 `manual`（人工兜底）— `lib/checklist.js`

无传输。`checklistFor({reason, backend, diagnostic})` 生成一份**人工操作手册**（读 `checklist.md`）：当所有自动化后端都不可用时，把「怎么手动驱动 ZCode」的步骤交给用户/agent 照做。`CHECKLIST_HINT` 会附加在不可达通道的报错尾部，提示「去调 `zcode_dispatch_checklist` 照做」。`manual` **故意不在 `CHANNEL_PROVIDERS` 里**（它返回文本，不是 subagent 激活）。

---

## 4. 通道策略 + 选择器（`lib/channels.js`）

一份**数据驱动的**策略，是「加通道」时 UI/路由/选择器自动跟上的一切的根：

```js
CHANNEL_IDS      = ['app-server', 'cdp', 'cli', 'manual']
LEGACY_CHANNEL_IDS = ['cdp', 'cli', 'manual']        // 旧 3 通道，migratePolicy 用
DEFAULT_ORDER    = ['app-server', 'cli', 'manual', 'cdp']
DEFAULT_ENABLED  = { 'app-server': true, cdp: false, cli: true, manual: true }
POLICY_RELATIVE_PATH = ['.dsh', 'dsh-zcode-native', 'channel-policy.json']
```

- 策略 = `{ order:[...], enabled:{...} }`，落盘 `~/.dsh/dsh-zcode-native/channel-policy.json`（**不入库**）。
- `resolveChannel(policy)` = **`order` 里第一个 `enabled` 的** = 实际被选中派发的通道（`/status` 与 UI 的 `selected` 都来自它）。
- `validateOrder` 强校验全排列；`readPatch` **拒绝未知字段**（含 `file`/`path`，防路径穿越）；`mergePolicy` 逐键合并；`migratePolicy` 把旧 3 通道策略迁到 4 通道。
- `POST /channels` 与 `zcode_channels` 工具**共用** `applyPolicyPatch`（改策略的唯一入口）；落盘用「**先写盘再改内存态**」，写失败则内存态不变（并发不丢改动）。

**侧边栏 UI（`lib/client.js`）**：按 `order` 渲染四行（序号 + 拖拽柄 + 名称 + 一句话描述 + 启用开关），HTML5 拖放重排 + 乐观更新/失败回滚 + 10s 轮询。`CHANNEL_META` 里每条通道一行 `{name, hint}`——**这就是「加通道时 UI 要加的唯一一处」**（数据驱动，无需改渲染逻辑）。

---

## 5. 如何新增一条通道（扩展指南 —— 对 AutoClaw 作者最有用的部分）

本插件是**数据驱动 + 注册表**的，加一条通道（比如将来把 AutoClaw 作为 `auto` 通道并入）大致是**在 5 个注册表各加一行 + 写 1 个传输实现 + 1 个测试**：

1. **`lib/<channel>.js`**：实现传输层。若像 app-server 那样是**常驻后端**，复刻 `AppServer`（底层 stdio 传输）+ `AppServerBackend`（单例 + 会话映射 + 三级超时）两个类；暴露一个 `run<Channel>Prompt(options)` 返回标准 outcome。
2. **`channels.js`**：`CHANNEL_IDS` 加 id；`DEFAULT_ORDER` 加位置（**新通道默认追加末尾**，不动存量顺序——这是本插件的一贯做法，保证存量零行为变化）；`DEFAULT_ENABLED` 给默认开关。
3. **`provider.js`**：加一个 `<Channel>SubagentProvider` 类 + 在 `CHANNEL_PROVIDERS` 加 `id → providerName` 映射（若是「返回文本」型通道则**不加**，走 manual 那条路）。
4. **`index.js`**：`/ask` handler 加 `backend === '<channel>'` 分支；`apply()` 里注册 provider + 注册对应 agent 工具；`Config` schema 加 `xxxEnabled`/`xxxEntry`/`xxxNode` 等覆盖口（默认值指向自动发现）。
5. **`client.js`**：`CHANNEL_META` 加 `{name, hint}` 一行。**UI 自动多渲染一行**。
6. **`test/<channel>.test.mjs`**：纯逻辑（策略/映射/协议解析）单测 + 路由/工具集成测。**回归必须全绿**（`node --test` 在 DSH 沙箱被拦，**逐文件** `node test/<f>.mjs` 跑）。

**关键不变式（加通道时不能破）**：
- 客户端半仍是**经典脚本**（0 import/export）、颜色只用 `--dsw-*`。
- 路由仍 **loopback-only**。
- 通道策略落盘**不入库**。
- 新通道**默认追加 order 末尾**，存量行为零变化。

> 对 AutoClaw 的启示：若 AutoClaw 的 app-server 与 ZCode 同构（同一套 `zwork` 代码），你大概率能**直接复用 `AppServer`/`AppServerBackend` 的两个类**，只换 entry 发现（AutoClaw 的 `xxx.cjs`/node 路径）+ 环境注入键名。若线协议不同，则 `AppServer` 的 `route()`/`request()` 需要按 AutoClaw 的帧格式调整。

---

## 6. 关键机制 + 踩坑清单（协议与环境的硬事实）

**协议实测修正（ZCode 4.0.0，详见 `docs/zcode-native/APP-SERVER-CHANNEL.md §7B`）——文档与活体矛盾，以下以活体为准：**
- `session/subscribe` 是**收事件的必要条件**：不订阅，后端推 0 条事件（第一版实现因此挂到超时）。
- `session/send` 在**回合运行中被拒**（`-32010 A prompt is already running`），**不排队**。真排队通道 = `v4/command` + `type:'sendText'` + `payload.requestedDelivery:'queue'`（`guide` 会被降级为 queue）。
- drain **同回合**继续，**不起第二个 `turn.started`**；总结由 `turn.completed.response` 带回。
- `turn.terminal`（0.15.2+）在 4.0.0 上**不出现**，别依赖它判回合结束。
- `session/list` **不带 workspace** = 跨工作区最近 50 条（验活必须带 workspace 参数）。
- server 会反复发 `interaction/*` 请求（`requestOfficialMcpAuthHeaders`/`requestProviderRuntimeHeaders`）：无头端**必须明确应答/拒绝**，否则挂死。

**环境硬事实：**
- 必须用 **sqlite-capable node**（`node:sqlite` + `node:sea`，Node 22+）spawn 后端；探测链 `nodeBinaryCandidates`：`ZCODE_NODE` →（非 Electron 的）`process.execPath` → `C:\Program Files\nodejs\node.exe` → `which node` → Zed 捆绑 node。
- **两个 provider 配置文件必须同时注入**（`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` + `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`），且覆盖环境旧值。
- ZCode **静默自更新**频繁（3.17.2→3.18.0→3.18.2→3.19.1→4.0.0）：**任何通道验证前必重探版本**，旧结论不延续。
- ZCode GUI 一律**用户手动启动**（DSH 沙箱 spawn ZCode.exe 会静默退出）；app-server 无头 spawn 不受此限。
- `3.17.2+` 在 argv 解析阶段拒绝 `--remote-debugging-port`（`bad option`，早于单实例锁 → 用户实例存活时可安全做带端口探测）。
- CLI 失败模式含 429 限流 + **内部指数退避**（可拉到 250s+）：探测客户端超时应 ≥600s；客户端先超时会留**孤儿进程**。
- 本机 `/status` 探测：`Invoke-RestMethod` 会挂起，**用 `curl.exe`**。

**插件架构硬约束（加任何代码都不能破）：**
- 客户端半 `lib/client.js` 是**经典脚本**：0 `import`/`export`；宿主 token 真实词表是 **`--dsw-*`**（**`--dsh-*` 宿主从未定义**，引用不存在的 token 会静默继承同值、无报错——引用前必须从 asar 抽真实 CSS 反查存在性）。
- 路由 **loopback-only**；颜色只用宿主 token / `currentColor` / `color-mix(in oklab)` / `light-dark(oklch)`，禁字面 hex/`box-shadow`/`backdrop-filter`/外链字体。
- 落盘文件（`channel-policy.json`/`session-map.json`）**不入库**。
- 子代理 **activation 是异步的**（`startActivation` 立即返回 `subagentId`）→ 工具内无法 await 通道失败，**跨通道自动回退不可行**；「优先级」= 激活哪一条通道，失败走 `CHECKLIST_HINT` 兜底。

---

## 7. 持久化文件一览

| 文件 | 内容 | 归属 |
| --- | --- | --- |
| `~/.dsh/dsh-zcode-native/channel-policy.json` | 通道策略 `{order, enabled}` | 本插件（不入库） |
| `~/.dsh/dsh-zcode-native/session-map.json` | app-server 每工作区会话 `workspacePath→sessionId` | 本插件（不入库） |
| `~/.zcode/cli/db/db.sqlite` | ZCode CLI 会话库（`sessions.js` 只读解析 cwd→sessionId） | ZCode |
| `~/.zcode/v2/credentials.json` | 账号凭据（`status.js` 解密只读，**只报身份不报 token**） | ZCode |
| `~/.zcode/v2/provider_config.json` | 个人 provider 表（app-server 注入用） | ZCode |

---

## 8. 入口/路由/工具速查

**3 个 loopback-only HTTP 路由**（`index.js`）：
- `GET/HEAD /plugins/dsh-zcode-native/status` → `{at, config, account, client, plan, balance, catalog, channels:{order,enabled,selected}}`
- `POST /plugins/dsh-zcode-native/ask` → body `{prompt, backend:'cdp'|'cli'|'app-server', cwd?, sessionId?}`（`app-server` 要求 `cwd` 绝对路径）→ `{status, answer/text, elapsedMs, backend, ...}`
- `GET/POST /plugins/dsh-zcode-native/channels` → 读/改通道策略

**7 个 agent 工具**（`index.js` 注册）：
- `subagent_zcode`（CDP）/ `subagent_zcode_cli` / `subagent_zcode_appserver`（三通道 subagent 激活，异步返回 `subagentId`）
- `zcode_launch`（启动器：版本探测/快失败/`plainFallback` 无端口回退）
- `zcode_dispatch`（**策略感知路由器**：按 `resolveChannel` 选启用且优先级最高的通道派发）
- `zcode_channels`（读/改通道策略，与 `POST /channels` 共用同一入口）
- `zcode_dispatch_checklist`（manual 兜底，返回人工手册文本）

**Config schema 覆盖口**（`index.js`）：`debugPort` `cacheMs` `askTimeoutMs` `autoLaunch` `zcodeExecutable` `launchTimeoutMs` `cliEnabled` `cliEntry` `cliTimeoutMs` `cliSessionId` `channelPolicyFile` `appServerEnabled` `appServerEntry` `appServerNode`（均默认空/自动发现，测试可指向临时目录）。

---

## 附：与本插件「合并 AutoClaw」的对齐建议

1. **先做传输层对齐**：确认 AutoClaw 的 `app-server`（或等价后端）是否同一套 `zwork` JSON-RPC 线格式。若是，`AppServer`/`AppServerBackend` 两类基本可直接复用，只换 entry 发现 + env 键名。
2. **作为第 5 通道并入**（`auto`）：走 §5 的 6 步，默认追加 order 末尾、默认 `enabled:false`（先让用户手动启用，验证后再放开）。
3. **不要动 `manual` 的「返回文本」特例**：若 AutoClaw 也有人工兜底手册，参照 `checklist.js` 单独做，不要塞进 `CHANNEL_PROVIDERS`。
4. **会话映射独立命名空间**：AutoClaw 的会话映射建议用 `~/.dsh/dsh-zcode-native/auto-session-map.json`，别和 ZCode 的 `session-map.json` 混用。
5. **回归红线**：任何并入改动后，`node test/<f>.mjs` 逐文件必须全绿（当前基线 **277 例 / 276 绿**，唯一红 = 既有 `cli.test.mjs:73` darwin 路径断言，win32 必红）。
