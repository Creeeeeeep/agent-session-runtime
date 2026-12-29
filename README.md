# agent-session-runtime

同一个会话里的两条消息需要排队，其他会话可以同时处理。网关如果把同一条未读消息返回三次，宿主应该收到几次？

## 快速开始

在仓库根目录执行以下命令。需要 Node.js 20 或以上版本，演示使用内存宿主，无需安装 DSH、配置密钥或连接聊天服务。

```bash
node mock/run.mjs
```

```text
seq=1 提交前失败 → 重试成功 → 重放跳过，收到 1 条回复
mock ok（15 项检查通过）
```

[演示代码](mock/run.mjs) 用同一条合成消息串起轮询、会话队列、记忆注入、提示词组装、宿主调用和去重。检查直接读取模拟宿主收到的内容，确认没有带入其他会话、已过期或已屏蔽的记忆。

这里模拟的是请求提交前已知失败的情况。如果远端已经接收请求但回执丢失，需要额外的幂等键或状态查询。

[架构说明](docs/architecture.md) · [设计取舍](docs/design-notes.md) · [项目摘要](docs/project-note.pdf) · [自动检查](https://github.com/Creeeeeeep/agent-session-runtime/actions)

## 公开范围

这个仓库是从原系统（约 6 万行）里抽出的**可读子集**，共约 1.27 万行（含测试与文档）：

- **桥接核心 23 个模块**：队列、轮询、记忆注入、Prompt 组装、宿主 RPC、会话切换、
  令牌账本、容错（其中 4 个文件以上游 surfcore 为基底、6 个脱离 bridge.js 重写（queue/poller 为本地实现）、13 个原创）；
- **记忆库 Python 侧**：检索、同义词、脱敏规则；
- **7 个自研 DSH 插件**：多 Agent 组队、清单自愈、折前日记、舞台守护、检索探针、
  回执纪律、会话挂载。

插件的实际运行依赖 DSH 宿主，公开版本使用可配置的目录。代码来源与许可见 [NOTICE](NOTICE) 与 [docs/SOURCES.md](docs/SOURCES.md)。

```
bridge/src/   桥接核心（队列、轮询、记忆注入、Prompt 组装、宿主 RPC、会话切换、令牌账本、容错）
memory/       记忆库 Python 侧（检索、同义词、脱敏规则）
plugins/      7 个自研 DSH 插件
mock/         内存版宿主 + 一键演示（15 项断言）
docs/         架构、设计取舍、记忆链、来源与许可
scripts/      脱敏自检
```

## 1. 并发调度：同一会话串行，不同会话并行

**问题**：两条消息同时到达同一会话时，两个回合会抢同一份会话状态，表现为回答串台、上下文互相覆盖；而不同用户之间又不能互相阻塞。

**设计**：`KeyedQueue`（`bridge/src/queue.mjs`）以会话 key 为粒度维护队尾 Promise —— 同 key 追加到上一条之后，不同 key 独立并发。每个任务有超时；任务失败只影响自己，不阻塞后续任务；失败通过 `onError` 回调上报，不吞掉。

**超时边界**。需要取消的任务可使用 `queue.runWithSignal(key, async (signal) => { … })`。把信号传给支持取消的 I/O，在最终写入前调用 `signal.throwIfAborted()`。旧接口 `run(key, fn)` 保留零参数回调。队列超时不会撤销已经发生的外部操作，未处理信号的任务仍可能继续运行。最后一个任务结算后，队列释放对应的 key。

**怎么验**：`node mock/run.mjs` 里并发提交 `a1/a2/b1` 三个任务，断言同 key 顺序不变（`order.indexOf('a1') < order.indexOf('a2')`）。

## 2. 长记忆：预算、时效与脱敏

**问题**：记忆会增长到几万字，而每轮上下文有限；记忆里既有长期事实，也有「正在准备面试」这类会过时的状态；还有不该进入 prompt 的敏感内容。

**设计**：
- 结构化记忆（`bridge/src/structured-memory.js`）：按 owner/主题分面存储，写入有预算，支持遗忘与墓碑；
- 注入（`bridge/src/injector.mjs`）：过滤敏感条（`maskedAt`）；状态型条目标记 `asOf`，超过 7 天不注入，未过期则补「（截至 MM-DD，可能已过期，以实测为准）」；排序按「置顶 > 重要性 > 最近」，按字符预算装箱，单条放不下就跳过，不切断句子；
- 会话切换（`bridge/src/session-rollover.js`）：上下文接近上限、回合数或存活时长超阈值时，把「做到哪、下一步」写成续接摘要（handoff），新会话带着它继续，任务清单会核对状态，避免摘要写「已完成」而实际没有。

**怎么验**：mock 演示里构造 5 条记忆（普通事实 / 7 天内状态 / 过期状态 / 敏感条 / 置顶条），断言只有该进的进、该标记的标记。

## 3. 接口编排：6 个 RPC 的最小契约

**问题**：桥接只需要对宿主做六件事：建临时空间、建会话、发消息、读事件、切模型、列模型。把认证、Cookie、重试、超时揉在业务代码里，会让核心逻辑不可测，也容易把部署细节带进仓库。

**设计**：`HostClient`（`bridge/src/host-client.mjs`）只依赖一个 `transport.call(method, params)`；真实场景用 `httpTransport`（Bearer token 由调用方注入），测试与演示用内存实现；`askOnce()` 把「建会话 → 切模型 → 发消息 → 读回复」串成一条最小路径。认证不再是代码的一部分，而是构造参数。

**怎么验**：`mock/host.mjs` 实现同样六个方法，`mock/run.mjs` 走完整链路并断言回复角色与模型切换生效。

## 4. 容错：去重、退避、账本

**问题**：网关的未读是「快照」，同一批消息会被反复拉到；进程重启后水位可能倒退，已读消息被当新消息重投；上游 429/5xx 时如果直接重试，会把队列堆死；Token 用量要能按时间窗统计，否则无法定位「哪一轮把额度烧完了」。

**设计**：
- 投递幂等（`bridge/src/wake-snapshot-dedupe.js`）：水位 + `deliveredSeqs` 双保险，两者取并集判断「投过没有」，水位只升不降；
- 轮询（`bridge/src/poller.mjs`）：按间隔拉未读 → 过滤已投递 → 交付 → 写回已投递集合；失败指数退避（2s→60s），成功立即恢复；
- 重试（`bridge/src/failover.mjs`）：仅 429/5xx/网络错误重试，指数退避带抖动；连续失败进入冷却期，期间快速失败；
- 令牌账本（`bridge/src/token-ledger.js`）：按时间桶聚合 input/output/cache token，重放事件时幂等累加；`model-prices.js` 用公开价目表折算成本。

**怎么验**：mock 演示连续三次轮询同一条消息，分别验证提交前失败、重试成功和重放去重；`failover` 可用注入的 `sleeper` 做无等待测试。

## 插件：把工程纪律做成宿主能力

7 个插件全部原创，覆盖多 Agent 协作里最容易出事的几处：

| 插件 | 解决什么 |
| --- | --- |
| `agent-teams-bridge` | 把已有会话挂进队伍并派发任务，跨会话复用上下文 |
| `dsh-team-ops` | 队伍/任务/认领/改派的操作面，写入前校验，防伪造字段 |
| `dsh-self-heal` | 启动前修清单 BOM、清过期 auth cookie，避免宿主起不来 |
| `dsh-fold-diary` | 压缩上下文前写第一人称日记（失败即放行，不拖垮压缩） |
| `dsh-stage-guard` | 舞台进程/窗口自启与退避重拉，单实例锁 |
| `dsh-research-probe` | 检索探针，统一多源检索与结果落盘 |
| `dsh-report-discipline` | 回执纪律：工具动作必须落成可核对的记录 |

## 架构

```mermaid
flowchart LR
  GW[IM 网关] -->|拉未读| Poller[MessagePoller]
  Poller -->|去重后批次| Queue[KeyedQueue 按会话串行]
  Queue --> Prompt[buildPrompt]
  Card[(记忆卡)] --> Inject[buildInjection]
  Inject --> Prompt
  Prompt --> Host[HostClient 6 RPC]
  Host -->|prompt / projections| Model[模型服务]
  Host -->|事件流| Ledger[TokenLedger]
  Host -->|失败| Fail[Failover 退避/冷却]
  Roll[SessionRollover] -->|接近上限| Handoff[(续接摘要)]
  Handoff --> Prompt
```

更细的时序与取舍见 [`docs/architecture.md`](docs/architecture.md)，设计动机见
[`docs/design-notes.md`](docs/design-notes.md)。记忆链（原文、卡、注入、夜间衰减）的完整流程见
[`docs/memory.md`](docs/memory.md)。

## 测试

以下命令使用 Bash 语法。只用 Node 内置的 `node:test` + `node:assert`，无第三方测试依赖：

```bash
node --test bridge/test/*.test.mjs             # 110 项
node --test plugins/dsh-fold-diary/tests/*.test.mjs       # 4 个插件
node --test plugins/dsh-research-probe/test/*.test.mjs
node --test plugins/dsh-stage-guard/test/*.test.mjs
node --test plugins/dsh-team-ops/test/*.test.mjs
node mock/run.mjs                              # 端到端演示，15 项断言
node scripts/check-sensitive.mjs               # 脱敏自检
python -m py_compile memory/*.py               # 记忆库语法检查
```

- **桥接**：`bridge/test/` 覆盖 23 个模块中的 **19 个** —— queue、failover、poller、injector、prompt、
  host-client、atomic-jsonl、schema-tag、write-gate、structured-memory、memory-ledger、truncate-safe、
  classify（recent-classify / memory-state / memory-status / evidence-miss）、model-prices、session-rollover、token-ledger；
- **插件**：dsh-fold-diary、dsh-research-probe、dsh-stage-guard、dsh-team-ops 各一套；
- **未覆盖**：`jsonl-append`（由 atomic-jsonl 测试间接覆盖）、`governance`、`session-map`、
  `wake-snapshot-dedupe`——它们的入口依赖运行时上下文，见「已知限制」。

CI 见 `.github/workflows/ci.yml`：push/PR 触发，Node 20/22 矩阵，超时 10 分钟；ubuntu job 跑
bridge 单测、mock、脱敏扫描与 `py_compile`，插件 4 套单测在 windows-latest 跑（插件目标是
Windows 的进程/窗口语义）。

## 运行数据

下列数字取自蒸馏来源宿主在生产环境的真实运行记录（取数日 2026-12-09），仅作规模参考，不代表本仓库自身的性能：

| 项 | 数值 | 口径 |
| --- | ---: | --- |
| 会话 | 174 个（171 个有回合） | 2026-11-09 → 2026-12-09，宿主会话记录 |
| 回合 | 6,880 | 同窗口 |
| 消息事件 | user 9,950 / assistant 48,155 / tool 42,963 | 同窗口，桥接侧事件计数，非 QQ 实际收发条数 |
| 回合错误率 | 1.48%（102 / 6,880） | `turn/end` 的 `reason.kind == "error"` |
| QQ 收发（仅近 7 天） | 收 1,357 / 发 3,399 | 网关日志；该日志只保留 7 天，更早的取不到 |

取数时桥接进程已连续运行约 18 小时 49 分，网关约 7 天 6 小时 25 分。工具调用错误率 7.16%，分母是 4.3 万次调用，且其中多为参数/超时类可重试错误，不单独代表稳定性。以上数字随代码演进会变，不承诺在本仓库复现。

## 代码来源与许可

本仓库代码以 MIT 发布（`LICENSE`；版权人 Creeeeeeep）。
来源分四类，逐文件见 [`bridge/README.md`](bridge/README.md)，来源与许可见 [`docs/SOURCES.md`](docs/SOURCES.md)，逐文件头注释标注在源码里：

| 类别 | 数量 | 说明 |
| --- | ---: | --- |
| 原创 | 13 个模块 + 7 个插件 + mock/scripts/memory | 本仓库 MIT |
| 基于上游重写 | 6 个模块（queue/failover/poller/injector/prompt/host-client） | 按 surfcore 运行时的问题/契约复刻重写，非拷贝；头注释注明 Rewritten for this repository from surfcore bridge.js |
| 上游改动 | 1 个模块（session-rollover） | 取自 surfcore，为可读性与脱敏做过修改 |
| 上游基底 | 3 个模块（model-prices/session-map/token-ledger） | 取自 surfcore v0.8.9，仅少量措辞/注释与行尾差异，非逐字节相同 |

上游：**surfcore v0.8.9** — https://github.com/Mieksido/surfcore — MIT，
Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors。完整归属见 [NOTICE](NOTICE)。

**没有放进仓库的第三方代码**：`@snowluma/mcp`、`@snowluma/sdk`（上游可选 MCP 依赖，本仓库不 import、不分发）、
ComfyUI 工作流与自定义节点（GPL-3.0，只作为外部依赖使用）、BGE 嵌入模型权重（MIT，运行时下载）、
DSH 宿主本体（闭源商业软件，仅通过 RPC 调用，不复制代码）。

## 脱敏

仓库内不含：真实 QQ 号/账号 ID（统一替换为 `10001`–`10004`）、Cookie/token、个人姓名与称呼、绝对路径与用户名、内网地址与端口、真实聊天记录、个人记忆正文。示例中的个人事实（如「在准备面试」）均为演示数据。

`node scripts/check-sensitive.mjs` 会对全仓做一次模式扫描（邮箱、手机号、QQ 号段、学号/证件号、API 密钥、会话 Cookie/令牌、绝对路径、内网地址端口、记忆条目 id 等），命中即非零退出。日志只列相对路径、行号和类别，省略匹配内容。脚本自身也在扫描范围内，不跳过自己；只在本机存在、不宜进仓库的人名等词放在仓库根目录的 `.sensitive-extra.json`（已 gitignore，格式为字符串数组），脚本发现它会一并扫描。

## 已知限制

- 子集不含真实网关适配（不同 IM 的拉取/发送协议差异很大），`gateway` 是接口，`mock` 是演示实现；
- `model-prices.js` 的价目是某个时间点的公开数据，会变；
- 会话切换的「续接摘要」依赖模型生成，摘要质量决定跨会话连续性，仓库里只做了任务清单核对，没有做自动评分；
- 插件依赖 DSH 插件 API，脱离宿主只能读代码、不能直接运行。
