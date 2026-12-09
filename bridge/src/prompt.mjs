// Rewritten for this repository from surfcore bridge.js (v0.8.9).
// MIT License — Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors.
// Behavior re-implemented, not a copy of upstream code.

// Prompt 组装：把「系统提示 + 续接摘要 + 记忆 + 最近消息」拼成一条 prompt。
//
// 顺序是有讲究的：续接摘要在前（告诉模型上一段做到哪），记忆在中间（背景事实），
// 最近消息在最后（最接近当前动作）。预算按「先保最近消息，再保记忆，最后摘要截断」
// 分配：宁可少一点背景，也不能把用户刚说的话挤掉。

/**
 * @param {object} input
 * @param {string} [input.system]
 * @param {string} [input.handoff] 续接摘要（会话切换时生成）
 * @param {string} [input.memory] 记忆注入文本（buildInjection 的产物）
 * @param {Array<{role:'user'|'assistant',text:string,seq?:number}>} input.messages
 * @param {number} [input.budget=12000] 总字符预算
 */
export function buildPrompt({ system = '', handoff = '', memory = '', messages = [], budget = 12000 }) {
  const sections = [];
  let used = 0;
  const take = (label, text, { reserve = 0, tail = false } = {}) => {
    if (!text) return;
    const room = budget - used - reserve;
    if (room <= 40) return;
    let body = text;
    if (body.length > room) body = tail ? `…（前文省略）\n${body.slice(-room)}` : `${body.slice(0, room)}…（截断）`;
    sections.push({ label, body });
    used += body.length;
  };

  take('系统', system);
  take('续接摘要', handoff, { reserve: Math.min(4000, Math.floor(budget * 0.3)) });
  take('记忆', memory, { reserve: Math.min(6000, Math.floor(budget * 0.45)) });

  // 最近消息优先：从后往前取，保证最后一条一定在
  const picked = [];
  let msgChars = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    const line = `${m.role === 'assistant' ? '助手' : '用户'}：${m.text}`;
    if (msgChars + line.length > budget - used) break;
    picked.unshift(line);
    msgChars += line.length;
  }
  if (picked.length) {
    sections.push({ label: '最近消息', body: picked.join('\n') });
    used += msgChars;
  }

  const text = sections.map((s) => `【${s.label}】\n${s.body}`).join('\n\n');
  return { text, chars: text.length, sections: sections.map((s) => s.label) };
}
