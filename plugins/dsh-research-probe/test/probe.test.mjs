import '../../ci-diag.mjs';
// t496 单测：用桩 ctx 跑真实插件代码（DSH_HOME 指到临时目录），验证 a/b/d/c 的逻辑面。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 't496-home-'));
process.env.DSH_HOME = home;
const dir = path.join(home, 'research-probe');
fs.mkdirSync(dir, { recursive: true });
const configPath = path.join(dir, 'config.json');
const eventsPath = path.join(dir, 'events.jsonl');
const writeConfig = (obj) => fs.writeFileSync(configPath, JSON.stringify(obj));

writeConfig({ enabled: true, windowMin: 30, reportEveryN: 0 });

const { apply } = await import('../index.js');

const guards = [];
const ctx = {
  logger: { warn() {}, info() {}, debug() {} },
  effect(fn) { fn(); },
  on() { return () => {}; },
  tools: { guard(fn) { guards.push(fn); return () => {}; } },
};

apply(ctx);
assert.equal(guards.length, 1, 'guard 应注册一个');
const guard = guards[0];

const flush = () => new Promise((r) => setTimeout(r, 60));
const readEvents = () => {
  try {
    return fs.readFileSync(eventsPath, 'utf8').split(String.fromCharCode(10)).filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const exec = (name, sessionId, args = {}) => ({ name, args, agent: { session: { id: sessionId } } });

// 1) 先搜索 → 再动手（session A）
const retSearch = guard(exec('video_probe', 'session-A', { input: 'x.mp4' }));
const retWrite = guard(exec('write', 'session-A', { file_path: 'a.txt' }));
await flush();
let rows = readEvents();
const searchRow = rows.find((r) => r.kind === 'search');
const actionA = rows.find((r) => r.kind === 'action' && r.sessionId === 'session-A');
assert.deepEqual({ s: searchRow && searchRow.tool, k: searchRow && searchRow.kind }, { s: 'video_probe', k: 'search' }, '搜索类应记 search 行');
assert.equal(actionA && actionA.searched, true, '先查后写应 searched=true');
assert.equal(typeof actionA.gapMin, 'number', 'searched=true 应有 gapMin');
assert.equal(retSearch, undefined, 'guard 必须放行（搜索）');
assert.equal(retWrite, undefined, 'guard 必须放行（动手）');

// 2) 没搜索直接动手（新 session B）→ searched=false、gapMin=null
const retB = guard(exec('ops_bash', 'session-B', { command: 'echo hi' }));
await flush();
rows = readEvents();
const actionB = rows.find((r) => r.kind === 'action' && r.sessionId === 'session-B');
assert.equal(actionB && actionB.searched, false, '没查就动手应 searched=false');
assert.equal(actionB.gapMin, null, '从没搜过 gapMin 应为 null');
assert.equal(retB, undefined, 'guard 必须放行（B）');

// 3) bili.mjs 命令算搜索类（壳工具 + 命令里带 bili.mjs）
guard(exec('ops_bash', 'session-C', { command: 'node tools/bili.mjs search --keyword x' }));
await flush();
rows = readEvents();
assert.ok(rows.some((r) => r.kind === 'search' && r.sessionId === 'session-C'), 'bili.mjs 命令应算搜索');

// 4) 未分类工具不记（例如 read_image / list_agents）
const before = readEvents().length;
guard(exec('read_image', 'session-A', { file_path: 'x.png' }));
guard(exec('list_agents', 'session-A', {}));
await flush();
assert.equal(readEvents().length, before, '未分类工具不应产生事件');

// 5) 坏参数 fail-open：不抛、不记、放行
const beforeBad = readEvents().length;
for (const bad of [null, undefined, {}, { name: 42 }, { name: 'write', agent: null }]) {
  assert.equal(guard(bad), undefined, '坏参数也必须放行');
}
await flush();
assert.ok(readEvents().length - beforeBad <= 1, '坏参数最多记一条 write（agent 为 null 时按空会话）');

// 6) 关掉开关后不再新增（写 false，再打 25 次）
writeConfig({ enabled: false, windowMin: 30 });
await flush();
const beforeOff = readEvents().length;
for (let i = 0; i < 25; i += 1) guard(exec('write', 'session-D', { file_path: `d${i}.txt` }));
await flush();
await new Promise((r) => setTimeout(r, 120));
assert.equal(readEvents().length, beforeOff, '开关关闭后不应再产生事件');

// 7) 关掉后再打开能恢复
writeConfig({ enabled: true, windowMin: 30 });
await flush();
guard(exec('write', 'session-E', { file_path: 'e.txt' }));
await flush();
assert.ok(readEvents().some((r) => r.sessionId === 'session-E'), '重新打开后应恢复记录');

// 8) 配置缺省/坏 JSON 时零行为
fs.writeFileSync(configPath, '{ broken json');
const guards2 = [];
apply({ ...ctx, tools: { guard(fn) { guards2.push(fn); return () => {}; } } });
assert.equal(guards2.length, 0, '坏配置应零行为（不注册 guard）');

console.log('PROBE TEST PASS（8 组断言）');
console.log('临时目录：', home);
