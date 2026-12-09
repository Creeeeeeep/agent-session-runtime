import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  readJsonlSafe, appendJsonl, writeJsonlAtomicLocked, writeFileAtomic,
  readBadCount, withLock, appendLineAppendOnly,
} from '../src/atomic-jsonl.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asr-jsonl-'));
const fileIn = (dir, name = 'rows.jsonl') => path.join(dir, name);

test('appendJsonl 追加记录并可读回', () => {
  const file = fileIn(tmpDir());
  const r1 = appendJsonl(file, [{ id: 1 }, { id: 2 }]);
  assert.equal(r1.ok, true);
  assert.equal(r1.appended, 2);
  const r2 = appendJsonl(file, [{ id: 3 }]);
  assert.equal(r2.total, 3);
  const read = readJsonlSafe(file);
  assert.deepEqual(read.records.map((r) => r.id), [1, 2, 3]);
  assert.equal(read.bad, 0);
  assert.equal(read.missing, false);
});

test('readJsonlSafe 对不存在的文件返回 missing 而不是抛错', () => {
  const read = readJsonlSafe(fileIn(tmpDir(), 'none.jsonl'));
  assert.deepEqual(read.records, []);
  assert.equal(read.missing, true);
});

test('坏行被跳过、计数并进 quarantine', () => {
  const dir = tmpDir();
  const file = fileIn(dir);
  fs.writeFileSync(file, '{"id":1}\nnot-json\n{"id":2}\n');
  const read = readJsonlSafe(file);
  assert.deepEqual(read.records.map((r) => r.id), [1, 2]);
  assert.equal(read.bad, 1);
  assert.equal(read.badLines[0].line, 2);
  assert.equal(readBadCount(file).count, 1);
  const quarantine = fs.readdirSync(dir).find((n) => n.includes('bad') || n.includes('quarantine'));
  assert.ok(quarantine, 'a quarantine file should be created');
});

test('writeJsonlAtomicLocked 全量替换并保留 .bak', () => {
  const dir = tmpDir();
  const file = fileIn(dir);
  writeJsonlAtomicLocked(file, [{ id: 'a' }]);
  writeJsonlAtomicLocked(file, [{ id: 'b' }]);
  const read = readJsonlSafe(file);
  assert.deepEqual(read.records, [{ id: 'b' }]);
  const backups = fs.readdirSync(dir).filter((n) => n.includes('.bak'));
  assert.ok(backups.length >= 1, 'previous content should be backed up');
});

test('writeFileAtomic 写入文本且不留半截文件', () => {
  const file = fileIn(tmpDir(), 'x.txt');
  writeFileAtomic(file, 'hello\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'hello\n');
});

test('withLock 串行执行并返回结果，结束后释放锁文件', () => {
  const file = fileIn(tmpDir(), 'lock.jsonl');
  fs.writeFileSync(file, '');
  const result = withLock(file, () => 'done');
  assert.equal(result, 'done');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith('.lock')), []);
});

test('appendLineAppendOnly 只追加、不改已有行', () => {
  const file = fileIn(tmpDir(), 'append.jsonl');
  appendLineAppendOnly(file, ['{"n":1}']);
  appendLineAppendOnly(file, ['{"n":2}', '{"n":3}']);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.deepEqual(lines, ['{"n":1}', '{"n":2}', '{"n":3}']);
});
