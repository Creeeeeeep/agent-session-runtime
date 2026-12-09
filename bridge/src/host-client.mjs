// Rewritten for this repository from surfcore bridge.js (v0.8.9).
// MIT License — Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors.
// Behavior re-implemented, not a copy of upstream code.

// 宿主客户端：只包 6 个 RPC，不碰认证细节。
//
// 桥接要对宿主做的只有这些事：建临时空间、建会话、发 prompt、读事件、切模型、列模型。
// 原版 dsh-client.js 里有一大段「铸 cookie / 读 token 文件」的逻辑——那属于本机
// 部署细节，公开仓库里不保留。这里把认证收敛成构造参数（token），由调用方从
// 环境变量或自己的配置里读。
//
// 传输层可注入：真实用 httpTransport（POST /rpc），演示/测试用 mock 的内存 transport。

export const RPC = Object.freeze({
  createWorkspace: 'workspace/create',
  createSession: 'session/create',
  prompt: 'session/prompt',
  projections: 'session/projections',
  selectModel: 'session/selectModel',
  modelCatalog: 'session/modelCatalog',
});

export class HostClient {
  /** @param {{call:(method:string, params:object)=>Promise<any>}} transport */
  constructor({ transport }) {
    if (!transport || typeof transport.call !== 'function') throw new Error('transport.call required');
    this.transport = transport;
  }

  createWorkspace(params = {}) { return this.transport.call(RPC.createWorkspace, params); }
  createSession(params = {}) { return this.transport.call(RPC.createSession, params); }
  prompt(params = {}) { return this.transport.call(RPC.prompt, params); }
  projections(params = {}) { return this.transport.call(RPC.projections, params); }
  selectModel(params = {}) { return this.transport.call(RPC.selectModel, params); }
  modelCatalog(params = {}) { return this.transport.call(RPC.modelCatalog, params); }

  /** 一轮完整对话的最小流程：建会话 → 发消息 → 等事件 → 取回复。 */
  async askOnce({ text, workspaceId = null, sessionId = null, provider = null, model = null }) {
    let sid = sessionId;
    if (!sid) {
      const created = await this.createSession({ workspaceId });
      sid = created?.sessionId ?? created?.session?.id ?? created?.id;
      if (!sid) throw new Error('createSession 未返回 sessionId');
    }
    if (provider && model) await this.selectModel({ sessionId: sid, provider, model });
    await this.prompt({ sessionId: sid, message: text });
    const proj = await this.projections({ sessionId: sid });
    return { sessionId: sid, projections: proj };
  }
}

/**
 * 真实传输：POST {baseUrl}/rpc，body {method,params}，带 Bearer token。
 * 宿主 RPC 的地址与返回结构由部署方决定，这里只约定最小形状。
 */
export function httpTransport({ baseUrl, token, fetchImpl = globalThis.fetch, timeoutMs = 120000 }) {
  if (!baseUrl) throw new Error('baseUrl required');
  return {
    async call(method, params) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      timer.unref?.();
      try {
        const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ method, params }),
          signal: ctrl.signal,
        });
        if (!res.ok) {
          const err = new Error(`rpc ${method} failed: HTTP ${res.status}`);
          err.status = res.status;
          throw err;
        }
        return await res.json();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
