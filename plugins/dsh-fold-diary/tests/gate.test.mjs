import '../../ci-diag.mjs';
/**
 * t1263：折前日记门闩测试。
 *
 * 覆盖四条路径 + 一次 5 连击：
 *   ① 按 N 次压缩重新武装；
 *   ② 按 30 分钟重新武装；
 *   ③ 拒了但没写 → [miss] 落盘；
 *   ④ 子会话压缩 → [sub]/[sub-auto] 落盘；
 *   ⑤ 连续 5 次 compress 的 deny/放行节奏与日志行；
 *   ⑥ 兜底 [auto] 仍写 days 并落盘。
 *
 * 只用临时目录，不碰真实记忆目录与日志。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, __internals as I, flushPluginLogs } from '../src/index.js'

const SID = 'session-test-t1263'

function makeCtx() {
  const handlers = { pre: [], post: [] }
  const tools = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on(name, fn) {
      if (name === 'tools/pre-execute') handlers.pre.push(fn)
      if (name === 'tools/post-execute') handlers.post.push(fn)
      return () => {}
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => {} },
      get() { return { name: 'fold_diary' } },
      guardReason() { return '' },
    },
    effect() {},
    agents: { list: () => [], roots: () => [] },
  }
  return { ctx, handlers, tools }
}

async function boot(overrides = {}) {
  const root = await fsp.mkdtemp(join(tmpdir(), 'fold-diary-t1263-'))
  const cfg = {
    daysDir: join(root, 'days'),
    lockPath: join(root, '.lock'),
    logFile: join(root, 'fold-diary.log'),
    hookTimerMs: 50,
    noAgentWarnMs: 50,
    ...overrides,
  }
  const { ctx, handlers, tools } = makeCtx()
  await apply(ctx, cfg)
  const next = () => ({ kind: 'next' })
  const pre = (exec) => handlers.pre[0](exec, next)
  const post = (exec, result) => handlers.post[0](exec, result, next)
  return { root, cfg, handlers, tools, pre, post }
}

const execFor = (sid = SID, header = {}) => ({ name: 'compress', agent: { session: { id: sid, header } } })
const readLog = async (cfg) => {
  await flushPluginLogs()
  return fsp.readFile(cfg.logFile, 'utf8').catch(() => '')
}

const newState = () => I.stateFor(`state-${Math.random()}`)

test('① 按 N 次压缩重新武装：满 N 次后下一次重新要求日记', () => {
  const cfg = I.cfgOf({ denyEveryN: 5, denyResetMs: 30 * 60 * 1000 })
  const st = newState()
  I.markDiaryWritten(st, 1_000)
  for (let i = 0; i < 4; i += 1) {
    assert.equal(I.decideGate(st, cfg, 1_001).action, 'allow')
    I.markCompressAllowed(st)
  }
  assert.equal(st.sinceDiary, 4)
  // 第 5 次放行后窗口计数到 N，下一次必须重新武装并拒绝
  assert.equal(I.decideGate(st, cfg, 1_002).action, 'allow')
  I.markCompressAllowed(st)
  const gate = I.decideGate(st, cfg, 1_003)
  assert.equal(gate.rearmed, true)
  assert.equal(gate.action, 'deny')
  assert.equal(st.diaryWritten, false)
})

test('② 按 30 分钟重新武装：超时后即使没到 N 次也重新要求日记', () => {
  const cfg = I.cfgOf({ denyEveryN: 5, denyResetMs: 30 * 60 * 1000 })
  const st = newState()
  I.markDiaryWritten(st, 1_000)
  assert.equal(I.decideGate(st, cfg, 1_000 + 29 * 60 * 1000).action, 'allow')
  const gate = I.decideGate(st, cfg, 1_000 + 31 * 60 * 1000)
  assert.equal(gate.rearmed, true)
  assert.equal(gate.action, 'deny')
})

test('③ 拒了没写 → [miss]，写完后放行，日志可查 [deny]/[miss]/[diary]', async () => {
  const { cfg, tools, pre } = await boot()
  const st = I.stateFor(SID)
  st.diaryWritten = false
  st.denied = 0

  const first = await pre(execFor())
  assert.equal(first.kind, 'deny')

  // 模型没写日记又发起压缩：上一次 deny 未兑现 → [miss]
  const second = await pre(execFor())
  assert.equal(second.kind, 'deny')

  const tool = tools.get('fold_diary')
  const res = await tool.execute({ content: '我在修门闩。我担心它还是静默放行。下次接测试。' }, execFor())
  assert.equal(res.ok, true)

  const third = await pre(execFor())
  assert.equal(third.kind, 'next')

  const log = await readLog(cfg)
  assert.match(log, /\[deny\]/)
  assert.match(log, /\[miss\]/)
  assert.match(log, /\[diary\]/)
})

test('④ 子会话压缩也留痕：pre 写 [sub]，post 写 [sub-auto]', async () => {
  const { cfg, pre, post } = await boot()
  const subExec = execFor('session-sub-t1263', { delegationDepth: 1 })
  assert.equal((await pre(subExec)).kind, 'next')
  // pre 与 post 收到的是同一个 exec 时 firstSight 会挡住 post（t1072 去重），
  // 这里用一条 pre 没见过的 exec 走 post 分支，验证 [sub-auto] 本身会落。
  await post(execFor('session-sub-t1263', { delegationDepth: 1 }), { isError: false, content: [{ type: 'text', text: '子会话压缩完成' }] })
  const log = await readLog(cfg)
  assert.match(log, /\[sub\]\s+compress sub-session=session-sub-t1263/)
  assert.match(log, /\[sub-auto\]\s+compress done sub-session=session-sub-t1263/)
})

test('⑤ 连续 5 次 compress：放行 5 次后重新武装并拒绝，节奏与日志行一致', async () => {
  const { cfg, tools, pre } = await boot({ denyEveryN: 5 })
  const tool = tools.get('fold_diary')
  await tool.execute({ content: '五次压缩的节奏测试。写清为什么。下次接日志。' }, execFor())
  const actions = []
  for (let i = 0; i < 5; i += 1) {
    actions.push((await pre(execFor())).kind)
  }
  const sixth = await pre(execFor())
  actions.push(sixth.kind)
  assert.deepEqual(actions, ['next', 'next', 'next', 'next', 'next', 'deny'])
  const log = await readLog(cfg)
  assert.match(log, /\[rearm\]/)
  assert.match(log, /\[deny\]\s+compress session=session-test-t1263/)
  assert.equal((log.match(/\[deny\]/g) || []).length, 1)
})

test('⑥ 门闩放行后没有日记 → post 仍写 [auto] 并落盘', async () => {
  const { cfg, pre, post } = await boot({ maxDenies: 0 })
  assert.equal((await pre(execFor())).kind, 'next')
  await post(execFor(), { isError: false, content: [{ type: 'text', text: '压缩完成但没写日记' }] })
  const log = await readLog(cfg)
  assert.match(log, /\[auto\]\s+session=session-test-t1263/)
  const days = await fsp.readdir(cfg.daysDir).catch(() => [])
  assert.equal(days.length, 1)
})
