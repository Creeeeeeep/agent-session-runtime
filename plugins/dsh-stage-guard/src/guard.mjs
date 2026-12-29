// 舞台守护的核心逻辑。不依赖宿主：插件入口与 standalone CLI 共用这一份。
//
// 只做三件事：
//   1) 5462 不通就拉 stage-app/server.mjs，等 /api/state 回 ok；
//   2) 5463 不通就拉 stagewin 的 Electron 窗（可按配置只拉服务）；
//   3) 每 30 秒看一次，挂了按 5s / 15s / 45s / 120s 重试，连试 5 次就停手并写一行日志。
//
// 不重写协议、不改 stage-app 源码；只 spawn 现成的入口。
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync, rmSync, openSync, closeSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'

const DEFAULTS = {
  enabled: true,
  spawnWindow: true,
  // 宿主/守护退出时要不要把「我们拉起的」舞台进程一起收掉。
  // 默认 false：舞台独立于 DSH 活着，DSH 关掉它还在；下次启动接管已在跑的，不拉第二份。
  reapOnExit: false,
  stageAppDir: process.env.STAGE_APP_DIR || 'stage-app',
  stagewinDir: process.env.STAGEWIN_DIR || 'stagewin',
  nodeExe: process.env.STAGE_NODE_EXE || process.execPath,
  logDir: process.env.STAGE_GUARD_LOG_DIR || 'data/stage-guard',
  stagePort: 5462,
  windowPort: 5463,
  intervalMs: 30_000,
  probeTimeoutMs: 2_500,
  serverReadyMs: 20_000,
  windowReadyMs: 25_000,
  backoffMs: [5_000, 15_000, 45_000, 120_000],
  maxConsecutiveFailures: 5,
}

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

/** 令牌：唯一来源 = DSH_HOME/live2d/stage-token（缺省 ~/.dsh）。没有就生成一份并写盘。 */
export function stageTokenFile(env = process.env) {
  const home = env.DSH_HOME || join(homedir(), ".dsh")
  return join(home, "live2d", "stage-token")
}

export function readStageToken(env = process.env) {
  if (env.STAGE_TOKEN) return String(env.STAGE_TOKEN).trim()
  // 只认这一个来源。旧的 .artifacts/dsh-home 路径故意不再读：两份令牌就是"重启就坏"的根。
  for (const file of [stageTokenFile(env)]) {
    try {
      const token = readFileSync(file, "utf8").trim()
      if (token) return token
    } catch { /* 下一个候选 */ }
  }
  return ""
}

