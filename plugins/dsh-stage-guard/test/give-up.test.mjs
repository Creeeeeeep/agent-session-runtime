// 隔离自测：服务永远起不来时，5 次退避后必须停手，且只写一行 give-up。
// 用必定退出的假 server、端口 5599，不碰真实舞台（5462/5463）。
import { createGuard } from '../src/guard.mjs'
import { fileURLToPath } from 'node:url'

import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import test from 'node:test'

test('五次启动失败后只记录一次 give-up', async (t) => {
  const logDir = mkdtempSync(join(tmpdir(), 'stage-guard-'))
  const home = process.env.DSH_HOME
  const token = process.env.STAGE_TOKEN
  process.env.DSH_HOME = logDir
  delete process.env.STAGE_TOKEN
  t.after(() => {
    guard.stop('selftest')
    if (home === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = home
    if (token === undefined) delete process.env.STAGE_TOKEN
    else process.env.STAGE_TOKEN = token
    rmSync(logDir, { recursive: true, force: true, maxRetries: 5 })
  })
  const guard = createGuard({
    stageAppDir: fileURLToPath(new URL('./app', import.meta.url)),
    nodeExe: process.execPath,
    stagePort: 5599,
    windowPort: 5598,
    spawnWindow: false,
    logDir,
    serverReadyMs: 600,
    backoffMs: [120, 180, 240, 300],
    intervalMs: 60_000,
    maxConsecutiveFailures: 5,
  })

  assert.equal((await guard.start()).started, true)
  const deadline = Date.now() + 15_000
  let snapshot = await guard.status()
  while (!snapshot.givenUp && Date.now() < deadline) {
    await delay(100)
    snapshot = await guard.status()
  }
  assert.equal(snapshot.givenUp, true)
  assert.equal(snapshot.failures, 5)
  assert.equal(snapshot.server.ok, false)
  await guard.reconcile('after give-up')
  const log = readFileSync(snapshot.logFile, 'utf8')
  assert.equal(log.split('give-up').length - 1, 1)
  assert.match(log, /spawn-server .*pid=/)
})
