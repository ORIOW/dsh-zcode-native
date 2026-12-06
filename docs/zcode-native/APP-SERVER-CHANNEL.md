# 借鉴 zcode-acp 改进 dsh-zcode-native

> 分析对象：`william0wang/zcode-acp`（`zcode-acp-server` v0.100.0，Apache-2.0）
> 目标：`dsh-zcode-native`（当前 0.3.0，三通道 CDP / CLI / 手动派单）
> 参考源码只读副本：`.dsh/ref/zcode-acp-main/`（gitignored，不入库）
> 撰写日期：2026-12-01

## Attribution（归属披露）

本文档提出的 **app-server 通道**思路、**协议事实**与**传输层设计**参考自公开开源项目
**`william0wang/zcode-acp`**（Apache-2.0，`zcode-acp-server`）：

- **思路**：用 `zcode app-server --stdio` 这个常驻 JSON-RPC 后端代替已经失效的 CDP 通道、
  作为一次性 CLI 通道的主力后端——这个判断来自对 zcode-acp 架构的分析。
- **协议事实**：线格式、方法名、事件类型、错误码等，全部核对该项目的 `docs/PROTOCOL.md`
  （并在本机 ZCode 4.0.0 上**活体复核**，见 §7B）。
- **设计参考**：stdio JSON-RPC 传输的形状（行分隔解析、id 分配、请求-响应复用表、
  通知分发、watchdog）来自该项目的 `src/backend/jsonrpc-child.ts`；
  「怎么把这个后端拉起来」（provider env 三件套、显式的带 `node:sqlite` 的 Node）
  来自该项目的 `src/backend/resolve.ts`。

**本仓库的实现是零依赖重写，不复制该项目的代码**：用纯 ESM 重新实现了同样的传输契约，
没有采用它的 `@agentclientprotocol/sdk`、TypeScript、vitest 或任何构建链，也没有沿用它的
模块结构（参考实现有 `stderr` 环形缓冲、分离式看门狗进程、记忆化的解析目录；
本仓库这三样都没有）。参考的**是「怎么拉起这个后端」这一层做法**：provider env 三件套
的名字与含义、Node 候选链的思路、以及 `session/subscribe` / `session/stop` 这两个
ZCode 自身的协议方法。
Apache-2.0 允许这样做，但许可要求保留归属声明——所以本节与 README 的披露段都写在这里。

## TL;DR（最重要的一条建议）

**新增第四条通道 `app-server`**：一个常驻的 `zcode app-server --stdio` JSON-RPC 后端子进程。
它能**替代已失效的 CDP 通道**、并**取代一次性 CLI 通道**，一次性获得三样我们现在都没有的能力：
**会话持久化**、**事件流式回传**、**真正的取消（cancel）**。

这条通道**已在本机 ZCode 4.0.0 上实测跑通**（见 §3），而且我们现有的 CLI 通道
（`lib/cli.js`）**已经注入了最关键的那个 env**（`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`）——
也就是说，`app-server` 不是从零开始，而是现有 CLI 通道向「持久后端」的自然延伸。

---

## 1. 参考架构：zcode-acp 是怎么驱动 ZCode 的

`zcode-acp-server` 是一个 **ACP（Agent Client Protocol）桥接器**：把 ZCode 的无头后端
接到 Zed / JetBrains 等编辑器。它**不靠 CDP 的 DOM 自动化**，也**不靠一次性 CLI**，
而是驱动 ZCode 内置的一个 **JSON-RPC-over-stdio 后端**：

```
编辑器 (Zed/JetBrains)
   ACP (stdio JSON-RPC)
        ↓
zcode-acp-server   handlers/ → translators/ → backend/
        ↓
zcode app-server --stdio   （行分隔 JSON-RPC 子进程，无 GUI、无调试端口）
```

关键机制（都来自 `docs/ARCHITECTURE.md` / `docs/PROTOCOL.md` / `src/backend/*`）：

- **线协议**：行分隔 JSON（**没有 `jsonrpc` 字段**）。按 `id`/`method` 有无区分
  请求 / 响应 / 通知。方法：`session/create`、`session/list`、`session/resume`、
  `session/send`、`session/stop`、`session/read`、`session/subscribe`，以及服务端
  主动推的 `session/event` 通知（`turn.started` / 文本增量 / 工具调用 …）。
- **懒会话**：`session/new` 只返回一个占位 id，真正的后端会话在**第一次用到时**
  才创建；占位→后端 id 的映射**持久化**到 `~/.zcode/v2/acp-lazy-sessions.json`，
  所以跨桥进程重启 `resume` 永远不报 "Session not found"。
- **双路事件流**：实时 `EventTranslator`（吃 `session/event` 推送）+ 快照
  `ProjectionDiffer`（回合结束时 diff `session/messages`+`session/read` 兜底），
  单一 `dispatchEvent` 出口，用 `seenToolIds` 去重，防止同一工具被发两次。
- **认证自处理**：桥自己从 `~/.zcode/v2/config.json` 读 GLM key，经 env 转发给子进程，
  编辑器侧完全不碰凭据。
- **零遥测**：整个代码库只有一个出站请求（配额 API）。

**对我们最有价值的，是 `src/backend/resolve.ts` 里「怎么把这个后端拉起来」的那套**：
- 解析 `zcode.cjs`（PATH 优先，否则桌面 bundle 的 `resources/glm/zcode.cjs`）；
- 用一个**显式的、带 `node:sqlite`+`node:sea` 的 Node** 来跑（绕过 GUI 启动时
  `node` 不在 PATH、shebang 失败的问题）；
