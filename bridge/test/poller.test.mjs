import test from 'node:test';
import assert from 'node:assert/strict';

import { MessagePoller } from '../src/poller.mjs';

const msg = (seq, text = `m${seq}`) => ({ seq, text });

test('首次 tick 交付全部未读，并推进水位与已投递集合', async () => {
  const delivered = [];
  const state = {};
  const p = new MessagePoller({
    gateway: { getUnread: async () => [msg(1), msg(2)] },
    onBatch: (batch) => delivered.push(...batch.map((m) => m.seq)),
    state,
  });
  assert.equal(await p.tick(), 2);
  assert.deepEqual(delivered, [1, 2]);
  assert.deepEqual(state.deliveredSeqs, [1, 2]);
  assert.equal(state.lastUnreadSeq, 3);
});

test('同一批未读重复拉到不会重复交付', async () => {
  const delivered = [];
  const state = {};
  const unread = [msg(1), msg(2)];
  const p = new MessagePoller({ gateway: { getUnread: async () => unread }, onBatch: (b) => delivered.push(...b), state });
  await p.tick();
  assert.equal(await p.tick(), 0);
  assert.equal(delivered.length, 2);
});

test('水位之上的新消息继续交付，旧消息被跳过', async () => {
  const state = { promptedUnreadSeq: 5 };
  const seen = [];
  const p = new MessagePoller({
    gateway: { getUnread: async () => [msg(4), msg(5), msg(6)] },
    onBatch: (b) => seen.push(...b.map((m) => m.seq)),
    state,
  });
  assert.equal(await p.tick(), 1);
  assert.deepEqual(seen, [6]);
});

test('交付失败时退避加倍并回调 onError，不推进水位', async () => {
  const errors = [];
  const state = {};
  const p = new MessagePoller({
    gateway: { getUnread: async () => [msg(1)] },
    onBatch: async () => { throw new Error('send failed'); },
    state,
    intervalMs: 100,
    maxBackoffMs: 300,
    onError: (err) => errors.push(err.message),
  });
  assert.equal(await p.tick(), 0);
  assert.equal(p.backoff, 200);
  await p.tick();
  assert.equal(p.backoff, 300, 'backoff is capped by maxBackoffMs');
  assert.deepEqual(errors, ['send failed', 'send failed']);
  assert.equal(state.deliveredSeqs, undefined);
});

test('成功交付后退避恢复到基础间隔', async () => {
  const p = new MessagePoller({ gateway: { getUnread: async () => [msg(1)] }, onBatch: () => {}, intervalMs: 100 });
  p.backoff = 800;
  await p.tick();
  assert.equal(p.backoff, 100);
  assert.equal(p.delivered, 1);
  assert.equal(p.ticks, 1);
});

test('stop 后不再调度定时器', async () => {
  const p = new MessagePoller({ gateway: { getUnread: async () => [] }, onBatch: () => {}, intervalMs: 10 });
  p.start();
  p.stop();
  assert.equal(p.running, false);
  assert.equal(p.timer, null);
});
