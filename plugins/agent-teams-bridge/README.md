# agent-teams-bridge

把**已经存在的 DSH 会话**（侧栏里的对话、长驻 agent）挂进当前 AgentTeams 名册，让队长能像普通成员一样给它派任务。

AgentTeams 原生的 `agent_teams_add_member` 只会 `spawn` 一个空白子会话；本插件补上“复用已有会话”这条路：

- 把成员行写进 `<workspace>/.agent-teams/<teamId>/team.json`（`id` = 目标会话 id）；
- 在 `<workspace>/.agent-teams/<teamId>/external-members.json` 记录桥接关系；
- 给 `subagents` 的 `Symbol.for('dsh.subagent.deliverPrompt')` 打补丁：调度器投递给这些成员时，消息直接进入目标会话的 live agent；
- 目标会话不在运行时，先用 `agents.resume` 唤醒，再投递。

## 工具

| 工具 | 作用 |
| --- | --- |
| `agent_teams_attach_session({name, session_id, role?})` | 把已有会话挂成成员 |
| `agent_teams_detach_session({name})` | 摘掉成员（会话本身保留） |
| `agent_teams_list_sessions()` | 列出可挂的会话，标注 live / cold |

## 冷唤醒

派发时若成员没有 live agent，插件会：

1. `sessionQuery.observeSession(id)` 读出会话头（`cwd`、`agentPreset`）；
2. 用 `agentDefaultModel.currentSelection()` 作为 `agentOptions`；
3. `agents.resume({resumeSessionId, agentOptions, setup})`，有 preset 时在 setup 里 `agentPresets.mount`；
4. 把消息 `steer` / `followup` 进恢复出来的 agent。

队列语义在目标 agent 没有 `followup` 时降级为 `steer`（日志会写 `mode=steer`）。

## 跨重载的成员索引

除每队目录下的 `external-members.json` 外，插件还在 `<Host cwd>/.agent-teams/attached-members.json` 维护一份全局注册表（session id → 名字/队伍/stateRoot）。插件重载、队长是子会话、`sessionQuery` 暂时读不到调用者时，投递仍能靠这份注册表找到成员。若注册表里指向的队伍已删除或成员已 removed，投递会被跳过而不是发给一个幽灵。

## 跨 workspace 的成员

成员会话可以和队伍不在同一个目录。插件在每次唤醒/投递后，会给这个成员 agent 的 `agent_teams_*` 工具装一层 **workspace 影子**：工具 schema 不变，但执行时看到的 `agent.session.header.cwd` 被替换成队伍所在的 workspace，于是：

- 队伍状态从队长那份 `<workspace>/.agent-teams` 读取，成员能正常 `claim_task` / `update_task` / `send_message`；
- 进程内锁的 key 和队长一致，不会出现两边各写一份；
- 文件工具、终端等仍用成员会话自己的 cwd，不会被拖到队伍目录里。

影子只覆盖 `agent_teams_*` 工具，不影响其它工具。

## 限制

- 一个成员同一时间只能有一个未完成任务；旧任务没结束，新任务会一直 pending。队长可以 `reassign_task` 收回，再用 `update_task` 结束它。
- 目标会话必须能在当前 Host 里被恢复（同一 DSH home、持久化完好）。
- 同一个会话之前若属于别的队，必须先按原队/原名挂回，或先从原队移除——AgentTeams 的成员准入会校验会话描述符。
- 队长不能把自己的会话挂成自己的成员。
- 成员发消息给队长时，若任务尚未 `completed`，消息可能被判过期而丢弃；先完成任务、再用 task output 汇报更可靠。

## 诊断

运行时日志：`<Host cwd>/.agent-teams/bridge.log`（通常是 profile 目录下）。里面会记录 hook 安装、attach/detach、每次投递的目标与模式、唤醒失败原因。

## 多 Agent 编队 UI 里的跨目录队伍

AgentTeams 的 Web UI（右侧 “多 Agent 编队” 面板、以及工作区页）只显示 **captainSessionId 等于当前会话** 的队：客户端在轮询时带 `?session=<当前会话>`，并在内存里再按 `captainSessionId === current` 过滤一遍。宿主接口本身已经扫描所有已注册 workspace，所以跨目录的队数据是存在的，只是被客户端藏掉了。

本插件在 `clientModules` 的 `bundleResource` 上包了一层：当浏览器请求 `@nanmicoder/dsh-agent-teams/client.js` 时，把返回的 JS 文本里的 11 处 session 作用域过滤替换掉（scope / sessionQuery / 面板与工作区页的 visibleTeams、visibleArchived、visibleHistoric），再把改写后的 bytes 返回。`node_modules` 文件不动，也不需要重新打包；插件卸载/重载即还原。

- 响应改为 `cache-control: no-store`，避免浏览器把改写后的 bundle 当成 immutable 永久缓存。
- 规则未命中时原样返回，不会把别的插件 bundle 改坏；日志会写 `AgentTeams UI patched (...rules...) for <url>`。
- `agent_teams_bridge_ui_status({probe:true})` 会让 Host 自己抓一次该 bundle，返回 `status/bytes/patched`，用来确认改写真的在线上生效。
- 第一次启用时，浏览器可能还拿着旧的 immutable 缓存；**硬刷新一次**（Ctrl+Shift+R）或重启 DSH 之后就是新 bundle。
