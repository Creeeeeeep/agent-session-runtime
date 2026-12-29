import test from 'node:test';
import assert from 'node:assert/strict';

import { buildInjection, STATE_TTL_DAYS, ASOF_NOTE } from '../src/injector.mjs';

const now = Date.parse('2026-12-09T12:00:00+08:00');
const entry = (over = {}) => ({ id: 'e1', type: 'fact', text: '一条测试事实', importance: 0, ...over });

test('敏感条目与过期状态条目不注入，并记录 dropped 原因', () => {
  const res = buildInjection([
    entry({ id: 's1', maskedAt: '2026-12-01T00:00:00Z' }),
    entry({ id: 'st', kind: 'state', asOf: '2026-11-01T00:00:00Z', text: '服务在跑' }),
    entry({ id: 'ok', text: '保留的事实' }),
  ], { now });
  assert.deepEqual(res.dropped, [
    { id: 's1', reason: 'sensitive' },
    { id: 'st', reason: 'state-expired' },
  ]);
  assert.equal(res.injected, 1);
  assert.equal(res.text.includes('保留的事实'), true);
  assert.equal(res.text.includes('服务在跑'), false);
});

test('未过期的状态条目附「截至 MM-DD，可能已过期」提示', () => {
  const asOf = '2026-12-08T04:00:00Z';
  const res = buildInjection([entry({ kind: 'state', asOf, text: '索引已建好' })], { now });
  assert.equal(res.text.includes(ASOF_NOTE('12-08')), true);
});

test('置顶条目排在最前，其次是重要性高的', () => {
  const res = buildInjection([
    entry({ id: 'low', text: '低', importance: 0 }),
    entry({ id: 'pinned', text: '置顶', pinned: true }),
    entry({ id: 'high', text: '高', importance: 5 }),
  ], { now });
  const order = res.text.split('\n').map((line) => line.replace(/^[·-] /, ''));
  assert.deepEqual(order, ['置顶', '高', '低']);
});

test('预算不够时整条跳过，不切断句子', () => {
  const long = '很长的句子'.repeat(20);
  const res = buildInjection([
    entry({ text: '短的' }),
    entry({ text: long }),
    entry({ text: '另一条短的' }),
  ], { now, budget: 8 });
  assert.equal(res.injected, 1);
  assert.equal(res.skipped, 2);
  assert.equal(res.text.includes('…'), false);
  assert.ok(res.chars <= 8);
});

test('fact 用「· 」、其他类型用「- 」前缀', () => {
  const res = buildInjection([
    entry({ type: 'fact', text: '事实' }),
    entry({ type: 'card', text: '卡片' }),
  ], { now });
  assert.equal(res.text, '- 卡片\n· 事实');
});

test('空文本/空数组不产生条目', () => {
  assert.deepEqual(buildInjection([], { now }), { text: '', chars: 0, injected: 0, skipped: 0, dropped: [] });
  assert.equal(buildInjection([entry({ text: '' })], { now }).injected, 0);
});

test('状态 TTL 常量是 7 天', () => {
  assert.equal(STATE_TTL_DAYS, 7);
});

test('条目数量增多时重要性优先于写入位置', () => {
  const recent = Array.from({ length: 20 }, (_, i) => entry({ text: String(i) }));
  const out = buildInjection([entry({ text: '重要', importance: 1 }), ...recent]);
  assert.deepEqual(out.text.split('\n').slice(0, 2), ['· 重要', '· 19']);
});

test('多条记忆的换行符也计入预算', () => {
  const items = [entry({ text: '甲' }), entry({ text: '乙' })];
  assert.equal(buildInjection(items, { budget: 6 }).injected, 1);
  const out = buildInjection(items, { budget: 7 });
  assert.equal(out.injected, 2);
  assert.equal(out.chars, out.text.length);
});
