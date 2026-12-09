/**
 * dsh-fold-diary —— 折前日记（t994 / 依据 .scratch/t989-fold-diary/research.md）
 *
 * 为什么存在：billion-context 的折叠没有 fold 前/后事件，只有 DSH 的
 * `tools/pre-execute` 瀑布能在 compress 真正执行前拦一刀。这里用一个独立插件
 * 做三件事，一行也不改 bili 与 surfcore：
 *
 *   1. 注册 `fold_diary` 工具：把一段第一人称日记追加进记忆目录的 days/<今天>.md，
 *      用与记忆库相同的全局文件锁。
 *   2. `tools/pre-execute`：本会话第一次 compress 前要求先写日记；写不了、超时、
 *      或同一会话已经被拦过 maxDenies 次 → 一律放行（fail-open，绝不拖垮压缩）。
 *   3. `tools/post-execute`：compress 成功而本会话没有日记 → 追加一行第三人称兜底
 *      记录（标 [auto]）。
 *
 * 边界：不重启宿主、不碰 bili/surfcore；写盘失败只降级、不抛给工具调用链。
 */
import { promises as fsp } from 'node:fs'
import { dirname, join } from 'node:path'

export const name = 'dsh-fold-diary'
// t1104：`hookLiveAgents(env, )` 读 `ctx.agents.list()`，服务可见性要显式声明；拿不到时仍只 warn 不 throw。
export const inject = ['tools', 'agents']

const DEFAULTS = {
  enabled: true,
  maxChars: 400,
  failOpenMs: 3000,
  maxDenies: 2,
  daysDir: process.env.MEMORY_DAYS_DIR || 'data/memory/days',
  lockPath: process.env.MEMORY_LOCK_PATH || 'data/memory/.lock',
  // t1109：一次性诊断（默认关）。只在打开时往 probeFile 追行，不加常态延迟。
  probeAgents: false,
  probeFile: process.env.FOLD_DIARY_PROBE_FILE || 'data/logs/agents-probe.log',
  // t1263：门闩窗口——每 N 次压缩或 30 分钟重新武装一次，而不是「本会话写过一次就永久放行」。
  denyEveryN: 5,
  denyResetMs: 30 * 60 * 1000,
  // t1263：插件自己的持久化日志（[deny]/[miss]/[auto]/[sub]/[fail]/[rearm]），不再只进 ctx.logger。
  logFile: process.env.FOLD_DIARY_LOG_FILE || 'data/logs/fold-diary.log',
}

const LOCK_RETRIES = 20
const LOCK_RETRY_MS = 50
const LOCK_STALE_MS = 30_000
const HARD_MAX_CHARS = 1200

/** 每个会话的判定状态：只影响「拦不拦」，不影响写盘。 */
const SESSIONS = new Map()
const SESSION_CAP = 4096

function cfgOf(raw) {
  const merged = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
  const num = (v, fallback, min, max) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback
  }
  return {
    enabled: merged.enabled !== false,
    maxChars: num(merged.maxChars, DEFAULTS.maxChars, 50, HARD_MAX_CHARS),
    failOpenMs: num(merged.failOpenMs, DEFAULTS.failOpenMs, 1, 60_000),
    maxDenies: num(merged.maxDenies, DEFAULTS.maxDenies, 0, 20),
    daysDir: typeof merged.daysDir === 'string' && merged.daysDir.trim() !== '' ? merged.daysDir : DEFAULTS.daysDir,
    lockPath: typeof merged.lockPath === 'string' && merged.lockPath.trim() !== '' ? merged.lockPath : DEFAULTS.lockPath,
    // t1106：定时补挂的间隔与「一个都没挂上」的告警阈值（测试用可调，默认 5s / 30s）。
    hookTimerMs: num(merged.hookTimerMs, 5000, 50, 600_000),
    noAgentWarnMs: num(merged.noAgentWarnMs, 30_000, 50, 600_000),
    // t1109：诊断开关与落点（目录不存在时 probe 自己会放弃，不影响插件）。
    // 打开方式两种：配置 `probeAgents: true`，或宿主启动前设环境变量 DSH_FOLD_DIARY_PROBE=1
    // （落点可用 DSH_FOLD_DIARY_PROBE_FILE 覆盖）——不需要改 profile 的插件选项。
    probeAgents: merged.probeAgents === true || /^(1|true|yes|on)$/i.test(String(process.env.DSH_FOLD_DIARY_PROBE ?? '')),
    probeFile:
      typeof merged.probeFile === 'string' && merged.probeFile.trim() !== ''
        ? merged.probeFile
        : typeof process.env.DSH_FOLD_DIARY_PROBE_FILE === 'string' && process.env.DSH_FOLD_DIARY_PROBE_FILE.trim() !== ''
          ? process.env.DSH_FOLD_DIARY_PROBE_FILE
          : DEFAULTS.probeFile,
    // t1263：门闩窗口与持久化日志。logFile 可用 DSH_FOLD_DIARY_LOG_FILE 覆盖（测试/临时窗口用）。
    denyEveryN: num(merged.denyEveryN, DEFAULTS.denyEveryN, 1, 100),
    denyResetMs: num(merged.denyResetMs, DEFAULTS.denyResetMs, 1_000, 24 * 60 * 60 * 1000),
    logFile:
      typeof process.env.DSH_FOLD_DIARY_LOG_FILE === 'string' && process.env.DSH_FOLD_DIARY_LOG_FILE.trim() !== ''
        ? process.env.DSH_FOLD_DIARY_LOG_FILE
        : typeof merged.logFile === 'string' && merged.logFile.trim() !== ''
          ? merged.logFile
          : DEFAULTS.logFile,
  }
}

