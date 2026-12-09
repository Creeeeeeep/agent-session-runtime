import test from 'node:test';
import assert from 'node:assert/strict';

import { Failover, defaultRetryable } from '../src/failover.mjs';

const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

test('可重试错误按次数重试，成功后返回结果', async () => {
  const delays = [];
  const fo = new Failover({ maxAttempts: 3, baseDelayMs: 10, sleeper: async (ms) => { delays.push(ms); } });
  let attempts = 0;
  const onRetry = [];
  const result = await fo.run(async () => {
    attempts += 1;
    if (attempts < 3) throw httpError(503);
    return 'ok';
  }, { onRetry: (info) => onRetry.push(info.attempt) });
  assert.equal(result, 'ok');
  assert.equal(attempts, 3);
  assert.deepEqual(onRetry, [1, 2]);
  assert.equal(delays.length, 2);
  assert.ok(delays[0] <= delays[1], 'backoff should not shrink');
});

test('不可重试的 4xx 立即抛出，不重试', async () => {
  const fo = new Failover({ maxAttempts: 3, sleeper: async () => {} });
  let attempts = 0;
  await assert.rejects(
    fo.run(async () => { attempts += 1; throw httpError(400); }),
    /HTTP 400/,
  );
  assert.equal(attempts, 1);
});

test('连续失败达到 maxAttempts 后进入冷却，冷却期内快速失败', async () => {
  const fo = new Failover({ maxAttempts: 1, cooldownMs: 5000 });
  await assert.rejects(fo.run(async () => { throw httpError(500); }), /HTTP 500/);
  assert.equal(fo.cooling(), true);
  let called = false;
  await assert.rejects(fo.run(async () => { called = true; }), (err) => err.code === 'COOLDOWN');
  assert.equal(called, false);
});

test('成功后 failStreak 归零', async () => {
  const fo = new Failover({ maxAttempts: 3, sleeper: async () => {} });
  let n = 0;
  await fo.run(async () => { n += 1; if (n === 1) throw httpError(500); return 'ok'; });
  assert.equal(fo.failStreak, 0);
});

test('defaultRetryable：429/5xx/网络错误可重试，其余 4xx 不可', () => {
  assert.equal(defaultRetryable(httpError(429)), true);
  assert.equal(defaultRetryable(httpError(500)), true);
  assert.equal(defaultRetryable(httpError(404)), false);
  assert.equal(defaultRetryable(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true);
  assert.equal(defaultRetryable(Object.assign(new Error('dns'), { code: 'ENOTFOUND' })), true);
  assert.equal(defaultRetryable(new Error('plain')), false);
});
