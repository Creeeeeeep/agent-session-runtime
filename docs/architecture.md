# 架构与取舍

## 一次消息的完整路径

```mermaid
sequenceDiagram
  participant GW as IM 网关
  participant P as MessagePoller
  participant Q as KeyedQueue
  participant M as 记忆卡
  participant H as HostClient
  participant L as TokenLedger

  loop 每 2s（失败退避到 60s）
    P->>GW: 拉未读
    GW-->>P: 消息快照
    P->>P: 过滤已投递（水位 ∪ deliveredSeqs）
  end
  P->>Q: run(sessionKey, 处理这一批)
  Q->>M: 读记忆卡
  Q->>Q: buildInjection（预算/时效/敏感）
  Q->>Q: buildPrompt（续接摘要 + 记忆 + 最近消息）
  Q->>H: prompt(sessionId, text)
  H-->>Q: 事件流
  Q->>L: 记 token（按时间桶）
  H-->>Q: 失败（429/5xx/网络）
  Q->>Q: Failover 退避重试；连续失败进入冷却
  Q-->>P: 交付成功
  P->>P: 写回 deliveredSeqs，推进水位
```

## 四个关键取舍

### 1. 为什么按会话串行，而不是全局串行

全局串行实现最简单，但一个慢会话会阻塞所有人；全局并发则同一会话会互相覆盖。按 key 串行是唯一同时满足「会话内一致」和「会话间隔离」的粒度。代价是每个 key 要维护一个队尾链，key 数量大时要注意回收（实现里用 `finally` 清空空 key）。

### 2. 为什么记忆要分「事实」和「状态」

事实（在做 AI 应用落地、习惯用中文回答）不会自己过期；状态（正在准备面试）会。如果把两者一视同仁，模型会拿三个月前的状态回答今天的问题。所以状态条目必须带 `asOf`：超过 7 天直接不注入，未过期也要在文本里提示「可能已过期」。这是「宁可少说，不可说错」的取舍。

### 3. 为什么 RPC 客户端不内置认证

原系统的客户端需要从本机读 token、铸 Cookie，这些逻辑与部署强绑定，公开后会泄露认证细节，也无法单测。抽出来之后，`HostClient` 只依赖一个 `transport`，认证变成调用方注入的参数：真实部署传 `httpTransport({baseUrl, token})`，测试传内存实现。核心逻辑因此可以脱离网络运行。

### 4. 为什么去重要同时用「水位」和「集合」

水位（`lastUnreadSeq`）是一个数字，简单、省空间，但它会被「状态文件整份写回」这类操作弄倒退——一旦倒退，已投递的消息会重新变成「未投递」。`deliveredSeqs` 是只增不减的集合，能补住这个洞，但集合有上限（300），太老的消息会被挤掉。两者取并集：水位管大部分，集合管水位倒退的窗口。

## 失败模式清单

| 失败 | 表现 | 处理 |
| --- | --- | --- |
| 同一批未读被反复拉取 | 重复回复 | `undeliveredUnread` 过滤 + 写回 `deliveredSeqs` |
| 水位倒退 | 已读消息被当新消息重投 | `restoreDeliveryWatermark` 只升不降 |
| 上游 429 | 请求全失败、队列堆积 | `Failover` 退避；连续失败冷却 60s |
| 会话上下文写满 | 模型丢早期上下文、报错 | `SessionRollover` 接近阈值时写续接摘要、开新会话 |
| 网关重启后会话 ID 失效 | 发送 404 | `session-map.js` 记录 key→sessionId，失效时重建并核对任务清单 |
| 进程崩溃 | 内存状态丢失 | 状态落盘为 JSONL（`atomic-jsonl.mjs` 先写临时文件再原子替换） |
