# 记忆系统：一句话怎么变成下一次唤醒

记忆不是「把聊天记录塞进上下文」。这套系统分五层：原文留在硬盘上，卡片只存结论，注入每轮只拿预算内的一小段，夜里做索引与衰减，另有一份自我叙述。每一层都写明「谁写、谁读、存哪、什么时候跑」，是为了让「她为什么记得这件事」可以被检查，而不是靠感觉。

## 五层

| 层 | 谁写 | 谁读 | 存在哪 | 什么时候跑 |
| --- | --- | --- | --- | --- |
| 1. 原文 | 桥接把收到的消息落盘（本子集不含 raw 同步） | 平时不读；回查时用检索扫一遍 | `raw/`（不进 git） | 每条消息 |
| 2. 卡 | Agent 用 `mem.py note` 写；桥接 `appendStructured` 带 evidence 双写 | 注入装配、检索、夜间任务 | `memory-card.json`、`state/structured.jsonl` | 对话中，写入门放行时 |
| 3. 注入 | 桥接每次唤醒现算 | Prompt 组装 | 不落盘；只留注入日志 | 每次唤醒 |
| 4. 夜间 | 计划任务跑 `mem.py index` 与 `mem.py decay` | 第二天的检索与注入 | `INDEX.md`、`weights.json`、`MEMORY.md` | 每天一次 |
| 5. 自我叙述 | Agent 用 `mem.py selfnote --append` 追加 | 唤醒时作为身份上下文 | `self/selfnote.md`（超 4000 字归档） | 不定期 |

卡分三类：`fact`（不会自己过期的事实）、`status`（会过期的状态）、`stream`（过程记录）。`status` 带 `asOf`，这是它和 `fact` 唯一的不同待遇。

## 一张图

```mermaid
flowchart TD
  MSG["聊天消息"] --> EXT["抽出候选<br/>原句 + 证据"]
  EXT --> GATE{"写入门<br/>evidence 必填"}
  GATE -->|"缺 evidence"| INBOX["候选队列<br/>write-gate-*.jsonl"]
  GATE -->|"放行"| CARD["卡库<br/>memory-card.json"]
  CARD --> STRUCT["structured.jsonl<br/>fact / status / stream"]
  CARD --> SEARCH["检索<br/>先出词再查"]
  SEARCH --> INJ["注入装配<br/>过滤 → 排序 → 装箱"]
  STRUCT --> INJ
  INJ --> PROMPT["Prompt"]
  INJ --> ILOG["注入日志<br/>injection-*.jsonl"]
  PROMPT --> REPLY["回复"]
  NIGHT["夜间任务"] --> CARD
  NIGHT -->|"index"| IDX["INDEX.md"]
  NIGHT -->|"decay"| W["weights.json"]
  NIGHT -->|"追加"| SELF["selfnote.md"]
```

## 一天：一句对话怎么变成一张卡

虚构例子，人物用样例编号 `10001` / `10002`，日期与内容均为演示数据。

第一天 20:00，`10001` 说：「下周三带猫去打疫苗，别忘了。」

1. **抽候选**：原文先过一遍脱敏规则（号码、邮箱、住址打码），模型从这句话里抽出候选：`带猫去打疫苗，下周三`，并附上原句作为 evidence。
2. **过写入门**：`source`、`text`、`evidence` 三项校验通过，写入卡库；同时按 `sourceId` 双写进 `structured.jsonl`，`kind=status`、`asOf=12-01`。同一条 `sourceId` 只写一次，重复抽取不会产生两张卡。
3. **当夜**：`index` 把当天笔记收进 `INDEX.md`；`decay` 给相关话题加权或衰减；`10001` 的偏好类条目不受影响。
4. **第三天**：被问「疫苗的事」，先出词 `疫苗 猫 打针` 再检索，命中那行；注入时 `asOf` 只过了两天（< 7 天），条目放行，并在行尾补一句「（截至 12-01，可能已过期，以实测为准）」。
5. **到期那天**：`memory-ledger.js` 从「下周三」推出 `due`，在提醒条数上限内把它排进注入。

如果第三天把这张卡删了：`status` 改成 `deleted`，同时写一条墓碑 `forgotten-ids.jsonl`；之后的注入与重建都会跳过它，删掉的记忆不会「复活」。删除必须带理由，没有理由的删除不落墓碑——这是防「删了但没删干净」的补丁。

