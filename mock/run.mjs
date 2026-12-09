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
  const { sessionId, projections } = await host.askOnce({ text: '你好', workspaceId: ws.workspaceId, provider: 'demo', model: 'demo-fast' });
  check('拿到 sessionId', Boolean(sessionId), sessionId);
  check('读到助手回复', projections.messages.at(-1)?.role === 'assistant', JSON.stringify(projections.messages.at(-1)));
  check('模型已切换', state.sessions.get(sessionId)?.model?.model === 'demo-fast');

  // 3. 记忆注入：敏感不进、过期状态不进、7 天内状态带「截至」
  const now = Date.parse('2026-01-10T12:00:00Z');
  const card = [
    { id: 'f1', type: 'fact', text: '用户在做 AI 应用落地', importance: 5 },
    { id: 's1', type: 'state', kind: 'state', text: '正在准备面试', asOf: '2026-01-08T00:00:00Z', importance: 3 },
    { id: 's2', type: 'state', kind: 'state', text: '上个月在搬家', asOf: '2025-12-01T00:00:00Z', importance: 3 },
    { id: 'm1', type: 'fact', text: '身份证号 xxx', maskedAt: '2026-01-09T00:00:00Z' },
    { id: 'p1', type: 'fact', text: '置顶：默认用中文回答', pinned: true, importance: 1 },
  ];
  const inj = buildInjection(card, { now, budget: 400 });
  check('注入包含置顶条', inj.text.includes('默认用中文回答'));
  check('状态条带截至日期', /截至 01-08/.test(inj.text), inj.text);
  check('过期状态被丢弃', !inj.text.includes('上个月在搬家'));
  check('敏感条被丢弃', !inj.text.includes('身份证号') && inj.dropped.some((d) => d.id === 'm1'));

  // 4. 组 prompt + 轮询交付
  const prompt = buildPrompt({ system: '你是助手', memory: inj.text, messages: [{ role: 'user', text: '今天先聊调度' }] });
  check('prompt 含记忆段', prompt.sections.includes('记忆') && prompt.chars > 0, JSON.stringify(prompt.sections));

  const delivered = [];
  const poller = new MessagePoller({
    gateway: { getUnread: async () => [{ seq: 1, text: '消息一' }, { seq: 2, text: '消息二' }] },
    state: {},
    onBatch: async (batch) => { for (const m of batch) delivered.push(m.seq); },
  });
  await poller.tick();
  await poller.tick(); // 同一批再来一次，不应重复交付
  check('首批交付两条', delivered.join(',') === '1,2', delivered.join(','));
  check('第二次轮询不重复交付', delivered.length === 2);

  const failed = checks.filter((c) => !c.ok);
  if (failed.length) {
    console.error(`mock 失败 ${failed.length}/${checks.length}`);
    process.exitCode = 1;
    return;
  }
  console.log(`mock ok（${checks.length} 项检查通过）`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
main().catch((e) => { console.error('mock error:', e); process.exitCode = 1; });
