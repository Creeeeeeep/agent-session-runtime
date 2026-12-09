import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  validateCandidate, writeGateMode, judgeWrite, gateStats, writeGateFile,
  MAX_CANDIDATE_CHARS, MAX_EVIDENCE_CHARS,
} from '../src/memory-write-gate.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asr-gate-'));

test('validateCandidate 的四种 schema 错误码', () => {
  assert.deepEqual(validateCandidate({}), { ok: false, code: 'memory.source-required', detail: 'source empty' });
  assert.equal(validateCandidate({ source: 's', text: '  ' }).code, 'memory.candidate-empty');
  assert.equal(validateCandidate({ source: 's', text: 'x'.repeat(MAX_CANDIDATE_CHARS + 1) }).code, 'memory.candidate-too-long');
  assert.equal(validateCandidate({ source: 's', text: 'ok', evidence: 42 }).code, 'memory.evidence-invalid');
  assert.equal(validateCandidate({ source: 's', text: 'ok', evidence: 'e'.repeat(MAX_EVIDENCE_CHARS + 1) }).code, 'memory.evidence-too-long');
  assert.deepEqual(validateCandidate({ source: 's', text: 'ok', evidence: 'src: 1' }), { ok: true });
});

test('writeGateMode：显式 > env > 默认 observer，非法值回落', () => {
  assert.equal(writeGateMode({ mode: 'enforce' }), 'enforce');
  assert.equal(writeGateMode({ mode: 'bogus' }), 'observer');
  assert.equal(writeGateMode({ env: { MEMORY_WRITE_GATE: 'off' } }), 'off');
  assert.equal(writeGateMode({ env: { BRIDGE_MEMORY_WRITE_GATE: 'enforce' } }), 'enforce');
  assert.equal(writeGateMode({ env: {} }), 'observer');
});

test('off 模式直接放行且不写队列文件', () => {
  const dir = tmpDir();
  const res = judgeWrite({ mode: 'off', source: 's', text: 't', dir });
  assert.deepEqual(res, { ok: true, action: 'allow', mode: 'off' });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('observer：缺 evidence 仍放行，但落一条 would-park 队列行', () => {
  const dir = tmpDir();
  const res = judgeWrite({ mode: 'observer', source: 'card', target: 'owner', text: '候选', dir });
  assert.equal(res.ok, true);
  assert.equal(res.action, 'allow');
  assert.equal(res.decision, 'would-park');
  assert.equal(res.file, writeGateFile({ dir }));
  const stats = gateStats({ dir });
  assert.equal(stats.total, 1);
  assert.deepEqual(stats.byDecision, { 'would-park': 1 });
});

test('enforce：缺 evidence 拦截（park），schema 不过拒绝（reject）', () => {
  const dir = tmpDir();
  const park = judgeWrite({ mode: 'enforce', source: 'card', text: '候选', dir });
  assert.equal(park.ok, false);
  assert.equal(park.action, 'park');
  const reject = judgeWrite({ mode: 'enforce', source: 'card', text: '候选', evidence: 1, dir });
  assert.equal(reject.action, 'reject');
  assert.equal(reject.code, 'memory.evidence-invalid');
  const stats = gateStats({ dir });
  assert.equal(stats.total, 2);
  assert.deepEqual(stats.byDecision, { park: 1, rejected: 1 });
});

test('证据齐全时放行，不写队列', () => {
  const dir = tmpDir();
  const res = judgeWrite({ mode: 'enforce', source: 'card', text: '候选', evidence: 'chat: 10001', dir });
  assert.deepEqual(res, { ok: true, action: 'allow', mode: 'enforce' });
  assert.equal(gateStats({ dir }).total, 0);
});

test('gateStats 对坏行计入 badLine，不抛错', () => {
  const dir = tmpDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = writeGateFile({ dir });
  fs.writeFileSync(file, '{"decision":"park","code":"x"}\nnot-json\n');
  const stats = gateStats({ dir });
  assert.equal(stats.total, 1);
  assert.equal(stats.byDecision.badLine, 1);
});
