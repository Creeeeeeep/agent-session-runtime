// Original work in this repository (MIT).

// t1296 P0-1：写入闸 v1 —— evidence 必填 + 候选队列必经（先观察模式）。
// 目的：先把「没有 evidence 的候选」记下来看比例，再决定是否真的拦写。
// 约束：observer 模式下任何写入行为都与改造前一致；所有失败吞掉，绝不影响主写入。
//
// 三种模式（MEMORY_WRITE_GATE，或调用方显式传 mode）：
//   off      完全关闸，零文件写入
//   observer 默认：缺 evidence / schema 不过 → 只落一条队列行，写入照旧
//   enforce  缺 evidence → 拦（action=park），schema 不过 → 拒（action=reject）
import fs from 'node:fs';
import path from 'node:path';

export const WRITE_GATE_MODES = ['off', 'observer', 'enforce'];
export const DEFAULT_WRITE_GATE_DIR = './data/memory-inbox';
export const MAX_CANDIDATE_CHARS = 2000;
export const MAX_EVIDENCE_CHARS = 500;

const inProcess = new Map();

function dayOf(now) {
  const d = new Date(Number(now) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 当天候选队列文件；目录优先级：入参 dir > BRIDGE_MEMORY_WRITE_GATE_DIR > 默认。 */
export function writeGateFile({ now = Date.now(), dir = '' } = {}) {
  const base = String(dir || process.env.BRIDGE_MEMORY_WRITE_GATE_DIR || '').trim() || DEFAULT_WRITE_GATE_DIR;
  return path.join(base, `write-gate-${dayOf(now)}.jsonl`);
}

/** 解析模式：显式 mode > env MEMORY_WRITE_GATE > BRIDGE_MEMORY_WRITE_GATE > observer；非法值回落 observer。 */
export function writeGateMode({ mode = '', env = process.env } = {}) {
  const raw = String(mode || env.MEMORY_WRITE_GATE || env.BRIDGE_MEMORY_WRITE_GATE || '').trim().toLowerCase();
  return WRITE_GATE_MODES.includes(raw) ? raw : 'observer';
}

/** schema 校验：通过返回 {ok:true}，否则 {ok:false, code, detail}。 */
export function validateCandidate({ source = '', text = '', evidence = '' } = {}) {
  if (!String(source ?? '').trim()) return { ok: false, code: 'memory.source-required', detail: 'source empty' };
  if (typeof text !== 'string' || !text.trim()) return { ok: false, code: 'memory.candidate-empty', detail: 'text empty' };
  if (text.length > MAX_CANDIDATE_CHARS) return { ok: false, code: 'memory.candidate-too-long', detail: `${text.length}>${MAX_CANDIDATE_CHARS}` };
  if (evidence !== undefined && evidence !== null && typeof evidence !== 'string') {
    return { ok: false, code: 'memory.evidence-invalid', detail: typeof evidence };
  }
  if (String(evidence ?? '').trim().length > MAX_EVIDENCE_CHARS) {
    return { ok: false, code: 'memory.evidence-too-long', detail: `${String(evidence).trim().length}>${MAX_EVIDENCE_CHARS}` };
  }
  return { ok: true };
}

function bump(key) {
  inProcess.set(key, (inProcess.get(key) || 0) + 1);
}

function makeRow({ source, target, text, evidence, reason, decision, code, now, mode }) {
  return {
    id: `wg_${(Number(now) || Date.now()).toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    ts: new Date(Number(now) || Date.now()).toISOString(),
    source: String(source ?? '').slice(0, 40),
    target: String(target ?? '').slice(0, 120),
    candidateText: typeof text === 'string' ? text.slice(0, MAX_CANDIDATE_CHARS) : '',
    reason: String(reason ?? '').slice(0, 200),
    evidence: typeof evidence === 'string' ? evidence.slice(0, MAX_EVIDENCE_CHARS) : '',
    decision,
    code: String(code ?? ''),
    mode,
  };
}

function enqueue(row, { dir = '' } = {}) {
  try {
    const file = writeGateFile({ now: Date.parse(row.ts) || Date.now(), dir });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
    bump(`queued|${row.decision}`);
    return file;
  } catch {
    bump('queue-write-failed');
    return '';
  }
}

/**
 * 判定一条写入候选。返回 { ok, action, mode, decision?, code?, file? }：
 *   action=allow  → 调用方照常写（observer / 有 evidence / off）
 *   action=park   → 调用方跳过写入（enforce 且缺 evidence）
 *   action=reject → 调用方跳过写入（enforce 且 schema 不过）
 * 任何异常一律降级为 allow，保证不阻断主链路。
 */
export function judgeWrite(options = {}) {
  const mode = writeGateMode({ mode: options.mode });
  if (mode === 'off') return { ok: true, action: 'allow', mode };
  const now = Number(options.now) || Date.now();
  const source = String(options.source ?? '').trim();
  const target = String(options.target ?? '').trim();
  const text = typeof options.text === 'string' ? options.text : '';
  const evidence = options.evidence;
  const reason = String(options.reason ?? '').trim();
  try {
    const check = validateCandidate({ source, text, evidence });
    if (!check.ok) {
      const row = makeRow({ source, target, text, evidence, reason: reason || check.detail, decision: 'rejected', code: check.code, now, mode });
      const file = enqueue(row, { dir: options.dir });
      // observer 只记录不改变写入行为；enforce 才拒。
      return mode === 'enforce'
        ? { ok: false, action: 'reject', mode, decision: 'rejected', code: check.code, file }
        : { ok: true, action: 'allow', mode, decision: 'rejected', code: check.code, file };
    }
    if (String(evidence ?? '').trim()) return { ok: true, action: 'allow', mode };
    const decision = mode === 'enforce' ? 'park' : 'would-park';
    const row = makeRow({ source, target, text, evidence, reason: reason || 'evidence empty', decision, code: 'memory.evidence-required', now, mode });
    const file = enqueue(row, { dir: options.dir });
    return mode === 'enforce'
      ? { ok: false, action: 'park', mode, decision, code: 'memory.evidence-required', file }
      : { ok: true, action: 'allow', mode, decision, file };
  } catch {
    return { ok: true, action: 'allow', mode, code: 'memory.gate-degraded' };
  }
}

/** 进程内计数（测试/诊断用）；key 形如 `queued|would-park`、`queued|rejected`。 */
export function gateCounters() {
  return Object.fromEntries(inProcess);
}

/** 只给测试用：清进程内计数。 */
export function resetGateMemo() {
  inProcess.clear();
}

/** 读当天队列做对账：{file, total, byDecision, byCode}。读不到返回零值。 */
export function gateStats({ now = Date.now(), dir = '' } = {}) {
  const file = writeGateFile({ now, dir });
  const out = { file, total: 0, byDecision: {}, byCode: {} };
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      out.total += 1;
      out.byDecision[row.decision] = (out.byDecision[row.decision] || 0) + 1;
      out.byCode[row.code] = (out.byCode[row.code] || 0) + 1;
    } catch { out.byDecision.badLine = (out.byDecision.badLine || 0) + 1; }
  }
  return out;
}