import test from 'node:test';
import assert from 'node:assert/strict';

import { HostClient, RPC, httpTransport } from '../src/host-client.mjs';

function fakeTransport(handler = {}) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push([method, params]);
      if (handler[method]) return handler[method](params);
      return { method };
    },
  };
}

test('六个 RPC 方法映射到固定 method 名', async () => {
  const t = fakeTransport();
  const c = new HostClient({ transport: t });
  await c.createWorkspace({ a: 1 });
  await c.createSession({ b: 2 });
  await c.prompt({ c: 3 });
  await c.projections({ d: 4 });
  await c.selectModel({ e: 5 });
  await c.modelCatalog({ f: 6 });
  assert.deepEqual(t.calls.map(([m]) => m), [
    RPC.createWorkspace, RPC.createSession, RPC.prompt,
    RPC.projections, RPC.selectModel, RPC.modelCatalog,
  ]);
  assert.deepEqual(RPC, {
    createWorkspace: 'workspace/create',
    createSession: 'session/create',
    prompt: 'session/prompt',
    projections: 'session/projections',
    selectModel: 'session/selectModel',
    modelCatalog: 'session/modelCatalog',
  });
});

test('没有合法 transport 时构造失败', () => {
  assert.throws(() => new HostClient({}), /transport\.call required/);
});

test('askOnce 复用传入的 sessionId，不重复建会话', async () => {
  const t = fakeTransport({ [RPC.prompt]: () => ({ ok: true }), [RPC.projections]: () => ({ msgs: [] }) });
  const c = new HostClient({ transport: t });
  const out = await c.askOnce({ text: 'hi', sessionId: 's1', provider: 'p', model: 'm' });
  assert.equal(out.sessionId, 's1');
  assert.deepEqual(out.projections, { msgs: [] });
  assert.deepEqual(t.calls.map(([m]) => m), [RPC.selectModel, RPC.prompt, RPC.projections]);
});

test('askOnce 没有 sessionId 时先建会话，并从返回体里取 sessionId', async () => {
  const t = fakeTransport({ [RPC.createSession]: () => ({ session: { id: 'new-1' } }) });
  const c = new HostClient({ transport: t });
  const out = await c.askOnce({ text: 'hi' });
  assert.equal(out.sessionId, 'new-1');
  assert.deepEqual(t.calls.map(([m]) => m), [RPC.createSession, RPC.prompt, RPC.projections]);
});

test('createSession 没有返回 id 时报错', async () => {
  const t = fakeTransport({ [RPC.createSession]: () => ({}) });
  const c = new HostClient({ transport: t });
  await assert.rejects(c.askOnce({ text: 'hi' }), /未返回 sessionId/);
});

test('httpTransport 发 POST /rpc 并带 Bearer token', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return { ok: true, async json() { return { ok: 1 }; } };
  };
  const tr = httpTransport({ baseUrl: 'http://host:1/', token: 'tok', fetchImpl });
  const out = await tr.call('session/prompt', { sessionId: 's' });
  assert.deepEqual(out, { ok: 1 });
  assert.equal(seen[0].url, 'http://host:1/rpc');
  assert.equal(seen[0].init.headers.authorization, 'Bearer tok');
  assert.equal(JSON.parse(seen[0].init.body).method, 'session/prompt');
});

test('httpTransport 非 2xx 抛出带 status 的错误', async () => {
  const tr = httpTransport({ baseUrl: 'http://host:1', fetchImpl: async () => ({ ok: false, status: 503 }) });
  await assert.rejects(tr.call('x', {}), (err) => err.status === 503 && /HTTP 503/.test(err.message));
});