function sessionOf(exec) {
  const session = exec?.agent?.session
  if (!session || typeof session !== 'object') return null
  const id = typeof session.id === 'string' && session.id !== ''
    ? session.id
    : typeof session.header?.id === 'string' ? session.header.id : null
  if (id === null) return null
  const header = session.header && typeof session.header === 'object' ? session.header : {}
  const depth = Number(header.delegationDepth ?? 0)
  const isSub = (Number.isFinite(depth) && depth > 0) || typeof header.parentSession === 'string'
  const title = typeof session.header?.title === 'string' && session.header.title.trim() !== ''
    ? session.header.title.trim()
    : (typeof session.title === 'string' && session.title.trim() !== '' ? session.title.trim() : '')
  return { id, isSub, title, cwd: typeof header.cwd === 'string' ? header.cwd : '' }
}

/**
 * t1072：判定失败也必须留痕。
 *
 * 为什么：t1066 的只读证据里，顶层 QQ 会话 15 次 compress、0 次拒绝、0 条 [auto]，
 * 日志里也什么都没有——失败是静默的，所以既分不清「拿不到会话」还是「钩子没挂上」。
 * 这里按 (分支, 会话) 只喊一次 warn，避免每压一次刷一行。
 */
const GATE_WARNED = new Set()
const GATE_WARN_LIMIT = 64
function warnGateOnce(log, key, message) {
  if (GATE_WARNED.has(key) || GATE_WARNED.size >= GATE_WARN_LIMIT) return
  GATE_WARNED.add(key)
  log('warn', message)
}

/** 会话定位失败时把「看到了什么」写清楚，重启后一眼能判 A 还是 B。 */
function describeExec(exec) {
  const agent = exec?.agent
  const session = agent?.session
  const keys = session && typeof session === 'object' ? Object.keys(session).slice(0, 12) : []
  const at = new Date().toISOString().slice(11, 19)
  return `agent=${agent === undefined ? 'undefined' : 'present'} session=${session === undefined ? 'undefined' : 'present'} sessionKeys=[${keys.join(',')}] name=${String(exec?.name ?? '')} at=${at}`
}

/**
 * t1072：exec / result 上能拿到的会话线索，按可信度从高到低试。
 * 只用于「sessionOf 拿不到」的兜底；拿到的那条会和日志里的 source 一起写清楚。
 */
export function sessionHints(exec, result) {
  const out = []
  const push = (source, value) => {
    if (typeof value === 'string' && value !== '' && !out.some((h) => h.id === value)) out.push({ source, id: value })
  }
  push('exec.agent.session.id', exec?.agent?.session?.id)
  push('exec.agent.session.header.id', exec?.agent?.session?.header?.id)
  push('exec.sessionId', exec?.sessionId)
  push('exec.agent.sessionId', exec?.agent?.sessionId)
  push('exec.agentId', exec?.agentId)
  push('exec.agent.id', exec?.agent?.id)
  push('result.sessionId', result?.sessionId)
  push('result.meta.sessionId', result?.meta?.sessionId)
  return out
}

/**
 * t1072：会话解析（硬判定 + 线索兜底）。
 * - `agent.session` 可用 → 直接用 `sessionOf` 的结果（source=agent.session）。
 * - 否则按 `sessionHints` 兜底；isSub 仍按 header 的 delegationDepth / parentSession 判。
 * - 一条线索都没有 → session=null（调用方必须留痕，不能静默 next）。
 */
export function resolveSession(exec, result) {
  const direct = sessionOf(exec)
  if (direct !== null) return { session: direct, source: 'agent.session', hint: null }
  const hints = sessionHints(exec, result)
  if (hints.length === 0) return { session: null, source: 'none', hint: null }
  const header = exec?.agent?.session?.header && typeof exec.agent.session.header === 'object'
    ? exec.agent.session.header
    : {}
  const depth = Number(header.delegationDepth ?? 0)
  const isSub = (Number.isFinite(depth) && depth > 0) || typeof header.parentSession === 'string'
  return {
    session: { id: hints[0].id, isSub, title: '', cwd: typeof header.cwd === 'string' ? header.cwd : '' },
    source: hints[0].source,
    hint: hints,
  }
}

function stateFor(sessionId) {
  let st = SESSIONS.get(sessionId)
  if (st === undefined) {
    if (SESSIONS.size >= SESSION_CAP) {
      const oldest = SESSIONS.keys().next()
      if (!oldest.done) SESSIONS.delete(oldest.value)
    }
    st = {
      denied: 0,
      diaryWritten: false,
      diaryFailed: false,
      gateUnavailable: false,
      compressSeen: 0,
      autoLine: false,
      // t1263：窗口计数——本窗口内已放行的压缩数 / 上次写日记的时刻 / 被拒后是否还没写。
      sinceDiary: 0,
      lastDiaryAt: 0,
      missPending: false,
      subSeen: 0,
    }
    SESSIONS.set(sessionId, st)
  }
  return st
}

// ---- t1263：持久化日志（[deny]/[miss]/[auto]/[sub]/[fail]/[rearm]） -------------
const LOG_QUEUES = new Map()

