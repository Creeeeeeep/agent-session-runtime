// 一键演示：node mock/run.mjs
// 不连任何服务，把「队列 → 轮询 → 记忆注入 → 组 prompt → 宿主会话」串一遍，最后打印 mock ok。

import { createMockHost } from './host.mjs';
import { HostClient } from '../bridge/src/host-client.mjs';
import { KeyedQueue } from '../bridge/src/queue.mjs';
import { MessagePoller } from '../bridge/src/poller.mjs';
import { buildInjection } from '../bridge/src/injector.mjs';
import { buildPrompt } from '../bridge/src/prompt.mjs';

const checks = [];
const check = (name, cond, extra = '') => {
  checks.push({ name, ok: Boolean(cond), extra });
  if (!cond) console.error(`✗ ${name} ${extra}`);
};

async function main() {
  // 1. 队列：同 key 串行、不同 key 并行
  const order = [];
  const q = new KeyedQueue();
  await Promise.all([
    q.run('a', async () => { await sleep(20); order.push('a1'); }),
    q.run('a', async () => { order.push('a2'); }),
    q.run('b', async () => { order.push('b1'); }),
  ]);
  check('同 key 保持顺序', order.indexOf('a1') < order.indexOf('a2'), JSON.stringify(order));
  check('队列无失败', q.stats().failed === 0, JSON.stringify(q.stats()));

  // 2. 宿主客户端：建会话 → 发消息 → 读回复
  const { transport, state } = createMockHost();
  const host = new HostClient({ transport });
  const ws = await host.createWorkspace({ name: 'demo' });
  const { sessionId } = await host.createSession({ workspaceId: ws.workspaceId });
  check('拿到 sessionId', Boolean(sessionId), sessionId);
  check('支持目标模型', (await host.modelCatalog()).groups[0].models.some((m) => m.id === 'demo-fast'));

  // 3. 记忆注入：敏感不进、过期状态不进、7 天内状态带「截至」
  const now = Date.parse('2026-01-10T12:00:00Z');
  const card = [
    { id: 'f1', type: 'fact', text: '用户在做 AI 应用落地', importance: 5 },
    { id: 's1', type: 'state', kind: 'state', text: '正在准备面试', asOf: '2026-01-08T12:00:00Z', importance: 3 },
    { id: 's2', type: 'state', kind: 'state', text: '上个月在搬家', asOf: '2025-12-01T00:00:00Z', importance: 3 },
    { id: 'm1', type: 'fact', text: '身份证号 xxx', maskedAt: '2026-01-09T00:00:00Z' },
    { id: 'p1', type: 'fact', text: '置顶：默认用中文回答', pinned: true, importance: 1 },
  ];
  const memory = new Map([
    [sessionId, card],
    ['other', [{ id: 'other', type: 'fact', text: '别的会话' }]],
  ]);

  // 4. 同一条未读走完队列、注入、宿主和交付。首次请求在提交前明确失败。
  const message = { seq: 1, sessionId, text: '今天先聊调度' };
  const delivery = {};
  const replies = [];
  const errors = [];
  let attempts = 0;
  const poller = new MessagePoller({
    gateway: { getUnread: async () => [message] },
    state: delivery,
    onError: (err) => errors.push(err.message),
    onBatch: async (batch) => {
      for (const msg of batch) {
        await q.runWithSignal(msg.sessionId, async (signal) => {
          if (++attempts === 1) throw new Error('模拟提交前断开');
          const inj = buildInjection(memory.get(msg.sessionId) ?? [], { now, budget: 400 });
          const prompt = buildPrompt({
            system: '你是助手', memory: inj.text,
            messages: [{ role: 'user', text: msg.text }],
          });
          const { projections } = await host.askOnce({
            sessionId: msg.sessionId, text: prompt.text, provider: 'demo', model: 'demo-fast',
          });
          signal.throwIfAborted();
          replies.push(projections.messages.at(-1));
        });
      }
    },
  });
  const initial = await poller.tick();
  check('明确失败时不推进交付状态', initial === 0 && !delivery.deliveredSeqs
    && !delivery.lastUnreadSeq && errors.length === 1 && errors[0] === '模拟提交前断开');
  check('失败后重试成功', await poller.tick() === 1 && delivery.deliveredSeqs?.[0] === message.seq);
  check('同一快照重放跳过', await poller.tick() === 0 && attempts === 2 && errors.length === 1);

  // 核查宿主收到的内容，而非仅验证传输前的局部变量。
  const stored = state.sessions.get(sessionId);
  const received = stored.turns[0]?.text ?? '';
  check('只提交一次并收到一次回复', stored.turns.length === 2 && replies.length === 1
    && replies[0]?.role === 'assistant' && replies[0].text === '收到：' + received);
  check('模型已切换', stored.model?.model === 'demo-fast');
  check('用户消息送达', received.includes(message.text));
  check('注入包含置顶条', received.includes('默认用中文回答'));
  check('状态条带截至日期', received.includes('正在准备面试') && /截至 01-08/.test(received));
  check('过期状态被丢弃', !received.includes('上个月在搬家'));
  check('敏感条被丢弃', !received.includes('身份证号'));
  check('其他会话记忆未被注入', !received.includes('别的会话'));

  const failed = checks.filter((c) => !c.ok);
  if (failed.length) {
    console.error(`mock 失败 ${failed.length}/${checks.length}`);
    process.exitCode = 1;
    return;
  }
  console.log(`seq=${message.seq} 提交前失败 → 重试成功 → 重放跳过，收到 ${replies.length} 条回复`);
  console.log(`mock ok（${checks.length} 项检查通过）`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
main().catch((e) => { console.error('mock error:', e); process.exitCode = 1; });
