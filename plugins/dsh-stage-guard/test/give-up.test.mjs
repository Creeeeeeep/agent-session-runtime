import '../../ci-diag.mjs';
// 隔离自测：服务永远起不来时，5 次退避后必须停手，且只写一行 give-up。
// 用必定退出的假 server、端口 5599，不碰真实舞台（5462/5463）。
import { createGuard } from '../src/guard.mjs'
import { fileURLToPath } from 'node:url'

const logDir = fileURLToPath(new URL('./logs', import.meta.url))
const guard = createGuard({
  stageAppDir: fileURLToPath(new URL('./app', import.meta.url)),
  stagePort: 5599,
  windowPort: 5598,
  spawnWindow: false,
  logDir,
  serverReadyMs: 600,
  backoffMs: [120, 180, 240, 300],
  intervalMs: 60_000,
  maxConsecutiveFailures: 5,
})

const started = await guard.start()
console.log('started:', JSON.stringify(started))
await new Promise((resolve) => setTimeout(resolve, 5000))
const snapshot = await guard.status()
console.log('result:', JSON.stringify({ failures: snapshot.failures, givenUp: snapshot.givenUp, serverOk: snapshot.server.ok }))
guard.stop('selftest')
process.exit(snapshot.givenUp && snapshot.failures === 5 && !snapshot.server.ok ? 0 : 1)
