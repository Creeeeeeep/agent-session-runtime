import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_PRICE_TABLE, PRICE_TABLE_VERSION, beijingParts, isPeakAt, ratesAt,
  normalizeUsage, totalTokensOf, costOfBuckets, priceUsage, resolvePriceTable, ZERO_BUCKETS,
} from '../src/model-prices.js';

const bj = (iso) => Date.parse(iso);

test('beijingParts 按 UTC+8 换算日历分量', () => {
  const p = beijingParts(bj('2026-12-09T02:00:00Z'));
  assert.deepEqual(p, { weekday: 3, hour: 10, date: '2026-12-09', clock: '10:00' });
  assert.equal(beijingParts(bj('2026-12-12T01:00:00Z')).weekday, 6);
  assert.equal(beijingParts(bj('2026-12-13T01:00:00Z')).weekday, 7);
});

test('isPeakAt：工作日两个窗口为峰，午休/周末/法定假日为谷', () => {
  assert.equal(isPeakAt(bj('2026-12-09T02:00:00Z')), true); // 周三 10:00
  assert.equal(isPeakAt(bj('2026-12-09T04:30:00Z')), false); // 周三 12:30
  assert.equal(isPeakAt(bj('2026-12-09T06:00:00Z')), true); // 周三 14:00
  assert.equal(isPeakAt(bj('2026-12-09T10:00:00Z')), false); // 周三 18:00 半开区间外
  assert.equal(isPeakAt(bj('2026-12-12T02:00:00Z')), false); // 周六
  assert.equal(isPeakAt(bj('2026-10-01T02:00:00Z')), false); // 国庆
  assert.equal(isPeakAt(bj('2026-12-07T00:59:00Z')), false); // 周一 08:59
  assert.equal(isPeakAt(NaN), false);
});

test('ratesAt：高峰单价翻倍，未知模型用 flash 兜底并标 estimated', () => {
  const off = ratesAt('deepseek-flash', bj('2026-12-09T14:00:00Z'));
  assert.equal(off.tier, 'off');
  assert.equal(off.cacheMiss, 1);
  assert.equal(off.cacheHit, 0.02);
  assert.equal(off.output, 4);
  assert.equal(off.estimated, false);

  const peak = ratesAt('deepseek-flash', bj('2026-12-09T02:00:00Z'));
  assert.equal(peak.tier, 'peak');
  assert.equal(peak.tierLabel, '高峰时段');
  assert.equal(peak.cacheMiss, 2);
  assert.equal(peak.output, 8);

  const unknown = ratesAt('no-such-model', bj('2026-12-09T14:00:00Z'));
  assert.equal(unknown.estimated, true);
  assert.equal(unknown.model, 'no-such-model');
  assert.equal(unknown.label, DEFAULT_PRICE_TABLE.models['deepseek-flash'].label);
  assert.equal(unknown.cacheMiss, 1);
});

test('normalizeUsage 同时认 DSH 与账本两套键名，非法值为 0', () => {
  assert.deepEqual(normalizeUsage({ inputTokens: 100, cacheReadTokens: 50, outputTokens: 20 }), {
    cacheMiss: 100, cacheHit: 50, cacheWrite: 0, output: 20, reasoning: 0,
  });
  assert.deepEqual(normalizeUsage({ cacheMiss: 7, cacheHit: 3, cacheWrite: 2, output: 1, reasoning: 9 }), {
    cacheMiss: 7, cacheHit: 3, cacheWrite: 2, output: 1, reasoning: 9,
  });
  assert.deepEqual(normalizeUsage({ inputTokens: -5, outputTokens: 'x' }), { cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0 });
  assert.deepEqual(normalizeUsage(null), { cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0 });
});

test('totalTokensOf 只加四个计费桶（不含 reasoning）', () => {
  assert.equal(totalTokensOf({ cacheMiss: 1, cacheHit: 2, cacheWrite: 3, output: 4, reasoning: 100 }), 10);
  assert.equal(totalTokensOf(ZERO_BUCKETS), 0);
  assert.equal(totalTokensOf(undefined), 0);
});

test('costOfBuckets 按百万 token 单价折算并汇总', () => {
  const rates = ratesAt('deepseek-flash', bj('2026-12-09T14:00:00Z'));
  const cost = costOfBuckets({ cacheMiss: 1e6, cacheHit: 1e6, cacheWrite: 1e6, output: 1e6 }, rates);
  assert.equal(cost.cacheMiss, 1);
  assert.equal(cost.cacheHit, 0.02);
  assert.equal(cost.output, 4);
  assert.equal(cost.total, 1 + 0.02 + 1 + 4);
  const free = costOfBuckets(ZERO_BUCKETS, rates);
  assert.equal(free.total, 0);
});

test('priceUsage 一步算钱，未知模型走兜底价', () => {
  const at = bj('2026-12-09T02:00:00Z'); // 峰时
  const r = priceUsage({ cacheMiss: 1e6, cacheHit: 0, cacheWrite: 0, output: 0 }, { model: 'deepseek-flash', at });
  assert.equal(r.rates.tier, 'peak');
  assert.equal(r.cost.cacheMiss, 2);
  assert.equal(r.cost.total, 2);
  const est = priceUsage({ cacheMiss: 1e6 }, { model: 'whatever', at: bj('2026-12-09T14:00:00Z') });
  assert.equal(est.rates.estimated, true);
  assert.equal(est.cost.total, 1);
});

test('resolvePriceTable 合并覆盖项：cacheWrite 跟随 cacheMiss，非法值回落默认', () => {
  const empty = resolvePriceTable(null);
  assert.equal(empty.models['deepseek-flash'].off.cacheMiss, 1);
  assert.equal(empty.version, PRICE_TABLE_VERSION);

  const merged = resolvePriceTable({
    peakMultiplier: 0,
    unit: -1,
    models: { 'demo-model': { off: { cacheMiss: 7, output: 9 } } },
  });
  assert.equal(merged.peakMultiplier, 2);
  assert.equal(merged.unit, 1e6);
  assert.equal(merged.models['demo-model'].off.cacheMiss, 7);
  assert.equal(merged.models['demo-model'].off.cacheWrite, 7);
  assert.equal(merged.models['deepseek-flash'].off.cacheMiss, 1);
  assert.equal(merged.fallbackModel, 'deepseek-flash');

  const badFallback = resolvePriceTable({ fallbackModel: 'ghost' });
  assert.equal(badFallback.fallbackModel, 'deepseek-flash');

  const custom = resolvePriceTable({ models: { 'deepseek-flash': { off: { cacheMiss: 5, cacheWrite: 6 } } } });
  assert.equal(custom.models['deepseek-flash'].off.cacheWrite, 6);
});
