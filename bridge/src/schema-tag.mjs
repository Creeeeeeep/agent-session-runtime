// Original work in this repository (MIT).

// t495 B8：行级格式版本的唯一读写入口。
// 规则（见 docs/format-versions.md）：旧行不补不改；新写入的行带 schemaVersion；
// 读取端缺字段一律当 v1，不报错、不丢弃、不改写。
import fs from 'node:fs';
import path from 'node:path';

export const SCHEMA_VERSION = 1;

/**
 * 读取一行的格式版本。集中在这一处，别散落在各调用方。
 * - 正数（1 / 1.0）→ 取整
 * - "1" / "v1" → 1
 * - 缺失、null、坏值 → 1（旧行语义）
 * 永不抛错。
 */
export function readSchemaVersion(row) {
  if (!row || typeof row !== 'object') return SCHEMA_VERSION;
  const raw = row.schemaVersion;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.trunc(raw);
  if (typeof raw === 'string') {
    const m = raw.trim().match(/^v?(\d+)$/i);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return SCHEMA_VERSION;
}

/**
 * 开关：memoryCard.schemaTag.enabled，默认 true；BRIDGE_SCHEMA_TAG=0/off/false 关闭。
 * 关闭时新行不带字段（与改前的行格式逐字节一致）。
 */
export function readSchemaTag({ memoryDir, configPath } = {}) {
  const env = String(process.env.BRIDGE_SCHEMA_TAG ?? '').trim().toLowerCase();
  if (env === '0' || env === 'off' || env === 'false' || env === 'no') return { enabled: false, source: 'env' };
  if (env === '1' || env === 'on' || env === 'true' || env === 'yes') return { enabled: true, source: 'env' };
  const candidates = [
    configPath,
    String(process.env.BRIDGE_CONFIG_PATH || '').trim(),
    memoryDir ? path.resolve(memoryDir, '../../../config.json') : '',
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      const item = cfg?.memoryCard?.schemaTag;
      if (item && item.enabled === false) return { enabled: false, source: file };
    } catch { /* 配置坏了就按默认开，不影响写入 */ }
  }
  return { enabled: true, source: 'default' };
}

/**
 * 给新写入的行补 schemaVersion（只补一次，已有字段不覆盖）。
 * enabled=false 时原样返回，保证关闭开关后与改前逐字节一致。
 */
export function withSchemaVersion(record, { enabled = true } = {}) {
  if (!enabled || !record || typeof record !== 'object') return record;
  if (Object.prototype.hasOwnProperty.call(record, 'schemaVersion')) return record;
  return { ...record, schemaVersion: SCHEMA_VERSION };
}