/** 追加一行到插件日志；失败只吞掉（日志不能影响主流程）。返回 Promise，测试可 await。 */
export function writePluginLog(cfg, tag, message) {
  const file = String(cfg?.logFile ?? DEFAULTS.logFile)
  const line = `${new Date().toISOString()}\t[${tag}]\t${message}\n`
  const prev = LOG_QUEUES.get(file) ?? Promise.resolve()
  const next = prev
    .catch(() => {})
    .then(async () => {
      await fsp.mkdir(dirname(file), { recursive: true })
      await fsp.appendFile(file, line, 'utf8')
    })
    .catch(() => {})
  LOG_QUEUES.set(file, next)
  return next
}

/** 测试/收尾用：等所有日志排空。 */
export async function flushPluginLogs() {
  await Promise.all([...LOG_QUEUES.values()].map((p) => p.catch(() => {})))
}

/**
 * t1263 门闩核心（纯函数，测试直接调）。
 *
 * 设计一句话：写日记后窗口关闭；当「窗口内又放了 N 次压缩」或「距上次日记 ≥ denyResetMs」
 * 时窗口重新武装，下一次压缩重新要求写日记——不再是「本会话写过一次就永久放行」。
 *
 * 返回 { action: 'allow'|'deny', reason, rearmed }：
 *  - allow/diary-written：本窗口已有日记且未到期；
 *  - allow/max-denies：本窗口已拒满 maxDenies 次，放行（fail-open）；
 *  - allow/rearmed：窗口刚重置，但重置只影响「下一次」——本次仍按新窗口判定（会 deny）；
 *  - deny：需要先写日记。
 */
export function decideGate(st, cfg, now = Date.now()) {
  let rearmed = false
  if (st.diaryWritten || st.diaryFailed) {
    const byCount = Number(st.sinceDiary) >= cfg.denyEveryN
    const byTime = Number(st.lastDiaryAt) > 0 && now - Number(st.lastDiaryAt) >= cfg.denyResetMs
    if (byCount || byTime) {
      st.diaryWritten = false
      st.diaryFailed = false
      st.denied = 0
      st.autoLine = false
      st.sinceDiary = 0
      st.lastDiaryAt = 0
      rearmed = true
    } else {
      return { action: 'allow', reason: 'diary-written', rearmed: false }
    }
  }
  if (Number(st.denied) >= cfg.maxDenies) {
    return { action: 'allow', reason: 'max-denies', rearmed }
  }
  return { action: 'deny', reason: 'diary-required', rearmed }
}

/** 窗口关闭（日记写成）：记时刻、清计数、清 miss。 */
export function markDiaryWritten(st, now = Date.now()) {
  st.diaryWritten = true
  st.diaryFailed = false
  st.sinceDiary = 0
  st.lastDiaryAt = now
  st.missPending = false
  st.denied = 0
}

/** 放行一次真实压缩后调用：推进窗口计数（到 N 就由 decideGate 重新武装）。 */
export function markCompressAllowed(st) {
  st.sinceDiary = Number(st.sinceDiary || 0) + 1
}


function pad2(n) { return String(n).padStart(2, '0') }

function ymd(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function hm(date) {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function oneLine(text, max = 60) {
  const flat = String(text ?? '').replace(/[\r\n]+/g, ' ').replace(/^[#>\-*\s]+/, '').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function shortId(sessionId) {
  const m = /^session-(.{8})/.exec(sessionId)
  return m !== null ? m[1] : sessionId.slice(0, 8)
}

/** 段格式见 research.md §3：二级标题 + 三条元信息 + 第一人称正文。 */
export function formatDiarySection({ now, content, ranges, block, session, title, headline }) {
  const meta = [
    `- 会话：${title || '未命名会话'} / session-${shortId(session?.id ?? '')}`,
    `- 折掉：${ranges && ranges.length > 0 ? ranges : (block ? `block ${block}` : '本轮对话')}`,
    `- 摘要首行：${headline || oneLine(content)}`,
  ]
  return `\n## ${hm(now)} 折前日记\n\n${meta.join('\n')}\n\n${content.trim()}\n`
}

function formatAutoLine({ now, note }) {
  return `- ${hm(now)} [auto] 本会话完成一次压缩，但没有折前日记${note ? `：${note}` : ''}\n`
}

async function acquireLock(lockPath) {
  const dir = dirname(lockPath)
  await fsp.mkdir(dir, { recursive: true })
  for (let attempt = 0; attempt < LOCK_RETRIES; attempt += 1) {
    try {
      const handle = await fsp.open(lockPath, 'wx')
      await handle.writeFile(`${process.pid} ${Date.now()}`)
      await handle.close()
      return async () => { await fsp.rm(lockPath, { force: true }).catch(() => {}) }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const st = await fsp.stat(lockPath)
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          await fsp.rm(lockPath, { force: true }).catch(() => {})
          continue
        }
      } catch { /* vanished between open and stat: retry */ }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS))
    }
  }
  throw new Error('memory lock is held by another writer（lock root: ' + (process.env.YU_MEMORY_ROOT || 'data/memory') + '）')
}

export async function appendDiary(cfg, payload) {
  const file = join(cfg.daysDir, `${ymd(payload.now)}.md`)
  await fsp.mkdir(cfg.daysDir, { recursive: true })
  const release = await acquireLock(cfg.lockPath)
  try {
    await fsp.appendFile(file, formatDiarySection({ ...payload, session: payload.session }), 'utf8')
  } finally {
    await release()
  }
  return file
}

