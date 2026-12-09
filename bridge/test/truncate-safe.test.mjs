import test from 'node:test';
import assert from 'node:assert/strict';

import {
  sentenceCuts, safePrefix, truncateSafe, isSafeResult, truncateItems, TRUNCATE_RULES,
} from '../src/truncate-safe.mjs';

test('sentenceCuts 只给完整句末位置，末尾总有一个整段切点', () => {
  const text = '第一句。第二句！第三句';
  const cuts = sentenceCuts(text);
  assert.deepEqual(cuts, [4, 8, text.length]);
  assert.deepEqual(sentenceCuts('没有句号'), [4]);
});

test('safePrefix 切到预算内的最后一个整句，不切半句', () => {
  const r = safePrefix('第一句。第二句。', 5);
  assert.equal(r.text, '第一句。');
  assert.equal(r.truncated, true);
  assert.equal(r.cut, 4);
  assert.equal(safePrefix('短。', 10).truncated, false);
});

test('预算连第一句都装不下时返回空串并说明原因', () => {
  const r = safePrefix('第一句很长很长。第二句。', 3);
  assert.equal(r.text, '');
  assert.equal(r.truncated, true);
  assert.equal(r.reason, 'budget-below-first-sentence');
});

test('truncateSafe 返回 dropped 原文，ellipsis 可选', () => {
  const r = truncateSafe('第一句。第二句。', 5, { ellipsis: '…' });
  assert.equal(r.text, '第一句。…');
  assert.equal(r.dropped, '第二句。');
  assert.equal(r.truncated, true);
  assert.equal(truncateSafe('一整句。', 50).truncated, false);
});

test('isSafeResult 校验前缀与句边界，允许省略号', () => {
  assert.deepEqual(isSafeResult('第一句。第二句。', '第一句。'), { ok: true, why: 'sentence-boundary' });
  assert.equal(isSafeResult('第一句。第二句。', '第一句。…').ok, true);
  assert.equal(isSafeResult('第一句。第二句。', '第一句').ok, false);
  assert.equal(isSafeResult('第一句。', '另一句。').ok, false);
  assert.deepEqual(isSafeResult('abc', ''), { ok: true, why: 'dropped-whole' });
  assert.deepEqual(isSafeResult('abc', 'abc'), { ok: true, why: 'whole' });
});

test('truncateItems 整条保留或整条丢弃，返回 kept/dropped id', () => {
  const items = [{ id: 'a', text: '一二三' }, { id: 'b', text: '四五六' }];
  const r = truncateItems(items, 6, { joiner: '\n' });
  assert.equal(r.text, '一二三');
  assert.deepEqual(r.keptIds, ['a']);
  assert.deepEqual(r.droppedIds, ['b']);
  assert.equal(r.dropped[0].reason, 'over-budget');
  assert.equal(r.truncated, true);

  const all = truncateItems(items, 6);
  assert.equal(all.keptIds.length, 1);
  const wide = truncateItems(items, 100);
  assert.deepEqual(wide.keptIds, ['a', 'b']);
  assert.equal(wide.truncated, false);
});

test('TRUNCATE_RULES 如实声明边界与保护词素', () => {
  assert.match(TRUNCATE_RULES.boundaries.sentence, /。/);
  assert.equal(TRUNCATE_RULES.protected.length >= 3, true);
  assert.match(TRUNCATE_RULES.policy, /不切半条/);
});
