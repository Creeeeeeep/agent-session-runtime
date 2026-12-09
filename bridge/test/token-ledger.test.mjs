import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUCKET_LADDER_MS, pickBucketMs, usageFromStream, usageOfEvent, createTokenLedger,
} from '../src/token-ledger.js';

test('BUCKET_LADDER_MS 单调递增且以 5 分钟起步', () => {
  assert.equal(BUCKET_LADDER_MS[0], 5 * 60 * 1000);
  for (let i = 1; i < BUCKET_LADDER_MS.length; i += 1) {
    assert.equal(BUCKET_LADDER_MS[i] > BUCKET_LADDER_MS[i - 1], true);
  }
  assert.equal(BUCKET_LADDER_MS.at(-1), 7 * 24 * 60 * 60 * 1000);
});

test('pickBucketMs 选不超过 maxBuckets 的最细桶', () => {
  assert.equal(pickBucketMs(60 * 1000, 12), 5 * 60 * 1000);
  assert.equal(pickBucketMs(7 * 24 * 60 * 60 * 1000, 10), 24 * 60 * 60 * 1000);
  assert.equal(pickBucketMs(7 * 24 * 60 * 60 * 1000, 1), 7 * 24 * 60 * 60 * 1000);
  assert.equal(pickBucketMs(2 * 60 * 60 * 1000, 2), 60 * 60 * 1000);
});

test('usageFromStream 取最后一个带 usage 的 chunk', () => {
  const stream = [
    { type: 'text', text: 'a' },
    { usage: { inputTokens: 10 } },
    { type: 'text', text: 'b' },
    { usage: { inputTokens: 20, outputTokens: 5 } },
  ];
  assert.deepEqual(usageFromStream(stream), { inputTokens: 20, outputTokens: 5 });
  assert.equal(usageFromStream([]), undefined);
  assert.equal(usageFromStream(null), undefined);
  assert.equal(usageFromStream([{ type: 'text' }]), undefined);
});

test('usageOfEvent：assistant/message 优先 data.usage，否则回落 stream 尾部', () => {
  assert.deepEqual(usageOfEvent({ type: 'assistant/message', data: { usage: { inputTokens: 1 } } }), { inputTokens: 1 });
  assert.deepEqual(
    usageOfEvent({ type: 'assistant/message', data: { stream: [{ usage: { outputTokens: 2 } }] } }),
    { outputTokens: 2 },
  );
  assert.deepEqual(
    usageOfEvent({ type: 'assistant/attempt', data: { stream: [{ usage: { outputTokens: 3 } }] } }),
    { outputTokens: 3 },
  );
  assert.equal(usageOfEvent({ type: 'user/message', data: { usage: { inputTokens: 1 } } }), undefined);
  assert.equal(usageOfEvent(null), undefined);
});

test('createTokenLedger 缺少 file 时立即报错', () => {
  assert.throws(() => createTokenLedger({}), /file is required/);
});
