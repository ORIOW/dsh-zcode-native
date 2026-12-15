# dsh-zcode-native

把 [ZCode](https://z.ai) 变成 DSH（DeepSeek Harness）的**子代理后端 / 派活通道**：DSH 里的模型可以直接把一个完整任务派给 ZCode，等它做完并把答案取回来。插件提供四条通道——常驻 `app-server`、无头 `cli`、驱动桌面的 `cdp`，以及人工 `manual` 清单——按通道策略依次选用；CDP 只适用于仍开放调试端口的 ZCode 版本。

## 架构

插件分两个半身：

- **host 半身**（`lib/index.js` 等，ESM，跑在 DSH 宿主 Node 进程里）：
  - HTTP 路由（挂在 DSH 的 webServer 上，仅 loopback 可访问）；
  - CDP 客户端（`lib/cdp.js`，Node 内置 WebSocket 连 `127.0.0.1:<debugPort>`）；
  - 只读状态采集（`lib/status.js`）、派活状态机（`lib/ask.js`）、
    原生子代理提供者（`lib/provider.js`，把 ZCode 注册成 DSH 的 subagent backend）。
- **client 半身**（`lib/client.js`，`__ModuleLoader__.load` 信封，注入 DSH web 界面）：
  - 右侧边栏「ZCode 看板」tab（`sidebarRightTabs` + `sidebar.right.pane.tab` 插槽），
    只 fetch 本机 `/status` 路由，每 60 秒自动刷新；
  - 「插件 → 已安装 → dsh-zcode-native」页里的开关与状态卡（`plugins.bundle.config`
    插槽，key 是包名 `dsh-zcode-native`），控制看板 tab 的注册与否
    （偏好存 localStorage，key `dsh-zcode-native:sidebar`，默认开启）。

两个半身的通信只有一条路：client 通过同源 HTTP 读 host 暴露的路由，客户端代码永远不直连 CDP 或远程 API。

## 前置条件

### 宿主兼容性

已在 DeepSeek Harness app `0.3.0-rc.2`（内嵌 dsh `0.3.0-rc.2` / Cordis `4.2.0` / React 19）逐项核对：`startActivation` 的 `prompt` / `parent` 从 0.2.1-rc.2 起就是顶层字段（破坏性变更），宿主已移除嵌套 `request`，插件只传顶层字段并要求宿主 ≥ 0.2.1-rc.2；`sidebarRightTabs`、`plugins.bundle.config`、`webServer` 路由、provider/run handle 契约均未变化。ZCode 新版本有意关闭 CDP，不是插件 bug；app-server / CLI 因账号额度不足失败也属预期，请改用可用额度或人工清单。

- DeepSeek Harness app（宿主）；ZCode **3.17.1**（macOS 实测；Windows 用 `ZCode.exe`，见
  [docs/zcode-native/LAUNCH.md](docs/zcode-native/LAUNCH.md)）。
- ZCode 必须**带 CDP 调试端口**在跑。现在不用自己开终端：`autoLaunch`（默认开）会在
  端口不通时自动查找并启动它，也可以显式调工具 `zcode_launch`。手动等价命令：

  ```bash
  /Applications/ZCode.app/Contents/MacOS/ZCode --remote-debugging-port=9222
  ```

  ZCode 是 Electron 单实例应用：已有实例在跑时再启动，命令行参数会被单实例锁 +
  argv 解析器拒绝（报 `bad option: --remote-debugging-port`），端口不会开——所以
  `zcode_launch` 默认拒绝杀掉你正在用的实例，只有 `restart: true` 才退出重启。
  仓库自带的 `scripts/zcode-debug.sh`（默认端口 9222，会自动退旧实例再启动）等价于
  `restart: true` 的手动版。

- ⚠️ **ZCode 3.17.2+（含 Windows 3.18.0）的打包构建都拒绝该开关**：macOS 上进程能起、
  窗口能开，但端口永不通；Windows 3.18.0（2026-11-12 实测）进程直接退出、连窗口都不开
  （stderr `bad option: --remote-debugging-port=9222`）。打包构建没有替代入口（asar 里
  只有 `!isPackaged` 才开 9229）。插件在启动前会读已装 ZCode 可执行文件的版本：≥3.17.2
  立即以 `version-no-cdp` 失败（不浪费 30 秒启动等待，也不会杀掉你正在跑的实例），
  并指向 CLI 后端（`subagent_zcode_cli`）或回退 3.17.1。ZCode 官方未承诺在后续版本重新开放该开关（3.18.2 于 2026-11-17、4.0.0 于 2026-11-26 复测仍报 `bad option`，进程直接退出）：以后基本可以认定 3.17.2 起的版本都没有 CDP——CDP 通道只有 3.17.1 及以下版本可用；要 CDP 就装 3.17.1，否则走 CLI 后端或 checklist 人工兜底。

## 安装

三种装法，按场景选一条。装完都要**重启 DeepSeek Harness app**（host 半身不热重载）。

### A. 在 DSH 界面里装（最省事，无需克隆）

设置 → 插件 → 安装插件，粘贴：

```
github:ORIOW/dsh-zcode-native#v0.5.10
```

面板会装依赖、把它选进 `dsh.profile.bundles`，并按包内 `dsh.bundle.patch` 声明的
`cordis.patch.yml` 插入插件条目。`#v0.5.10` 是 tag；想让版本彻底钉死，换成本次
Release 页上那个提交 SHA（`github:ORIOW/dsh-zcode-native#<sha>`）——tag 可以被移动，
SHA 不能。

同一段字符串也是 CLI 命令的后半截：

```bash
dsh plugin --profile web add "github:ORIOW/dsh-zcode-native#v0.5.10"
```

`dsh plugin` 只是把参数转发给 profile 目录里的 pnpm，**它只装依赖**：装完要在插件页
把 `dsh-zcode-native` 勾上启用，否则不会加载。界面里的安装对话框则两者都做。

### B. 本地检出 + 挂载脚本（开发用：改代码能立刻看到）

插件以 `link:` 依赖的方式挂进 DSH 的 profile（`$DSH_HOME/profiles/web`）：

1. 把本仓库克隆到任意位置（下称 `<repo>`）。
2. 仓库根由脚本自己解析（= `<repo>/scripts/` 的上一级）；如果检出位置特殊，用
   `ZCODE_NATIVE_REPO=<repo>` 覆盖。
3. 干跑检查：`node <repo>/scripts/mount-zcode-native.mjs`
4. 真执行：`node <repo>/scripts/mount-zcode-native.mjs --apply`

脚本（幂等，可重复跑）会：备份 profile 的 `package.json` 与 `cordis.patch.yml` →
在 `dependencies` 里加 `"dsh-zcode-native": "link:<repo>"` → 把插件加进
`dsh.profile.bundles` → 调 DSH 内置 pnpm install → 在 profile 的
`node_modules/dsh-zcode-native` 建**符号链接**指向 `<repo>` 并校验 realpath →
向 profile 的 `cordis.patch.yml` 追加本插件的 `insert` 块（见仓库根的
`cordis.patch.yml`，`id: zcode-native`）。

完成后重启 DeepSeek Harness app，插件即生效（「插件 → 已安装 → dsh-zcode-native」页出现开关与状态卡）。

### C. 压缩包 / 本地绝对路径

安装对话框同样接受 `.tgz` 压缩包和本地绝对路径（`/Users/you/code/dsh-zcode-native`）。
注意这两条装出来的是**拷贝**：改了代码不会生效，得重新装一遍。要边改边看请走 B。

## 配置项

定义在 `lib/index.js` 的 `Config`（schemastery），可在 profile 的
`cordis.patch.yml` insert 块里覆盖：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `debugPort` | number | `9222` | ZCode 的 CDP 调试端口 |
| `cacheMs` | number | `15000` | `/status` 快照的缓存有效期（毫秒） |
| `askTimeoutMs` | number | `600000` | 派活等待答案的超时（毫秒） |
| `autoLaunch` | boolean | `true` | 端口不通时自动查找并启动 ZCode（见「自动启动」） |
| `zcodeExecutable` | string | `''` | 手动指定可执行文件；留空则按平台候选表 + `PATH` + 目录扫描找 |
| `launchTimeoutMs` | number | `30000` | 启动后等待 CDP 上线的预算（毫秒） |
| `cliEnabled` | boolean | `true` | 注册 CLI 后端（provider `zcode-cli` + 工具 `subagent_zcode_cli`）；`false` 就退回只有 CDP 的形态 |
| `cliEntry` | string | `''` | `zcode.cjs` 的绝对路径；留空按安装位置自动找 |
| `cliTimeoutMs` | number | `600000` | 一次 CLI 派活的超时（毫秒） |
| `cliSessionId` | string | `''` | 显式指定复用的 ZCode 会话 id（界面里可复制）。留空则按派活工作目录自动认领该目录最新的一条会话 |
| `channelPolicyFile` | string | `''` | 通道策略文件路径；留空则用 `~/.dsh/dsh-zcode-native/channel-policy.json`（见「通道选择器」） |
| `appServerEnabled` | boolean | `true` | 注册 app-server 后端（provider `zcode-app-server` + 工具 `subagent_zcode_appserver`）；`false` 就退回没有常驻后端的形态 |
| `appServerEntry` | string | `''` | `zcode.cjs` 的绝对路径；留空按安装位置自动找（与 `cliEntry` 共用同一套发现逻辑） |
| `appServerNode` | string | `''` | 跑 app-server 的 Node 可执行文件；留空则自动挑一个带 `node:sqlite` 的 Node |
| `summaryBackstopMs` | number | `120000` | 超时后请 ZCode 总结并暂停，再等多久还拿不到总结就强停并重发（毫秒） |
| `appServerModel` | string | `''` | 钉选 app-server 会话用的模型，格式 `providerId/modelId`（分隔符是首个 `/`）。留空 = 不钉选 |
| `appServerReasoningLevel` | string | `''` | 钉选模型的 `options.reasoningLevel`。只对声明了 reasoning levels 的模型填；非 level-bearing 模型填了会被 ZCode 拒绝 |

## 能力清单

宿主里共七个工具：`subagent_zcode`（CDP 派活）、`subagent_zcode_cli`（无头 CLI
派活）、`subagent_zcode_appserver`（**常驻 app-server 后端派活**）、`zcode_launch`
（找并启动 ZCode 的调试端口）、`zcode_dispatch_checklist`
（前几条都够不到时的人工清单）、`zcode_dispatch`（**按通道策略派活的默认入口**）、
`zcode_channels`（会话侧读写通道策略）。下面逐项说明。

> `cliEnabled: false` 时 CLI 后端连同它的工具一起去掉；`appServerEnabled: false`
> 时 app-server 后端连同它的工具一起去掉。

### HTTP 接口（host 半身，仅 loopback，响应带 `cache-control: no-store`）

- **`GET /plugins/dsh-zcode-native/status`**：只读状态快照，含账号（仅 id /
  用户名 / token 长度，见下文安全边界）、客户端可达性与版本、套餐
  （planId / name / status / 起止时间 / entitlements）、余额（见下）、
  catalog 模板清单。`cacheMs` 内返回缓存。
- **`GET /plugins/dsh-zcode-native/channels`**：读通道策略，返回
  `{ at, order, enabled, selected }`（`selected` 是当前生效的通道 id 或 `null`）。
- **`POST /plugins/dsh-zcode-native/channels`**：改通道策略。请求体
  `{ order?: string[], enabled?: { 'app-server'?, cdp?, cli?, manual? } }`，校验通过后
  写盘并返回新策略；`order` 不是四通道 id 的全排列、`enabled` 的值不是 boolean、
  或出现未知字段都返回 **400**。详见「通道选择器」。
- **`POST /plugins/dsh-zcode-native/ask`**：派活。请求体 `{"prompt": "..."}`
  （上限 64 KiB），把 prompt 送进 ZCode 的输入框并取回答案，返回
  `{ status: 'ok'|'timeout'|'error', answer?/partialText?, elapsedMs, error? }`。
  多个请求在插件内部排队串行执行（ZCode 只有一个输入框）；ZCode 正在生成时
  返回 `busy`，不会抢占。
  body 里带 `"backend": "app-server"` 走常驻后端（此时 `cwd` 必须是**绝对路径**，
  它就是 ZCode 会话的工作目录）；带 `"backend": "cli"` 走一次性无头 CLI；
  缺省或 `"cdp"` 与旧行为逐字节一致。

### DSH 工具 `subagent_zcode`

把 ZCode 注册成 DSH 的原生子代理后端（provider 名 `zcode`，外部后端：
不接受后续消息，完成通知携带最终答案）。模型可见的参数只有两个：

- `description`（string，必填）：任务的简短描述（3-5 个词），用于展示；
- `prompt`（string，必填）：**完整自包含**的任务文本——ZCode 看不到本对话，
  文件路径、仓库位置、验收标准都要写全。

**刻意不暴露 `cwd`**：ZCode 只操作它自己打开的项目，传一个它不会用的工作目录
等于假装支持。

**取消会真的停下 ZCode**：abort 与超时都不只是让调用方拿到 `aborted`/`timeout`，
而是先点 ZCode 的 `停止生成`、再在有界预算内等它回到空闲（至多 4s，尽力而为，
永不 reject）。否则被弃的生成会一直空转，并让之后每一次派活都撞上 `busy`。

**派活前确认 ZCode 停在目标任务的那个会话**：ZCode 可以同时开多个项目的会话，
composer 只属于当前可见的那一个。插件在发送前记下标题栏（拖拽区里的项目名），
中途被切走会立刻以 `session-changed` 失败，而不是把别的项目的回答当作结果——
但它无法推断「你想问哪个项目」。切走之后插件也不会去点 `停止生成`：那时那个
按钮属于你在另一个会话里的活儿。

### 三条后端：`subagent_zcode`、`subagent_zcode_cli` 与 `subagent_zcode_appserver`

ZCode 3.17.2+ 的打包版（macOS 与 Windows 3.18.0，均实测）不再接受 `--remote-debugging-port`
（`app.asar` 里唯一开 CDP 的语句在 `!isPackaged` 分支），所以插件同时提供另外两条通道：
驱动 ZCode 自带的无头 CLI，以及驱动 ZCode 自带的**常驻 JSON-RPC 后端**。

| | `subagent_zcode`（CDP） | `subagent_zcode_cli`（CLI） | `subagent_zcode_appserver` |
| --- | --- | --- | --- |
| 需要 ZCode 窗口 | 是 | 否 | 否 |
| 需要调试端口 | 是（3.17.2 拿不到） | 否 | 否 |
| 工作目录 | ZCode 当前打开的项目 | 工具走父代理工作目录，`/ask` 要自己给 `cwd`（自动带 `--cwd`） | 同 CLI：`cwd` = 会话工作目录（**必填且绝对路径**） |
| 会话 | 复用 ZCode 的 composer，可看到对话历史 | 每次新建 CLI 会话，无历史 | **每个工作区一条持久会话**，跨重启复用 |
| 并发 | 串行（一张 composer） | 串行（共享 `~/.zcode/cli/db`） | 插件级单例后端，多工作区共享一个进程 |
| 前提 | ZCode 停在目标会话 | 该 ZCode 安装已 `zcode login` 过 | 同 CLI |
| 鉴权 | 与桌面版一致 | 用 CLI 自己的登录态与模型选择 | 同 CLI |

CLI 后端的行为边界，都是实测出来的：

- 每次派活起一个 `node <ZCode>/Contents/Resources/glm/zcode.cjs -p <prompt> --cwd <ws> --no-color`
  子进程；答案就是退出码 0 时的 stdout（去掉 ANSI 与行尾空白）。
- **不写你的全局配置**：只从入口路径推导 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`
  并传进去，`credentials.json` / `provider_config.json` 一律只读。
- 失败带证据：非零退出、超时、abort 三种都把最后 4 KB stderr 拼进诊断，形如
  `zcode-cli: cli-exit: zcode cli: exit code 1 — the cli said: …`。
- 退出码 0 但 stdout 为空会被判成错误（CLI 有时把结论写进 stderr），不会当成
  空答案投给父代理。
- 还没登录时 CLI 会自己报 `Select a model before sending a message`，插件原样透出。
- `POST /plugins/dsh-zcode-native/ask` 也认后端：body 带 `"backend": "cli"` 就走无头 CLI，
  缺省或 `"cdp"` 与旧行为逐字节一致，`cliEnabled: false` 时回 `cli-disabled`。

完整说明（入口、配置项、失败码、实跑命令）见
[docs/zcode-native/CLI.md](docs/zcode-native/CLI.md)。

### app-server 后端：常驻、复会话、有真取消

`subagent_zcode_appserver` 驱动的是 ZCode 自带的**常驻 JSON-RPC 后端**：

```
node <ZCode>/resources/glm/zcode.cjs app-server --stdio
```

它是行分隔 JSON 的 JSON-RPC（**没有 `jsonrpc` 字段**），插件侧的实现是 `lib/app-server.js`
（零依赖 ESM）。相比前两条通道，它多三样东西：

- **会话持久化**：每个工作区一条 ZCode 会话，映射写在
  `~/.dsh/dsh-zcode-native/app-server-sessions.json`（**原子写**：temp + rename）。
  插件重启后读映射 + `session/list` 验存活再 `session/resume`；用户在 GUI 里删了那条
  会话，就自动新建一条。第二次派活是**同一条对话的下一个回合**。
- **事件流式回传**：`session/event` 推送 `turn.started` / `turn.completed` /
  `turn.failed`，答案在 `turn.completed` 的 `response` 里。
- **真取消**：`session/stop` 停掉正在跑的回合。

**三级超时**（用户裁定：超时不硬停，先让 ZCode 自己总结）：

| 级别 | 触发 | 行为 | 结果 |
| --- | --- | --- | --- |
| 一级 | 回合正常结束 | `turn.completed`（兜底：`session/read` 的 `projection.status`） | `{status:'ok', text}` |
| 二级 | 到了 `askTimeoutMs`（默认 600s）仍在跑 | 排队「请总结当前进度并暂停执行」，等当前回合自然结束后它 drain 成新回合 | `{status:'timeout-summary', summary}` |
| 三级 | 排队后再等 `summaryBackstopMs`（默认 120s）仍卡死 | `session/stop` 强停 → **重发**总结 prompt（stop 会丢弃排队输入） | `{status:'timeout-summary', summary, hardStopped:true}` |

实测结论（2026-12-01，ZCode 4.0.0.10870）：

- **drain 成立**：排队的输入在回合自然结束后 drain 成一条持久 USER 消息，
  总结由**后续的 `turn.completed`** 带回（drain 之后**不会**有第二个 `turn.started`）。
- **`session/send` 在回合运行中会被拒绝**（`-32010 A prompt is already running`），
  不是排队。真正的排队通道是 `v4/command` + `type:"sendText"` +
  `payload.requestedDelivery:"queue"`。
- 后端启动约 10s，spawn 之后用 `session/list` **活体握手**；不做静态版本门
  （CLI 内部版本线与 GUI 版本不一一对应，静态门会误判）。
- 后端与环境变量：注入 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` +
  `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` + `ZCODE_APP_VERSION` 三件套
  （缺 personal 表会让账号模型报「Provider Registry 中不存在 Model」）。

**模型钉选**：`session/setModel` 可以把会话的模型钉成指定的那个（`appServerModel`
配置，或 `POST /ask` 的 `body.model`——per-request 的优先级更高）。钉选发生在
create/resume 之后、发送之前；**钉不上就报错**（`app-model-pin-failed`，带 ZCode
原文），不会静默换回默认模型。

> 实测（2026-12-06，ZCode 4.0.0）：**只能钉会话 `available` 列表里的模型。**
> 本机 app-server 会话的 available 只有 `zai-standard-api` 一族，所以
> `account:zai-start-plan/*` 钉不上（原文 `Provider Registry 中不存在 Model`）——
> GUI 里能看到 start-plan 模型，是 registry 推送差异，**建议向上游反映**。
> 不过钉选仍然很关键：默认的 `zai-standard-api/GLM-5.4` 按量付费、本机没额度，
> 钉到 `zai-standard-api/GLM-4.7-Flash` 就能正常跑。

**交互策略**：会话以 `mode:"yolo"` 创建（工具执行自动批准，无头安全）。收到意外的
`interaction/requestPermission` / `interaction/requestUserInput`（例如 resume 了 GUI 里
非 yolo 的旧会话）→ **自动拒绝**并让回合以明确错误结束，原始请求记日志。
**绝不挂死等待**——无头端等不到人。

`POST /plugins/dsh-zcode-native/ask` 带 `"backend": "app-server"` 即走这条通道；
`cwd` **必填**且必须是绝对路径（它就是会话的工作目录，也是持久映射的键）。

完整说明（协议事实、实测记录、失败码）见
[docs/zcode-native/APP-SERVER-CHANNEL.md](docs/zcode-native/APP-SERVER-CHANNEL.md)。

#### 归属披露

app-server 通道的**思路、协议事实与传输层设计**参考自公开开源项目
**[`william0wang/zcode-acp`](https://github.com/william0wang/zcode-acp)**（Apache-2.0）——
线格式、方法名、事件类型等协议事实核对该项目的 `docs/PROTOCOL.md`，传输形状参考其
`src/backend/jsonrpc-child.ts`，拉起方式参考其 `src/backend/resolve.ts`。

**本仓库不复制它的代码**：app-server 后端是**零依赖重写**（纯 ESM，自己实现的行分隔
JSON-RPC 传输、id 分配、请求-响应复用表与通知分发），没有采用该项目的
`@agentclientprotocol/sdk`、TypeScript、vitest 或任何构建链。Apache-2.0 允许这样做，
但许可要求保留归属声明——所以这里与
[docs/zcode-native/APP-SERVER-CHANNEL.md](docs/zcode-native/APP-SERVER-CHANNEL.md)
顶部的 Attribution 节都写明来源。

#### CLI 用哪个模型：模型由会话决定，会话由工作目录认领

CLI 只认**会话记录里的模型选择**（`session_entry` 里那条 `runtime/model_selection`），
配置文件里的默认模型、`setting.json` 里的套餐选择都改不动它（2026-11-08 逐项实测）。
不给会话时 CLI 每次新建会话，就落回账号的默认套餐，可能直接报
`[1113][余额不足或无可用资源包,请充值。]`。

所以插件按**派活的工作目录**去会话库里认领：`directory` 等于该目录、未删除的最新一条，然后带
`--resume` 用它。你在 ZCode 里为某个项目建的那条对话，就是这个项目里所有 CLI 派活用的那条——
不同的 DSH 会话在不同项目里干活，会各走各的。

想固定到某一条（例如目标会话不在这个目录），填配置 `cliSessionId`，或给 `/ask` 传
`"sessionId"`；两者都优先于目录认领。实测输出：

```
--resume sess_22c77399-… -p "只回复 OK" --cwd <ws>
→ stdout: OK   exit: 0   （model_usage 记 xiaomi-mimo / mimo-v2.6-flash / completed）
```

注意两点：派活会写进那条会话，别和你在界面里手动用的那条混在一起；认领只看目录、不看模型，
那条会话的套餐没额度时照样报 `[1113]`，得在 ZCode 界面里换模型或改用 `cliSessionId`。

#### 终端里裸跑 CLI：TUI 拉不起来，`-p` 要带环境变量

以上是插件自己的路径。想在自己的终端里直接用这个 CLI，还有两个坑（2026-11-13 在 ZCode 3.18.0 / CLI 0.17.1、Windows 实测）：

- **裸 `node zcode.cjs`（不带参数）是 TUI 形态，系统 node 拉不起来**：`@zcode/tui` 是 SEA 资产，只能经
  `node:sea` 的 `getAsset`/`getRawAsset` 提供（解压到 `%LOCALAPPDATA%\zcode\Cache\sea-assets\` 并 sha256
  校验）；`zcode-runtime-host.exe`（`resources\tools\runtime-host\` 下）是原生命名管道服务，不是 node；
  安装目录没有独立 node 二进制（`node-runtime\` 只是 npm 包）。终端可用形态只有 headless `-p`。
- **裸 `-p`（不带环境变量）必 exit 1**：`无法定位 CLI ZCode Built-in Provider Config`。CLI 解析内置 provider
  配置的两个硬编码候选（入口旁 `...\glm\provider\zcode-builtin.json`，以及上溯 5 级、Windows 上钳到
  `C:\config\...`）在 3.18.0 打包布局里都不存在；真实文件在上层一级的
  `resources\config\provider\zcode-builtin.json`。`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`（Active 路径）
  指向真实文件即通；`ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE` 无效（前者的查找先抛错）。把 `zcode.cjs`
  拷走绕候选也不可行：薄入口依赖同级 112 MB 的 `packages\`。
- **插件的 `subagent_zcode_cli` 不受影响**：spawn 时已从入口路径推导该环境变量并传进去（见上文「不写你的
  全局配置」），无需全局变量。

#### 四通道实测记录（ZCode 升级后复验）

ZCode 会静默自更新，通道结论不跨版本延续；每次 ZCode 升级后对四条通道各验一次，记录如下：

| ZCode 版本 | 日期 | CDP（`subagent_zcode`） | CLI（`subagent_zcode_cli`） | app-server（`subagent_zcode_appserver`） | checklist（`zcode_dispatch_checklist`） |
| --- | --- | --- | --- | --- | --- |
| 3.17.1 | 2026-11（macOS 实测） | ✅ 可用（唯一有 CDP 的版本线） | ✅ | 未测 | ✅（选择器以此校准） |
| 3.18.0 | 2026-11-12（Windows） | ❌ 拒绝开关、进程直接退出 | ✅ | 未测 | ✅ |
| 3.18.2 | 2026-11-17（Windows） | ❌ 仍拒绝（stderr 与 3.18.0 逐字节相同） | ✅（15.3s） | 未测 | ✅（UI 标志物在场） |
| 4.0.0.10870 | 2026-11-26（Windows） | ❌ 仍拒绝（argv 解析阶段） | ✅（256s，含 429 退避） | 未测 | ✅（asar 静态核对 6/6 标志物） |
| 4.0.0.10870 | 2026-12-01（Windows） | ❌ 仍拒绝 | ✅ | ✅ 可用（~10s 启动，握手 `session/list` 通；drain 语义实测成立，见上） | ✅ |

4.0.0 复验（2026-11-26）的注记：

- CDP 的拒绝发生在 **argv 解析阶段**（早于单实例锁）：用户实例存活时也可以安全地做带端口启动探测；版本门控（`CDP_REFUSING_MIN_VERSION = 3.17.2`）对 4.0.0 判定正确，插件无需改码。
- CLI 首请求曾被上游 429 限流，CLI 内部指数退避把真实耗时拉到约 256s：**CLI 通道的探测/调用方超时建议 ≥600s**（与插件默认 `cliTimeoutMs` 一致）；客户端先超时会留下孤儿 CLI 进程需要清理。
- checklist 引用的 UI 标志物（48px 会话标题条、composer、回合容器与答案节点、发送按钮）在 4.0.0 的打包 asar 静态核对全部仍在场，清单无需修订；渲染页位移到 `out/renderer/index.html`，`lib/cdp.js` 的页面过滤是子串匹配，仍命中。

### 自动启动：`zcode_launch` 与 `autoLaunch`

端口不通时插件会自己把 ZCode 找出来并带上 `--remote-debugging-port=<port>` 启动，
不需要你先开终端（issue #1）。两条触发路径：

- **自动**：`subagent_zcode` 派活或 `POST /ask` 发现端口不通 → 启动 → 再 attach，
  日志里多一行 `[zcode-native] ask launch port=9222 launched=true elapsedMs=...`。
  由 `autoLaunch`（默认开）控制；启动失败会以 `zcode-not-running` 失败，消息里带
  子进程的 stderr（例如应用自己拒绝开关时的 `bad option: ...`）。
- **显式**：工具 `zcode_launch`，三个可选参数：`restart`（先退出旧实例再启动，
  **会丢掉 ZCode 里未保存的东西**）、`executablePath`（指定装在哪）、`plainFallback`
  （端口开不起来时改以零参数拉起窗口：CDP 仍不可用，供 `zcode_dispatch_checklist`
  手工派活；默认关）。返回
  `{ launched, alreadyRunning, restarted, port, executablePath, browser, plainFallback?, fallbackReason?, version? }`。

查找顺序：配置里的 `zcodeExecutable` → 平台候选表（Windows
`%LOCALAPPDATA%\Programs\ZCode\ZCode.exe` 等；macOS
`/Applications/ZCode.app/Contents/MacOS/ZCode`；Linux `/opt/ZCode/zcode` 等）→
`where ZCode.exe` / `which zcode` → `%LOCALAPPDATA%\Programs` 下两层的目录扫描。
全都没找到会报 `executable-not-found`，消息里列出找过的每一处。

**单实例语义**：ZCode 是 Electron 单实例应用，已有实例在跑时新进程的参数会被丢掉。
所以端口不通 + 已有实例在跑 ⇒ 默认报 `already-running-without-debug-port`（提示你
退出或传 `restart:true`），绝不偷偷杀掉你正在用的 ZCode。

**版本快失败**：启动前插件先读已装 ZCode 可执行文件的版本（Windows 读文件版本信息、
macOS 读 `Info.plist`、Linux 跑 `--version`；读不到按未知处理，照旧逻辑走）。
版本 ≥3.17.2（实测拒绝开关的最低版本，`CDP_REFUSING_MIN_VERSION`）时立即报
`version-no-cdp`，指向 CLI 后端或回退 3.17.1——不空等 30 秒，即使传了
`restart: true` 也不会先杀掉你正在跑的实例。传 `plainFallback: true` 时不报错：
改以零参数拉起窗口（`restart: true` 时先退出旧实例），方便接着走人工清单；
自动路径（`autoLaunch`）不使用该回退。

### 第三条路：`zcode_dispatch_checklist`（两条后端都够不到时）

前两条路都有机器前提：CDP 那条要调试端口，CLI 那条要有一个它肯用的模型。两个前提
都不成立时，插件不再让你去猜错误码，而是把「手工给 ZCode 派活」的完整清单交出来：

| 情况 | 现象 | 走哪条路 |
| --- | --- | --- |
| 端口起不来 | `zcode-not-running`，stderr 带 `bad option: --remote-debugging-port` | 清单（第 1 步就是端口排查与启动命令） |
| CLI 找不到入口 | `cli-not-found` | 清单 + 检查 ZCode 是否装在这台机器上 |
| CLI 没有可用模型 | `cli-exit`，stderr 带 `[1113]` 或 `Select a model` | 清单 + 先在 ZCode 里把会话模型切对 |
| 正常派活被拒 | `busy`、prompt 为空 | 不是「通道不可用」，照原错误处理，不提示清单 |

怎么用：派活失败后调工具 `zcode_dispatch_checklist`（参数只有一个可选的 `reason`），
它返回一整份可执行的人工流程：

- **DOM 项目守卫**：读 48px 会话标题条（`app-region:drag`），标题不符就停下问人；
  不能用全文匹配（左侧任务列表里列着所有项目名，会误判）。
- **能用的选择器与判据**：`[class~="group/assistant-turn"]`、`group/assistant-row`、
  发送后必须出现新回合（`no-new-turn` 就是没发出去）、答案按 `turns[before]` 取。
- **踩过的坑**：`execCommand` 清不掉 composer、「超时 ≠ 失败，绝不重发」、
  每次 ask 都是新会话所以 prompt 必须自包含。
- 抬头会写明触发原因、先试过的后端与那次诊断；正文与工作区技能
  `.dsh/skills/zcode-dispatch-checklist/` 同源（`lib/checklist.md` 是它的同步副本）。

清单里出现的 `zcode_ask` / `zcode_status` 属于姊妹插件 dsh-zcode：前者对应本插件的
`subagent_zcode`，后者对应 HTTP 路由 `/plugins/dsh-zcode-native/status`。

### 侧边栏通道选择器

DSH 界面右侧边栏（Subagents / Tasks 旁）出现「ZCode」tab，里面是**通道选择器**
而不是旧的状态看板：App Server / CDP / CLI / 手动派单四行，每行一个启用开关，拖动行
可以重排优先级（序号 1/2/3/4 随重排更新，拖到哪一行就落在那一行的位置）。底部一行
显示当前生效的通道与客户端可达性。可在「插件 → 已安装 → dsh-zcode-native」页里关掉。

**新装默认**：`app-server` 排第一且启用，CDP 排**最后**且**默认禁用**（3.17.2+ 拿不到
调试端口，留着默认开启只会误导）。
**存量策略不动**：已有策略文件（三通道形态）会自动迁移——`app-server` **追加到 order
末尾**并默认启用，既有顺序与开关（包括仍开着 CDP）一律保持原样，拖位与开关交给用户
自己在选择器里做。

开关与重排都是**乐观更新 → POST /channels**：界面立刻变，写请求串行排队；POST
失败**回滚到服务端读回来的状态**（服务端才是权威），并显示原因（「保存失败，已
回滚：…」），不静默吞掉。

同一份策略也能在会话里改：让 agent 调 `zcode_channels`，或直接说「以后用
CLI」「把手动派单排第一」。完整说明见
[docs/zcode-native/CHANNELS.md](docs/zcode-native/CHANNELS.md)。

### 通道选择器

通道策略 = `{ order: ['app-server','cli','manual','cdp'], enabled: { … } }`：
`order` 是四通道 id 的全排列（索引 0 = 最高优先级），`selected` = `order` 里第一条
被启用的通道，一条都没启用就是 `null`。策略落在
`~/.dsh/dsh-zcode-native/channel-policy.json`（不入库），网页与会话改的是同一份。

新增两个工具：

- **`zcode_dispatch`**：**默认**派发入口。按策略选中优先级最高且被启用的通道：
  `app-server`/`cdp`/`cli` 起对应 provider 的子代理，`manual` 直接回人工清单，一条都没
  启用就回 `kind:'no-channel'` 让 agent 去问用户开哪条（**不替用户挑**）。既有五个工具
  保留为「就用这条通道」的显式 override。
- **`zcode_channels`**：会话侧读写策略。不传参 = 读当前；传 `order`/`enabled` =
  校验 + 合并 + 写盘 + 返回新策略。

**不做跨通道的异步自动回退**：activation 是异步的，工具内没法 await 到某条通道失败
再换下一条。优先级只决定「激活哪一条」；激活后那条失败时，provider 里既有的
`withChecklistHint()` 会提示 agent 转人工清单（manual）。

## 用法示例

装好之后不用记 API，在 DSH 里正常说话就行，模型会自己调 `subagent_zcode`（也可以直接打
`POST /plugins/dsh-zcode-native/ask`）：

> 用 ZCode 查一下 `~/Projects/foo` 里 `pnpm test` 为什么在第 3 个用例挂掉，把根因和改法带回来。

> 把这个仓库的 `lib/ask.js` 通读一遍，列出所有会抛错的分支和它们的错误码。

三条硬规则——**ZCode 看不到这个对话**：

1. **prompt 必须自包含**：路径、仓库位置、验收标准都写全，别写「上面那个文件」。
2. **先让 ZCode 停在目标项目的会话上**：它可能同时开着好几个项目的会话，composer 只属于
   当前可见那一个。插件在发送前记下标题栏，中途被切走会立刻以 `session-changed` 失败，
   而不是把别的项目的答案端回来。
3. **一次只派一件**：插件内部串行，ZCode 正在生成时新任务直接 `busy`。

默认最多等 10 分钟（`askTimeoutMs` 可调）。想放弃就取消——取消会真的点 ZCode 的
`停止生成`，不会留下一个空转的生成把后续派活全堵死。

## 安全边界

- 插件会读取 `~/.zcode/v2/credentials.json`。该文件的大部分值是
  `enc:v1:` 信封（base64url 的 `nonce.tag.ciphertext`，AES-256-GCM），
  密钥 = `sha256(ZCODE_CREDENTIAL_SECRET ?? "zcode-credential-fallback:<platform>:<homedir>:<username>")`
  ——即 ZCode 客户端自己的离线 fallback secret，插件用同一算法解密。
- 账号 token（`zcodejwttoken`）**只在本机内存里解出**，唯一用途是作为
  `Authorization: Bearer` 请求 `https://zcode.z.ai` 的套餐/余额接口；
  **不回显、不写日志、不进任何 HTTP 响应**。`/status` 只输出
  `hasAccountToken` 布尔值与 `accountTokenLength` 长度，测试里有专门的
  token 泄漏断言。
- 余额接口在本插件实测恒返回 `{"code":3001,"msg":"parameter error"}`，
  `/status` 如实报告 `{"available": false, "reason": "..."}`，**绝不显示
  猜测的数值**。
- 所有 HTTP 路由只接受 loopback 来源（`127.0.0.0/8`、`::1`），其余 403。
- `POST /channels` 能改「agent 能用哪条通道」，所以它和 `GET /channels` 一样
  只收 loopback；策略文件落在用户自己的 `~/.dsh/` 下，不进仓库，也不含任何
  凭据（只有四个通道 id 与四个布尔值）。

## 日志

每次派活在宿主日志（`~/Library/Logs/DeepSeek Harness/harness.log`）里留两行，出问题先看这里：

```
[zcode-native] ask start port=9222 promptChars=42 waitedMs=0
[zcode-native] ask settled status=ok elapsedMs=4311 answerChars=5
```

失败是 `ask failed code=busy elapsedMs=0 detail="…"`；取消多一行
`ask release clicked=true idle=true elapsedMs=258`（`idle=false` = 点了停止但 ZCode 还在
生成，接下来的派活会撞 `busy`）。`waitedMs` 不是在等 ZCode，是在等前一条派活让出队列，
它变大说明前一条卡住了。prompt 与答案正文永远不进日志，只记长度。

## 已知限制

- 一次只能服务一个 ZCode 会话：派活串行排队，ZCode 正在生成时会拒绝新任务。
- 必须由你手动在 ZCode 里打开目标项目，插件不做项目切换。
- 自动启动能拉起进程，但**能否开出 CDP 端口取决于 ZCode 自己的 argv 处理**：
  3.17.2（macOS）与 3.18.0（Windows，2026-11-12 实测）起的打包构建直接拒绝该开关
  （见前置条件，3.18.2 于 2026-11-17、4.0.0 于 2026-11-26 复测均仍拒绝；ZCode 官方未承诺重新开放该开关，3.17.2 起的版本应视为没有 CDP）；插件按版本快失败（见自动启动），启动失败时只报事实，不绕过应用。
- Windows 的启动路径已真机实测（3.18.0：拒绝开关、进程直接退出，见前置条件）；
  Linux 的启动路径未在本机验证（候选表与 `where` 回退是照惯例写的，单测覆盖，
  缺真机证据）。
- ZCode 界面更新可能使 DOM 选择器失效（选择器按 3.17.1 实测校准，2026-11-26 已静态核对 4.0.0 打包内仍在场，见「四通道实测记录」）。
- 终端裸跑 CLI 有独立坑（不影响插件路径）：TUI 是 SEA 资产、系统 node 拉不起来；裸 `-p` 因 3.18.0 打包布局
  找不到内置 provider 配置，须设 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 指向真实文件（见「两条后端」节末的
  裸跑说明）。

## 路线图

- ✅ M0 — 插件骨架（加载验证 + 设置卡）
- ✅ M1 — 只读状态采集（账号 / 套餐 / catalog）+ `/status` 路由
- ✅ M2 — 侧边栏看板 tab + 设置页开关
- ✅ M3 — 派活闭环（`/ask`：清空 → 写入校验 → 发送 → 读最后一个回合取答）
- ✅ M4 — 原生子代理（`subagent_zcode` 工具 + provider，宿主内验收通过）
- ✅ M5 — 开源发布

## 许可证

[MIT](./LICENSE)
