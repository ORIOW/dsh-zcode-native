# 通道选择器：App Server / CDP / CLI / 手动派单

插件的侧边栏面板从「ZCode 看板」（账号、套餐、余额、客户端状态）改成了**通道
选择器**：哪几条通道允许 agent 用、哪条优先，都由用户决定，而且**网页与会话都能改**。

起因很直接：CDP 通道在 ZCode 3.17.2 之后长期被拒（本机 4.0.0.10870 在 argv 解析
阶段就拒绝 `--remote-debugging-port`，见 README「四通道实测记录」），于是看板展示的
那些信息对「agent 到底能不能干活」没有帮助。面板改成选择器，是因为剩下的问题不是
→「ZCode 状态如何」，而是「**该让 agent 走哪条路**」。

2026-12-01 加了第四条通道 `app-server`（常驻 JSON-RPC 后端）——见
[APP-SERVER-CHANNEL.md](APP-SERVER-CHANNEL.md)。

## 四条通道

| 通道 id | 显示名 | agent 工具 | provider 名 | HTTP 路由 |
| --- | --- | --- | --- | --- |
| `app-server` | App Server | `subagent_zcode_appserver` | `zcode-app-server` | `POST /ask` `backend=app-server` |
| `cdp` | CDP | `subagent_zcode` | `zcode` | `POST /ask` `backend=cdp`（缺省） |
| `cli` | CLI | `subagent_zcode_cli` | `zcode-cli` | `POST /ask` `backend=cli` |
| `manual` | 手动派单 | `zcode_dispatch_checklist` | （无 provider） | — |

`manual` 不起子代理：它直接回一份人工清单，由父代理和用户一起照着做。

## 策略模型

```js
{
  order:   ['app-server', 'cli', 'manual', 'cdp'],   // 优先级：索引 0 = 最高
  enabled: { 'app-server': true, cdp: false, cli: true, manual: true },
}
```

- `order` 是四条通道 id 的**全排列**（每条恰好出现一次）。
- `selected` = `order` 里第一条 `enabled[id] === true` 的 id；一条都没启用就是
  `null`（没有可用通道）。
- 默认（首次运行、没有策略文件）：`order = ['app-server','cli','manual','cdp']`，
  `app-server`/`cli`/`manual` 启用，**`cdp` 默认禁用**（它排在最后）。
  CDP 在 3.17.2+ 的打包版上直接被拒，默认开启只会让人以为这条通道能用；代码保留
  （P4 正式退役）。

## 存量策略的迁移

已有策略文件（三通道形态）在插件启动时会被**迁移**：

- `app-server` **追加到 `order` 末尾**——用户现行的「manual 排首位」保持原样，
  拖位与开关交给用户自己在选择器里做；
- `app-server` 默认**启用**；
- 既有通道的 `enabled` 一律不动（包括仍开着 CDP）。

迁移只在内存里生效（不自动写盘），用户下次改策略时写回的就是四通道形态。

## 持久化

策略文件落在 `~/.dsh/dsh-zcode-native/channel-policy.json`（按用户隔离、不入
git；目录不存在会自动建）。插件 `apply` 时读一次进内存，**每次变更都写回**。

`channelPolicyFile` 配置项可以改这个路径（留空 = 默认路径），测试用它把策略
文件指到临时目录。

写盘失败会**报错**而不是假装成功：内存态与盘上态不允许长期背离。

## HTTP 路由

`GET /plugins/dsh-zcode-native/channels` → `{ at, order, enabled, selected }`

`POST /plugins/dsh-zcode-native/channels`，body
`{ order?: string[], enabled?: { 'app-server'?, cdp?, cli?, manual? } }`：

- `order` 必须是四通道 id 的全排列，否则 **400**；
- `enabled` 的值必须是 boolean，否则 **400**；
- 只给一侧时，**未给的一侧合并现有值**；
- 未知字段（如把 `enabled` 拼成 `enable`）**也 400**，不静默忽略；
- 校验通过 → 更新内存态 + 写盘 → 返回新的 `{ at, order, enabled, selected }`。

非 GET/HEAD/POST → **405**；非 loopback → **403**。

## 两个新工具

### `zcode_dispatch`（策略感知的默认派发入口）