async function appendAuto(cfg, payload) {
  const file = join(cfg.daysDir, `${ymd(payload.now)}.md`)
  await fsp.mkdir(cfg.daysDir, { recursive: true })
  const release = await acquireLock(cfg.lockPath)
  try {
    await fsp.appendFile(file, formatAutoLine(payload), 'utf8')
  } finally {
    await release()
  }
  return file
}

function withFailOpen(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('fold diary timed out'), { code: 'FOLD_DIARY_TIMEOUT' })), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function toRegistryTool(definition) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(definition.parameters || {})) {
    const s = spec && typeof spec === 'object' ? spec : {}
    const item = {}
    if (s.type) item.type = s.type
    if (s.description) item.description = s.description
    if (s.enum) item.enum = s.enum
    if (s.items) item.items = s.items
    if (s.default !== undefined) item.default = s.default
    properties[key] = item
    if (s.required === true) required.push(key)
  }
  return {
    ...definition,
    parameters: { type: 'object', properties, ...(required.length > 0 ? { required } : {}) },
  }
}

/**
 * t1007：本会话里 fold_diary 到底能不能调用？
 *
 * 两条官方判据（缺一条就会误判）：
 *   ① `ctx.tools.get('fold_diary', agent)` —— 可见性。agent 当 scope 时，restriction 层
 *      （`tools.restrict`，人设/子代理那套）会把被限制的工具解析成 undefined
 *      （`dsh-tools/lib/index.js:3091 view(scope).visible`）。
 *   ② `ctx.tools.guardReason(exec)` —— 可调用性。qq-tool-restrict 这类守卫不改可见性，
 *      只在调用时 deny（`qq-tool-restrict.mjs` 用 `ctx.tools.guard`），所以必须拿一条
 *      name='fold_diary' 的探针 exec 问一遍；返回字符串就是会被拒。
 * 任何一步抛错都按「可用」算：宁可多拦一次，也不因为探针坏了就永远不要求写日记。
 */
export function foldDiaryAvailability(ctx, exec) {
  const agent = exec?.agent
  try {
    if (typeof ctx?.tools?.get === 'function') {
      const definition = ctx.tools.get('fold_diary', agent)
      if (definition === undefined) {
        return { available: false, code: 'not-visible', reason: 'fold_diary 不在本会话的工具面里' }
      }
    }
  } catch { /* 探针坏了按可用算 */ }
  try {
    if (typeof ctx?.tools?.guardReason === 'function') {
      const probe = { name: 'fold_diary', arguments: {}, agent }
      const reason = ctx.tools.guardReason(probe)
      if (typeof reason === 'string' && reason.trim() !== '') {
        return { available: false, code: 'guard-denied', reason }
      }
    }
  } catch { /* 守卫抛错按可用算 */ }
  return { available: true, code: 'ok', reason: '' }
}

const DENY_REASON = (maxChars) =>
  `先调用 fold_diary 写一段 ${maxChars} 字以内的第一人称日记：我在追什么 / 当时怎么想 / 下次接什么，写完再重新 compress。`

