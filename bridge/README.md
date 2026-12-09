# bridge/：会话运行时核心

23 个 Node.js 模块，零第三方依赖。分为四类（逐类许可见 [NOTICE](../NOTICE) 与 [docs/SOURCES.md](../docs/SOURCES.md)）：

- **上游基底（3）**：取自 surfcore v0.8.9，仅少量措辞/注释与归属头不同，非逐字节相同；
- **上游改动（1）**：取自上游后为可读性/脱敏做了修改；
- **重写（6）**：按上游运行时的问题/契约复刻重写（queue 对应 bridge.js 判忙+租约，poller 上游无未读轮询、为本地原创；另 4 个有上游对应实现），不复制上游代码；
- **自研（13）**：本仓库原创。

| 文件 | 类别 | 行数 | 职责 |
| --- | --- | ---: | --- |
| `src/token-ledger.js` | 上游基底 | 1,197 | Token 用量按会话×回合聚合，幂等重放 |
| `src/structured-memory.js` | 自研 | 987 | 结构化记忆存储、预算、遗忘与墓碑 |
| `src/session-rollover.js` | 上游改动 | 415 | 会话切换判定与续接摘要（handoff） |
| `src/atomic-jsonl.mjs` | 自研 | 306 | JSONL 原子追加（临时文件 + rename） |
| `src/model-prices.js` | 上游基底 | 293 | 公开价目表，折算成本 |
| `src/memory-ledger.js` | 自研 | 263 | 记忆变更账本（可回溯谁改了什么） |
| `src/jsonl-append.mjs` | 自研 | 150 | 追加写与目录创建的小工具 |
| `src/memory-write-gate.mjs` | 自研 | 147 | 写卡前的 schema 归一化与准入 |
| `src/truncate-safe.mjs` | 自研 | 146 | 按句/按行安全截断，不切坏内容 |
| `src/governance.mjs` | 自研 | 137 | 示例化的人设/治理文本（演示数据） |
| `src/wake-snapshot-dedupe.js` | 自研 | 126 | 投递幂等：水位 ∪ 已投集合 |
| `src/poller.mjs` | 重写 | 89 | 拉未读 → 过滤 → 交付 → 写回 |
| `src/failover.mjs` | 重写 | 81 | 429/5xx 指数退避与冷却 |
| `src/host-client.mjs` | 重写 | 81 | 宿主 6 个 RPC 的最小客户端 |
| `src/queue.mjs` | 重写 | 71 | 按会话串行、跨会话并行 |
| `src/injector.mjs` | 重写 | 71 | 记忆注入：过滤、时效、排序、装箱 |
| `src/schema-tag.mjs` | 自研 | 63 | 条目 schema 打标 |
| `src/recent-classify.mjs` | 自研 | 59 | 「最近」类查询的分类 |
| `src/memory-state.mjs` | 自研 | 56 | 状态型记忆的识别与时效字段 |
| `src/prompt.mjs` | 重写 | 53 | Prompt 组装与预算分配 |
| `src/session-map.js` | 上游基底 | 50 | 外部会话 key → 内部会话的映射 |
| `src/evidence-miss.mjs` | 自研 | 48 | 证据缺失时的标注 |
| `src/memory-status.mjs` | 自研 | 19 | 记忆状态摘要 |

合计 4,908 行。

模块约定：全部 ESM（`.mjs` 显式声明）；无网络、无文件系统副作用的地方保持纯函数，
IO 与时钟可注入，便于 `mock/` 里无等待测试。
