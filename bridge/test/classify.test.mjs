import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { classifyRecent, classifyEntries, ruleSource, RECENT_CATEGORIES } from '../src/recent-classify.mjs';
import { detectStateMemory, stateAsOf, isStateExpired, STATE_KIND, STATE_TTL_DAYS } from '../src/memory-state.mjs';
import { statusOf, isInjectable } from '../src/memory-status.mjs';
import { evidenceMissFile, logEvidenceMiss, resetEvidenceMissMemo } from '../src/evidence-miss.mjs';

const DAY = 86400000;

test('classifyRecent 四类：生活 / 工作 / 过程 / 未知', () => {
  assert.equal(classifyRecent('今天好累，想早点睡').category, 'life');
  assert.equal(classifyRecent('重启桥接，端口和日志都要看').category, 'work');
  assert.equal(classifyRecent('git status 第12行 logs/app.log 报错').category, 'proc');
  assert.equal(classifyRecent('嗯嗯').category, 'unknown');
  assert.equal(RECENT_CATEGORIES.includes('unknown'), true);
});

test('classifyRecent 结果稳定可复现（同一文本两次一致）', () => {
  const a = classifyRecent('明天陪老婆去医院，顺便买药');
  const b = classifyRecent('明天陪老婆去医院，顺便买药');
  assert.deepEqual(a, b);
  assert.equal(a.category, 'life');
  assert.equal(a.ruleId, 'REC-LIFE-1');
});

test('classifyEntries 汇总计数与总数', () => {
  const rows = [
    { id: '1', text: '晚安，早点睡' },
    { id: '2', text: '部署脚本，看日志' },
    { id: '3', text: '嗯' },
  ];
  const r = classifyEntries(rows);
  assert.equal(r.total, 3);
  assert.equal(r.counts.life, 1);
  assert.equal(r.counts.work, 1);
  assert.equal(r.counts.unknown, 1);
  assert.equal(r.rows[0].id, '1');
});

test('ruleSource 导出规则原文与优先级顺序', () => {
  const src = ruleSource();
  assert.equal(typeof src.LIFE_RE, 'string');
  assert.equal(src.order.length, 5);
});

test('detectStateMemory：有系统主体才认运行状态，开关/依赖/进度不要求主体', () => {
  assert.deepEqual(detectStateMemory('桥接进程在跑'), { matched: true, reason: 'alive' });
  assert.deepEqual(detectStateMemory('语义服务没起来'), { matched: true, reason: 'run-state' });
  assert.equal(detectStateMemory('现在跑团呢').matched, false);
  assert.deepEqual(detectStateMemory('那个开关关掉了'), { matched: true, reason: 'switch' });
  assert.deepEqual(detectStateMemory('bert_np 依赖缺失'), { matched: true, reason: 'dependency' });
  assert.deepEqual(detectStateMemory('进度 60%'), { matched: true, reason: 'progress' });
  assert.equal(detectStateMemory('待确认').matched, false);
  assert.equal(detectStateMemory('').matched, false);
});

test('stateAsOf 与 isStateExpired：7 天内新鲜，超时或无时间戳算过期', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  assert.equal(stateAsOf({ asOf: '2026-12-08T00:00:00Z' }), Date.parse('2026-12-08T00:00:00Z'));
  assert.equal(stateAsOf({ createdAt: '2026-12-01T00:00:00Z' }), Date.parse('2026-12-01T00:00:00Z'));
  assert.equal(stateAsOf({}), 0);
  assert.equal(isStateExpired({ kind: STATE_KIND, asOf: new Date(now - DAY).toISOString() }, now), false);
  assert.equal(isStateExpired({ kind: STATE_KIND, asOf: new Date(now - 8 * DAY).toISOString() }, now), true);
  assert.equal(isStateExpired({ kind: STATE_KIND }, now), true);
  assert.equal(isStateExpired({ kind: 'fact', asOf: new Date(1e12).toISOString() }, now), false);
  assert.equal(STATE_TTL_DAYS, 7);
});

test('statusOf：有 status 以它为准（小写），缺失时按 supersededBy 兜底', () => {
  assert.equal(statusOf({ status: ' ACTIVE ' }), 'active');
  assert.equal(statusOf({}), 'active');
  assert.equal(statusOf({ supersededBy: 'x' }), 'superseded');
  assert.equal(statusOf({ status: 'pending_review' }), 'pending_review');
  assert.equal(isInjectable({ status: 'active' }), true);
  assert.equal(isInjectable({ status: 'conflict' }), false);
  assert.equal(isInjectable({ supersededBy: 'x' }), false);
});

test('logEvidenceMiss：按 source|kind|reason 去重，reset 后可再写', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-miss-'));
  const now = Date.parse('2026-12-09T03:00:00Z');
  resetEvidenceMissMemo();
  const first = logEvidenceMiss({ source: 'structured', kind: 'state', reason: 'no-evidence', now, dir });
  assert.equal(first, evidenceMissFile({ now, dir }));
  assert.equal(logEvidenceMiss({ source: 'structured', kind: 'state', reason: 'no-evidence', now, dir }), '');
  const other = logEvidenceMiss({ source: 'card', kind: 'fact', reason: 'no-evidence', now, dir });
  assert.equal(other, first);
  const lines = fs.readFileSync(first, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).reason, 'no-evidence');
  resetEvidenceMissMemo();
  assert.equal(logEvidenceMiss({ source: 'structured', kind: 'state', reason: 'no-evidence', now, dir }), first);
  assert.equal(fs.readFileSync(first, 'utf8').trim().split('\n').length, 3);
});