export async function apply(ctx, rawConfig) {
  const cfg = cfgOf(rawConfig)
  const log = (level, message) => {
    try {
      const fn = ctx?.logger?.[level]
      if (typeof fn === 'function') fn.call(ctx.logger, `[fold-diary] ${message}`)
    } catch { /* 日志不能影响主流程 */ }
  }

  // ---- 1. fold_diary 工具 -------------------------------------------------
  const foldTool = buildFoldTool(ctx, cfg, log)

  try {
    const dispose = ctx.tools.register(foldTool)
    if (typeof dispose === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => () => { try { dispose() } catch { /* ignore */ } }, 'dsh-fold-diary: tool')
    }
  } catch (error) {
    log('warn', `fold_diary 注册失败：${error?.message ?? error}`)
  }

  // ---- 2. compress 前拦一刀（fail-open） ----------------------------------
  // t1072：同一 exec 只判定一次——插件级 ctx 与 agent.ctx 各挂一份时不会重复计数。
  const SEEN_EXEC = new WeakSet()
  const firstSight = (exec) => {
    if (exec === null || typeof exec !== 'object') return true
    if (SEEN_EXEC.has(exec)) return false
    SEEN_EXEC.add(exec)
    return true
  }

  const onPreExecute = (exec, next) => preExecuteHandler(env, exec, next)

  // ---- 3. compress 之后兜底一行（第三人称，标 auto） -----------------------
  const onPostExecute = (exec, result, next) => postExecuteHandler(env, exec, result, next)

  // ---- t1130：作用域路由兜底（用 Cordis 的 global 监听） ---------------------
  // 规则见 @deepseek-ai/dsh-scope/lib/index.js 的 `scopeTarget(base, key)`：
  //   监听器 ctx 若带 scope tag，只有 tag === key 或 tag 在 key 的 ancestors 上才收得到。
  // 插件 ctx 在 profile 层被打过 tag，队长的顶层会话不在它的子树里 → 插件级一律收不到：
  // 这解释了「成员靠 agent.ctx 挂上后能 deny，而 plugin-level 从未 deny 过任何顶层调用、也没有 [auto]」。
  // t1121 曾试图沿 `ctx.context` 找根，但 Cordis 的 Context 没有这个属性（父子是原型链，
  // Context.extend() = Object.create(parent)），循环一次没进，静默失效（t1124 判定）。
  // 正解：Cordis 的 dispatch 是 `hook.global || !filter || filter(...)`，带 { global: true }
  // 的监听器根本不参与 scope 过滤（cordis @10043 / dsh-scope @11044）。SEEN_EXEC 保证双路只判一次。
  ctx.on('tools/pre-execute', onPreExecute, { global: true })
  ctx.on('tools/post-execute', onPostExecute, { global: true })

  // t1099：`agent/created` 的载荷是 `{ agent, source, signal }`（见 @deepseek-ai/dsh-agent 的 announce），
  // t1072 这里直接把它当 agent 用，`agent.ctx` 恒为 undefined ——「按 agent 挂」那条路其实一次都没挂上。
  // 这里做两件事：① 正确解包载荷；② apply 时用 `ctx.agents.list()` 把「重启前就存在、不会再发 created」
  // 的 agent 一并补挂（恢复出来的队长会话正是这一类）。
  const HOOKED_AGENTS = new WeakSet()
  const HOOKED_IDS = new Set()
  /** 补挂「已经在跑」的 agent；没有列举 API 就明确留痕，不静默。quiet=true 只在真挂上时说话（定时器用）。 */

  // ---- t1109：一次性诊断（默认关） ----------------------------------------
  // 目的：把「队长会话为什么拿不到」判成三种互斥事实——①hasAgents=false（插件 ctx 没服务）、
  // ②hooked 上但仍无 deny（事件到不了该 agent）、③pid 不同（agent 在另一个进程）。
  const PROBE = cfg.probeAgents === true
  /**
   * t1109：兜底自愈——exec 上拿不到 agent 时，按线索去注册表里取；**只有 sessionId 完全一致才采用**。
   * 取到就现场挂钩子，让本次 compress 就能参与 deny；不一致只记日志、不采用（宁可漏一次，不拦错人）。
   */

  try {
    ctx.on('agent/created', (payload) => {
      const agent = normalizeAgent(payload)
      if (hookAgent(env, agent)) log('info', `已按 agent.ctx 挂钩子：${agentSessionId(agent)}`)
    })
  } catch (error) {
    log('warn', `agent/created 监听注册失败（只能靠插件级 ctx 与启动时补挂）：${error?.message ?? error}`)
  }
  // t1099：重启恢复的会话不会再触发 agent/created，这里补一次。
  const env = { ctx, cfg, log, PROBE, HOOKED_AGENTS, HOOKED_IDS, SEEN_EXEC, firstSight, onPreExecute, onPostExecute, hookAgent, hookLiveAgents, probe, agentBrief, probeAgents, healForExec, normalizeAgent, agentSessionId, warnGateOnce, sessionOf, sessionHints, resolveSession, describeExec, stateFor, writePluginLog, decideGate, markCompressAllowed, foldDiaryAvailability, DENY_REASON }
  const hookedAtApply = hookLiveAgents(env, 'apply')
  // t1109：apply 时立刻写一行诊断（只在 probeAgents 打开时）。
  probeAgents(env, 'apply')

  // t1106：GUI 恢复的队长会话，恢复发生在插件 apply 之前，那个 resume 的 created 插件收不到；
  // 之后它也不会被重新创建/再发 created —— 两种时机都靠不住，所以定时做「差集补挂」。
  // 去重靠 HOOKED_IDS/HOOKED_AGENTS，每轮只挂新出现的，重复调用是幂等的。
  const HOOK_TIMER_MS = Number(cfg?.hookTimerMs) > 0 ? Number(cfg.hookTimerMs) : 5000
  const NOAGENT_WARN_MS = Number(cfg?.noAgentWarnMs) > 0 ? Number(cfg.noAgentWarnMs) : 30000
  const startedAt = Date.now()
  let hookedEver = hookedAtApply > 0 || HOOKED_IDS.size > 0
  let noAgentWarned = false
  let probeTimerOnce = false
  const timer = setInterval(() => {
    const hooked = hookLiveAgents(env, 'timer', true)
    if (hooked > 0) hookedEver = true
    // t1109：定时器第一次触发时再写一行（看「迟到回来的 agent 到底在不在 list 里」）。
    if (!probeTimerOnce) {
      probeTimerOnce = true
      probeAgents(env, 'timer#1')
    }
    if (!hookedEver && !noAgentWarned && Date.now() - startedAt >= NOAGENT_WARN_MS) {
      noAgentWarned = true
      log(
        'warn',
        `hook:noagents 启动 ${Math.round((Date.now() - startedAt) / 1000)} 秒内一个 agent 都没挂上（HOOKED_IDS=0），` +
          '这个进程里的 compress 不会参与拒绝/兜底；检查 ctx.agents.list 与 agent.ctx',
      )
    }
  }, HOOK_TIMER_MS)
  if (typeof timer.unref === 'function') timer.unref()
  ctx.effect(
    () => () => {
      try { clearInterval(timer) } catch { /* ignore */ }
    },
    'dsh-fold-diary: hook timer',
  )
}

function normalizeAgent(payload) {
  return (payload?.agent !== undefined ? payload.agent : payload)
}

function agentSessionId(agent) {
  const {  } = env
  const sid = agent?.session?.id
  if (typeof sid === 'string' && sid !== '') return sid
  return typeof agent?.id === 'string' ? agent.id : '(no id)'
}

