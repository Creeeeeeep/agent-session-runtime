/**
 * dsh-research-probe —— 只记不拦的研究探针（t496）。
 *
 * 监听每个工具的调用（`ctx.tools.guard`，只观察）：
 *   - 搜索类调用 → 记 { kind: "search" }，并记下该会话的「最近搜索时刻」；
 *   - 动手类调用 → 看最近 windowMin 内有没有搜索，记 { kind: "action", searched, gapMin }。
 * 事件只追加到 `$DSH_HOME/research-probe/events.jsonl`；guard **永远返回 undefined**（放行）。
 *
 * 开关：`$DSH_HOME/research-probe/config.json`（缺省不存在 = 零行为；enabled !== true 同样零行为）。
 * 每次调用只 stat 一次配置（~10µs），改动立即生效；enabled 改 false 后下一拍起不再记。
 *
 * 不碰：config、L0、structured、judge、任何工具的返回；不阻塞调用（写盘走 setImmediate）。
 */
import fs from 'node:fs'
import { readConfig, pathsOf } from './lib/config.mjs'
import { classify } from './lib/classify.mjs'
import { appendLine, readRecent } from './lib/journal.mjs'
import { createProbe } from './lib/observe.mjs'

export const name = 'dsh-research-probe'
export const inject = ['tools']

const LOG_PREFIX = '[dsh-research-probe]'
const CONFIG_CHECK_EVERY = 1

function makeLog(paths) {
  return (line) => {
    const text = `${LOG_PREFIX} ${line}`
    try {
      fs.mkdirSync(paths.dir, { recursive: true })
      const st = fs.existsSync(paths.log) ? fs.statSync(paths.log) : null
      if (st && st.size > 1024 * 1024) fs.writeFileSync(paths.log, '')
      fs.appendFileSync(paths.log, `${new Date().toISOString()} ${text}${String.fromCharCode(10)}`)
    } catch {
      /* 日志失败不影响主流程 */
    }
  }
}

/** 会话 id：`session.id` 是权威，老形状退回 agent.id。 */
function sessionIdOf(agent) {
  const id = agent && agent.session && agent.session.id
  if (typeof id === 'string' && id !== '') return id
  const fallback = agent && agent.id
  return typeof fallback === 'string' && fallback !== '' ? fallback : null
}

/** 成员名（有就用，没有写 null）。 */
function memberOf(agent) {
  if (!agent) return null
  const direct = agent.name || agent.member || agent.memberName
  if (typeof direct === 'string' && direct) return direct
  const header = agent.session && agent.session.header
  const fromHeader = header && (header.member || header.memberName)
  return typeof fromHeader === 'string' && fromHeader ? fromHeader : null
}

export function apply(ctx) {
  const paths = pathsOf()
  const log = makeLog(paths)

  let loaded = readConfig()
  if (!loaded.config.enabled) {
    // 零行为：连日志都不写（规范要求）。只在内存里留一个空守卫，保证调用不受影响。
    return
  }
  if (loaded.error) log(`配置读不出，按默认关处理：${loaded.error}`)

  let config = loaded.config
  let lastConfigStamp = safeStamp(paths.config)
  let probe = null

  function boot() {
    const warmRows = readRecent(paths.events, 5000)
    probe = createProbe({ config, journal: { append: (line) => appendLine(paths.events, line) }, log, warmRows })
    log(`已启动：windowMin=${config.windowMin}，热身 ${warmRows.length} 行`)
  }

  function safeStamp(file) {
    try {
      const st = fs.statSync(file)
      return `${st.mtimeMs}:${st.size}`
    } catch {
      return 'missing'
    }
  }

  try {
    boot()
  } catch (error) {
    log(`启动失败，探针停用（不影响任何调用）：${error && error.message ? error.message : error}`)
    return
  }

  let calls = 0

  /** 每次调用 stat 一眼配置（很便宜）；关掉后立刻停记。 */
  function refreshConfig() {
    calls += 1
    if (calls % CONFIG_CHECK_EVERY !== 0) return
    const stamp = safeStamp(paths.config)
    if (stamp === lastConfigStamp) return
    lastConfigStamp = stamp
    const next = readConfig()
    if (!next.config.enabled) {
      probe = null
      log('开关已关闭：停止记录（行为与未安装一致）')
      return
    }
    if (next.error) {
      log(`新配置读不出，保留旧配置：${next.error}`)
      return
    }
    config = next.config
    try {
      boot()
    } catch (error) {
      log(`重载失败：${error && error.message ? error.message : error}`)
    }
  }

  ctx.effect(
    () =>
      ctx.tools.guard((exec) => {
        // —— 只观察，不决策：无论发生什么，最终都返回 undefined（放行）——
        try {
          refreshConfig()
          if (!probe) return undefined
          const hit = classify(exec, config)
          if (!hit || !hit.kind) return undefined
          const agent = exec && exec.agent
          const sessionId = sessionIdOf(agent)
          const member = memberOf(agent)
          const tool = String((exec && (exec.name || exec.tool)) || '')
          if (hit.kind === 'search') probe.search(sessionId, member, tool)
          else probe.action(sessionId, member, tool)
        } catch (error) {
          try {
            log(`观测异常，已放行：${error && error.message ? error.message : error}`)
          } catch {
            /* 连日志都失败就算了 */
          }
        }
        return undefined
      }),
    'dsh-research-probe: observe-only guard'
  )
}
