import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SCHEMA_VERSION, readSchemaVersion, readSchemaTag, withSchemaVersion } from '../src/schema-tag.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'asr-schema-'));

test('readSchemaVersion 对数字/字符串/缺失/坏值都收敛到 v1', () => {
  assert.equal(readSchemaVersion({ schemaVersion: 2 }), 2);
  assert.equal(readSchemaVersion({ schemaVersion: 1.9 }), 1);
  assert.equal(readSchemaVersion({ schemaVersion: 'v3' }), 3);
  assert.equal(readSchemaVersion({ schemaVersion: '2' }), 2);
  assert.equal(readSchemaVersion({}), SCHEMA_VERSION);
  assert.equal(readSchemaVersion({ schemaVersion: 'abc' }), 1);
  assert.equal(readSchemaVersion({ schemaVersion: -1 }), 1);
  assert.equal(readSchemaVersion(null), 1);
  assert.equal(readSchemaVersion('not-object'), 1);
});

test('withSchemaVersion 只补一次，已有字段不覆盖', () => {
  const r = withSchemaVersion({ id: 'x' });
  assert.equal(r.schemaVersion, SCHEMA_VERSION);
  assert.equal(r.id, 'x');
  const kept = withSchemaVersion({ id: 'x', schemaVersion: 5 });
  assert.equal(kept.schemaVersion, 5);
});

test('withSchemaVersion 关闭时原样返回（同一对象）', () => {
  const input = { id: 'x' };
  assert.equal(withSchemaVersion(input, { enabled: false }), input);
  assert.equal('schemaVersion' in input, false);
});

test('readSchemaTag：BRIDGE_SCHEMA_TAG=0/1 优先于配置文件', () => {
  const dir = tmpDir();
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ memoryCard: { schemaTag: { enabled: false } } }));
  const saved = process.env.BRIDGE_SCHEMA_TAG;
  try {
    process.env.BRIDGE_SCHEMA_TAG = '0';
    assert.deepEqual(readSchemaTag({ configPath }), { enabled: false, source: 'env' });
    process.env.BRIDGE_SCHEMA_TAG = 'yes';
    assert.deepEqual(readSchemaTag({ configPath }), { enabled: true, source: 'env' });
    delete process.env.BRIDGE_SCHEMA_TAG;
    assert.equal(readSchemaTag({ configPath }).enabled, false);
    assert.equal(readSchemaTag({ configPath }).source, configPath);
  } finally {
    if (saved === undefined) delete process.env.BRIDGE_SCHEMA_TAG;
    else process.env.BRIDGE_SCHEMA_TAG = saved;
  }
});

test('readSchemaTag：配置缺失/损坏时默认开启', () => {
  const saved = process.env.BRIDGE_SCHEMA_TAG;
  delete process.env.BRIDGE_SCHEMA_TAG;
  const dir = tmpDir();
  try {
    assert.deepEqual(readSchemaTag({ configPath: path.join(dir, 'nope.json') }), { enabled: true, source: 'default' });
    const broken = path.join(dir, 'broken.json');
    fs.writeFileSync(broken, '{not json');
    assert.deepEqual(readSchemaTag({ configPath: broken }), { enabled: true, source: 'default' });
  } finally {
    if (saved !== undefined) process.env.BRIDGE_SCHEMA_TAG = saved;
  }
});
