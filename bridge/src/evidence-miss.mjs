// Original work in this repository (MIT).

// t1209 P0：evidence 缺失旁路日志。
// 目的：先看清「生产者根本没有 evidence」而不是直接拦写（拦会 100% 停写）。
// 约束：任何失败都吞掉，绝不影响主写入；进程内按 (source|kind|reason) 去重，防 605 条刷屏。
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_DIR = './data/curator';
const seen = new Set();

function dayOf(now) {
  const d = new Date(Number(now) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 当天缺失日志路径；目录可用 BRIDGE_EVIDENCE_LOG_DIR（或复用 BRIDGE_INJECTION_LOG_DIR）覆盖，给沙盒用。 */
export function evidenceMissFile({ now = Date.now(), dir = '' } = {}) {
  const base = String(dir || process.env.BRIDGE_EVIDENCE_LOG_DIR || process.env.BRIDGE_INJECTION_LOG_DIR || '').trim() || DEFAULT_DIR;
  return path.join(base, `evidence-miss-${dayOf(now)}.jsonl`);
}

/**
 * 记一条缺失：{ts, source, kind, reason}。
 * source 区分写路径（memory-global / structured / memory-card），kind 是层或记录类型，reason 是缺失原因。
 * 返回写入的文件路径；去重命中或任何失败返回 ''。
 */
export function logEvidenceMiss({ source = '', kind = '', reason = '', now = Date.now(), dir = '' } = {}) {
  const src = String(source ?? '').slice(0, 40);
  const kd = String(kind ?? '').slice(0, 40);
  const rs = String(reason ?? '').slice(0, 80);
  const key = `${src}|${kd}|${rs}`;
  if (seen.has(key)) return '';
  seen.add(key);
  try {
    const file = evidenceMissFile({ now, dir });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = { ts: new Date(Number(now) || Date.now()).toISOString(), source: src, kind: kd, reason: rs };
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
    return file;
  } catch {
    return '';
  }
}

/** 只给测试用：清掉进程内去重表。 */
export function resetEvidenceMissMemo() {
  seen.clear();
}