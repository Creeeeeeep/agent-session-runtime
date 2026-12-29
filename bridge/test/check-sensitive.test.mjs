import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('自检命中时只报告位置和类别，两个输出流都不回显样本', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'scanner test '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  const script = join(root, 'scripts', 'check-sensitive.mjs');
  copyFileSync(new URL('../../scripts/check-sensitive.mjs', import.meta.url), script);
  const run = () => spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(run().status, 0);

  const marker = 'example-probe-only';
  const sample = 'C:' + '/' + marker;
  writeFileSync(join(root, '.sensitive-extra.json'), JSON.stringify([marker]));
  writeFileSync(join(root, 'fixture.txt'), 'first line\n' + sample);
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fixture\.txt:2 \[绝对路径\(Win\)\]/);
  assert.match(result.stderr, /fixture\.txt:2 \[本机补充词\]/);
  assert.ok(!(result.stdout + result.stderr).includes(marker));
});