function hookAgent(env, agent) {
  const { ctx, log, HOOKED_AGENTS, HOOKED_IDS, onPreExecute, onPostExecute, agentSessionId, warnGateOnce } = env
  if (agent === undefined || agent === null) return false
  const sid = agentSessionId(agent)
  try {
    const actx = agent.ctx
    if (actx === undefined || actx === null || typeof actx.on !== 'function') {
      warnGateOnce(log, `hook:noctx:${sid}`, `agent ${sid} 没有可用 ctx，无法按 agent 挂钩子（只能靠插件级 ctx）`)
      return false
    }
    if (HOOKED_AGENTS.has(agent) || HOOKED_IDS.has(sid)) return false
    HOOKED_AGENTS.add(agent)
    HOOKED_IDS.add(sid)
    actx.on('tools/pre-execute', onPreExecute)
    actx.on('tools/post-execute', onPostExecute)
    return true
  } catch (error) {
    log('warn', `按 agent.ctx 挂钩子失败（${sid}）：${error?.message ?? error}`)
    return false
  }
}

function hookLiveAgents(env, reason, quiet = false) {
  const { ctx, log, hookAgent, warnGateOnce } = env
  let list
  try {
    const svc = ctx.agents
    if (svc === undefined || svc === null || typeof svc.list !== 'function') {
      warnGateOnce(log, 'hook:noapi', `ctx.agents.list 不可用（${reason}），重启恢复的会话只能靠插件级 ctx：${typeof svc}`)
      return 0
    }
    list = svc.list()
  } catch (error) {
    warnGateOnce(log, 'hook:listfail', `列举现有 agent 失败（${reason}）：${error?.message ?? error}`)
    return 0
  }
  if (!Array.isArray(list)) {
    warnGateOnce(log, 'hook:notarray', `ctx.agents.list 返回非数组（${reason}）：${typeof list}`)
    return 0
  }
  let hooked = 0
  for (const agent of list) if (hookAgent(agent)) hooked += 1
  if (hooked > 0 || !quiet) log('info', `补挂现有 agent ${hooked}/${list.length}（${reason}）`)
  return hooked
}

function probe(env, line) {
  const { cfg, PROBE } = env
  if (!PROBE) return
  try {
    void fsp.appendFile(cfg.probeFile, `${new Date().toISOString()} ${line}\n`, 'utf8').catch(() => {})
  } catch { /* 诊断坏了绝不影响插件 */ }
}

function agentBrief(agent) {
  const sid = agentSessionId(agent)
  const nm = typeof agent?.name === 'string' && agent.name !== '' ? agent.name : ''
  const usable = agent?.ctx !== undefined && agent?.ctx !== null && typeof agent?.ctx?.on === 'function'
  return `${sid}${nm ? `(${nm})` : ''} ctx=${usable ? 'yes' : 'no'}`
}

function probeAgents(env, reason) {
  const { ctx, PROBE, HOOKED_IDS, probe, agentBrief } = env
  if (!PROBE) return
  let hasAgents = false
  let listCount = '-'
  let rootsCount = '-'
  let rows = []
  try {
    const svc = ctx.agents
    hasAgents = svc !== undefined && svc !== null
    if (hasAgents && typeof svc.list === 'function') {
      const list = svc.list()
      if (Array.isArray(list)) {
        listCount = String(list.length)
        rows = list.map(agentBrief)
      } else listCount = `not-array:${typeof list}`
    }
    if (hasAgents && typeof svc.roots === 'function') {
      const roots = svc.roots()
      rootsCount = Array.isArray(roots) ? String(roots.length) : `not-array:${typeof roots}`
    }
  } catch (error) {
    rows = [`probe-error:${error?.message ?? error}`]
  }
  let ctxSession = null
  try { ctxSession = typeof ctx.session?.id === 'string' ? ctx.session.id : null } catch { ctxSession = null }
  probe(
    `[agents:${reason}] pid=${process.pid} hasAgents=${hasAgents} list=${listCount} roots=${rootsCount} ` +
      `ctxSession=${ctxSession ?? 'null'} hookedIds=${HOOKED_IDS.size} members=[${rows.join(' | ')}]`,
  )
}

function healForExec(env, exec, resolved) {
  const { ctx, hookAgent, probe } = env
  try {
    if (typeof ctx?.agents?.get !== 'function') {
      probe('[heal] skip=no-agents.get')
      return null
    }
    const wanted = []
    for (const h of Array.isArray(resolved?.hint) ? resolved.hint : []) {
      if (typeof h?.id === 'string' && h.id !== '' && !wanted.includes(h.id)) wanted.push(h.id)
    }
    if (wanted.length === 0) {
      probe('[heal] skip=no-hint')
      return null
    }
    for (const id of wanted) {
      let agent
      try { agent = ctx.agents.get(id) } catch (error) { probe(`[heal] get(${id}) error=${error?.message ?? error}`); continue }
      if (agent === undefined || agent === null || typeof agent !== 'object') {
        probe(`[heal] ${id} not-in-registry`)
        continue
      }
      const actualSid = agent?.session?.id
      if (actualSid !== id) {
        probe(`[heal] wanted=${id} actual=${String(actualSid)} sameId=false -> 不采用`)
        continue
      }
      const hookedNow = hookAgent(agent)
      probe(`[heal] sid=${id} sameId=true hooked=${hookedNow ? 'now' : 'already'}`)
      return agent
    }
  } catch (error) {
    probe(`[heal] error=${error?.message ?? error}`)
  }
  return null
}