- 注入三个 env：`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` + `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`
  + `ZCODE_APP_VERSION`（后两个我们目前没注入，见 §5.1）；
- `app-server --stdio` 参数 + 一个 `--disallowed-tools`（禁掉 Cron* 等宿主才有的工具）。

---

## 2. 我们现在有什么（三通道对照）

| 维度 | CDP（`ask.js`/`cdp.js`） | CLI（`cli.js`） | 手动派单（`checklist.js`） | **app-server（建议新增）** |
|---|---|---|---|---|
| 传输 | 桌面 `--remote-debugging-port` + DOM 自动化 | 一次性 `zcode.cjs -p`（argv 传 prompt） | 人看清单手动操作 GUI | 常驻 `app-server --stdio` JSON-RPC |
| 3.17.2+ / 4.0.0 状态 | **失效**（拒调试端口，`bad option`） | 可用（但无状态） | 可用（但靠人） | **可用（本机 4.0.0 实测）** |
| 会话持久化 | 有（复用 GUI 会话） | 弱（`--resume` 借模型选择） | 有（GUI 里） | **有（后端 sqlite + 可 resume）** |
| 事件流式回传 | 有（轮询 DOM） | **无**（进程退出才有答案） | 无 | **有（`session/event` 推送）** |
| 真取消 | 弱 | **无**（只能 kill 进程） | 无 | **有（`session/stop`）** |
| 结构化 | 文本（DOM 抓取） | 文本（stdout） | — | **JSON-RPC 结构化** |

一句话：**我们的 CLI 通道是「每次问一句、等进程退出」，而 app-server 是「常驻一个可对话、
可流式、可取消的会话后端」。** CDP 已经死了，手动派单是兜底——app-server 正好填上
「既可靠又有会话/流式/取消」这个空档。

---

## 3. 决定性发现：app-server 在本机 ZCode 4.0.0 可用（已验证）

不是推测，是实测（`.dsh/probe-app-server.mjs`，只读、自终止、30s 超时）：

1. bundle 里两个关键文件都在：
   - `C:\Program Files\ZCode\resources\glm\zcode.cjs`（15.8 MB）
   - `C:\Program Files\ZCode\resources\config\provider\zcode-builtin.json`（261 KB）
   - 个人表 `~/.zcode/v2/provider_config.json` 也在。
2. 用系统 Node v26.7.0（`node:sqlite`+`node:sea` 均 OK）拉
   `node zcode.cjs app-server --stdio`，注入三个 provider env。
3. 后端**无 GUI、无调试端口**干净启动（~10s，5 条 `startup/storageState` → `ready`）。
4. 我们发了一个**只读**的 `session/list`，后端**正确应答**：
   `{"id":1,"result":{"sessions":[]}}`，stderr 为空。

**结论：`app-server --stdio` 通道在本机完全可行，且不需要任何 GUI / 调试端口。**
这直接推翻了我们「CDP 死后只剩一次性 CLI」的旧前提。

---

## 4. 核心改进：新增 `app-server` 通道

### 4.1 相比现有通道，我们净得什么

- **会话持久化**：后端会话存 `~/.zcode/v2`（sqlite），可 `resume`，跨 DSH 重启不丢。
- **事件流式**：`session/subscribe` 后，回合的文本增量 / 工具调用 / 状态变化**实时**
  推过来——DSH 侧可以边跑边显示，而不是干等 10 分钟。
- **真取消**：`session/stop`（桥侧取消），比「kill 整个进程」干净得多。
- **结构化**：JSON-RPC 有明确的成功 / 错误码（如 `1308` 配额、`1301` 内容安全），
  不用再去剥 ANSI、猜 stderr。

### 4.2 要建什么

新增一个模块 `lib/app-server.js`（与 `lib/cli.js` 同层的「后端进程契约」），
保持我们现有的**依赖可注入、纯逻辑可单测**风格。核心是一个 **stdio JSON-RPC 传输**：

```js
// lib/app-server.js（草图，风格对齐 cli.js）
// 一个常驻 app-server 子进程 + 行分隔 JSON-RPC：请求复用(id→Promise)、
// 读循环、服务端 session/event 通知回调、watchdog。

export class AppServer {
  constructor({ entryPath, nodeBin, env, cwd, onEvent }) { /* spawn 后建 id 复用表 */ }
  async request(method, params, { timeoutMs } = {}) { /* 写一行 JSON，等 id 响应 */ }
  // 语义化包装：
  async createSession(workspace) { return this.request('session/create', { workspace }) }
  async listSessions(workspace)  { return this.request('session/list',  { workspace }) }
  async resumeSession(sessionId, workspace) { return this.request('session/resume', { sessionId, workspace }) }
  async sendPrompt(sessionId, content) { return this.request('session/send', { sessionId, content }) }
  stopTurn(sessionId) { return this.request('session/stop', { sessionId }) }
  async readSession(sessionId) { return this.request('session/read', { sessionId }) }
  async close() { /* SIGTERM + 收尾 */ }
}
```

- **复用现有 `resolve` 能力**：`cli.js` 已有 `candidateCliEntries()` /
  `builtinProviderConfigPath()`，`app-server.js` 直接 import 复用，别重写。