/** 起服务前把令牌定下来：文件里有就用文件的，没有就生成一份写盘。这样重启不会换暗号。 */
export function ensureStageToken(env = process.env) {
  const existing = readStageToken(env)
  if (existing) return { token: existing, file: stageTokenFile(env), source: "file" }
  const token = randomBytes(18).toString("base64url")
  const file = stageTokenFile(env)
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${token}\n`, { encoding: "utf8", mode: 0o600 })
  } catch { /* 写不了就只在本进程内用 */ }
  return { token, file, source: "generated" }
}

async function probeJson(url, { token = '', timeoutMs = 2_500 } = {}) {
  try {
    const headers = token ? { 'x-stage-token': token } : {}
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return { ok: false, status: res.status }
    const body = await res.json().catch(() => null)
    return { ok: Boolean(body && body.ok !== false), body, status: res.status }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
}

function killTree(pid) {
  try {
    if (!pid) return
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } catch { /* 进程可能已经没了 */ }
}

export function createGuard(overrides = {}) {
  const cfg = { ...DEFAULTS, ...overrides }
  const logFile = join(cfg.logDir, 'guard.log')
  const lockFile = join(cfg.logDir, 'guard.lock')
  const outFile = join(cfg.logDir, 'children.log')

  const state = {
    active: false,
    givenUp: false,
    server: { child: null, pid: 0, readyAt: 0 },
    window: { child: null, pid: 0, readyAt: 0 },
    failures: 0,
    restartTimer: null,
    timer: null,
  }

  function ensureDir() {
    mkdirSync(cfg.logDir, { recursive: true })
  }

  function log(action, detail = '') {
    try {
      ensureDir()
      appendFileSync(logFile, `${stamp()} ${action}${detail ? ' ' + detail : ''}\n`, 'utf8')
    } catch { /* 日志失败不影响守护 */ }
  }

  function pidAlive(pid) {
    if (!pid) return false
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  function childAlive(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return false
    return pidAlive(child.pid)
  }

  /** 单实例：另一个活着的守护进程持有锁就让位。 */
  function acquireLock() {
    ensureDir()
    try {
      const raw = readFileSync(lockFile, 'utf8')
      const prev = JSON.parse(raw)
      if (prev?.pid && prev.pid !== process.pid && pidAlive(prev.pid)) {
        log('lock-held', `pid=${prev.pid} 已在守护，本实例让位`)
        return false
      }
    } catch { /* 没有锁或锁坏了：接管 */ }
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8')
    return true
  }

  function releaseLock() {
    try {
      const prev = JSON.parse(readFileSync(lockFile, 'utf8'))
      if (prev?.pid === process.pid) rmSync(lockFile, { force: true })
    } catch { /* 已经没了 */ }
  }

  function spawnServer() {
    if (!existsSync(join(cfg.stageAppDir, 'server.mjs'))) {
      log('spawn-server-missing', cfg.stageAppDir)
      return null
    }
    if (!existsSync(cfg.nodeExe)) {
      log('spawn-server-missing-node', cfg.nodeExe)
      return null
    }
    ensureDir()
    // 令牌先定下来再 spawn：文件里有就用文件的，没有就生成写盘。否则每次重启换暗号，插件就对不上了。
    const tokenInfo = ensureStageToken()
    const out = openAppend(outFile)
    let child
    try {
      child = spawn(cfg.nodeExe, ['server.mjs'], {
        cwd: cfg.stageAppDir,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', out, out],
        env: {
          ...process.env,
          STAGE_PORT: String(cfg.stagePort),
          STAGE_TOKEN: tokenInfo.token,
          STAGE_TOKEN_FILE: tokenInfo.file,
        },
      })
    } finally {
      if (typeof out === 'number') closeSync(out)
    }
    child.unref()
    child.on('exit', (code) => {
      if (state.server.child === child) {
        state.server.child = null
        log('server-exit', `pid=${child.pid} code=${code}`)
      }
    })
    state.server = { child, pid: child.pid, readyAt: 0 }
    log('spawn-server', `pid=${child.pid} token=${tokenInfo.source}`)
    return child
  }

  function openAppend(file) {
    try {
      return openSync(file, 'a')
    } catch {
      return 'ignore'
    }
  }

  function spawnWindow() {
    const electron = join(cfg.stagewinDir, 'node_modules', 'electron', 'dist', 'electron.exe')
    if (!existsSync(electron)) {
      log('spawn-window-missing', electron)
      return null
    }
    // 宿主环境里常带 ELECTRON_RUN_AS_NODE=1（DSH 用它把 Electron 当 Node 跑），
    // 但这里要的是真窗口：必须去掉，否则 electron 会以 Node 模式执行 main.js 并崩在 ipcMain。
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(electron, ['.'], {
      cwd: cfg.stagewinDir,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env,
    })
    child.unref()
    child.on('exit', (code) => {
      if (state.window.child === child) {
        state.window.child = null
        log('window-exit', `pid=${child.pid} code=${code}`)
      }
    })
    state.window = { child, pid: child.pid, readyAt: 0 }
    log('spawn-window', `pid=${child.pid}`)
    return child
  }

  async function waitUntil(fn, timeoutMs, stepMs = 300) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await fn()) return true
      await new Promise((r) => setTimeout(r, stepMs))
    }
    return false
  }

  function serverProbe() {
    return probeJson(`http://127.0.0.1:${cfg.stagePort}/api/state`, {
      token: readStageToken(),
      timeoutMs: cfg.probeTimeoutMs,
    })
  }

  function windowProbe() {
    return probeJson(`http://127.0.0.1:${cfg.windowPort}/health`, { timeoutMs: 1_500 })
  }

  /** 确保服务在：已在就认领，不在就拉起来并等 ready。返回耗时（ms）或 -1。 */
  async function ensureServer() {
    const started = Date.now()
    const first = await serverProbe()
    if (first.status === 403) {
      // 端口有人应答但令牌不认：说明有另一个实例/旧令牌的服务在跑。
      // 这不是"服务死了"，绝不能因此再 spawn 一个（会抢端口、连环退出）。
      state.server.readyAt ||= Date.now()
      state.server.external = true
      log("token-mismatch", "5462 在，但令牌对不上；不重拉。检查 " + stageTokenFile())
      return 0
    }
    if (first.ok) {
      state.server.readyAt ||= Date.now()
      state.server.external = !childAlive(state.server.child)
      return 0
    }
    const spawned = childAlive(state.server.child) ? state.server.pid : 0
    if (!spawned) spawnServer()
    const ok = await waitUntil(async () => (await serverProbe()).ok, cfg.serverReadyMs)
    if (!ok) return -1
    state.server.readyAt = Date.now()
    const elapsed = Date.now() - started
    if (spawned || state.server.pid) log('server-ready', `pid=${state.server.pid} +${elapsed}ms`)
    return elapsed
  }

  async function ensureWindow() {
    if (!cfg.spawnWindow) return 0
    const started = Date.now()
    const first = await windowProbe()
    if (first.ok) {
      state.window.external = !childAlive(state.window.child)
      return 0
    }
    if (!childAlive(state.window.child)) spawnWindow()
    const ok = await waitUntil(async () => (await windowProbe()).ok, cfg.windowReadyMs, 500)
    if (!ok) return -1
    state.window.readyAt = Date.now()
    const elapsed = Date.now() - started
    log('window-ready', `pid=${state.window.pid} +${elapsed}ms`)
    return elapsed
  }

  function scheduleRetry(delayMs) {
    if (state.restartTimer || state.givenUp) return
    state.restartTimer = setTimeout(() => {
      state.restartTimer = null
      void reconcile('retry')
    }, delayMs)
    try { state.restartTimer.unref?.() } catch { /* ignore */ }
  }

  /** 一次收敛：谁缺补谁；失败就按退避排队，连试 5 次停手。 */
  async function reconcile(reason = 'tick') {
    if (!state.active || state.givenUp) return { ok: true }
    const serverMs = await ensureServer()
    if (serverMs < 0) {
      const failure = recordFailure('server', reason)
      return { ok: false, failure }
    }
    const windowMs = await ensureWindow()
    if (windowMs < 0) {
      const failure = recordFailure('window', reason)
      return { ok: false, failure }
    }
    if (state.failures > 0) {
      log('recovered', `after ${state.failures} failure(s)`)
      state.failures = 0
    }
    if (reason !== 'tick') {
      log('ready', `server=${serverMs === 0 ? 'adopted' : serverMs + 'ms'} window=${cfg.spawnWindow ? (windowMs === 0 ? 'adopted' : windowMs + 'ms') : 'off'}`)
    }
    return { ok: true, serverMs, windowMs }
  }

  function recordFailure(what, reason) {
    state.failures += 1
    if (state.failures >= cfg.maxConsecutiveFailures) {
      state.givenUp = true
      log('give-up', `${what} 连续 ${state.failures} 次没起来（${reason}），停止重试；手动修好后删掉守卫锁或重启 DSH`)
      return { givenUp: true, failures: state.failures }
    }
    const delay = cfg.backoffMs[Math.min(state.failures - 1, cfg.backoffMs.length - 1)]
    const wait = delay >= 1000 ? `${Math.round(delay / 1000)}s` : `${delay}ms`
    log('restart-later', `${what} 失败 ${state.failures}/${cfg.maxConsecutiveFailures}，${wait} 后重试`)
    scheduleRetry(delay)
    return { failures: state.failures, delay }
  }

  async function start() {
    if (!cfg.enabled) {
      log('disabled', 'config.enabled=false')
      return { started: false, reason: 'disabled' }
    }
    if (!acquireLock()) return { started: false, reason: 'lock-held' }
    state.active = true
    state.givenUp = false
    log('boot', `pid=${process.pid} stage=${cfg.stageAppDir} window=${cfg.spawnWindow ? 'on' : 'off'}`)
    const first = await reconcile('boot')
    state.timer = setInterval(() => { void reconcile('tick') }, cfg.intervalMs)
    try { state.timer.unref?.() } catch { /* ignore */ }
    return { started: true, first }
  }

  function stop(reason = 'dispose') {
    state.active = false
    if (state.timer) clearInterval(state.timer)
    if (state.restartTimer) clearTimeout(state.restartTimer)
    state.timer = null
    state.restartTimer = null
    const owned = []
    if (childAlive(state.server.child)) owned.push(`server:${state.server.child.pid}`)
    if (childAlive(state.window.child)) owned.push(`window:${state.window.child.pid}`)
    if (cfg.reapOnExit) {
      const killed = []
      for (const entry of owned) {
        const pid = Number(entry.split(':')[1])
        killTree(pid)
        killed.push(entry)
      }
      releaseLock()
      log('stop', `${reason}${killed.length ? ' killed=' + killed.join(',') : ''}`)
      return killed
    }
    // 默认策略：不回收。舞台进程是独立进程，DSH 退出不该把它带走；
    // 下一次启动靠端口探活直接接管，不会重复拉。
    releaseLock()
    log('stop', `${reason} left-running=${owned.length ? owned.join(',') : 'none'}（reapOnExit=false）`)
    return []
  }

  async function status() {
    const server = await serverProbe()
    const window = cfg.spawnWindow ? await windowProbe() : { ok: false, skipped: true }
    return {
      enabled: cfg.enabled,
      active: state.active,
      givenUp: state.givenUp,
      failures: state.failures,
      server: { ok: server.ok, ownedPid: childAlive(state.server.child) ? state.server.pid : 0 },
      window: { ok: window.ok, ownedPid: childAlive(state.window.child) ? state.window.pid : 0 },
      logFile,
      lockFile,
    }
  }

  return { cfg, log, start, stop, reconcile, status, ensureServer, ensureWindow }
}
