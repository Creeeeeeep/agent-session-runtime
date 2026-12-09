// Original work in this repository (MIT).

// 结构化记忆写盘的原子层（t330）。
// 三件事：①全量重写走 tmp → fsync → rename；②跨进程互斥（锁文件 + O_EXCL + 残留锁超时）；
// ③读时逐行 JSON.parse 校验，坏行进 quarantine（不删）并计数。
//
// 约束：不改数据结构与字段、不改渲染/筛选逻辑、不加依赖。这里只提供“怎么安全落盘/怎么安全读”，
// 业务判断仍留在 structured-memory.js / memory-freeze.js / memory-offline-batch.mjs 里。
import fs from 'node:fs';
import path from 'node:path';

const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 15000;
const LOCK_STALE_MS = 30000;

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function nowIso() {
  return new Date().toISOString();
}

function dirOf(file) {
  return path.dirname(path.resolve(file));
}

function ensureDir(file) {
  fs.mkdirSync(dirOf(file), { recursive: true });
}

function lockPathOf(file) {
  return `${path.resolve(file)}.lock`;
}

function readLockHolder(lock) {
  try {
    const raw = fs.readFileSync(lock, 'utf8').trim();
    if (!raw) return null;
    try {
      const obj = JSON.parse(raw);
      return { pid: Number(obj.pid) || null, at: String(obj.at || '') };
    } catch {
      return { pid: Number(raw) || null, at: '' };
    }
  } catch {
    return null;
  }
}

/**
 * 取跨进程锁。返回 release()；拿不到超时抛错（调用方决定是降级还是放弃写）。
 * 残留锁：锁文件 mtime 超过 staleMs 视为上一个进程崩了，直接摘掉重试。
 */
export function acquireLock(file, { timeoutMs = LOCK_TIMEOUT_MS, staleMs = LOCK_STALE_MS, retryMs = LOCK_RETRY_MS } = {}) {
  const lock = lockPathOf(file);
  ensureDir(file);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() }));
      fs.closeSync(fd);
      let released = false;
      return function release() {
        if (released) return;
        released = true;
        try { fs.unlinkSync(lock); } catch {}
      };
    } catch (err) {
      // Windows 下并发 open('wx') 有时报 EPERM/EACCES 而不是 EEXIST（删除/占用竞争），
      // 这属于“锁被别人拿着”的另一种表现，必须按重试处理，不能直接抛。
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) throw err;
      let stale = false;
      try {
        const st = fs.statSync(lock);
        stale = Date.now() - st.mtimeMs > staleMs;
      } catch {
        stale = false; // 锁刚被释放，立刻重试
      }
      if (stale) {
        try { fs.unlinkSync(lock); } catch {}
        continue;
      }
      if (Date.now() > deadline) {
        const holder = readLockHolder(lock);
        const e = new Error(`lock timeout: ${lock}${holder?.pid ? ` (holder pid ${holder.pid} since ${holder.at})` : ''}`);
        e.code = 'ELOCKTIMEOUT';
        throw e;
      }
      sleepSync(retryMs);
    }
  }
}

export function withLock(file, fn, options) {
  const release = acquireLock(file, options);
  try {
    return fn();
  } finally {
    release();
  }
}

function backupPathOf(file) {
  return `${path.resolve(file)}.bak`;
}

/** 原子写：tmp → fsync → 备份旧文件到 .bak → rename。失败时用 .bak 还原。 */
export function writeFileAtomic(file, text, { mode = 0o600, backup = true, fsync = true } = {}) {
  const target = path.resolve(file);
  ensureDir(target);
  const dir = dirOf(target);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  const bak = backupPathOf(target);
  let hadOld = false;
  try {
    hadOld = fs.existsSync(target);
    if (hadOld && backup) fs.copyFileSync(target, bak);
    if (fsync) {
      const fd = fs.openSync(tmp, 'w', mode);
      try {
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
    }
    fs.renameSync(tmp, target);
    if (fsync) {
      try {
        const dfd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
      } catch {}
    }
    return { ok: true, bytes: Buffer.byteLength(text), backup: hadOld && backup ? bak : null };
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    if (hadOld && backup && fs.existsSync(bak)) {
      try { fs.copyFileSync(bak, target); } catch {}
    }
    const e = new Error(`atomic write failed for ${target}: ${err?.message || err}`);
    e.code = err?.code || 'EATOMICWRITE';
    e.cause = err;
    throw e;
  }
}

/** t357：二进制文件（向量索引 .bin）的原子写：tmp → fsync → rename；不带 .bak（索引可重建）。 */
export function writeBufferAtomic(file, buffer, { mode = 0o600, fsync = true, backup = false } = {}) {
  const target = path.resolve(file);
  ensureDir(target);
  const dir = dirOf(target);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  const bak = backupPathOf(target);
  let hadOld = false;
  try {
    hadOld = fs.existsSync(target);
    if (hadOld && backup) fs.copyFileSync(target, bak);
    const fd = fs.openSync(tmp, 'w', mode);
    try {
      fs.writeFileSync(fd, buffer);
      if (fsync) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
    return { ok: true, bytes: buffer.length, backup: hadOld && backup ? bak : null };
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    if (hadOld && backup && fs.existsSync(bak)) {
      try { fs.copyFileSync(bak, target); } catch {}
    }
    const e = new Error(`atomic buffer write failed for ${target}: ${err?.message || err}`);
    e.code = err?.code || 'EATOMICWRITE';
    e.cause = err;
    throw e;
  }
}

export function restoreFromBackup(file, { removeBroken = false } = {}) {
  const target = path.resolve(file);
  const bak = backupPathOf(target);
  if (!fs.existsSync(bak)) return { ok: false, reason: 'no-backup', file: target };
  if (removeBroken) {
    try { fs.rmSync(target, { force: true }); } catch {}
  }
  fs.copyFileSync(bak, target);
  return { ok: true, file: target, from: bak, bytes: fs.statSync(target).size };
}

function quarantinePathOf(file) {
  return `${path.resolve(file)}.quarantine.jsonl`;
}

function counterPathOf(file) {
  return `${path.resolve(file)}.badcount.json`;
}

/** 逐行解析；坏行追加进 quarantine.jsonl（不删原文），并累加 badcount.json。 */
export function readJsonlSafe(file, { quarantine = true } = {}) {
  const target = path.resolve(file);
  let raw = '';
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch {
    return { records: [], bad: 0, badLines: [], missing: true };
  }
  const records = [];
  const badLines = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (!item || typeof item !== 'object') throw new Error('not-an-object');
      records.push(item);
    } catch (err) {
      badLines.push({ line: i + 1, raw: line });
      if (quarantine) {
        try {
          fs.appendFileSync(quarantinePathOf(target), `${JSON.stringify({ at: nowIso(), file: target, line: i + 1, reason: String(err?.message || err), raw: line })}\n`);
          recordBadCount(target, 1);
        } catch {}
      }
    }
  }
  return { records, bad: badLines.length, badLines, missing: false };
}

