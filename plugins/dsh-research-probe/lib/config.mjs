/**
 * dsh-research-probe 的配置与路径（t496）。
 *
 * 开关文件 `~/.dsh/research-probe/config.json`（$DSH_HOME 优先）：
 *   { enabled: true, windowMin: 30, reportEveryN: 0, searchPatterns?: string[], actionTools?: string[] }
 * 文件不存在 / JSON 坏 / enabled !== true → 插件零行为（不记、不写日志）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULTS = {
  enabled: false,        // 缺省关：没有 config 文件时装了也不做事
  windowMin: 30,         // 看多少分钟以内的搜索
  reportEveryN: 0,       // >0 时每 N 次动手往 probe.log 写一行汇总
  searchPatterns: [],    // 额外搜索类工具（正则字符串）
  actionTools: [],       // 额外动手类工具名
};

/** $DSH_HOME（宿主注入）或 ~/.dsh。 */
export function probeHome(env = process.env) {
  const home = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME : path.join(os.homedir(), '.dsh');
  return path.join(home, 'research-probe');
}

export const pathsOf = (env = process.env) => {
  const dir = probeHome(env);
  return {
    dir,
    config: path.join(dir, 'config.json'),
    events: path.join(dir, 'events.jsonl'),
    log: path.join(dir, 'probe.log'),
  };
};

export function normalizeConfig(raw) {
  const out = { ...DEFAULTS };
  if (!raw || typeof raw !== 'object') return out;
  if (raw.enabled === true) out.enabled = true;
  const w = Number(raw.windowMin);
  if (Number.isFinite(w) && w > 0) out.windowMin = Math.min(24 * 60, Math.floor(w));
  const n = Number(raw.reportEveryN);
  if (Number.isFinite(n) && n >= 0) out.reportEveryN = Math.min(1000, Math.floor(n));
  if (Array.isArray(raw.searchPatterns)) out.searchPatterns = raw.searchPatterns.filter((s) => typeof s === 'string' && s.trim()).slice(0, 50);
  if (Array.isArray(raw.actionTools)) out.actionTools = raw.actionTools.filter((s) => typeof s === 'string' && s.trim()).slice(0, 100);
  return out;
}

/** 读配置；永不抛。missing=true 表示文件不存在。 */
export function readConfig(env = process.env) {
  const p = pathsOf(env).config;
  try {
    const text = fs.readFileSync(p, 'utf8');
    const cfg = normalizeConfig(JSON.parse(text));
    return { config: cfg, path: p, missing: false, error: null };
  } catch (error) {
    const missing = error && error.code === 'ENOENT';
    return { config: { ...DEFAULTS }, path: p, missing, error: missing ? null : String((error && error.message) || error) };
  }
}