参数 `{ description, prompt }`。读当前策略、选中优先级最高且被启用的通道，然后
按那条通道派活：

| `selected` | 结果 |
| --- | --- |
| `app-server` | 起 `zcode-app-server` provider 的子代理 → `{ kind:'activation', channel:'app-server', subagentId }` |
| `cdp` | 起 `zcode` provider 的子代理 → `{ kind:'activation', channel:'cdp', subagentId }` |
| `cli` | 起 `zcode-cli` provider 的子代理 → `{ kind:'activation', channel:'cli', subagentId }` |
| `manual` | 直接回人工清单 → `{ kind:'checklist', channel:'manual', guide }` |
| `null` | **不替用户挑一条** → `{ kind:'no-channel', channel:null, error:'no channel is enabled' }` |

策略选中的通道但对应后端被配置关掉时（`appServerEnabled: false` /
`cliEnabled: false`），工具**报错说清是哪两处配置打架**，而不是抛一个看不懂的
`UNKNOWN_PROVIDER`。

### `zcode_channels`（会话侧读写策略）

参数 `{ order?, enabled? }`（都可选）。不传 → 读当前策略（GET 语义）；传了 →
校验 + 合并 + 写盘 + 返回新策略。**与 `POST /channels` 共用同一套校验/合并逻辑**
（在 `lib/channels.js`），所以「网页改的」与「会话改的」永远是同一份策略。

既有五个工具 `subagent_zcode` / `subagent_zcode_cli` /
`subagent_zcode_appserver` / `zcode_launch` / `zcode_dispatch_checklist` 语义不变，
它们是「就用这条通道」的显式 override。

## UI 行为

侧边栏 tab（id `zcode-native`，标题「ZCode」）里的面板：

- 四行，按 `order` 渲染，每行从左到右：**拖拽 grip（`⋮⋮`）→ 优先级序号
  （1/2/3/4，随重排更新）→ 通道名 + 一句话说明 → 启用/禁用开关**；
- 开关是真正的 `<button aria-pressed>`，可见文案「已启用」/「已禁用」（不用颜色
  单独承载状态）；
- 行可**拖放重排**（HTML5 drag 事件）：拖到哪一行就落在**那一行的位置**
  （不是它后面一格）；
- 开关与重排都是**乐观更新 → POST /channels**：界面立刻变（「当前通道」也跟着
  变），同时写请求**串行**排队，两次快速点击不会互相盖掉；
- POST 失败 → **回滚到服务端读回来的状态**（服务端才是权威，不是点击那一刻的
  本地快照——那份快照可能已经过期，用它回滚会把别的改动一起抹掉），并显示原因
  （「保存失败，已回滚：…」，带 `role="alert"` 让读屏能读出来），不静默吞掉；
- 轮询在有写请求在飞时**不覆盖**乐观状态，免得界面闪一下又跳回去；
- 底部一行弱化状态：当前通道、客户端可达性、最后更新时间。

## 回退语义

**不做跨通道的异步自动回退。** 子代理 activation 是异步的（`startActivation`
立刻返回 `subagentId`，答案稍后经子代理框架回投），工具内无法 await 到某条通道
失败再换下一条。

所以优先级只决定「**激活哪一条**」。激活后那条通道若失败（例如 ZCode 没在跑），
走的是 provider 里既有的 `withChecklistHint()` 机制：失败诊断里带
`CHECKLIST_HINT`，提示 agent 转人工清单（manual 通道）。这条回退链是 agent
顺着提示走出来的，不是插件在后台偷偷换后端。

## 兼容与不做什么

- 既有 5 个工具与 `POST /ask` 的语义**不变**（`backend` 仍是显式 `cdp`/`cli`，
  新增 `app-server`）。
- **不改** CDP / CLI 的派发机制（`lib/ask.js`、`lib/cli.js` 内部）。
- **不新增**任何依赖（host 只用 node 内建 + 现有 `@deepseek-ai/*`）。
- `channel-policy.json` **不入库**。
- client 半身仍是**合法经典脚本**（无 import/export），否则整个 web 起不来。
- 拿到一份 `order` 不合法的策略时，界面退回默认顺序并照常显示四行（而不是变成
  空白），用户改一次就能把服务端状态纠正回来。