- **传输契约**（来自 `PROTOCOL.md`）：按 `id`+`method` 有无分类；响应带 `id`+`result`
  或 `id`+`error`；通知只有 `method`（如 `session/event`）。读循环按行切、JSON.parse、
  分发给「pending 请求表」或 `onEvent` 回调。**忽略 `startup/storageState` 这类启动噪声。**

### 4.3 接到我们现有的模块（映射）

| 现有模块 | 改动 |
|---|---|
| `lib/provider.js` | 新增一个 `app-server` 后端 provider（与 CDP/CLI provider 并列），`start()` 里 `new AppServer(...)`；把 `session/send`+`session/subscribe` 包成「发 prompt→流式收事件→回合结束出答案」 |
| `lib/channels.js` | `CHANNEL_IDS` 加 `'app-server'`；默认顺序建议 `[app-server, cli, manual]`（它比 CLI 强、比 CDP 可靠）；策略落盘/`resolveChannel` 逻辑**不用动**（已经是数据驱动的） |
| `lib/index.js` | `/ask` 路由加 `backend: 'app-server'` 分支；`subagents`/`tools` 注入里按策略暴露 `subagent_zcode_appserver`（或复用 `zcode_dispatch` 路由器） |
| `lib/client.js` | 选择器 UI **几乎零改动**——它就是按 `order` 渲染三行、拖拽排序、开关启停的数据驱动 UI；`CHANNEL_IDS` 变成 4 个后自动出第 4 行（文案/描述映射补一条即可） |
| `test/` | 新增 `app-server.test.mjs`：注入假 spawn，验证请求复用 / 通知路由 / 错误码 / `session/stop` / 关闭；`channels.test.mjs` 加 4 通道用例 |

> 注意：`client.js` 必须保持**经典脚本**（无 import/export）、host-token CSS 不变；
> 所有新逻辑都放 host 侧 `lib/*.js`（现代 ESM），这条红线不破。

### 4.4 通道选择器集成（几乎是免费的）

我们 0.3.0 刚做完的三通道选择器是**数据驱动**的：UI 按策略里的 `order` 渲染、
拖拽改序、开关启停，`zcode_channels` 工具 + `GET/POST /channels` 读写策略文件
`~/.dsh/dsh-zcode-native/channel-policy.json`。所以加第 4 条通道：

- `CHANNEL_IDS` 加一项 → UI 自动多一行、可拖可开关；
- 默认顺序把 `app-server` 放**第一**（最可靠）；
- **CDP 可以直接退役**（3.17.2+ 全死，留着只会误导），或降级为「GUI 观测」用途；
- 一次性 CLI 保留为「轻量一问一答 / 不想要常驻会话」的场景，或一并退役。

---

## 5. 次级改进（从 zcode-acp 借的具体模式）

这些是**独立于新通道、现在就能做**的小改进，多数几行到几十行：

### 5.1 补全 provider env 注入（当前只有 1/3）