function buildFoldTool(ctx, cfg, log) {
  return toRegistryTool({
    name: 'fold_diary',
    description:
      '压缩（compress）之前写一段第一人称日记，追加到 <MEMORY_DAYS_DIR>/<今天>.md。' +
      '写清三件事：我在追什么、当时怎么想、下次接什么。content 必填（≤maxChars）；' +
      'ranges 可填要折掉的 mNNNNN 区间，block 可填块 id。',
    parameters: {
      content: { type: 'string', required: true, description: '第一人称正文（≤400 字）' },
      ranges: { type: 'string', description: '要折掉的区间，如 m00150–m00220（可选）' },
      block: { type: 'string', description: '块 id，如 b17（可选）' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          file: { type: 'string' },
          chars: { type: 'number' },
          reason: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `折前日记已写入 ${value.file}（${value.chars} 字）。现在可以重新 compress。`
          : `折前日记没写成（${value.reason ?? 'unknown'}），压缩已放行，直接重新 compress 即可。`,
      }],
    },
    async execute(args, exec) {
      const session = sessionOf(exec)
      if (session === null) {
        return { ok: false, reason: 'no session on this tool call' }
      }
      const content = String(args?.content ?? '').trim()
      if (content === '') return { ok: false, reason: 'content is empty' }
      const availability = foldDiaryAvailability(ctx, exec)
      if (!availability.available) {
        // 正常走不到这里（守卫会先拒）；万一探针与守卫不一致，也别让模型陷入「写了还不行」。
        return { ok: false, reason: `fold_diary 在本会话不可用（${availability.code}）：${availability.reason}；压缩已放行，可直接 compress` }
      }
      const st = stateFor(session.id)
      const clipped = content.length > cfg.maxChars ? content.slice(0, cfg.maxChars) : content
      const now = new Date()
      try {
        const file = await withFailOpen(appendDiary(cfg, {
          now,
          content: clipped,
          ranges: typeof args?.ranges === 'string' ? args.ranges : '',
          block: typeof args?.block === 'string' ? args.block : '',
          session,
          title: session.title,
          headline: oneLine(clipped),
        }), cfg.failOpenMs)
        markDiaryWritten(st, Date.now())
        log('info', `diary written for ${session.id} at ${file}`)
        await writePluginLog(cfg, 'diary', `session=${session.id} chars=${clipped.length} file=${file}`)
        return { ok: true, file, chars: clipped.length }
      } catch (error) {
        st.diaryFailed = true
        st.missPending = true
        log('warn', `diary write failed for ${session.id}: ${error?.message ?? error}（压缩将放行）`)
        await writePluginLog(cfg, 'fail', `session=${session.id} error=${error?.code ?? ''}:${error?.message ?? error}`)
        return { ok: false, reason: error?.code === 'FOLD_DIARY_TIMEOUT' ? 'timeout' : String(error?.message ?? error) }
      }
    },
  })
}

async function preExecuteHandler(env, exec, next) {
  const { ctx, cfg, log, PROBE, HOOKED_IDS, firstSight, probe, sessionOf, sessionHints, resolveSession, healForExec, warnGateOnce, describeExec, stateFor, writePluginLog, decideGate, markCompressAllowed, foldDiaryAvailability, DENY_REASON } = env
  try {
    if (!cfg.enabled) return next()
    // t1109：探针开时，每个工具都记一行——「这个 session 上 pre-execute 到底触发没有」是判 ②/③ 的关键。
    if (PROBE) {
      const seen = sessionOf(exec)
      const hintId = sessionHints(exec)[0]?.id ?? '(none)'
      probe(env, 
        `[pre] sid=${seen?.id ?? '(null)'} hint=${hintId} tool=${String(exec?.name ?? '')} ` +
          `execAgent=${exec?.agent === undefined ? 'no' : 'yes'} hooks=${HOOKED_IDS.size}`,
      )
    }
    if (exec?.name !== 'compress') return next()
    if (!firstSight(exec)) return next()
    let resolved = resolveSession(exec)
    let healedAgent = null
    // t1109：拿不到 agent.session 时，去注册表按线索取一次；身份完全一致才采用并现场挂钩。
    if (resolved.session === null || resolved.source !== 'agent.session') {
      const healed = healForExec(exec, resolved)
      if (healed !== null) {
        const healedSession = sessionOf({ agent: healed })
        if (healedSession !== null) {
          healedAgent = healed
          resolved = { session: healedSession, source: 'agent.session', hint: resolved.hint, healed: true }
        }
      }
    }
    const session = resolved.session
    if (session === null) {
      // t1072：以前这里静默 next()，顶层 QQ 会话因此「15 次压缩 0 条记录」。
      warnGateOnce(log, 'pre:null', `pre-execute 拿不到会话，compress 未拦截（${describeExec(exec)}）——若这条在顶层会话里出现，说明 exec.agent.session 确实不在`)
      return next()
    }
    if (resolved.source !== 'agent.session') {
      // 线索只够「留痕」，不够「拦」：拿不到 agent 就探不到 fold_diary 可不可用，
      // 硬拦可能把一个本来正常的子会话卡死。这里放行，交给 post 留 [auto]。
      warnGateOnce(
        log,
        `pre:hint:${session.id}`,
        `sessionOf 拿不到会话，改用线索 ${resolved.source} 兜底为 ${session.id}（${describeExec(exec)}）；放行压缩，只留痕`,
      )
      return next()
    }
    if (session.isSub) {
      // t1263：子会话仍然不拦（拦了也可能没有 fold_diary 工具面），但必须留痕，不再静默放行。
      const sub = stateFor(`sub:${session.id}`)
      sub.subSeen += 1
      await writePluginLog(
        cfg,
        'sub',
        `compress sub-session=${session.id} n=${sub.subSeen} title=${session.title || '-'}`,
      )
      return next()
    }
    const st = stateFor(session.id)
    st.compressSeen += 1
    // t1263：门闩按「N 次压缩 / 30 分钟」重新武装，不再是一写永逸。
    const gate = decideGate(st, cfg)
    if (gate.rearmed) {
      await writePluginLog(cfg, 'rearm', `session=${session.id} compressSeen=${st.compressSeen}`)
    }
    // 上一个 deny 迟迟没换来日记，这次压缩又来了 → 记一行 [miss]，让「拒了但没写」可查。
    if (st.missPending && !st.diaryWritten) {
      await writePluginLog(cfg, 'miss', `session=${session.id} denied-but-no-diary compressSeen=${st.compressSeen}`)
      st.missPending = false
    }
    if (gate.action === 'allow') {
      if (gate.reason === 'max-denies') {
        log('warn', `session ${session.id} 本窗口已被拦 ${st.denied} 次，自动放行压缩`)
        await writePluginLog(cfg, 'skip', `session=${session.id} max-denies=${st.denied}`)
      }
      markCompressAllowed(st)
      return next()
    }
    // t1007：写不了日记的会话（QQ 精简工具面等）不能把 compress 卡死——直接放行。
    // t1109：自愈时按「注册表里那个 agent」探工具面（工具面是 per-agent 的）。
    const availability = foldDiaryAvailability(ctx, healedAgent !== null ? { agent: healedAgent } : exec)
    if (!availability.available) {
      st.gateUnavailable = true
      log('warn', `fold_diary 不可用（${availability.code}: ${availability.reason}），放行 compress for ${session.id}`)
      await writePluginLog(cfg, 'skip', `session=${session.id} unavailable=${availability.code}`)
      markCompressAllowed(st)
      return next()
    }
    st.denied += 1
    st.missPending = true
    log('info', `deny compress #${st.denied} for ${session.id}`)
    await writePluginLog(
      cfg,
      'deny',
      `compress session=${session.id} n=${st.denied}/${cfg.maxDenies} sinceDiary=${st.sinceDiary}`,
    )
    return { kind: 'deny', reason: DENY_REASON(cfg.maxChars) }
  } catch (error) {
    log('warn', `pre-execute 判定失败，放行：${error?.message ?? error}`)
    await writePluginLog(cfg, 'error', `pre-execute ${error?.message ?? error}`)
    return next()
  }
}

