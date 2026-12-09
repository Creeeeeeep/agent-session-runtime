// dsh-report-discipline：把 Deep_PTC 预设里「汇报纪律」那三句常驻进系统提示。
// 只调用 ctx.systemPrompt.section()，不注册工具、不改工具面、不引入 run_code。
import { DISCIPLINE_META, DISCIPLINE_TEXT } from './discipline.mjs'

export const name = 'dsh-report-discipline'
export const inject = ['systemPrompt']

export const DEFAULTS = { enabled: true, order: 150 }
export const SECTION_NAME = 'rule:report-discipline'

function truthy(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const s = String(value).trim().toLowerCase()
  if (['0', 'false', 'off', 'no'].includes(s)) return false
  if (['1', 'true', 'on', 'yes'].includes(s)) return true
  return fallback
}

export function readConfig(config, env = process.env) {
  const merged = { ...DEFAULTS, ...(config ?? {}) }
  return {
    enabled: truthy(env.REPORT_DISCIPLINE, truthy(merged.enabled, DEFAULTS.enabled)),
    order: Number.isFinite(Number(merged.order)) ? Number(merged.order) : DEFAULTS.order,
  }
}

export function apply(ctx, config) {
  const cfg = readConfig(config)
  if (!cfg.enabled) {
    ctx.logger?.info?.('[report-discipline] 已关闭（enabled=false / REPORT_DISCIPLINE=0），不追加任何文本')
    return () => {}
  }
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: cfg.order,
    interpolate: false,
    text: DISCIPLINE_TEXT,
  })
  ctx.logger?.info?.(`[report-discipline] 已追加 ${DISCIPLINE_TEXT.length} 字符（来源 ${DISCIPLINE_META.package}）`)
  return () => {}
}