`cli.js` 现在只注入 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`。zcode-acp 证明了**三个都要**：
- `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`（已有）
- `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`（个人模型/自定义 provider；缺了会在某些
  场景触发「Provider Registry 中不存在 Model」）
- `ZCODE_APP_VERSION`（`User-Agent: ZCode/<ver>` + `X-ZCode-App-Version`，Start Plan
  网关会校验；缺了部分请求被拒）

> 建议：把「定位 provider 表 + 组 env」抽成一个共享函数，CLI 和 app-server 两个通道共用。

### 5.2 显式的、带 sqlite 的 Node（`candidateNodeBinaries`）

`cli.js` 现在硬编码 `spawn('node', ...)`——GUI 启动时 `node` 可能不在 PATH、或版本
不带 `node:sqlite`（ZCode 后端硬依赖）。zcode-acp 的 `candidateNodeBinaries()` +
`nodeSupportsBackendRuntime()` 给了一个稳妥的候选链（`ZCODE_NODE` → 桥自身 execPath →
`C:\Program Files\nodejs\node.exe` → `which node`），并**探活** sqlite/sea。建议照搬这个思路。

### 5.3 懒会话 + 持久化映射（可选，Phase 3）

`acp-lazy-sessions.json` 模式：DSH 侧先给一个占位 id，真会话首用时建，映射原子写盘
（temp+rename）。收益：跨 DSH 重启 resume 不丢、启动不建空会话。**非必需**，但便宜。

### 5.4 事件流 + 取消（新通道的核心收益，Phase 2）

`session/subscribe` 收 `session/event`，`session/stop` 取消。这是 app-server 相对
CLI 的**质变**，也是 DSH 侧能「边跑边显示 + ESC 取消」的前提。

### 5.5 版本门控

- CDP 有 `CDP_REFUSING_MIN_VERSION`；app-server 需要**反向门控**：`app-server` 是哪个
  ZCode 版本引入的？低于它就用 CLI 兜底。（4.0.0 可用已确认；3.x 需补测，见 §8。）
- 把「通道可用性 = f(ZCode 版本, 环境)」这套判断收敛到一处，供 `/status` 与选择器共用。

---

## 6. 明确不采纳（范围纪律，YAGNI）

zcode-acp 是个**给编辑器生态做的完整 ACP 服务**，我们是个 **DSH 插件**。只借「怎么驱动
ZCode 后端」这一层，**不要**搬它的产品形态：

| 不采纳 | 原因 |
|---|---|
| ACP 协议本身（`@agentclientprotocol/sdk`、initialize/handshake） | 我们不是给 Zed/JetBrains 做服务，DSH 有自己的工具/子代理契约 |
| `remote/`（hub 守护、WS 字节代理、多客户端广播） | 我们是本机单用户插件，无远程/多客户端需求 |
| `v2/`（第二套 ACP 协议面） | 同上，单面即可 |
| `quota/`、`push/`（WeCom 推送）、`replay/`、`rewind/`、`sandbox-allow/` | 超出「派任务给 ZCode」的核心范围 |
| TypeScript + vitest + eslint/prettier 全家桶 | 我们现状是**纯 ESM + `node --test`**，保持轻量；不引入构建链 |
| Rust `martty` TUI | 我们是 DSH 侧边栏 UI，不需要独立 TUI |

---

## 7. 分阶段落地（具体第一步）

- **Phase 0（已完成）**：可行性 spike——`.dsh/probe-app-server.mjs` 证明 `app-server --stdio`
  在本机 4.0.0 可启动、可应答。
- **Phase 1（最小可用通道）**：`lib/app-server.js` 实现传输 + `session/create`+
  `session/send`+`session/stop`+`session/read`；`provider.js` 加 app-server provider；
  `channels.js`/`index.js`/`client.js` 接入第 4 通道（默认第一）；`/ask` 支持
  `backend:'app-server'`。验收：经 `/ask` 发一个 prompt，拿到结构化答案；选择器里
  app-server 行可开关/排序；`app-server.test.mjs` 全绿，既有 209 例回归不破。
- **Phase 2（流式 + 取消）**：`session/subscribe` 事件流接到 DSH（回合进度可见）+
  `session/stop` 取消。
- **Phase 3（持久化 + resume，可选）**：懒会话 + `acp-lazy-sessions.json` 式映射，跨重启 resume。
- **Phase 4（退役 CDP）**：确认 app-server 覆盖 CDP 的历史用途后，移除/降级 CDP 通道，
  减少维护面（`ask.js`/`cdp.js` 可归档）。

---

## 7A. P1 设计定稿（2026-12-01 与用户逐项敲定，9 项裁定）

1. **会话映射**：每个工作区（项目目录）一个**持久** ZCode 会话。首次派发 `session/create`（`mode:"yolo"`），映射 `workspacePath→sessionId` 写 `~/.dsh/dsh-zcode-native/app-server-sessions.json`（原子写）；插件重启后读映射 + `session/list` 验存活再 `session/resume`；用户在 GUI 里删了就新建。
2. **后端进程**：插件级**单例**。首次 app-server 派发时 spawn，常驻；DSH 退出/插件卸载时关闭；意外死掉下次派发自动重拉。多工作区共享一进程；同会话派发在插件层排队（后端另有 per-session 串行锁）。
3. **通道形态**：四通道 `[app-server, cli, manual, cdp]`；`cdp` **默认禁用**（代码保留，P4 正式退役）；用户现有策略文件（manual 排首位）**保留不动**，新通道**追加到 order 末尾**由用户拖位；`cli` 保留。
4. **交互策略**：创建的会话 `mode:"yolo"`（工具执行自动批准，无头安全）；收到意外的 `interaction/requestPermission`/`requestUserInput`（如 resume 了 GUI 非 yolo 旧会话）→ **自动拒绝 + 回合以明确错误结束**（提示在 GUI 处理或改手动通道）+ 原始请求记日志。绝不挂死等待。
5. **回合结束 + 大任务超时 = 三级策略**（用户裁定：超时不硬停，先让 ZCode 自己总结）：
   - **一级 · 正常完成**：`turn.completed`（事件主路）/ `session/read` `projection.status`（兜底）→ 返回结果。
   - **二级 · 优雅总结**（到达 `askTimeoutMs`，默认 600s，仍在跑）：`session/send`「请总结当前进度并暂停执行」→ 排队在运行中回合之后（`turn.steerQueued`）；当前回合**自然结束**后排队 prompt **自动 drain 成新回合**（`turn.steerDrained` → `turn.started`）→ agent 输出进度总结 → `turn.completed` → DSH 返回 `{status:'timeout-summary', summary}`。
   - **三级 · 硬兜底**（二级排队后 N 秒，默认 120s，当前回合卡死不结束）：`session/stop` 强停 → **重发**总结 prompt（stop 会丢弃已排队的输入，必须重发）→ 总结回合跑完 → 返回 `{status:'timeout-summary', summary, hardStopped:true}`。
   - **前置 spike（实现第一步）**：活体实测 4.0.0 后端「运行中 `session/send` → drain 语义」——协议文档对 drain/drop 的表述有歧义（drained 输入成为持久 USER 消息 vs「queued send 在 turn 结束被静默丢弃」，后者疑指 **stop** 场景），实测为准。若 drain 不成立 → 二级降级为「stop + 重发总结」（即三级直走），三级不受影响。
6. **P1 范围**：In = `lib/app-server.js`（JSON-RPC 传输 + create/list/resume/send/stop/read/subscribe）+ 映射文件 + provider `zcode-app-server` + 工具 `subagent_zcode_appserver` + `/ask` 加 `backend:'app-server'`（workspace=`body.cwd` 绝对路径必填，与 cli 分支同约定）+ `zcode_dispatch` 路由 + 选择器第 4 行 + `test/app-server.test.mjs` + channels 4 通道用例 + 文档。Out（P2+）= 回合进度流式展示、模型选择、CDP 代码退役、usage 计费展示。
7. **可用性**：不做静态版本门（ZCode CLI 内部版本线 0.14.8/0.15/0.16 与 GUI 版本不一一对应，3.x 无法回测）；spawn 后 `session/list` **活体握手**，失败 → `/status` 与选择器显示原因，用户在 UI 切通道。`probeAppVersion` 保留用于展示与 CDP 门控。
8. **验收**：① `/ask backend:app-server` 发「Reply with exactly one line: DSH-AS-OK」拿到回复；② 验收时 **ZCode GUI 保持开着**（验证后端与 GUI 并发共享 `~/.zcode/v2` sqlite）；③ 用户目视：会话在 dsh-zcode-native 项目下；④ 第二次派发复用同一会话（GUI 同一对话第二个回合）；⑤ DSH 重启后映射 resume 生效；⑥ 回归全绿（现 209 例 1 既有红 + 新增用例全过）。
9. **执行与发布**：任务单 → **DSH 内部 work 会话**实现（2026-12-01 用户可能开新 work 会话执行，单内 executor 写「用户指定的 DSH work 会话」不绑死会话 id）；noreply 本地提交、用户确认前不 push；验收后 push + bump **0.4.0** + 离线升级已装插件。

## 7B. P1 实现笔记（2026-12-01 实施后的实测结论）

> P1 状态：**已实现**（`lib/app-server.js` + 四通道接线 + `test/app-server.test.mjs`）。
> 本节记录**活体实测**的结果——它们修正了 §7A 里几处基于文档的推断。
> 实测脚本在 `.dsh/probe-drain.mjs` / `.dsh/probe-drain2.mjs` / `.dsh/probe-seq.mjs`
> / `.dsh/probe-read.mjs`（gitignored）。

### 7B.1 drain spike 结论：**drain 成立**（§7A 第 5 条）

**结论**：排队输入确实会在当前回合自然结束后 drain 成一条持久 USER 消息，
总结由**后续的** `turn.completed` 带回。§7A 第 5 条的二级策略按设计实现。

**证据**（2026-12-01，本机 ZCode 4.0.0.10870，临时工作区）：

```
[10.0s] turn.started          {"turnNumber":0,"input":"Count from 1 to 60…"}
[10.3s] turn.steerQueued      {"pendingInputId":"queue_9d89…","input":"请总结当前进度并暂停执行"}
        queue ack -> {"status":"accepted","result":{"type":"inputAccepted","delivery":"queue"}}
