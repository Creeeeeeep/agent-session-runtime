#!/usr/bin/env node
// 不依赖宿主的手动入口：验收、排障、或者宿主没起时临时托管。
//
//   node src/standalone.mjs            # 常驻守护（Ctrl+C 停）
//   node src/standalone.mjs --status   # 只看当前状态
//   node src/standalone.mjs --once     # 收敛一次就退出（手动拉起来用）
//   node src/standalone.mjs --no-window
import { createGuard } from './guard.mjs'
import { readConfig } from './index.mjs'

function parseArgs(argv) {
  const flags = { once: false, status: false }
  for (const arg of argv) {
    if (arg === '--once') flags.once = true
    else if (arg === '--status') flags.status = true
    else if (arg === '--no-window') flags.spawnWindow = false
    else if (arg.startsWith('--interval=')) flags.intervalMs = Number(arg.slice(11))
    else if (arg.startsWith('--log-dir=')) flags.logDir = arg.slice(10)
    else if (arg === '--help' || arg === '-h') flags.help = true
  }
  return flags
}

const flags = parseArgs(process.argv.slice(2))
if (flags.help) {
  console.log('用法：node src/standalone.mjs [--status|--once] [--no-window] [--interval=毫秒] [--log-dir=路径]')
  process.exit(0)
}

const config = { ...readConfig({}), ...flags }
delete config.help
const guard = createGuard(config)

if (flags.status) {
  const snapshot = await guard.status()
  console.log(JSON.stringify(snapshot, null, 2))
  process.exit(snapshot.server.ok ? 0 : 1)
}

if (flags.once) {
  const result = await guard.reconcile('manual-once')
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
}

const started = await guard.start()
console.log(JSON.stringify({ started, logFile: guard.cfg.logDir + '/guard.log' }, null, 2))
if (!started.started) process.exit(0)

// 守护的定时器带 unref（宿主里不该拦住退出），所以 CLI 自己钉住事件循环。
const keepAlive = setInterval(() => {}, 1 << 30)

let closing = false
const shutdown = (signal) => {
  if (closing) return
  closing = true
  console.log(`\n收到 ${signal}，停止守护…`)
  clearInterval(keepAlive)
  guard.stop(signal)
  process.exit(0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
