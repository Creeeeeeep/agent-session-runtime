import test from 'node:test';
import assert from 'node:assert/strict';

import { buildPrompt } from '../src/prompt.mjs';

test('段落顺序：系统 → 续接摘要 → 记忆 → 最近消息', () => {
  const out = buildPrompt({
    system: '你是助手',
    handoff: '上一段做到哪',
    memory: '· 一条事实',
    messages: [{ role: 'user', text: '你好' }],
  });
  assert.deepEqual(out.sections, ['系统', '续接摘要', '记忆', '最近消息']);
  assert.equal(out.text.indexOf('你是助手') < out.text.indexOf('上一段做到哪'), true);
  assert.equal(out.chars, out.text.length);
  assert.equal(out.text.includes('用户：你好'), true);
});

test('最近消息优先：预算只够一条时保留最后一条', () => {
  const out = buildPrompt({
    system: 'x'.repeat(20),
    messages: [
      { role: 'user', text: 'a'.repeat(10) },
      { role: 'assistant', text: 'b'.repeat(10) },
    ],
    budget: 45,
  });
  assert.deepEqual(out.sections, ['系统', '最近消息']);
  assert.equal(out.text.includes(`助手：${'b'.repeat(10)}`), true);
  assert.equal(out.text.includes('用户：'), false);
});

test('预算不足时续接摘要被截断并加标记，记忆段落被跳过', () => {
  const out = buildPrompt({
    system: 'S'.repeat(10),
    handoff: 'H'.repeat(200),
    memory: 'M'.repeat(200),
    messages: [],
    budget: 100,
  });
  assert.deepEqual(out.sections, ['系统', '续接摘要']);
  assert.equal(out.text.includes('…（截断）'), true);
  assert.equal(out.text.includes('【记忆】'), false);
});

test('空输入返回空文本', () => {
  const out = buildPrompt({});
  assert.deepEqual(out, { text: '', chars: 0, sections: [] });
});

test('无 system 时从续接摘要开始', () => {
  const out = buildPrompt({ handoff: '摘要', messages: [] });
  assert.deepEqual(out.sections, ['续接摘要']);
  assert.equal(out.text, '【续接摘要】\n摘要');
});
