// 内存版宿主：把 6 个 RPC 做成一个可测的假实现。
//
// 用途：不启动任何服务，也能把「建会话 → 发消息 → 读事件 → 切模型」整条链路跑通。
// 行为约定尽量贴近真实：createSession 返回 sessionId；prompt 追加一条并立刻生成回复；
// projections 返回最近事件。真实宿主字段名不同，适配时只改这里。

export function createMockHost({ reply = (text) => `收到：${text}` } = {}) {
  const state = {
    workspaces: new Map(),
    sessions: new Map(),
    models: [
      { provider: 'demo', id: 'demo-fast', inputModalities: ['text', 'image'] },
      { provider: 'demo', id: 'demo-text', inputModalities: ['text'] },
    ],
  };
  let seq = 0;

  const transport = {
    async call(method, params = {}) {
      switch (method) {
        case 'workspace/create': {
          const id = `ws-${++seq}`;
          state.workspaces.set(id, { id, name: params.name ?? 'untitled' });
          return { workspaceId: id };
        }
        case 'session/create': {
          if (params.workspaceId && !state.workspaces.has(params.workspaceId)) throw new Error('workspace not found');
          const id = `sess-${++seq}`;
          state.sessions.set(id, { id, workspaceId: params.workspaceId ?? null, model: null, turns: [] });
          return { sessionId: id };
        }
        case 'session/selectModel': {
          const s = state.sessions.get(params.sessionId);
          if (!s) throw new Error('session not found');
          s.model = { provider: params.provider, model: params.model };
          return { ok: true };
        }
        case 'session/prompt': {
          const s = state.sessions.get(params.sessionId);
          if (!s) throw new Error('session not found');
          const text = String(params.message ?? '');
          s.turns.push({ role: 'user', text });
          s.turns.push({ role: 'assistant', text: reply(text) });
          return { ok: true, turns: s.turns.length };
        }
        case 'session/projections': {
          const s = state.sessions.get(params.sessionId);
          if (!s) throw new Error('session not found');
          return { sessionId: s.id, model: s.model, messages: s.turns.slice(-20) };
        }
        case 'session.modelCatalog':
          return { groups: [{ id: 'demo', models: state.models }] };
        default:
          throw new Error(`unknown rpc: ${method}`);
      }
    },
  };

  return { transport, state };
}