[38.2s] session.updated       {"content":"# 从 1 到 60 的数字事实…"}
[38.3s] turn.steerDrained     {"pendingInputIds":["queue_cd65…"],
                               "drainedInputs":[{"pendingInputId":"queue_cd65…","text":"请总结当前进度并暂停执行"}]}
[42.7s] turn.completed        {"response":"## 当前进度总结\n\n✅ 已完成任务：从1到60每个数字…"}
```

关键：**drain 之后没有第二个 `turn.started`**。排队的输入被注入成持久 USER 消息，
**继续同一条回合**，总结文本由那一条 `turn.completed` 的 `response` 带回。
所以实现里数的是 `turn.completed` 的**次数**，不是 `turn.started` 的次数。

### 7B.2 修正 1：`session/send` 在回合运行中会被**拒绝**，不是排队

§7A 第 5 条写的是「`session/send` 排队 → `turn.steerQueued`」。实测**不成立**：

```
A) session/send -> {"error":{"code":-32010,"message":"A prompt is already running for this session"}}
```

`session/send` 在回合运行中被**直接拒绝**（-32010），既不排队，也**不**产生
`turn.steerQueued`。真正的排队通道是 v4 命令面：

```
B) v4/command -> {"status":"accepted","result":{"type":"inputAccepted","delivery":"queue"}}
```

即 `v4/command` + `type:"sendText"` + `payload.requestedDelivery:"queue"`。
实测 `requestedDelivery:"guide"` 会被后端**降级成 `"queue"`**（ack 里仍然是
`delivery:"queue"`），所以实现统一用 `"queue"`。

> 协议文档（PROTOCOL.md §Steer lifecycle）对此有歧义；实测为准——这正是 §7A 第 5 条
> 要求先做 spike 的原因。

### 7B.3 修正 2：`turn.completed` 是回合结束的**唯一**主信号

`turn.terminal` 在 4.0.0 上**不出现**（实测 0 次）。一级判定用 `turn.completed`，
`session/read` 的 `projection.status`（实测：运行中 `"running"`，结束后 `"idle"`）作兜底。

### 7B.4 修正 3：答案文本有三个来源

`turn.completed.payload.response` 是权威答案；`session.updated.payload.content` 是
**整条消息**（不是增量，收到就替换）；`model.streaming` 的 `kind:"text_delta"` 是增量。
实现里三者都收，但以 `response` 为准。

### 7B.5 实测到的其他事实

| 事实 | 值 |
|---|---|
| `session/create` 的 `mode:"yolo"` | 生效（`settings.mode.current === "yolo"`） |
| `session/resume` 的结果 | `result.session.workspace.workspacePath` 可拿回工作目录 |
| 同一个会话连续派发 | 可以（第二次是同一条对话的下一个回合） |
| `session/list` | 带不带 workspace 都能应答；不带 = 跨所有工作区最近 50 条 |
| 后端启动耗时 | ~10s（5 条 `startup/storageState`：checking → ready） |
| stderr | **正常路径干净**；失败时后端会把错误写进 stderr（插件会记进日志）——失败原因通常就在那里 |
| GUI 共存 | 待验收第 2 条确认（那次验收要求 ZCode GUI 保持开着，以验证与 GUI 并发共享 `~/.zcode/v2` sqlite） |
| 未处理的 `interaction/requestOfficialMcpAuthHeaders` | 会反复来；不答会拖住后端，实现里**明确拒绝** |
| `interaction/requestProviderRuntimeHeaders` | 需要 Start Plan 的验证码会话，无头端拿不到；实现里按文档形状**拒绝**（`headersApplied:false`） |

### 7B.6 与 §7A 的差异汇总

| §7A 的裁定 | P1 的落地 | 说明 |
|---|---|---|
| 二级超时用 `session/send` 排队 | 改用 `v4/command` sendText（delivery=queue） | §7B.2：实测 `session/send` 被拒 |
| 二级结果由「新回合」带回 | 由**同一条回合的后续 `turn.completed`** 带回 | §7B.1：drain 后没有第二个 `turn.started` |
| 四通道顺序 `[app-server, cli, manual, cdp]` | 顺序由 `order` 决定；**新装默认** `[app-server, cli, manual, cdp]` 且 **cdp 默认禁用**；**存量策略**在末尾追加 `app-server`（启用），既有 order/enabled 一律不动 | §7A 第 3 条的「追加到末尾」裁定优先于「默认第一」的表述 |
| 不做静态版本门 | 不做；spawn 后 `session/list` 活体握手，失败原因进 `/status` 与选择器 | §7A 第 7 条，照做 |

## 7C. 模型钉选（`session/setModel`）——2026-12-06 实测与实现

> 任务单 `dsh_tasks/2026-12-06-001.md`。结论先行：
> **`session/setModel` 只能钉会话 `available` 列表里的模型；钉不到列表外的模型。**
> start-plan 路线受阻（GUI 有、app-server 无 = registry 推送差异）。

### 7C.1 钉选模型（`providerId/modelId`）

**配置项**（`lib/index.js` 的 `Config`）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `appServerModel` | `''` | 钉选用的模型，格式 `providerId/modelId`（分隔符是**首个** `/`，因为 providerId 里可以带冒号）。留空 = 不钉选 |
| `appServerReasoningLevel` | `''` | `options.reasoningLevel`。**只对声明了 reasoning levels 的模型填**；非 level-bearing 模型带了 options 会被后端拒 |

**per-request override**：`POST /ask` 的 body 可以带 `model`（同格式）+ `reasoningLevel`。
优先级 = **per-request override > Config 钉选 > 不钉**。

**参数形状**（实测严格）：

```js
{
  sessionId,
  model: {
    providerId, modelId,
    ...(level ? { options: { reasoningLevel: level } } : {}),   // 只在配了 level 时才带
  },
  persistAsWorkspaceLastUsed: false,   // 恒定 false
}
```

- **`persistAsWorkspaceLastUsed` 恒 `false`** 是设计决定，不是 bug：插件的钉选是
  **它自己**的事，不该顺手改用户在 GUI 里看到的「工作区上次用的模型」。
- **`options` 只在配了 level 时才带**：level-bearing 模型缺 `options.reasoningLevel`
  会 hard-fail；非 level-bearing 模型带了 `options` 会被拒。
- 时机：**create/resume 之后、subscribe/send 之前**——不改变回合状态机。
- **create 与 resume 两条路径都钉**：resume 出来的会话 current model 可能是上次遗留的。
- **钉选失败 = 明确报错 `app-model-pin-failed`（带 zcode 原文），不回退默认模型。**
  用户显式钉了一个模型，结果被静默丢掉、换回按量付费的默认 GLM-5.4——那正好
  违背钉选的目的。失败时**不发起 send**。
- 配置里的钉选写错了 → 派活时报 `app-model-pin-invalid`（不静默忽略）；
  但 **per-request override 优先**：请求自带合法钉选时，那条写错的配置用不上，
  不该把这次派活一起搞挂（它仍然出现在 `/status` 的 `pinError` 里）。

### 7C.2 第 0 步：模型 id 的来源

**个人 provider 表（`~/.zcode/v2/provider_config.json`）里没有 start-plan。**
它只有 `zai-standard-api`（`providerOrder: ["zai-standard-api"]`），
grep `start-plan` / `start_plan` / `account:` **零命中**。

start-plan 模型在**账号 registry** 里，落在三处：

| 来源 | 内容 |
| --- | --- |
| 内置 provider 表（`C:\Program Files\ZCode\resources\config\provider\zcode-builtin.json` 与 `~/.zcode/v2/runtime/provider/.../zcode-builtin.json`） | `providerConfigRules.providerRules` 里有 10 条 `zhipu-account` 规则，其中 `account:zai-start-plan`（`accountType:zai`、`mode:start-plan`）、`account:bigmodel-start-plan`；`modelConfigRules.builtinProviderModelRules` 里 `account:zai-start-plan` 挂着 GLM-5.4 / GLM-5.3-Flash / GLM-5.2 / GLM-5-Turbo（`enabled:true`） |
| CLI 会话库（`~/.zcode/cli/db/db.sqlite` 的 `session_entry`） | 实际用过的记录：`account:zai-start-plan/GLM-5.4`（level=high）、`account:zai-start-plan/GLM-5.3-Flash`（level=low/high/max）、`account:bigmodel-start-plan/GLM-5.3-Flash` |
| 账号 registry（后端运行时） | **只有 `zai-standard-api`** —— 见 §7C.3 |

**结论：模型 id 确定为 `account:zai-start-plan/GLM-5.4`（level-bearing，levels 见过 high/max）。**
对照模型（available 内）= `zai-standard-api/GLM-4.7-Flash`（level-bearing，
levels 是 **disabled/enabled**，不是 low/high/max——钉它要带 `disabled`）。

### 7C.3 第 1 步：活体探针结论 —— **setModel 不能钉 available 外的模型**

探针：`.dsh/probe-setmodel.mjs`（输出 `.dsh/probe-setmodel-20261206.out`）
与 `.dsh/probe-setmodel-variants.mjs`（输出 `.dsh/probe-setmodel-variants-20261206.out`）。

**会话的 available 列表只有一条**：

```
current  -> {"providerId":"zai-standard-api","modelId":"GLM-5.4","options":{"reasoningLevel":"max"}}
available count -> 1
   available: {"providerId":"zai-standard-api","modelId":"GLM-5.4","levels":["low","high","max"],"defaultLevel":"max"}
