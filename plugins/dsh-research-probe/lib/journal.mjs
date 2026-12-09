/**
 * 事件落盘（t496）：照抄 jsonl-append.mjs 的 wx 锁（不在插件里跨仓 import 记忆库代码）。
 *
 * - 进程内：每个文件一个 SharedArrayBuffer 槽 + Atomics，串行；
 * - 跨进程：`<file>.lock`（open 'wx'），等待 2s，陈旧 10s 强夺；
 * - 单次 write + fsync，失败就丢（调用方只记日志，绝不抛）；
 * - 超过 8 MiB 轮换成 events.1.jsonl。
 * 所有函数同步执行，只在 setImmediate 里被调用 —— guard 本身不等它。
 */
import fs from 'node:fs';
import path from 'node:path';

const WAIT_MS = 2000;
const STALE_MS = 10000;
const RETRY_MS = 10;
const MAX_BYTES = 8 * 1024 * 1024;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const slots = new Map();

const sleepSync = (ms) => Atomics.wait(sleeper, 0, 0, Math.max(1, ms | 0));

function slotOf(file) {
  let s = slots.get(file);
  if (!s) {
    s = new Int32Array(new SharedArrayBuffer(4));
    slots.set(file, s);
  }
  return s;
}

function withInproc(file, fn) {
  const slot = slotOf(file);
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    if (Atomics.compareExchange(slot, 0, 0, 1) === 0) break;
    if (Date.now() >= deadline) throw new Error(`inproc-timeout: ${file}`);
    Atomics.wait(slot, 0, 1, RETRY_MS);
  }
  try {
    return fn();
  } finally {
    Atomics.store(slot, 0, 0);
    Atomics.notify(slot, 0, 1);
  }
}

function acquireFileLock(file) {
  const lock = `${path.resolve(file)}.lock`;
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      } catch {
        /* 内容只是取证用 */
      }
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(lock);
        } catch {
          /* ignore */
        }
      };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      try {
        const st = fs.statSync(lock);
        if (Date.now() - st.mtimeMs > STALE_MS) {
          fs.unlinkSync(lock);
          continue;
        }
      } catch {
        /* 锁刚消失，重试 */
      }
      if (Date.now() >= deadline) throw new Error(`lock-timeout: ${lock}`);
      sleepSync(RETRY_MS);
    }
  }
}

function rotateIfBig(file) {
  try {
    const st = fs.statSync(file);
    if (st.size <= MAX_BYTES) return;
    const old = file.replace(/\.jsonl$/, '.1.jsonl');
    fs.renameSync(file, old);
  } catch {
    /* 没有文件或改名失败都不影响这一条 */
  }
}

/** 追加一行（调用方负责 catch）。 */
export function appendLine(file, line) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  rotateIfBig(file);
  const release = acquireFileLock(file);
  try {
    withInproc(file, () => {
      const fd = fs.openSync(file, 'a');
      try {
        fs.writeSync(fd, `${line}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    });
  } finally {
    release();
  }
}

/** 读最近的记录（用于启动时热身：把已有 search 事件灌回内存窗口）。永不抛。 */
export function readRecent(file, limit = 5000) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split(String.fromCharCode(10)).filter((l) => l.trim()).slice(-limit);
    const rows = [];
    for (const line of lines) {
      try {
        rows.push(JSON.parse(line));
      } catch {
        /* 半行/坏行跳过 */
      }
    }
    return rows;
  } catch {
    return [];
  }
}
