import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_ROLLOVER, normalizeRolloverConfig, shouldRollSession,
  handoffFileName, handoffFileStamp, buildHandoffBlock, handoffIsUseful, writeHandoffWithRetry,
} from '../src/session-rollover.js';

test('normalizeRolloverConfig 缺省回落 DEFAULT_ROLLOVER', () => {
  const cfg = normalizeRolloverConfig({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.tokens, DEFAULT_ROLLOVER.tokens);
  assert.equal(cfg.keepRecent, 24);
  assert.equal(cfg.minTurnsBeforeRoll, 2);
  assert.equal(normalizeRolloverConfig(null).summary, true);
});

test('normalizeRolloverConfig 对每个字段做区间收敛', () => {
  const cfg = normalizeRolloverConfig({
    rolloverEnabled: true,
    rolloverContextTokens: 9_000_000,
    rolloverTurns: -3,
    rolloverMaxAgeHours: 999999,
    rolloverMaxTurns: 200000,
    rolloverKeepRecent: 1,
    rolloverRecentChars: 10,
    rolloverSummaryMaxChars: 9999,
    rolloverMinTurns: 5000,
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.tokens, 2_000_000);
  assert.equal(cfg.turns, 0);
  assert.equal(cfg.maxAgeHours, 24 * 365);
  assert.equal(cfg.maxTurns, 100_000);
  assert.equal(cfg.keepRecent, 4);
  assert.equal(cfg.recentChars, 200);
  assert.equal(cfg.summaryMaxChars, 4000);
  assert.equal(cfg.minTurnsBeforeRoll, 1000);
  assert.equal(normalizeRolloverConfig({ rolloverEnabled: false }).enabled, false);
});

test('shouldRollSession：任一维度命中即滚，<minTurns 不滚', () => {
  const base = { enabled: true, tokens: 100, turns: 5, maxTurns: 0, maxAgeHours: 18, minTurnsBeforeRoll: 2 };
  assert.equal(shouldRollSession({ usedTokens: 0, turns: 2, config: base }), false);
  assert.equal(shouldRollSession({ contextTokens: 100, turns: 2, config: base }), true);
  assert.equal(shouldRollSession({ contextTokens: 1, turns: 5, config: base }), true);
  assert.equal(shouldRollSession({ contextTokens: 1, turns: 2, ageHours: 18, config: base }), true);
  assert.equal(shouldRollSession({ contextTokens: 999, turns: 1, config: base }), false);
  assert.equal(shouldRollSession({ contextTokens: 999, turns: 9, config: { ...base, enabled: false } }), false);
  assert.equal(shouldRollSession({ contextTokens: 999, turns: 3, config: { enabled: true, tokens: 0, turns: 0, minTurnsBeforeRoll: 0 } }), false);
  assert.equal(shouldRollSession({ contextTokens: 999, turns: 3, config: { ...base, maxTurns: 3 } }), true);
});

test('handoffFileName / handoffFileStamp 用本地时间且可复现', () => {
  const at = new Date(2026, 11, 9, 8, 5, 7).getTime();
  assert.equal(handoffFileStamp(at), '20261209-080507');
  assert.equal(handoffFileName(at), 'handoff-20261209-080507.md');
});

test('buildHandoffBlock：固定三栏 + 收尾 + 最近几句，不含身份段', () => {
  const block = buildHandoffBlock({
    recent: [{ who: 'owner', text: '今晚吃什么' }, { who: 'self', text: '我想想', isSelf: true }],
    closure: '在定晚饭',
    now: new Date(2026, 11, 9, 8, 5, 7).getTime(),
  });
  assert.equal(block.includes('【会话交接】'), true);
  assert.equal(block.includes('【在等谁】无'), true);
  assert.equal(block.includes('【没交的活】无'), true);
  assert.equal(block.includes('【答应过没做的】无'), true);
  assert.equal(block.includes('刚才收在：在定晚饭'), true);
  assert.equal(block.includes('最近几句：'), true);
  assert.equal(block.includes('· owner：今晚吃什么'), true);
  assert.equal(block.includes('· self：我想想'), false);
  assert.equal(block.includes('【身份】'), false);
  assert.equal(block.includes('不要提「换过会话」'), true);
});

test('buildHandoffBlock：身份段、交接回执、常驻通道按输入渲染', () => {
  const block = buildHandoffBlock({
    identity: { handoffNo: 2, sessionId: 'session-abc', team: '主工程队', captain: 'captain', role: 'member' },
    handoffSeq: 3,
    handoffFile: 'handoff-20261209-080507.md',
    handoffExtraLines: ['跑团群 private:group:1'],
    pendingTasks: ['补测试'],
    promises: ['明天交报告'],
    rationale: ['先保住能跑的路径'],
    corrections: '一开始方向错了',
  });
  assert.equal(block.includes('【身份】handoff #2 · session session-abc · 队伍 主工程队'), true);
  assert.equal(block.includes('【常驻通道】'), true);
  assert.equal(block.includes('【没交的活】补测试'), true);
  assert.equal(block.includes('【答应过没做的】明天交报告'), true);
  assert.equal(block.includes('【走偏与修正】一开始方向错了'), true);
  assert.equal(block.includes('【为什么这么定】先保住能跑的路径'), true);
  assert.equal(block.includes('交接已接收：在读第 3 份 handoff 文件'), true);
});

test('handoffIsUseful：只有三栏「无」时不算有内容', () => {
  assert.equal(handoffIsUseful(''), false);
  assert.equal(handoffIsUseful(buildHandoffBlock({})), false);
  assert.equal(handoffIsUseful(buildHandoffBlock({ closure: '收在这' })), true);
  assert.equal(handoffIsUseful(buildHandoffBlock({ pendingTasks: '补测试' })), true);
  assert.equal(handoffIsUseful('【在等谁】\n【没交的活】无'), false);
});

test('writeHandoffWithRetry 写入并只保留最近 keep 份；失败重试一次', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-handoff-'));
  for (let i = 0; i < 35; i += 1) {
    const stamp = `2026120${i % 9}-0000${String(i % 60).padStart(2, '0')}`;
    fs.writeFileSync(path.join(dir, `handoff-${stamp}.md`), 'old');
  }
  const r = writeHandoffWithRetry({ dir, file: 'handoff-20261209-080507.md', body: 'body', keep: 30, io: fs });
  assert.equal(r.ok, true);
  const kept = fs.readdirSync(dir).filter((f) => /^handoff-\d{8}-\d{6}\.md$/.test(f));
  assert.equal(kept.length <= 30, true);
  assert.equal(fs.readFileSync(path.join(dir, 'handoff-20261209-080507.md'), 'utf8'), 'body');

  let calls = 0;
  const flaky = {
    ...fs,
    writeFileSync: (...args) => {
      calls += 1;
      if (calls === 1) throw new Error('disk busy');
      return fs.writeFileSync(...args);
    },
  };
  const warns = [];
  const rr = writeHandoffWithRetry({ dir, file: 'handoff-20261209-090000.md', body: 'x', io: flaky, onWarn: (m) => warns.push(m) });
  assert.equal(rr.ok, true);
  assert.equal(rr.retried, true);
  assert.match(warns[0], /disk busy/);
});