## 注入：每轮只拿预算内的一小段

注入是一个纯函数（`buildInjection`），做三件事：

- **过滤**：带 `maskedAt` 的敏感条不进；`kind=state` 且 `asOf` 超过 7 天的不进；没超期的也补「可能已过期」；
- **排序**：置顶 > 重要性 > 最近，被截断时丢的是最不重要的；
- **装箱**：按字符预算从高到低装，单条放不下就整条跳过，不切断句子。

预算有两层：分块渲染时 `fact 900 / status 520 / cards 400`，合计 1,600 字符；整段注入默认 6,000 字符。每次注入了哪些、丢了哪些，写进注入日志，出事能对账。

## 检索：先出词，再查

`mem.py search` 不接收整句。检索纪律是先把这个问句翻成 2~3 个检索词，再拿词去查：专名、名词、动作词优先，语气词和代词丢掉。原因是整句口语的命中率极低——同一个索引，整句查和先出词查差一个数量级。

检索本身是字面的：检索词命中记 3 分，bigram 过半再补 1 分；备份与 reference 目录命中扣分，避免把真条目挤出前排；同一句话在多个文件重复只报第一条；结果截到 60 条。没有命中就如实说没搜到，不硬凑。

## 夜里：索引、衰减、写回

- **index**：把全库 md/txt 扫一遍，重建 `INDEX.md`（文件、大小、改于、开头一行）。支持增量：大小和 mtime 没变的行直接复用。
- **decay**：按 7 天半衰期衰减话题权重，`w < 0.05` 且命中次数少于 2 的丢掉；`pin` 住的免疫衰减。
- **写回**：只把钉住的条目写回 `MEMORY.md` 的「现在还在意的」段。字频不等于在意，口头禅不该常年占着顶部——这是曾经踩过的坑。
- **自我叙述**：`selfnote` 超过 4000 字自动归档到 `self/archive/`，正文只留最近一段。

## 与代码的对应

| 文件 | 职责 | 入口举例 |
| --- | --- | --- |
| `memory/mem.py` | 记忆库 CLI：索引、检索、加权、衰减、笔记、自我叙述、卡软删/还原 | `cmd_index` `cmd_search` `cmd_touch` `cmd_decay` `cmd_note` `cmd_selfappend` `cmd_card_status` |
| `memory/mem_core.py` | 权重文件读写、加减权、衰减、摘要截断（示例库 `./data/memory`） | `load` `save` `add` `touch` `decay` `summarize` |
| `memory/redact.py` | raw 原文脱敏：令牌/邮箱/证件/手机/QQ/地址 → 占位符，默认 dry-run | `redact_line` `process_md` `verify_pairs` `selftest` |
| `docs/architecture.md` | 一次消息的完整路径与四个取舍（含「事实/状态」分离、7 天 TTL 的由来） | 时序图、取舍 2 |
| `bridge/src/structured-memory.js` | 卡 → `structured.jsonl` 双写；过滤、分块渲染、预算装箱 | `appendStructured` `renderStructured` `filterStructured` `syncStructuredFromCard` |
| `bridge/src/injector.mjs` | 注入纯函数：过滤敏感/过期、排序、按字符预算装箱 | `buildInjection` |
| `bridge/src/memory-write-gate.mjs` | 写入门三模式（off / observer / enforce），evidence 必填 | `judgeWrite` `validateCandidate` `gateStats` |
| `bridge/src/memory-state.mjs` | 状态类记忆识别与过期判定（默认 7 天） | `detectStateMemory` `isStateExpired` |
| `bridge/src/memory-status.mjs` | 记录 status 过滤，非 active 不注入 | `statusOf` `isInjectable` |
| `bridge/src/memory-ledger.js` | 从「答应/明天/今晚」推到期时间，生成提醒行 | `inferDue` `dueReminderLines` |
| `bridge/src/evidence-miss.mjs` | 缺 evidence 的旁路日志（先看清比例，再决定拦不拦） | `logEvidenceMiss` |

## 两套记忆怎么整合的

**问题**：桥接有自己的卡和 `structured.jsonl`，长期库 `<home>/yu-memory` 又有一套原文、索引和笔记。两边都写，早晚互相盖。

**我们的选择**：分两库，各管一段，不整库复制。