has start-plan in available? -> false
```

**对照钉（available 内）成功**：

```
setModel -> {"sessionId":"sess_45b69e6e-…","model":{"providerId":"zai-standard-api","modelId":"GLM-4.7-Flash",
             "options":{"reasoningLevel":"disabled"}},"persistAsWorkspaceLastUsed":false}
setModel error -> null
current after control pin -> {"providerId":"zai-standard-api","modelId":"GLM-4.7-Flash","options":{"reasoningLevel":"disabled"}}
```

**目标钉（available 外）失败**，原文：

```
{"error":{"code":-32603,
  "data":{"name":"Error","stack":"Error: Provider Registry 中不存在 Model: [object Object]\n    at Object.setModel (…\\zcode.cjs:15064:20527)"},
  "message":"Provider Registry 中不存在 Model: [object Object]"},"id":7}
```

**钉不上之后 current model 没有被破坏**（仍是 GLM-4.7-Flash）。

**把能想到的拼法都试了一遍，结论一致**（11 个候选，见 variants 探针输出）：

| 候选 | 结果 |
| --- | --- |
| `account:zai-start-plan/GLM-5.4` | ❌ `-32603 Provider Registry 中不存在 Model` |
| `account:zai-start-plan/glm-5.4`（小写 id） | ❌ 同上 |
| `account:zai-start-plan/GLM-5.3-Flash` | ❌ 同上 |
| `account:zai-start-plan/GLM-5.2` | ❌ 同上 |
| `account:zai-start-plan/GLM-5-Turbo` | ❌ 同上 |
| `account:bigmodel-start-plan/GLM-5.4` | ❌ 同上 |
| `account:zai-individual-coding-plan/GLM-5.3` | ❌ 同上 |
| `account:zai-team-coding-plan/GLM-5.3` | ❌ 同上 |
| `builtin:zai-start-plan/GLM-5.4`（config 方言） | ❌ 同上 |
| `account:zai-start-plan/GLM-5.4` **不带 options** | ❌ 同上 |
| `zai-standard-api/GLM-5.4`（对照） | ✅ 成功 |
| `zai-standard-api/GLM-4.7-Flash`（对照） | ✅ 成功 |

**结论：不是 id 拼法、不是 options、不是方言的问题——是后端会话的 Provider Registry
里**根本没有 `account:*` 这一族**。**该会话的 registry 只有 `zai-standard-api`
（个人 API key 那一族）。

**这不是本插件能修的**：内置表里明明有这些模型（§7C.2），但会话的 registry
没把它们放进来。GUI 的模型选择器能看到 start-plan，说明 GUI 走的是**桌面宿主**
那条 provider 推送路径，而 app-server 会话走的是「个人 provider 表 + 内置表」的
合并结果。**建议向上游反映这个 registry 推送差异。**

**对本插件的实际影响（好消息）**：钉选功能对 **available 内**的模型完全可用，
而这恰好解了本账号的额度问题——默认模型 `zai-standard-api/GLM-5.4` 按量付费、
本机没额度，而 `zai-standard-api/GLM-4.7-Flash` 有额度。所以钉选**不是可有可无**的
功能：它是「这条通道在本机能不能真跑起来」的关键。

### 7C.5 12-01 遗留：晚排队的 drain 时机（2026-12-06 补测）

12-01 的 code-review 留了一个开放问题：**drain 与「原任务的完成事件」的先后**。
B1 的修复依赖「总结的完成事件在 drain 之后」这个前提；如果 drain 先于原任务的
完成事件，谓词就会把原答案当成总结交出去。

探针 `.dsh/probe-drain-order.mjs`（输出 `.dsh/probe-drain-order-20261206.out`）：
一个 300 项的长回合，**第 150 秒**（回合较晚）才排队总结，然后一直听到回合结束后
再等 180 秒：

```
[ 26.5s] turn.started      {"turnNumber":0,"input":"Count from 1 to 300…"}
[176.5s] turn.steerQueued  {"inputId":"dsh-drain-order-…","pendingInputId":"queue_…"}
[176.6s] queue ack -> {"status":"accepted","result":{"type":"inputAccepted","delivery":"queue"}}
[212.6s] turn.completed    我已经完成了从1到300的所有数字及其简短事实描述。…

