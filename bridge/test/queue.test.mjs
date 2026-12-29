import test from 'node:test';
import assert from 'node:assert/strict';

import { KeyedQueue } from '../src/queue.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('同一 key 串行，顺序与提交一致', async () => {
  const q = new KeyedQueue();
  const order = [];
  await Promise.all([
    q.run('a', async () => { await sleep(30); order.push('a1'); }),
    q.run('a', async () => { order.push('a2'); }),
    q.run('a', async () => { order.push('a3'); }),
  ]);
  assert.deepEqual(order, ['a1', 'a2', 'a3']);
  assert.equal(q.stats().total, 3);
});

test('不同 key 并行（总耗时明显小于串行）', async () => {
  const q = new KeyedQueue();
  const started = Date.now();
  await Promise.all([
    q.run('a', () => sleep(80)),
    q.run('b', () => sleep(80)),
    q.run('c', () => sleep(80)),
  ]);
  assert.ok(Date.now() - started < 200, 'three keys should run concurrently');
});

test('前一个任务失败不阻塞同 key 后续任务', async () => {
  const errors = [];
  const q = new KeyedQueue({ onError: (err, key) => errors.push([err.message, key]) });
  const first = q.run('k', async () => { throw new Error('boom'); });
  await assert.rejects(first, /boom/);
  assert.equal(await q.run('k', async () => 'next'), 'next');
  assert.deepEqual(errors, [['boom', 'k']]);
  assert.equal(q.stats().failed, 1);
});

test('超时的任务让调用方失败，后续同 key 任务照常执行', async () => {
  const q = new KeyedQueue({ timeoutMs: 40 });
  await assert.rejects(q.run('t', () => sleep(200)), /queue timeout after 40ms/);
  assert.equal(await q.run('t', async () => 'ok'), 'ok');
});

test('onError 自己抛错不会打断队列', async () => {
  const q = new KeyedQueue({ onError: () => { throw new Error('listener broke'); } });
  await assert.rejects(q.run('x', async () => { throw new Error('task failed'); }), /task failed/);
  assert.equal(await q.run('x', async () => 'still works'), 'still works');
});

test('任务超时后协作取消，旧结果不能覆盖后来已提交的结果', async () => {
  const q = new KeyedQueue({ timeoutMs: 30 });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const writes = [];
  let lateResult;
  const first = q.runWithSignal('a', (signal) => {
    lateResult = gate.then(() => {
      signal.throwIfAborted();
      writes.push('old');
    });
    return lateResult;
  });
  const second = q.runWithSignal('a', (signal) => {
    signal.throwIfAborted();
    writes.push('new');
  });
  await assert.rejects(first, /queue timeout/);
  await second;
  release();
  await assert.rejects(lateResult, /queue timeout/);
  assert.deepEqual(writes, ['new']);
  assert.equal(q.stats().failed, 1);
  assert.equal(q.tails.size, 0);
});

test('队尾只在最后一个任务结束后释放，失败和一次性会话都能清理', async () => {
  const q = new KeyedQueue({ timeoutMs: 0 });
  const first = q.run('busy', () => 1);
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const second = q.run('busy', () => pending);
  await first;
  assert.equal(q.tails.has('busy'), true);
  await Promise.all(Array.from({ length: 500 }, (_, i) => q.run(String(i), () => i)));
  await assert.rejects(q.run('failed', () => { throw new Error('failed'); }));
  assert.deepEqual([...q.tails.keys()], ['busy']);
  release();
  await second;
  assert.equal(q.tails.size, 0);
  assert.equal(q.stats().pending, 0);
});