- 长期库（`<home>/yu-memory`）：管「很久以后还要翻」的东西——`raw/` 原文、`notes/` 笔记、`INDEX.md`、`selfnote.md`。写入走 `mem.py note` 与夜间任务。
- 工作集（`surfcore/characters/<角色>/memory/`）：管「下一轮马上要注入」的东西——`structured.jsonl`（fact / status / stream）与卡。写入走卡同步和写入门。
- 真源是逐字原文：`raw/` 只追加不重写；卡与 `structured` 是可重算的投影，删了能从原文与回填脚本重新长出来。所以「卡里没有」不等于「没发生过」。
- `shared` 通道：跨平台的笔记（视频站 / 共享面）落进同一张卡，但 `scope=shared`、owner 面单独标；检索端对 shared 文本有禁入词兜底，命中就把来源降级成 owner，不让共享面混进主人面。
- 迁移与校验：回填先 dry-run 出名单，对账四处 sha1（不一致以 exit 3 停），备份后只追加，抽样二十条核对再切；平迁不重写旧记录。

**代价**：两份文件、两套口径，靠 schema 版本号和对账脚本防漂移；每次迁移多一步校验。换来的是工作集敢重算、真源敢只留，而不是两边都不敢动。

## 语义检索

**问题**：同样五十道换过说法的题，整句直接查字面，hit@5 只有 4%；索引没坏，坏在「问句 → 检索词」这一步。

**我们的选择**：

- 主路径仍是「先出词再查」：两三个词，hit@5 = 94%。这是纪律，不是可选优化。
- 语义只做第二路兜底：`8798` 跑 BERT（`bert_np`，BGE-small-zh，纯 numpy）；取 top-20~50 与关键词结果合并去重再给模型看。`8799` 是记忆 surface 的检索端口（`DSH_MEMORY_SURFACE_PORT`），会话之间互不可见。
- 开关可退：语义服务挂掉就静默跳过，退回字面，不阻塞对话。

**代价**：语义单独取 top5 只有 32%（宽松），R@50 = 58%，适合粗排、不适合直接决定注入；同文本副本会抢位，得先去重；多一个常驻服务就多一处要盯的进程。小模型加阈值 0.6，是「能用，但别指望」的定位。

## 判断层

**问题**：不是每句话都该记，记了也不该每次注入——否则卡越滚越大，模型拿三个月前的状态回答今天的问题。

**我们的选择**：

- 该不该记：写入门 evidence 必填。默认 `observer` 只记候选、不拦；`enforce` 下缺 evidence 的进候队、schema 不过的拒写。先看清比例，再收紧。
- 冲突怎么裁：`detectConflict` 把「对象.方面」归一成 key、比对值差异；命中只写冲突字段、不写 `status`，进待确认队列，确认后才 supersede。新的不自动盖旧的。
- 时效：`kind=status` 带 `asOf`，超七天不注入；没超期也补「（截至 MM-DD，可能已过期，以实测为准）」。`fact` 不设 TTL。
- 升格：被反复用到的话题 `touch` 加分；重要的 `pin` 钉住，免疫衰减，夜间写回 `MEMORY.md` 的「现在还在意的」段。

**代价**：写入门会漏记，observer 期会放脏数据进库；冲突队列需要人看；七天 TTL 会砍掉「仍然有效但没人更新」的状态——这是故意的保守面，宁可少注入，不让旧状态冒充现在。

## 边界：刻意不做的事

- **不以向量为主**：主路径是字面 + 同义词 + bigram，语义检索只做兜底，不在默认注入路径上；本子集不含向量索引。
- **不整库塞提示词**：注入只拿预算内的条目，放不下整条跳过，不切句子。记忆越长，这一条越重要。
- **state 卡带 asOf**：超过 7 天不注入；没超期也加「可能已过期，以实测为准」。事实卡不设 TTL——把两者一视同仁，模型就会拿三个月前的状态回答今天的问题。
- **写入门先观察后拦截**：默认 `observer`，缺 evidence 只落候选队列、不禁写；切 `enforce` 之前先看 `gateStats` 的比例。先看清「生产者到底有没有 evidence」，再决定闸门开多大。
- **删了不复活**：软删 + 墓碑；重建卡库时跳过墓碑，敏感条正文只留 `[敏感已隐藏]` 占位。
