// Original work in this repository (MIT).

// t466：统一 JSONL 追加写（进程内互斥 + 跨进程 lockfile）。
//
// 背景：structured.jsonl 是记忆注入主路径，夜间任务与手动回填会并发追加；
// 裸 appendFileSync 在多进程下可能写出交错/半行。这里两层都上：
//   1) 进程内互斥：每个文件一个 SharedArrayBuffer 槽位 + Atomics，同进程多协程/多线程串行；
//   2) 跨进程 lockfile：`<file>.lock`（O_CREAT|O_EXCL），带等待上限与陈旧锁过期。
// 默认参数与 atomic-jsonl.mjs 对齐：等待上限 15s，陈旧锁 30s。
//
// 不引入新依赖；导出两个入口：
//   appendJsonlLocked(file, lines)        —— 纯追加（L0 用），单次 write + fsync
//   rewriteAppendJsonlLocked(file, lines) —— 读现有 + 重写（structured 用），保留 .bak

import fs from 'node:fs';
import path from 'node:path';

export const LOCK_WAIT_MS = 15000;   // 等待别人释放的上限
export const LOCK_STALE_MS = 30000;  // 锁文件超过这个年龄视为陈旧、可强夺
const RETRY_MS = 20;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const inproc = new Map();

function sleepSync(ms) {
  Atomics.wait(sleeper, 0, 0, Math.max(1, ms | 0));
}

function slotOf(file) {
  let slot = inproc.get(file);
  if (!slot) {
    slot = new Int32Array(new SharedArrayBuffer(4));
    inproc.set(file, slot);
  }
  return slot;
}

function acquireInProcess(file, timeoutMs = LOCK_WAIT_MS) {
  const slot = slotOf(file);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (Atomics.compareExchange(slot, 0, 0, 1) === 0) {
      return () => { Atomics.store(slot, 0, 0); Atomics.notify(slot, 0, 1); };
    }
    const remain = deadline - Date.now();
    if (remain <= 0) throw new Error(`jsonl-inproc-timeout: ${file}`);
    Atomics.wait(slot, 0, 1, Math.min(50, remain));
  }
}

function acquireFileLock(file, { timeoutMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS } = {}) {
  const lock = `${path.resolve(file)}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); } catch {}
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(lock); } catch {} };
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        const st = fs.statSync(lock);
        if (Date.now() - st.mtimeMs > staleMs) stale = true;
      } catch { /* 锁刚好被别人释放，下一轮重试即可 */ }
      if (stale) {
        try { fs.unlinkSync(lock); } catch {}
        continue;
      }
      const remain = deadline - Date.now();
      if (remain <= 0) throw new Error(`jsonl-lock-timeout: ${lock}`);
      sleepSync(Math.min(RETRY_MS, remain));
    }
  }
}

export function withJsonlLock(file, fn, options = {}) {
  const target = path.resolve(file);
  const releaseInProc = acquireInProcess(target, options.timeoutMs);
  let releaseFile = null;
  try {
    releaseFile = acquireFileLock(target, options);
    return fn();
  } finally {
    if (releaseFile) releaseFile();
    releaseInProc();
  }
}

function asLines(lines) {
  return (Array.isArray(lines) ? lines : [lines]).filter((l) => l !== undefined && l !== null);
}

/** 纯追加：一次 write + fsync，行尾统一补一个换行。 */
export function appendJsonlLocked(file, lines, options = {}) {
  const list = asLines(lines);
  if (!list.length) return { ok: true, appended: 0, bytes: 0 };
  const target = path.resolve(file);
  const text = list.map((l) => (String(l).endsWith('\n') ? String(l) : `${l}\n`)).join('');
  return withJsonlLock(target, () => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const fd = fs.openSync(target, 'a', 0o600);
    try {
      fs.writeSync(fd, text);
      if (options.fsync !== false) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true, appended: list.length, bytes: Buffer.byteLength(text) };
  }, options);
}

/** 读现有 + 全部重写（保留 .bak）：给 structured 这类「去重后追加」的路径用。 */
export function rewriteAppendJsonlLocked(file, lines, options = {}) {
  const list = asLines(lines);
  if (!list.length) return { ok: true, appended: 0, total: null };
  const target = path.resolve(file);
  return withJsonlLock(target, () => {
    const existing = [];
    try {
      for (const raw of fs.readFileSync(target, 'utf8').split(/\r?\n/)) {
        const t = raw.trim();
        if (!t) continue;
        try { existing.push(JSON.stringify(JSON.parse(t))); } catch { existing.push(t); }
      }
    } catch { /* 文件不存在 */ }
    const text = `${[...existing, ...list.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)))].join('\n')}\n`;
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    const bak = `${target}.bak`;
    try { if (fs.existsSync(target)) fs.copyFileSync(target, bak); } catch {}
    try {
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      if (options.fsync !== false) {
        const fd = fs.openSync(tmp, 'r+');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
      fs.renameSync(tmp, target);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      if (fs.existsSync(bak)) {
        try { fs.copyFileSync(bak, target); } catch {}
      }
      throw err;
    }
    return { ok: true, appended: list.length, total: existing.length + list.length };
  }, options);
}

export const jsonlAppendInternals = { slotOf, sleepSync, LOCK_WAIT_MS, LOCK_STALE_MS };
