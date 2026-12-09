import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  loadStructured, filterStructured, normalizeOwner, packBudget,
  loadForgottenIds, forgottenPath, STRUCTURED_TOTAL,
} from '../src/structured-memory.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asr-structured-'));
const writeJsonl = (file, rows) => fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

test('loadStructured 跳过空文本、按 id 去重、未知 kind 归一为 stream', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'structured.jsonl');
  writeJsonl(file, [
    { id: 'a', text: '第一条事实', kind: 'fact', owner: 'owner' },
    { id: 'a', text: '重复 id 的第二条', kind: 'fact' },
    { id: '', text: '   ', kind: 'fact' },
    { text: '没有 id 的条目', kind: 'no-such-kind' },
  ]);
  const entries = loadStructured(file);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].id, 'a');
  assert.equal(entries[1].kind, 'stream');
  assert.equal(entries[1].owner, 'shared');
  assert.equal(entries[1].schemaVersion, 1);
});

test('loadStructured 保留 gateParked / sensitive / maskedAt 安全字段', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'structured.jsonl');
  writeJsonl(file, [
    { id: 'p', text: '闸门候选', gateParked: true, status: 'active' },
    { id: 's', text: '[敏感已隐藏]', sensitive: true, maskedAt: '2026-12-01T00:00:00Z' },
  ]);
  const [parked, sensitive] = loadStructured(file);
  assert.equal(parked.gateParked, true);
  assert.equal(sensitive.sensitive, true);
  assert.equal(sensitive.maskedAt, '2026-12-01T00:00:00Z');
});

test('normalizeOwner：别名、isSelf、speaker 兜底、未知共享', () => {
  assert.equal(normalizeOwner('self'), 'self');
  assert.equal(normalizeOwner('partner'), 'shared');
  assert.equal(normalizeOwner('', '', true), 'self');
  assert.equal(normalizeOwner('', 'owner'), 'owner');
  assert.equal(normalizeOwner('', '我'), 'self');
  assert.equal(normalizeOwner('', '老婆'), 'spouse');
  assert.equal(normalizeOwner('', 'friend'), 'friend');
  assert.equal(normalizeOwner('', 'someone'), 'shared');
});

test('filterStructured：过滤短句、问句、过程话、口令与过期 status', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  const fresh = (text) => ({ id: '', owner: 'owner', kind: 'fact', text, ts: now, at: new Date(now).toISOString(), status: 'active', speaker: 'owner' });
  const entry = (id, text, extra = {}) => ({ ...fresh(text), id, ...extra });
  const entries = [
    entry('keep', '明天下午三点开会'),
    entry('short', '好'),
    entry('question', '明天开会吗？', { kind: 'stream' }),
    entry('proc', '改完了，测试全过', { kind: 'status' }),
    entry('secret', 'password: abc123'),
    entry('sensitive', '一段正文', { sensitive: true }),
    entry('oldstatus', '我今天在改桥接', { kind: 'status', ts: now - 8 * 86400000 }),
    entry('longfact', '长'.repeat(121) + '事实'),
    entry('dup1', '同一句话要保留一次'),
    entry('dup2', '同一句话要保留一次'),
  ];
  const kept = filterStructured(entries, { now }).map((e) => e.id);
  assert.deepEqual(kept, ['keep', 'dup1']);
});

test('filterStructured 受墓碑与 superseded 影响', () => {
  const now = Date.now();
  const entries = [
    { id: 'a', owner: 'owner', kind: 'fact', text: '被覆盖的旧结论', ts: now, status: 'active' },
    { id: 'b', owner: 'owner', kind: 'fact', text: '新的结论文本', ts: now, status: 'active', supersedes: 'a' },
    { id: 'c', owner: 'owner', kind: 'fact', text: '被删掉的条目', ts: now, status: 'active' },
  ];
  const kept = filterStructured(entries, { now, forgotten: new Set(['c']) }).map((e) => e.id);
  assert.deepEqual(kept, ['b']);
});

test('loadForgottenIds 同时读 forgotten-ids 与旧墓碑', () => {
  const dir = tmpDir();
  fs.writeFileSync(forgottenPath(dir), JSON.stringify({ id: 'f1' }) + '\n');
  fs.writeFileSync(path.join(dir, 'memory-tombstones.jsonl'), JSON.stringify({ sourceId: 's1' }) + '\n');
  const ids = loadForgottenIds(dir);
  assert.equal(ids.has('f1'), true);
  assert.equal(ids.has('s1'), true);
  assert.equal(loadForgottenIds('').size, 0);
});

test('packBudget 整条装填、超预算进 dropped，返回 used', () => {
  const entries = [
    { id: '1', text: '甲'.repeat(10), kind: 'fact' },
    { id: '2', text: '乙'.repeat(10), kind: 'fact' },
  ];
  const r = packBudget(entries, 21);
  assert.deepEqual(r.keptIds, ['1']);
  assert.equal(r.dropped[0].reason, 'over-budget');
  assert.equal(r.used, 10);
  assert.equal(r.text, entries[0].text);
  const all = packBudget(entries, STRUCTURED_TOTAL);
  assert.deepEqual(all.keptIds, ['1', '2']);
  assert.equal(all.dropped.length, 0);
});
