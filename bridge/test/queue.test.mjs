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