== the full lifecycle order ==
  26.5s turn.started
  176.5s turn.steerQueued
  212.6s turn.completed
  turn.completed count -> 1
```

**结论：晚排队的输入被**静默吞掉**了**——排队被接受（ack 说 `delivery:"queue"`），
`turn.steerQueued` 也发了，但**回合结束后既没有 `turn.steerDrained`，也没有第二个
`turn.completed`**：那个排队的总结请求就这么消失了。

对照 12-01 的实测（`.dsh/drain-spike2.log`）：排队在**第 10 秒**（回合早期），
`turn.steerDrained` 正常发生，总结由后续的 `turn.completed` 带回。

| 排队时机 | drain | 总结 |
| --- | --- | --- |
| 回合早期（12-01，10s） | ✅ 发生 | ✅ 带回 |
| 回合较晚（12-06，150s） | ❌ **被吞** | ❌ 没有 |

**对实现的影响（好消息）**：

1. **B1 的谓词是安全的**：没有 drain 时谓词永远不成立 → 二级等不到 → **落到三级**
   （强停 + 重发总结），用户照样拿到总结；**绝不会**把原答案当总结交出去。
   这正是三级阶梯设计的用意。
2. 但「晚排队会静默失效」这件事必须写进文档：**二级路径不是可靠的**，
   真正兜底的是三级。用户如果经常遇到超时，看到的是 `hardStopped: true` 的结果，
   而那正是「排队被吞了」的信号。

### 7C.6 三级阶梯的活体验收（2026-12-06）

探针 `.dsh/probe-ladder.mjs`（输出 `.dsh/probe-ladder-20261206.out`）：真实实现 +
真实后端，`askTimeoutMs=25s`、`summaryBackstopMs=15s`，逼出二级与三级。

```
[26.9s] turn.started
[52.0s] turn.steerQueued     ← 二级：排队总结（被接受）
[73.2s] outcome -> {"status":"timeout-summary","hardStopped":true,
                     "summary":"我会为您完成这个任务。让我先创建一个待办事项来跟踪进度。"}