async function postExecuteHandler(env, exec, result, next) {
  const { cfg, log, firstSight, sessionOf, resolveSession, warnGateOnce, describeExec, stateFor, writePluginLog } = env
  try {
    if (exec?.name === 'compress' && result?.isError === true) {
      await writePluginLog(cfg, 'fail', `compress failed session=${sessionOf(exec)?.id ?? 'no-session'}`)
      return next()
    }
    if (!cfg.enabled || exec?.name !== 'compress') return next()
    if (!firstSight(exec)) return next()
    const resolved = resolveSession(exec, result)
    if (resolved.session !== null && resolved.session.isSub) {
      // t1263：子会话不写 days，但必须留痕（[sub-auto]），不再无声通过。
      const sub = stateFor(`sub:${resolved.session.id}`)
      sub.subSeen += 1
      await writePluginLog(
        cfg,
        'sub-auto',
        `compress done sub-session=${resolved.session.id} n=${sub.subSeen} result=${result?.isError === true ? 'error' : 'ok'}`,
      )
      return next()
    }
    // t1072：兜底不再只依赖 exec.agent.session。会话线索全无时用进程级键，
    // 保证「顶层会话压缩过」这件事至少留一行痕，而不是静默。
    const sessionKey = resolved.session?.id ?? 'no-session'
    if (resolved.session === null) {
      warnGateOnce(log, 'post:null', `post-execute 拿不到会话，仍按进程级键写 [auto]（${describeExec(exec)}）`)
    } else if (resolved.source !== 'agent.session') {
      warnGateOnce(
        log,
        `post:hint:${sessionKey}`,
        `[auto] 用的会话来自线索 ${resolved.source}（${sessionKey}），不是 exec.agent.session`,
      )
    }
    const st = stateFor(sessionKey)
    if (st.diaryWritten || st.autoLine) return next()
    const note = oneLine(typeof result?.content?.[0]?.text === 'string' ? result.content[0].text : '', 40)
    await withFailOpen(appendAuto(cfg, { now: new Date(), note }), cfg.failOpenMs).catch(() => {})
    st.autoLine = true
    log('info', `[auto] 兜底已写（session=${sessionKey}, source=${resolved.source}）`)
    await writePluginLog(cfg, 'auto', `session=${sessionKey} source=${resolved.source} note=${note || '-'}`)
  } catch (error) {
    log('warn', `post-execute 兜底失败：${error?.message ?? error}`)
    await writePluginLog(cfg, 'error', `post-execute ${error?.message ?? error}`)
  }
  return next()
}

/** 测试入口：不经过宿主也能验判定与写盘格式。 */
export const __internals = {
  cfgOf,
  sessionOf,
  foldDiaryAvailability,
  stateFor,
  formatDiarySection,
  formatAutoLine,
  appendDiary,
  appendAuto,
  withFailOpen,
  oneLine,
  SESSIONS,
  // t1263：门闩与日志（测试直接调纯函数，不经过宿主）。
  decideGate,
  markDiaryWritten,
  markCompressAllowed,
  writePluginLog,
  flushPluginLogs,
  SESSIONS_CAP: SESSION_CAP,
}
