import test from 'node:test';
import assert from 'node:assert/strict';

import {
  personForKey, sameLocalDay, inferDue, applyLifecycle, capBodyText, dueReminderLines,
} from '../src/memory-ledger.js';

const DAY = 86400000;
const base = new Date(2026, 11, 9, 10, 0, 0); // 2026-12-09 10:00 本地时间
const baseMs = base.getTime();
const at = (h, m = 0, dayOffset = 0) => {
  const d = new Date(2026, 11, 9 + dayOffset, h, m, 0, 0);
  return d.getTime();
};

test('personForKey 按样例 key 映射，未知归 owner', () => {
  assert.equal(personForKey('private:10001'), 'owner');
  assert.equal(personForKey('private:10002'), 'partner');
  assert.equal(personForKey('private:10003'), 'sister');
  assert.equal(personForKey('private:10004'), 'friend');
  assert.equal(personForKey('private:99999'), 'owner');
  assert.equal(personForKey(''), 'owner');
});

test('sameLocalDay 只比自然日', () => {
  assert.equal(sameLocalDay(at(0), at(23, 59)), true);
  assert.equal(sameLocalDay(at(23), at(1, 0, 1)), false);
});

test('inferDue 认相对日期与完整月日，问句/无承诺返回 null', () => {
  const tomorrow = inferDue({ text: '答应owner：明天中午提醒我交表', ts: baseMs }, baseMs);
  assert.equal(tomorrow, at(12, 0, 1));

  const full = inferDue({ text: '11-13 11:00 提醒我带身份证', ts: baseMs }, baseMs);
  const f = new Date(full);
  assert.equal(f.getMonth(), 10);
  assert.equal(f.getDate(), 13);
  assert.equal(f.getHours(), 11);

  assert.equal(inferDue({ text: '明天去吗', ts: baseMs }, baseMs), null);
  assert.equal(inferDue({ text: '明天天气不错', ts: baseMs }, baseMs), null);
  assert.equal(inferDue({ text: '3 天前说好要改', ts: baseMs }, baseMs), null);
});

test('applyLifecycle 只给 status/stream 推断，已有 lifecycle 不覆盖，fact 不动', () => {
  const own = { id: '1', owner: 'owner', kind: 'status', text: '答应owner：明天中午提醒我', ts: baseMs };
  const fact = { id: '2', owner: 'owner', kind: 'fact', text: '答应owner：明天中午提醒我', ts: baseMs };
  const fixed = { id: '3', owner: 'owner', kind: 'status', text: '答应owner：明天中午提醒我', ts: baseMs, lifecycle: { due: 1, status: 'done' } };
  const [a, b, c] = applyLifecycle([own, fact, fixed], baseMs);
  assert.deepEqual(a.lifecycle, { status: 'open', due: at(12, 0, 1), by: 'owner', inferred: true });
  assert.equal(b.lifecycle, undefined);
  assert.deepEqual(c.lifecycle, { due: 1, status: 'done' });
});

test('capBodyText 优先在标点处断，断不出硬切，尾部加省略号', () => {
  assert.equal(capBodyText('短句', 10), '短句');
  const cut = capBodyText('答应owner：明天把报告写完，然后再检查一遍', 12);
  assert.equal(cut, '答应owner：明天把…');
  const hard = capBodyText('abcdefghijklmnop', 6);
  assert.equal(hard.endsWith('…'), true);
  assert.equal(hard.length, 6);
  assert.equal(capBodyText('x', 0), 'x');
});

test('dueReminderLines 输出到期行、区分今天到期/已过 N 天，并按人过滤', () => {
  const entries = [
    { id: 'a', owner: 'owner', text: '答应owner：交报告', lifecycle: { status: 'open', due: at(7), by: 'owner' } },
    { id: 'b', owner: 'partner', text: '答应partner：买花', lifecycle: { status: 'open', due: at(9) - 10 * DAY, by: 'partner' } },
  ];
  const lines = dueReminderLines(entries, baseMs, 3);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].includes('今天到期'), true);
  assert.equal(lines[1].includes('已过 10 天'), true);
  assert.equal(lines[0].includes('答应owner'), true);

  const onlyPartner = dueReminderLines(entries, baseMs, 3, 'partner');
  assert.equal(onlyPartner.length, 1);
  assert.equal(onlyPartner[0].includes('答应partner'), true);
});

test('dueReminderLines 默认不收录未到期，sameDay 开启后收录当天稍晚的', () => {
  const entries = [
    { id: 'later', owner: 'owner', text: '答应owner：晚上交', lifecycle: { status: 'open', due: at(20), by: 'owner' } },
  ];
  assert.deepEqual(dueReminderLines(entries, baseMs, 3), []);
  const lines = dueReminderLines(entries, baseMs, 3, '', { sameDay: true });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes('今天到期'), true);
});

test('dueReminderLines 旧账同一天只留最早一条；没有到期返回空数组', () => {
  const entries = [
    { id: 'o1', owner: 'owner', text: '答应owner：旧账一', lifecycle: { status: 'open', due: at(8) - 3 * DAY, by: 'owner' } },
    { id: 'o2', owner: 'owner', text: '答应owner：旧账二', lifecycle: { status: 'open', due: at(9) - 3 * DAY, by: 'owner' } },
  ];
  const lines = dueReminderLines(entries, baseMs, 5);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes('旧账一'), true);
  assert.deepEqual(dueReminderLines([], baseMs), []);
});
