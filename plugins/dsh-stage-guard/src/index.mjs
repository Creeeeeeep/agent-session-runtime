// 插件入口：把「舞台自启 + 守护」接到宿主生命周期上。
//
// 为什么放在插件里而不是 stage-app 自己：舞台进程一旦崩了，它没法自己把自己拉起来；
// 宿主是长期在场的那个，所以由它托管最稳。插件只负责「存活」，不碰舞台协议与渲染。
import { createGuard } from './guard.mjs'

export const name = 'dsh-stage-guard'

function truthy(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const text = String(value).trim().toLowerCase()
  if (['0', 'false', 'off', 'no', 'disabled'].includes(text)) return false
  if (['1', 'true', 'on', 'yes', 'enabled'].includes(text)) return true
  return fallback
}

/** 兼容两种写法：顶层 {enabled,spawnWindow} 与嵌套 stageGuard。 */
export function readConfig(rawConfig = {}, env = process.env) {
  const nested = rawConfig?.stageGuard && typeof rawConfig.stageGuard === 'object' ? rawConfig.stageGuard : {}
  const merged = { ...rawConfig, ...nested }
  const config = {
    enabled: truthy(env.STAGE_GUARD_ENABLED, truthy(merged.enabled, true)),
    spawnWindow: truthy(env.STAGE_GUARD_WINDOW, truthy(merged.spawnWindow, true)),
    // 默认 false：DSH 退出不带走舞台。
    reapOnExit: truthy(env.STAGE_GUARD_REAP, truthy(merged.reapOnExit, false)),
  }
  for (const key of ['stageAppDir', 'stagewinDir', 'nodeExe', 'logDir']) {
    if (merged[key]) config[key] = String(merged[key])
  }
  for (const key of ['stagePort', 'windowPort', 'intervalMs', 'probeTimeoutMs', 'serverReadyMs', 'windowReadyMs', 'maxConsecutiveFailures']) {
    const value = Number(merged[key])
    if (Number.isFinite(value) && value > 0) config[key] = value
  }
  if (typeof merged.log === 'function') config.log = merged.log
  return config
}

export async function apply(ctx, rawConfig = {}) {
  const config = readConfig(rawConfig)
  const guard = createGuard(config)
  const logger = ctx?.logger ?? null

  let started = { started: false, reason: 'unknown' }
  try {
    started = await guard.start()
  } catch (error) {
    guard.log('boot-error', String(error?.message || error))
    logger?.warn?.(`[stage-guard] 启动失败：${error?.message ?? error}`)
  }

  if (started.started) {
    logger?.info?.(`[stage-guard] 已接管舞台（${guard.cfg.stageAppDir} → ${guard.cfg.stagePort}，窗口 ${guard.cfg.spawnWindow ? '开' : '关'}），日志 ${guard.cfg.logDir}/guard.log`)
  } else {
    logger?.info?.(`[stage-guard] 未启动守护：${started.reason}`)
  }

  // 宿主卸载时：默认**不**回收舞台（reapOnExit=false），只清锁与写收尾日志。
  const dispose = () => {
    try {
      const killed = guard.stop('ctx.dispose')
      if (killed.length) logger?.info?.(`[stage-guard] 已停止守护并回收 ${killed.join(', ')}`)
      else logger?.info?.(`[stage-guard] 守护退出；舞台保持运行（reapOnExit=${guard.cfg.reapOnExit ? 'true' : 'false'}）`)
    } catch { /* 收尾不抛 */ }
  }
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => dispose(), 'dsh-stage-guard: watchdog')
  }
  return dispose
}