== the lifecycle order ==
  26.9s turn.started
  52.0s turn.steerQueued
  turn.completed count -> 1
```

**结论**：

1. 二级排队**照常发出**（`turn.steerQueued`），但那一次排队又被**吞了**
   （没有 drain、没有第二个 `turn.completed`）；
2. 于是三级接管：`session/stop` + **重发**总结 → 拿到一个回合完成事件 →
   返回 `{status:'timeout-summary', hardStopped:true, summary:<文本>}`。
3. **三级确实兜住了**：用户拿到的是一段文字，而不是一个空结果或一个挂死的请求。

**但三级的「总结」质量有保留**：强停会丢掉那一回合的上下文，重发的
「请总结当前进度并暂停执行」到达时模型已经不知道「当前进度」是什么了——
实测拿回来的是「我会为您完成这个任务。让我先创建一个待办事项来跟踪进度。」
（模型的**开场白**，不是进度总结）。对照 12-01 的 drain 路径（上下文完整），
同一句提示拿回来的是货真价实的「## 当前进度总结 ✅ 已完成任务：…」。
**所以 `hardStopped: true` 的结果要当成「尽力而为的收尾」，不是真正的总结。**

### 7C.7 额度现状（2026-12-06/07 活体）

| 模型 | 结果 |
| --- | --- |
| `zai-standard-api/GLM-5.4`（默认，reasoningLevel=max） | ❌ `Insufficient balance or no resource package. Please recharge.`（12-06 lead 探针） |
| `zai-standard-api/GLM-4.7-Flash`（reasoningLevel=disabled） | ✅ `DSH-AS-OK`（`resultType:"success"`，duration 22.1s） |

## 8. 风险 / 待确认

1. **app-server 的最低 ZCode 版本**：4.0.0 已确认可用；3.x（我们曾跑 3.17.x/3.18.x）
   是否也暴露 `app-server --stdio` 需补测。这决定版本门控的下界与「老版本回退 CLI」逻辑。
2. **`node:sqlite` 依赖**：后端要 Node 22+ 的 `node:sqlite`。用户机器的 `node` 若太老，
   需要 §5.2 的候选链 + 探活；极端情况回退一次性 CLI。
3. **凭据路径**：app-server 与 CLI 一样由后端自读 `~/.zcode/v2`（config/credentials）。
   需确认：未登录 / 免费档 429 的表现与 CLI 通道是否一致（我们已有 429 重试经验可复用）。
4. **DSH 会话 ↔ ZCode 会话的映射策略（产品决策）**：是「一个 DSH 会话固定复用一个
   ZCode 会话」还是「每次新建」？影响懒会话设计与状态可见性，需用户拍板。
5. **与常驻 GUI 的共存**：app-server 是独立后端进程，与用户手动开的 ZCode GUI 共享
   `~/.zcode/v2`（sqlite）。并发写的隔离性（zcode-acp 靠 lazy-store 原子写 + 单飞）
   需在 Phase 1 一并验证，避免踩 GUI。

---

## 附：关键参考文件（只读副本 `.dsh/ref/zcode-acp-main/`）

- `src/backend/resolve.ts`（810 行）— 怎么定位并拉起 `zcode app-server --stdio`（**最值得抄**）
- `src/backend/jsonrpc-child.ts` / `client.ts` / `listener.ts` — stdio JSON-RPC 传输 + zcode 方言 + 事件订阅
- `docs/PROTOCOL.md`（1246 行）— ZCode 线协议（方法/请求/响应/通知形态）
- `docs/ARCHITECTURE.md` — 分层与数据流
- `src/handlers/session.ts` — 会话生命周期（懒建、turn 循环、取消）
- `AGENTS.md`（133 KB）— 作者踩过的 ZCode 版本漂移坑（provider env、runtime headers、lazy-store 原子写…）