export function recordBadCount(file, delta = 1, info = {}) {
  const counter = counterPathOf(file);
  let cur = { count: 0, lastAt: null, file: path.resolve(file) };
  try {
    cur = { ...cur, ...JSON.parse(fs.readFileSync(counter, 'utf8')) };
  } catch {}
  cur.count = Number(cur.count || 0) + delta;
  cur.lastAt = nowIso();
  Object.assign(cur, info);
  try {
    fs.writeFileSync(counter, `${JSON.stringify(cur, null, 2)}\n`, 'utf8');
  } catch {}
  return cur;
}

export function readBadCount(file) {
  try {
    return JSON.parse(fs.readFileSync(counterPathOf(file), 'utf8'));
  } catch {
    return { count: 0, lastAt: null, file: path.resolve(file) };
  }
}

/** 读全量 → 追加新行 → 原子重写（在锁内）。坏行不会跟着写回，它们已在 quarantine。 */
export function appendJsonl(file, records, { lockTimeoutMs } = {}) {
  const list = (Array.isArray(records) ? records : [records]).filter((r) => r !== undefined && r !== null);
  if (!list.length) return { ok: true, appended: 0, total: null };
  const target = path.resolve(file);
  return withLock(target, () => {
    const read = readJsonlSafe(target);
    const lines = list.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)));
    const text = `${[...(read.missing ? [] : read.records.map((r) => JSON.stringify(r))), ...lines].join('\n')}\n`;
    const res = writeFileAtomic(target, text);
    return { ok: true, appended: list.length, total: (read.records.length || 0) + list.length, backup: res.backup };
  }, { timeoutMs: lockTimeoutMs });
}

/** 全量替换（在锁内）：records 数组 → JSONL；旧文件进 .bak。 */
export function writeJsonlAtomicLocked(file, records, { lockTimeoutMs } = {}) {
  const target = path.resolve(file);
  const text = `${(Array.isArray(records) ? records : []).map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`;
  return withLock(target, () => writeFileAtomic(target, text), { timeoutMs: lockTimeoutMs });
}


/**
 * t357：追加型文件（append-only，无读改写）用一次 O_APPEND write + fsync。
 *
 * 为什么这里不再套文件锁：
 *   - 这些文件只追加、从不重写，没有“读-改-写”窗口，锁要解决的问题（两个写者互相覆盖）
 *     在这里不存在；O_APPEND 让每次 write 落到当前文件末尾，多进程不会写到同一偏移；
 *   - 单条 JSON 远小于一次 write 的块大小，一次 writeSync 就是一个系统调用，
 *     不会出现两行的字节交错；崩溃最多丢“正在写的那一行”。
 *   - 需要“读全量再写回”或“整体替换”的文件，仍然必须走 appendJsonl / writeJsonlAtomicLocked。
 */
export function appendLineAppendOnly(file, lines, { fsync = true, mode = 0o600 } = {}) {
  const list = (Array.isArray(lines) ? lines : [lines]).filter((l) => l !== undefined && l !== null);
  if (!list.length) return { ok: true, appended: 0, bytes: 0 };
  const target = path.resolve(file);
  ensureDir(target);
  const text = list.map((l) => (String(l).endsWith('\n') ? String(l) : `${l}\n`)).join('');
  const fd = fs.openSync(target, 'a', mode);
  try {
    fs.writeSync(fd, text);
    if (fsync) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, appended: list.length, bytes: Buffer.byteLength(text) };
}

export const atomicJsonlInternals = { LOCK_TIMEOUT_MS, LOCK_STALE_MS, quarantinePathOf, counterPathOf, backupPathOf };
