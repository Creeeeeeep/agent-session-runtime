// Original work in this repository (MIT).

// 结构化记忆（按人分卡 + 三层）读写与注入渲染。
// 真源：memory/structured.jsonl；人卡：memory/cards/*.md（由真源生成，注入时可不用）。
// 设计见 memory-structure-plan.md（t241）。默认不启用，由 memoryCard.structured 控制。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyLifecycle, dueReminderLines, loadTraits, personForKey, traitLineFor } from './memory-ledger.js';
import { appendJsonl, readJsonlSafe, readBadCount } from './atomic-jsonl.mjs';
import { rewriteAppendJsonlLocked } from './jsonl-append.mjs';
import { truncateSafe } from './truncate-safe.mjs';
import { logEvidenceMiss } from './evidence-miss.mjs';
import { judgeWrite } from './memory-write-gate.mjs';
// t362: 治理字段只读接入（shadow 模式，默认不隐藏任何条目）。
import { planFactShadow, governanceSummary, governanceFields } from './governance.mjs';
// t461：最近块的机械分类（life/work/proc/unknown），渲染与审计共用同一份规则。
import { classifyRecent, RECENT_CATEGORIES } from './recent-classify.mjs';
import { readSchemaVersion, readSchemaTag, withSchemaVersion } from './schema-tag.mjs';

export const STRUCTURED_BUDGET = { fact: 900, cards: 400, status: 520 };
export const STRUCTURED_TOTAL = 1600;
// t660：主块话题附录（【最近】之后追加 2~4 条命中）。独立预算 ≤400 字，不足 2 条不出段。
export const TOPIC_APPENDIX = { limit: 4, minLines: 2, maxChars: 400, lineMaxChars: 120 };
export const STRUCTURED_OWNERS = ['owner', 'spouse', 'sister', 'friend', 'self', 'shared'];
// t572：影子旁路计数器（只写不读，写盘失败静默降级）。
const GOVERNANCE_SHADOW_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'state', 'governance-shadow.jsonl');
const GOVERNANCE_SHADOW_MAX = 2 * 1024 * 1024;
const OWNER_LABEL = { owner: 'owner', spouse: 'partner', sister: 'sister', friend: 'friend', self: '我', shared: '共同' };
const OWNER_LIMIT = { owner: 10, spouse: 3, sister: 2, friend: 2, self: 12, shared: 2 };
const NOISE_RE = /小哥哥|处CP|处cp|老公我想你|九分喜欢|一分尊严|不嘛不嘛|人家要抱抱|超甜|处对象|网恋|加个好友|代练|优惠券/i;
const SECRET_RE = /(password|passwd|密码|token|令牌|api[_-]?key)\s*[:=：]/i;
const DAY = 86400000;

// 情绪只在写入那一刻按语气词判定；没有明确语气词就留空，不猜。
const MOOD_RULES = [
  ['开心', /开心|高兴|哈哈|笑死|太好了|好耶|快乐|激动|兴奋|满足|(我|她|他)(很|好|超|真的)?喜欢/],
  ['难过', /难过|难受|想哭|哭了|失落|委屈|伤心|舍不得|遗憾/],
  ['累', /累|困|疲|熬夜|撑不住|没力气|睡不够/],
  ['急', /着急|(?<!不)急(?!不)|赶紧|快点|来不及|等不及|火急/],
  ['生气', /生气|气死|烦死|讨厌|受不了|恼火|发火/],
];
const MOOD_STRENGTH = [[/(特别|非常|超级|太|死了|爆|极|巨)/, 5], [/(很|挺|真的|好)/, 4], [/(有点|稍微|有些)/, 2]];

export function detectMood(text) {
  const value = String(text || '');
  if (!value) return null;
  for (const [label, re] of MOOD_RULES) {
    if (!re.test(value)) continue;
    let intensity = 3;
    for (const [strengthRe, score] of MOOD_STRENGTH) if (strengthRe.test(value)) { intensity = score; break; }
    return { label, intensity };
  }
  return null;
}

export function normalizeMood(value) {
  if (!value || typeof value !== 'object') return null;
  const label = String(value.label || '').trim();
  if (!label) return null;
  const n = Math.round(Number(value.intensity));
  return { label: label.slice(0, 8), intensity: Number.isFinite(n) ? Math.min(5, Math.max(1, n)) : 3 };
}

function moodPhrase(mood) {
  if (!mood) return '';
  const prefix = mood.intensity >= 5 ? '特别' : mood.intensity === 4 ? '很' : mood.intensity === 2 ? '有点' : '';
  return `${prefix}${mood.label}`;
}


export function structuredPaths(memoryDir) {
  const dir = path.resolve(String(memoryDir || ''));
  return {
    dir,
    jsonl: path.join(dir, 'structured.jsonl'),
    cards: path.join(dir, 'cards'),
    state: path.join(dir, 'structured-state.json'),
  };
}

export function normalizeOwner(value, speaker = '', isSelf = false) {
  const raw = String(value || '').trim().toLowerCase();
  if (STRUCTURED_OWNERS.includes(raw)) return raw;
  if (isSelf) return 'self';
  const who = String(speaker || '').trim();
  if (who === 'owner') return 'owner';
  if (/老婆/.test(who)) return 'spouse';
  if (/sister/.test(who)) return 'sister';
  if (/^friend$/i.test(who)) return 'friend';
  if (who === '我' || who === 'self') return 'self';
  return 'shared';
}

function timeOf(value) {
  const n = Date.parse(String(value || ''));
  return Number.isFinite(n) ? n : 0;
}

function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function dedupeKey(text) {
  return normalizeText(text).replace(/[，。！？、；：,.!?;:'"“”‘’()（）\s]/g, '').slice(0, 80);
}

export function loadStructured(file) {
  // t330：读取侧逐行校验，坏行进 quarantine（atomic-jsonl.readJsonlSafe），
  // 仍按老语义跳过坏行，不改变任何筛选/渲染结果。
  const read = readJsonlSafe(file);
  // t486：数据层的 lifecycle（人工/数据修正）必须能被渲染侧读到；关掉则回到改前（丢弃）。
  const lifecycleRead = readLifecycleRead({ memoryDir: path.dirname(path.resolve(String(file || ''))) });
  const out = [];
  const seenIds = new Set();
  for (const item of read.records) {
    const id = String(item.id || '').trim();
    if (id && seenIds.has(id)) continue;
    if (id) seenIds.add(id);
    const text = normalizeText(item.text);
    if (!text) continue;
    out.push({
      id: id || `s_${out.length + 1}`,
      owner: normalizeOwner(item.owner, item.speaker, item.isSelf === true),
      kind: ['fact', 'status', 'stream'].includes(item.kind) ? item.kind : 'stream',
      at: item.at || new Date(timeOf(item.at) || Date.now()).toISOString(),
      ts: timeOf(item.at) || Date.now(),
      text,
      speaker: normalizeText(item.speaker) || OWNER_LABEL[normalizeOwner(item.owner, item.speaker, item.isSelf === true)],
      source: normalizeText(item.source) || 'card',
      sourceId: item.sourceId || null,
      status: normalizeText(item.status) || 'active',
      supersedes: item.supersedes || null,
      // t1310：gateParked 必须在白名单重建时保留；否则 activeEntries 读不到标记，
      // 32 条被闸门拦下的候选（B3 以外的）仍然会被注入。
      ...(item.gateParked === true ? { gateParked: true } : {}),
      tags: Array.isArray(item.tags) ? item.tags : [],
      person: item.person || null,
      mood: normalizeMood(item.mood),
      // t486：保留 lifecycle（due/inferred/status/by），applyLifecycle 会优先用它、缺失才推断。
      ...(!lifecycleRead.enabled ? {} : (() => { const lc = normalizeLifecycle(item.lifecycle); return lc ? { lifecycle: lc } : {}; })()),
      // t362: 治理字段必须在白名单重建时保留，否则渲染层读不到 weight/neverProactive。
      ...governanceFields(item),
      // t365: personaDupe 同样必须在重建时保留（只在 true 时写，避免给全表加噪音键）。
      ...(item.personaDupe === true ? { personaDupe: true } : {}),
      // t1307：敏感标记与隔离时间必须保留——否则重建时被丢掉，真源侧又会把原文当普通条目检索。
      ...(item.sensitive === true ? { sensitive: true } : {}),
      ...(item.maskedAt ? { maskedAt: String(item.maskedAt) } : {}),
      // t461: 派生分类（life/work/proc/unknown）。只存在于内存对象，**不回写 structured 行**，
      // 行字节与 changedLines 都不受影响；渲染与审计共用 recent-classify.mjs 同一份规则。
      recentCategory: classifyRecent(text).category,
      // t495 B8：读入侧统一解析格式版本；旧行缺字段按 1，不报错、不改写、不丢弃。
      schemaVersion: readSchemaVersion(item),
    });
  }
  return out;
}

// t355 F-1：墓碑（forgotten-ids.jsonl，兼容旧 memory-tombstones.jsonl）里的条目一律不注入。
// 每次渲染现读（文件很小），不做跨调用缓存，避免「删了又活」。
export function forgottenPath(memoryDir) {
  return path.join(String(memoryDir ?? ''), 'forgotten-ids.jsonl');
}

export function loadForgottenIds(memoryDir) {
  const ids = new Set();
  const dir = String(memoryDir ?? '');
  if (!dir) return ids;
  for (const name of ['forgotten-ids.jsonl', 'memory-tombstones.jsonl']) {
    try {
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      for (const line of text.split(String.fromCharCode(10))) {
        const raw = line.trim();
        if (!raw) continue;
        try {
          const row = JSON.parse(raw);
          if (row?.id) ids.add(String(row.id));
          if (row?.sourceId) ids.add(String(row.sourceId));
        } catch { /* 坏行忽略；别处的读取会把它记进 quarantine */ }
      }
    } catch { /* 没有墓碑文件 = 没删过 */ }
  }
  return ids;
}

function activeEntries(entries, forgotten = null) {
  const superseded = new Set();
  for (const entry of entries) {
    if (entry.supersedes) superseded.add(String(entry.supersedes));
    if (entry.status === 'superseded' && entry.id) superseded.add(String(entry.id));
  }
  return entries.filter((entry) => {
    if (!entry.text || entry.status === 'superseded') return false;
    // t1310：被写入闸拦下的候选（gateParked）一律不注入。B3 的 995 条另有 status=parked 兜底。
    if (entry.gateParked === true) return false;
    if (forgotten && ((entry.id && forgotten.has(String(entry.id))) || (entry.sourceId && forgotten.has(String(entry.sourceId))))) return false;
    if (entry.status && entry.status !== 'active' && entry.status !== '未标' && entry.status !== '未说') return false;
    if (superseded.has(entry.id)) return false;
    return true;
  });
}

export function filterStructured(entries, { now = Date.now(), days = 7, forgotten = null } = {}) {
  const seen = new Set();
  const kept = [];
  for (const entry of activeEntries(entries, forgotten)) {
    if (entry.text.length < 2) continue;
    if (entry.text.includes('\uFFFD')) continue;
    if (NOISE_RE.test(entry.text)) continue;
    if (entry.sensitive === true) continue; // t1311：敏感条目（正文已占位）不进注入
    if (SECRET_RE.test(entry.text)) continue;
    if (entry.kind === 'fact' && entry.text.length > 120) continue;
    if (entry.kind === 'status' && now - entry.ts > days * DAY) continue;
    if (entry.kind !== 'fact') {
      const processTalk = /^(验了|查了|核了|跑了|改完|修好|上限那张|交了)|我(验了|检查了|看过了|跑完了|做完了|写好了|改了|修了|加了|测了|落地了|已完成)|报告(写|放|在)|方案(出来|放|定)|结构方案|测试全过|node --test|备份(在|已)|补丁|t\d{2,3}\b/.test(entry.text);
      const question = /[?？]|吗$|呢$|怎么样了|在干嘛|还没解决吗|要不要/.test(entry.text);
      if (processTalk || question) continue;
      if (/memory-triage|memory-keeper|自动化|自动淘汰|归档：|顺带说|做完了|淘汰|剩不到|删法|核实|装好|放不进去|绑定|骨骼|PSD|beta|网站|接口|代码|脚本|配置|端口|日志|版本|派人|检查一下|评估|整合|开改|优化|上线|验收|派活|上限|测试|方案|报告/.test(entry.text)) continue;
      if (/memory-triage|memory-keeper/.test(String(entry.speaker || ''))) continue;
      const self = entry.owner === 'self' || /demo-user|memory-keeper|memory-triage/.test(entry.speaker);
      if (self && /^(\S{0,8})?(好了|完了|行了|收到|嗯|好)/.test(entry.text)) continue;
      if (entry.text.length < 8) continue;
      if (entry.text.length < 14 && /^(好|嗯|行|收到|可以|OK|ok)/.test(entry.text)) continue;
    }
    const key = `${entry.owner}|${dedupeKey(entry.text)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(entry);
  }
  return kept;
}

function dayLabel(ts, now) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const days = Math.floor((start.getTime() - new Date(ts).setHours(0, 0, 0, 0)) / DAY);
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  if (days === 2) return '前天';
  return `${days} 天前`;
}

function takeLines(items, budget, lineOf, onDrop = null, onKeep = null) {
  const lines = [];
  let used = 0;
  for (const item of items) {
    const line = lineOf(item);
    if (!line) continue;
    if (used + line.length + 1 > budget) {
      // t355：预算不够就整条跳过（不截半条），并通过旁路把 id 交出去。
      if (typeof onDrop === 'function') onDrop(item);
      continue;
    }
    lines.push(line);
    if (typeof onKeep === 'function') onKeep(item);
    used += line.length + 1;
  }
  return { lines, used };
}

// t335 A-1 结构重配（默认关）：去重 + 【最近】12→18。
// legacy = 线上现状（1,568 字）；a1 = 删「关于他们」整块与 trait 3 个重复分句，
// 省下的额度给【最近】（18 条 status + 1 条情绪补行，预算同步放宽）。
export const STRUCTURED_STRUCTURES = ['legacy', 'a1'];
export const A1_STRUCTURE = {
  statusLimit: 18,
  statusBudget: 700,
  dropCardBlock: true,
  traitDropParts: ['address', 'triggers'],
  identityRe: /名字|称呼|叫我|你是谁|身份/,
};

export function resolveStructure(value) {
  return String(value ?? '').trim().toLowerCase() === 'a1' ? 'a1' : 'legacy';
}

// A-1 的开关：默认 legacy（线上不变）。优先级：环境变量 > 显式 configPath > BRIDGE_CONFIG_PATH > 记忆目录上三级 config.json。
// 渲染层自己读配置 —— 打开不需要改 bridge.js；没这个键就是 legacy（回滚 = 删键）。
export function readStructureSwitch({ memoryDir, configPath } = {}) {
  const env = String(process.env.BRIDGE_STRUCTURED_STRUCTURE || '').trim();
  if (env) return resolveStructure(env);
  const candidates = [
    configPath,
    String(process.env.BRIDGE_CONFIG_PATH || '').trim(),
    memoryDir ? path.resolve(memoryDir, '../../../config.json') : '',
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      const node = cfg?.memoryCard?.structured;
      if (node === true) return 'a1'; // 兼容旧布尔写法：true = 启用 A-1
      const value = node && typeof node === 'object' ? node.structure : '';
      if (value) return resolveStructure(value);
    } catch { /* 读不到 = 默认关 */ }
  }
  return 'legacy';
}

// t690：【相关】附录的独立预算开关。默认 0=关=现状（附录仍只吃主块剩余额度）。
// 读法仿 readStructureSwitch：环境变量 > 显式 configPath > BRIDGE_CONFIG_PATH > 记忆目录上三级 config.json 的 memoryCard.topicAppendixBudget。
// 整数，0/负/非法=关；上限硬压到 TOPIC_APPENDIX.maxChars(400)。回滚 = 删键或设 0。
export function readTopicAppendixBudget({ memoryDir, configPath } = {}) {
  const clamp = (value) => {
    const n = Number.parseInt(String(value ?? '').trim(), 10);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(n, TOPIC_APPENDIX.maxChars);
  };
  const env = String(process.env.BRIDGE_TOPIC_APPENDIX_BUDGET ?? '').trim();
  if (env) return clamp(env);
  const candidates = [
    configPath,
    String(process.env.BRIDGE_CONFIG_PATH || '').trim(),
    memoryDir ? path.resolve(memoryDir, '../../../config.json') : '',
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      const node = cfg?.memoryCard?.topicAppendixBudget;
      if (node !== undefined && node !== null) return clamp(node);
    } catch { /* 读不到 = 默认关 */ }
  }
  return 0;
}

// t335 A-1：18 条里固定保留一条身份类近况（「你叫什么名字」那种）。
// 做法：若前 N 条里一条都没有，就用池子里最新的身份类条目换掉第 N 条（最旧的非身份条目）。
export function ensureIdentityEntry(selected, pool, limit) {
  const isIdentity = (entry) => A1_STRUCTURE.identityRe.test(String(entry.text || ''));
  if (selected.some(isIdentity)) return selected;
  const fallback = pool.find(isIdentity);
  if (!fallback) return selected;
  const out = selected.slice(0, Math.max(1, limit));
  let replaceAt = out.length - 1;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (!isIdentity(out[i])) { replaceAt = i; break; }
  }
  out[replaceAt] = fallback;
  return out.sort((a, b) => b.ts - a.ts);
}


// --- t374 E: 句界/条目级装填（mood 门禁未接线，见 .scratch/e/cut3-wire.md） ---
export function safeCardText(text, budget) {
  const raw = String(text ?? '');
  const cut = truncateSafe(raw, budget);
  if (!cut.text) return { text: raw, over: true, dropped: 0 };
  const kept = cut.text.replace(/\n+$/u, '');
  if (!kept || kept.length >= raw.length) return { text: raw, over: false, dropped: 0 };
  return { text: kept, over: false, dropped: 1 };
}

export function packBudget(entries, budget = STRUCTURED_TOTAL) {
  const kept = [], dropped = [];
  let used = 0;
  for (const entry of entries) {
    if (!entry || !entry.text) continue;
    const need = (kept.length ? 2 : 0) + entry.text.length;
    if (used + need <= budget) { kept.push(entry); used += need; }
    else dropped.push({ id: entry.id, kind: entry.kind, reason: 'over-budget', chars: entry.text.length });
  }
  return { text: kept.map((entry) => entry.text).join('\n\n'), keptIds: kept.map((e) => e.id), dropped, used };
}

// t660：话题附录渲染。appendix 由调用方用 searchMemoriesAsync 预先检索好传入（渲染本身保持同步）；
// 只取 2~4 条、整段 ≤400 字，按 id 与已渲染内容去重，无命中时返回 null（调用方输出与改前一致）。
function topicAppendixBlock(appendix, { existingText = '', limit = TOPIC_APPENDIX.limit, maxChars = TOPIC_APPENDIX.maxChars, lineMaxChars = TOPIC_APPENDIX.lineMaxChars } = {}) {
  const header = '【相关】';
  const seenIds = new Set();
  const seenProbes = new Set();
  const lines = [];
  const ids = [];
  let used = 0;
  for (const hit of Array.isArray(appendix) ? appendix : []) {
    if (lines.length >= limit) break;
    const text = String(hit?.text ?? '').replace(/\s+/gu, ' ').trim();
    if (!text) continue;
    const id = String(hit?.id ?? '');
    if (id && seenIds.has(id)) continue;
    const probe = text.slice(0, 14);
    if (seenProbes.has(probe)) continue;
    // 与已渲染块（定论/最近等）重复的条目不再二次注入。
    if (existingText && probe && existingText.includes(probe)) continue;
    const body = text.length > lineMaxChars ? `${text.slice(0, lineMaxChars - 1)}…` : text;
    const when = String(hit?.date ?? '').trim();
    const who = String(hit?.who ?? '').trim();
    // 检索结果的 who 可能是 private:xxx 这类记忆键，不作为人名注入。
    const whoLabel = who && !/^(private|group|channel):/i.test(who) ? who : '';
    const head = [when, whoLabel].filter(Boolean).join('｜');
    const line = `· ${head ? `${head}：` : ''}${body}`;
    if (header.length + used + line.length + 1 > maxChars) break;
    lines.push(line);
    ids.push(id);
    if (id) seenIds.add(id);
    seenProbes.add(probe);
    used += line.length + 1;
  }
  if (lines.length < TOPIC_APPENDIX.minLines) return null;
  return { block: [header, ...lines].join('\n'), ids, count: lines.length };
}

// t461：渲染侧「最近」块席位配额（默认关）。未配置时行为与改动前完全一致。
// 配置：memoryCard.recentQuota = { enabled: true, lifeSeats: 8 }；环境变量 BRIDGE_RECENT_QUOTA=life=8 可临时覆盖，=off 关闭。
export function readRecentQuota({ memoryDir, configPath } = {}) {
  const env = String(process.env.BRIDGE_RECENT_QUOTA || '').trim().toLowerCase();
  if (env === 'off' || env === '0' || env === 'false') return { enabled: false, lifeSeats: 0, otherSeats: 0, source: 'env' };
  const envSeats = env.match(/life\s*=\s*(\d+)/);
  if (envSeats) {
    const otherEnv = env.match(/others\s*=\s*(\d+)/);
    return {
      enabled: true,
      lifeSeats: Math.max(0, Math.min(30, Number(envSeats[1]))),
      otherSeats: Math.max(0, Math.min(30, otherEnv ? Number(otherEnv[1]) : 4)),
      source: 'env',
    };
  }
  const candidates = [
    configPath,
    String(process.env.BRIDGE_CONFIG_PATH || '').trim(),
    memoryDir ? path.resolve(memoryDir, '../../../config.json') : '',
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      const q = cfg?.memoryCard?.recentQuota;
      if (q && q.enabled === true) {
        const seats = Number(q.lifeSeats);
        const others = Number(q.otherSeats);
        return {
          enabled: true,
          lifeSeats: Math.max(0, Math.min(30, Number.isFinite(seats) ? seats : 8)),
          otherSeats: Math.max(0, Math.min(30, Number.isFinite(others) ? others : 4)),
          source: file,
        };
      }
      if (q && q.enabled === false) return { enabled: false, lifeSeats: 0, otherSeats: 0, source: file };
    } catch { /* 配置坏了就退回现状 */ }
  }
  return { enabled: false, lifeSeats: 0, otherSeats: 0, source: 'default' };
}

// t471：注入侧区分「推断」与「原话」。
// 注入链里唯一的 inferred 来源是 memory-ledger 的 lifecycle.inferred——到期时间是 inferDue()
// 用正则从原话里推出来的，不是用户确认过的；渲染时给这类提醒行尾加标记，原话行保持原样。
// 默认开：BRIDGE_INFERRED_MARK=0/off/false 或 config memoryCard.inferredMark.enabled=false 即逐字节回退。
export const INFERRED_MARK = '（我猜）';

export function readInferredMark({ memoryDir, configPath } = {}) {
  const env = String(process.env.BRIDGE_INFERRED_MARK || '').trim().toLowerCase();
  if (env === '0' || env === 'off' || env === 'false') return { enabled: false, source: 'env' };
  if (env === '1' || env === 'on' || env === 'true') return { enabled: true, source: 'env' };
  const candidates = [
    configPath,
    String(process.env.BRIDGE_CONFIG_PATH || '').trim(),
    memoryDir ? path.resolve(memoryDir, '../../../config.json') : '',
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      const item = cfg?.memoryCard?.inferredMark;
      if (item && item.enabled === false) return { enabled: false, source: file };
    } catch { /* 配置坏了就按默认开，不影响注入 */ }
  }
  return { enabled: true, source: 'default' };
}

// t483：到期块「当天触发」开关。due 落在同一自然日也算命中（此前只认 due<=now，
// 一条被 3 条上限挤掉就再也不出现）。默认开；BRIDGE_DUE_SAME_DAY=0 或
// config memoryCard.dueSameDay.enabled=false 即退回改前行为（逐字节一致）。
export function readDueSameDay({ memoryDir, configPath } = {}) {
  const env = String(process.env.BRIDGE_DUE_SAME_DAY || '').trim().toLowerCase();
  if (env === '0' || env === 'off' || env === 'false') return { enabled: false, source: 'env' };
  if (env === '1' || env === 'on' || env === 'true') return { enabled: true, source: 'env' };
  const candidates = [
    configPath,
    String(process.env.BRIDGE_CONFIG_PATH || '').trim(),
    memoryDir ? path.resolve(memoryDir, '../../../config.json') : '',
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      const item = cfg?.memoryCard?.dueSameDay;
      if (item && item.enabled === false) return { enabled: false, source: file };
    } catch { /* 配置坏了就按默认开，不影响注入 */ }
  }
  return { enabled: true, source: 'default' };
}

// t486：读入侧保留 lifecycle 开关。默认开；BRIDGE_LIFECYCLE_READ=0 或
// config memoryCard.lifecycleRead.enabled=false 即退回改前行为（lifecycle 一律丢弃，逐字节一致）。
export function readLifecycleRead({ memoryDir, configPath } = {}) {
  const env = String(process.env.BRIDGE_LIFECYCLE_READ || '').trim().toLowerCase();
  if (env === '0' || env === 'off' || env === 'false') return { enabled: false, source: 'env' };
  if (env === '1' || env === 'on' || env === 'true') return { enabled: true, source: 'env' };
  const candidates = [
    configPath,
    String(process.env.BRIDGE_CONFIG_PATH || '').trim(),
    memoryDir ? path.resolve(memoryDir, '../../../config.json') : '',
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      const item = cfg?.memoryCard?.lifecycleRead;
      if (item && item.enabled === false) return { enabled: false, source: file };
    } catch { /* 配置坏了就按默认开，不影响注入 */ }
  }
  return { enabled: true, source: 'default' };
}

// t488：到期行的正文长度上限。默认 60 字；BRIDGE_DUE_LINE_MAX_CHARS 或
// config memoryCard.dueLineMaxChars 设为 0 即关闭（退回改前行为，逐字节一致）。
// 日期段「（11-13 11:00，已过 1 天）」与「（我猜）」标记不受此上限影响。
export function readDueLineMaxChars({ memoryDir, configPath } = {}) {
  const env = String(process.env.BRIDGE_DUE_LINE_MAX_CHARS ?? '').trim();
  if (env !== '') {
    const n = Number(env);
    if (Number.isFinite(n) && n >= 0) return { maxChars: Math.floor(n), source: 'env' };
  }
  const candidates = [
    configPath,
    String(process.env.BRIDGE_CONFIG_PATH || '').trim(),
    memoryDir ? path.resolve(memoryDir, '../../../config.json') : '',
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      const item = cfg?.memoryCard?.dueLineMaxChars;
      if (typeof item === 'number' && Number.isFinite(item) && item >= 0) {
        return { maxChars: Math.floor(item), source: file };
      }
    } catch { /* 配置坏了就按默认 60，不影响注入 */ }
  }
  return { maxChars: 60, source: 'default' };
}

// t486：只收三件事——due 是有限数字、status 是字符串、inferred 是布尔；
// 其余字段（by 等）原样带过，形状不对就当没有 lifecycle（下游回落到推断）。
export function normalizeLifecycle(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const due = Number(raw.due);
  if (!Number.isFinite(due) || due <= 0) return null;
  const out = { due };
  if (typeof raw.status === 'string' && raw.status) out.status = raw.status;
  if (typeof raw.by === 'string' && raw.by) out.by = raw.by;
  if (typeof raw.inferred === 'boolean') out.inferred = raw.inferred;
  return out;
}


// 只标「推断出到期时间」的提醒行；同一行最多标一次。
function markInferredReminders(reminders, withLife) {
  const inferred = withLife.filter((entry) => entry.lifecycle && entry.lifecycle.inferred === true);
  if (!inferred.length) return reminders;
  return reminders.map((line) => {
    if (line.endsWith(INFERRED_MARK)) return line;
    const hit = inferred.some((entry) => {
      const text = String(entry.text || '');
      const cut = truncateSafe(text, 60);
      return line.includes(cut.text || text);
    });
    return hit ? `${line}${INFERRED_MARK}` : line;
  });
}

// life 先占 lifeSeats（池已按 ts 倒序），其余按 ts 倒序补足，最终按 ts 倒序展示。
function selectRecentWithQuota(pool, limit, quota) {
  const seats = Math.max(0, Math.min(limit, quota.lifeSeats));
  const otherSeats = Math.max(0, Math.min(limit, quota.otherSeats ?? limit - seats));
  const life = pool.filter((entry) => (entry.recentCategory || classifyRecent(entry.text).category) === 'life');
  const others = pool.filter((entry) => (entry.recentCategory || classifyRecent(entry.text).category) !== 'life');
  const picked = [...life.slice(0, seats), ...others.slice(0, otherSeats)];
  return picked.sort((a, b) => b.ts - a.ts);
}

// t571：主块「进行中的话题」；空数组返回 ''（调用方不输出标题，保持改前逐字节一致）。
export function formatActiveTopicsBlock(topics, maxChars = 120) {
  const list = Array.isArray(topics)
    ? topics.filter((t) => t && String(t.text || '').trim()).slice(-4)
    : [];
  const header = '【进行中的话题】';
  // 预算不足时宁可少条也不能少最新的：newest-first 装，最后一条按剩余预算收口，装完还原时间正序。
  const budget = Math.max(0, maxChars - header.length - 1);
  const lines = [];
  let used = 0;
  for (const t of list.slice().reverse()) {
    const raw = String(t.text || '').trim();
    if (!raw) continue;
    const safe = truncateSafe(raw, 60);
    const full = safe.text || (raw.length > 60 ? `${raw.slice(0, 59)}…` : raw);
    let body = full;
    if (used + 2 + body.length + 1 > budget) {
      const room = budget - used - 3; // 减 '· ' 与换行
      if (room < 8) break;
      if (body.length > room) body = `${body.slice(0, Math.max(1, room - 1))}…`;
      if (body.length < 8) break;
    }
    lines.push(`· ${body}`);
    used += 2 + body.length + 1;
    if (used >= budget || lines.length >= 4) break;
  }
  lines.reverse();
  return lines.length ? [header, ...lines].join('\n') : '';
}

// t572：旁路记录本轮影子计划；任何异常吞掉，绝不改变返回的 text。
function writeGovernanceShadow(plan, now = Date.now()) {
  try {
    const file = GOVERNANCE_SHADOW_FILE;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > GOVERNANCE_SHADOW_MAX) {
        try { fs.rmSync(`${file}.1`, { force: true }); } catch { /* ignore */ }
        fs.renameSync(file, `${file}.1`);
      }
    } catch { /* 文件还不存在 */ }
    const line = JSON.stringify({
      at: new Date(now).toISOString(),
      totalFacts: plan.total,
      annotated: plan.annotated,
      wouldHide: plan.hiddenCount,
      wouldSaveChars: plan.hiddenChars,
      hiddenIds: plan.hidden.map((item) => item.id),
      hidden: plan.hidden.map(({ id, chars, ruleId }) => ({ id, chars, ruleId })),
    });
    fs.appendFileSync(file, `${line}\n`);
  } catch { /* 旁路计数失败不影响渲染 */ }
}

// t714：注入流水开关（默认关）。env BRIDGE_INJECTION_LOG 优先，其次 config 的 memoryCard.injectionLog（布尔/数字都认）。
export function readInjectionLog({ memoryDir, configPath } = {}) {
  const truthy = (v) => /^(1|on|true|yes)$/i.test(String(v ?? '').trim());
  const env = String(process.env.BRIDGE_INJECTION_LOG ?? '').trim();
  if (truthy(env)) return true;
  if (env) return false;
  const candidates = [
    configPath,
    String(process.env.BRIDGE_CONFIG_PATH || '').trim(),
    memoryDir ? path.resolve(memoryDir, '../../../config.json') : '',
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      const node = cfg?.memoryCard?.injectionLog;
      if (node === undefined || node === null) continue;
      if (typeof node === 'number') return node > 0;
      return truthy(node);
    } catch { /* 读不到 = 默认关 */ }
  }
  return false;
}

// t714：append-only 注入流水，一行一条 {ts,cardId,chars,window}；旁路失败不抛。
export function appendInjectionLog(lines, { now = Date.now(), dir } = {}) {
  if (!Array.isArray(lines) || !lines.length) return '';
  const base = String(dir || process.env.BRIDGE_INJECTION_LOG_DIR || '').trim() || './data/curator';
  const d = new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now());
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const file = path.join(base, `injections-${day}.jsonl`);
  try {
    fs.mkdirSync(base, { recursive: true });
    try {
      if (fs.statSync(file).size > 1024 * 1024) {
        try { fs.rmSync(`${file}.1`, { force: true }); } catch { /* ignore */ }
        fs.renameSync(file, `${file}.1`);
      }
    } catch { /* 文件还不存在 */ }
    fs.appendFileSync(file, `${lines.join('\n')}\n`);
    return file;
  } catch { return ''; }
}

export function renderStructured({ memoryDir, key = '', now = Date.now(), days = 7, structure, collectDropped = null, activeTopics = [], query = '', appendix = null, onInjected = null, configPath = '' } = {}) {
  // t682：收集真正进入 prompt 的 structured 条目 id，交给攒批器写 lastUsedAt（不改注入文本）。
  const injectedIds = new Set();
  const markInjected = (id) => { if (id && !String(id).startsWith('part:')) injectedIds.add(String(id)); };
  const mode = structure === undefined ? readStructureSwitch({ memoryDir }) : resolveStructure(structure);
  const isA1 = mode === 'a1';
  // t467：渲染入口只归一一次 now（Date/字符串等非有限数字一律回落 Date.now()），
  // 之后所有比较与 dayLabel/applyLifecycle/dueReminderLines 都用这里算出的毫秒数。
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const statusLimit = isA1 ? A1_STRUCTURE.statusLimit : 12;
  const statusBudget = isA1 ? A1_STRUCTURE.statusBudget : STRUCTURED_BUDGET.status;
  const paths = structuredPaths(memoryDir);
  const all = loadStructured(paths.jsonl);
  const forgotten = loadForgottenIds(paths.dir);
  const entries = filterStructured(all, { now: nowMs, days, forgotten });
  const facts = entries.filter((entry) => entry.kind === 'fact');
  // t365: 与人格卡完全重复的定论条目不进注入（主表保留 personaDupe:true，行与 text 都不动）。
  const personaDupeFacts = facts.filter((entry) => entry.personaDupe === true);
  const injectableFacts = facts.filter((entry) => entry.personaDupe !== true);
  // t362: 只算计划，不删条目；shadow=true 时 hidden 仅用于报告。
  const governancePlan = planFactShadow(facts);
  const statuses = entries.filter((entry) => entry.kind === 'status' || entry.kind === 'stream');

  // 定论：按人分组，每个 owner 有上限，owner事实优先。
  const factGroups = [];
  for (const owner of ['owner', 'spouse', 'sister', 'friend', 'shared', 'self']) {
    const list = injectableFacts.filter((entry) => entry.owner === owner).slice(0, OWNER_LIMIT[owner] || 3);
    if (list.length) factGroups.push([owner, list]);
  }
  const factLines = [];
  let factUsed = 0;
  for (const [owner, list] of factGroups) {
    const label = OWNER_LABEL[owner] || owner;
    for (const entry of list) {
      const line = `· ${label}｜${entry.text}`;
      if (factUsed + line.length + 1 > STRUCTURED_BUDGET.fact) {
        if (Array.isArray(collectDropped)) collectDropped.push({ id: entry.id, kind: 'fact', reason: 'over-budget' });
        continue;
      }
      factLines.push(line);
      markInjected(entry.id);
      factUsed += line.length + 1;
    }
  }

  // 人卡：用过滤后的事实按人收一句「是谁/在意什么」，400 字内。
  const cardLines = [];
  cardLines.push('· owner：示例用户的一条示例事实（演示数据，无真实个人信息）。');
  cardLines.push('· me：示例助手的自我约束（演示数据）。');
  cardLines.push('· 边界：不编造、不装懂、不泄露隐私、不用客服腔。');
  const cardBudgets = { owner: 160, spouse: 100, sister: 80, friend: 60 };
  for (const owner of ['spouse', 'sister', 'friend']) {
    const list = injectableFacts.filter((entry) => entry.owner === owner);
    if (!list.length) continue;
    const picked = list.slice(0, 2).map((entry) => entry.text);
    if (!picked.length) continue;
    const pickedText = picked.join(' / ');
    const cardCut = safeCardText(pickedText, cardBudgets[owner]);
    if (cardCut.over && Array.isArray(collectDropped)) collectDropped.push({ id: `card:${owner}`, kind: 'card', reason: 'no-sentence-boundary' });
    cardLines.push(`· ${OWNER_LABEL[owner]}：${cardCut.text}`);
  }
  const cardText = cardLines.join('\n').slice(0, STRUCTURED_BUDGET.cards);

  // 近况：7 天内，按时间倒序，一句一条。
  // t335 A-1：行数上限 legacy 12 / a1 18；a1 保证这 18 条里至少有一条身份类近况。
  const pool = statuses.filter((entry) => entry.ts <= nowMs + 60000).sort((a, b) => b.ts - a.ts);
  const recentQuota = readRecentQuota({ memoryDir });
  let recent = recentQuota.enabled ? selectRecentWithQuota(pool, statusLimit, recentQuota) : pool.slice(0, statusLimit);
  if (isA1) recent = ensureIdentityEntry(recent, pool, statusLimit);
  const keptStatus = [];
  const statusTake = takeLines(recent, statusBudget, (entry) => {
    const who = entry.speaker || OWNER_LABEL[entry.owner] || '';
    const mood = moodPhrase(entry.mood);
    return `· ${dayLabel(entry.ts, nowMs)}｜${who}${mood ? `（${mood}）` : ''}：${entry.text.length > 120 ? `${entry.text.slice(0, 119)}…` : entry.text}`;
  }, null, (entry) => keptStatus.push(entry.id));

  let statusLines = statusTake.lines.slice();
  const hasMoodLine = statusLines.some((line) => /（(特别|很|有点)?(开心|难过|累|急|生气)）/.test(line));
  if (!hasMoodLine) {
    const moodEntry = statuses.filter((entry) => entry.mood && entry.owner !== 'shared' && entry.text.length >= 10 && entry.text.length <= 70 && !/二创|视频|链接|http|L2D|控制台|语音|字幕|快点|看播|B站/.test(entry.text)).sort((a, b) => b.ts - a.ts)[0];
    if (moodEntry) {
      const who = moodEntry.speaker || OWNER_LABEL[moodEntry.owner] || '';
      // t570：情绪补行不再硬切 56 字；先按句/分号切，整句保留，切不出句界就整条兜底。
      const moodSafe = truncateSafe(moodEntry.text, 56);
      const moodText = moodSafe.text || moodEntry.text;
      const line = `· ${dayLabel(moodEntry.ts, nowMs)}｜${who}（${moodPhrase(moodEntry.mood)}）：${moodText}`;
      let used = statusTake.used + line.length + 1;
      while (used > statusBudget && statusLines.length > 1) {
        used -= statusLines.pop().length + 1;
        if (keptStatus.length) keptStatus.pop();
      }
      statusLines.unshift(line);
      markInjected(moodEntry.id);
    }
  }
  for (const id of keptStatus) markInjected(id);

  const withLife = applyLifecycle(all, nowMs);
  const parts = [];
  const person = personForKey(key);
  // t471：默认给 inferred 提醒行加标记；关掉开关时与改前逐字节一致。
  const inferredMark = readInferredMark({ memoryDir });
  // t483：到期块允许「当天触发」；dueSameDay.enabled=false 时与改前逐字节一致。
  const dueSameDay = readDueSameDay({ memoryDir });
  const dueLineMax = readDueLineMaxChars({ memoryDir });
  // t661：旧账兜底席位 + 同日去重；上限 3→5，第 4 条起受 extraMaxChars=120 约束。
  const reminderBase = dueReminderLines(withLife, nowMs, 5, person, { sameDay: dueSameDay.enabled, bodyMaxChars: dueLineMax.maxChars, overdueKeep: 2, extraMaxChars: 120, onInjected: markInjected });
  const reminders = inferredMark.enabled ? markInferredReminders(reminderBase, withLife) : reminderBase;
  if (reminders.length) parts.push(['【到期约定】', ...reminders].join(String.fromCharCode(10)));
  // t335 A-1：trait 去掉与定论重复的 3 个分句（称呼/雷点/车票那句），只留「当前在做」+语气+亲密/托付。
  const traitLine = isA1
    ? traitLineFor(loadTraits(paths.dir), person, 250, { dropParts: A1_STRUCTURE.traitDropParts, recentKeep: 'last' })
    : traitLineFor(loadTraits(paths.dir), person, 250);
  if (traitLine) parts.push(traitLine);
  if (factLines.length) parts.push(['【记忆·定论】', ...factLines].join('\n'));
  // t571：话题单独 120 字预算，放在定论之后、人卡/最近之前；空则不加段。
  const activeTopicBlock = formatActiveTopicsBlock(activeTopics);
  if (activeTopicBlock) parts.push(activeTopicBlock);
  // t335 A-1：「关于他们」整块是定论的第二次显示，a1 下不再输出（阅读视图改读定论）。
  if (cardText && !(isA1 && A1_STRUCTURE.dropCardBlock)) parts.push(['【关于他们】', cardText].join('\n'));
  if (statusLines.length) parts.push(['【最近】', ...statusLines].join('\n'));
  // t660：话题附录接在【最近】之后。先按原预算打包既有块（结构不动），再用剩余额度追加附录；
  // appendix 为空或剩余额度不足 2 条时 topic 为 null，输出与改前逐字节一致。
  const partEntries = parts.map((part, index) => ({ id: `part:${index}`, kind: 'part', text: part }));
  const packed = packBudget(partEntries, STRUCTURED_TOTAL);
  if (packed.dropped.length && Array.isArray(collectDropped)) for (const item of packed.dropped) collectDropped.push({ id: item.id, kind: 'part', reason: item.reason });
  const topicHeadroom = STRUCTURED_TOTAL - packed.text.length - 2;
  // t690：独立预算开关。开（>0）时附录不再受主块剩余额度限制，主块仍按 STRUCTURED_TOTAL 先打包、顺序不变；
  // 关（默认 0）时表达式与改前完全一致，输出逐字节不变。
  const appendixBudget = readTopicAppendixBudget({ memoryDir, configPath });
  const topicMaxChars = appendixBudget > 0 ? appendixBudget : Math.min(TOPIC_APPENDIX.maxChars, topicHeadroom);
  const topic = (appendixBudget > 0 || topicHeadroom > 0)
    ? topicAppendixBlock(appendix, { existingText: parts.join('\n'), maxChars: topicMaxChars })
    : null;
  const text = [packed.text, topic ? topic.block : ''].filter(Boolean).join('\n\n');
  // t714：注入流水（append-only，开关默认关）。与 lastUsedAt 同口径：只在「没有任何整块被预算挤掉」的轮次记，
  // 只写旁路文件，不参与 text / stats / 排序；关时逐字节与改前一致。
  if (readInjectionLog({ memoryDir, configPath }) && injectedIds.size && !packed.dropped.length) {
    try {
      const charsById = new Map(all.map((entry) => [String(entry.id), String(entry.text || '').length]));
      const rows = [...injectedIds, ...(topic?.ids || [])].map((id) => JSON.stringify({
        ts: new Date(nowMs).toISOString(),
        cardId: String(id),
        chars: charsById.get(String(id)) ?? null,
        window: String(key ?? ''),
      }));
      appendInjectionLog(rows, { now: nowMs });
    } catch { /* 观测失败不影响注入 */ }
  }
  // t682：真正进入 prompt 的条目 id 交给攒批器写 lastUsedAt（只标记，不改 text）。
  // 只在该轮没有任何整块被预算挤掉时上报，保证「其余条目不变」精确成立；有挤掉则跳过本轮。
  if (typeof onInjected === 'function' && injectedIds.size && !packed.dropped.length) {
    try { onInjected([...injectedIds, ...(topic?.ids || [])]); } catch { /* 观测失败不影响注入 */ }
  }
  writeGovernanceShadow(governancePlan, nowMs);
  return {
    text,
    stats: {
      structure: mode,
      total: all.length,
      active: entries.length,
      fact: facts.length,
      droppedPersonaDupes: personaDupeFacts.length,
      status: statuses.length,
      factChars: factUsed,
      cardChars: isA1 ? 0 : cardText.length,
      statusChars: statusTake.used,
      statusLines: statusLines.length,
      // t660：话题附录（【相关】段）统计；无 appendix 时全 0，输出与改前一致。
      topicQuery: String(query || '').slice(0, 40),
      topicChars: topic ? topic.block.length : 0,
      topicCount: topic ? topic.count : 0,
      topicIds: topic ? topic.ids : [],
      recentQuota: { enabled: recentQuota.enabled, lifeSeats: recentQuota.enabled ? recentQuota.lifeSeats : 0, otherSeats: recentQuota.enabled ? (recentQuota.otherSeats ?? 0) : 0, source: recentQuota.source },
      recentSelected: recent.map((entry) => ({ id: entry.id, category: entry.recentCategory || classifyRecent(entry.text).category })),
      traitChars: traitLine.length,
      chars: text.length,
      byOwner: Object.fromEntries(STRUCTURED_OWNERS.map((owner) => [owner, entries.filter((entry) => entry.owner === owner).length])),
      governance: governanceSummary(governancePlan),
    },
  };
}

export function searchStructured({ memoryDir, query, limit = 5 } = {}) {
  const terms = String(query || '').trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const paths = structuredPaths(memoryDir);
  const entries = filterStructured(loadStructured(paths.jsonl), { forgotten: loadForgottenIds(paths.dir) });
  const hit = (entry) => terms.every((term) => entry.text.includes(term) || entry.speaker.includes(term));
  return entries
    .filter(hit)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, limit);
}

// 双写：把一条老卡记录追加进 structured.jsonl；同一 sourceId 只写一次。
export function appendStructured(record, { memoryDir, now = Date.now() } = {}) {
  const paths = structuredPaths(memoryDir);
  const text = normalizeText(record?.text || record?.title);
  if (!text || text.length < 2) return null;
  const sourceId = String(record?.id || '').trim() || null;
  // t1307：敏感条目同步打标，并把正文换成占位（原文留在 sensitive vault，不进 structured 明文）。
  // 之前 structured 没有 sensitive 字段，导致真源侧能按原文检索——补齐这个标记是 t1307 的①。
  const isSensitive = record?.sensitive === true;
  if (sourceId) {
    const existing = loadStructured(paths.jsonl).some((entry) => entry.sourceId === sourceId);
    if (existing) return null;
  }
  const owner = normalizeOwner(record?.owner, record?.speaker, record?.isSelf === true);
  const age = now - (timeOf(record?.createdAt) || now);
  const kind = record?.type === 'pref' || record?.type === 'fact'
    ? 'fact'
    : age <= 7 * DAY ? 'status' : 'stream';
  const schemaTag = readSchemaTag({ memoryDir });
  // t1209：evidence 是可选字段（P0 只观察不拦写）：有就落盘，没有就记一条 miss。
  const evidence = String(record?.evidence ?? '').trim();
  if (!evidence) logEvidenceMiss({ source: 'structured', kind, reason: 'record.evidence empty' });
  // t1296 P0-1：写入闸（默认 observer，只落候选队列不改写入行为；enforce 时缺 evidence 返回 null）。
  const gate = judgeWrite({ source: 'structured', target: record?.person || owner, text, evidence, reason: evidence ? '' : 'record.evidence empty' });
  if (gate.action === 'park' || gate.action === 'reject') return null;
  const entry = withSchemaVersion({
    v: 1,
    id: `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    owner,
    kind,
    at: new Date(timeOf(record?.createdAt) || now).toISOString(),
    text: isSensitive ? '[敏感已隐藏]' : text,
    source: 'memory-card',
    sourceId,
    // t1307：带出敏感标记，真源侧检索/导出可以据此排除；正文已换成占位。
    ...(isSensitive ? { sensitive: true, maskedAt: new Date(now).toISOString() } : {}),
    speaker: normalizeText(record?.speaker) || OWNER_LABEL[owner],
    status: 'active',
    supersedes: null,
    tags: Array.isArray(record?.tags) ? record.tags : [],
    person: record?.person || null,
    mood: kind === 'fact' ? null : detectMood(text),
    ...(evidence ? { evidence } : {}),
  }, { enabled: schemaTag.enabled });
  try {
    fs.mkdirSync(paths.dir, { recursive: true });
    // t330：跨进程锁 + 原子重写（不再裸 appendFileSync）。
    appendJsonl(paths.jsonl, [entry]);
    return entry;
  } catch {
    return null;
  }
}

/** t330：读取侧的坏行统计（quarantine 计数），给健康检查/测试用，不参与渲染。 */
export function structuredReadStats(memoryDir) {
  const paths = structuredPaths(memoryDir);
  return { file: paths.jsonl, badCount: readBadCount(paths.jsonl) };
}

export function structuredStats(memoryDir) {
  const paths = structuredPaths(memoryDir);
  const entries = loadStructured(paths.jsonl);
  const filtered = filterStructured(entries, { forgotten: loadForgottenIds(paths.dir) });
  return {
    total: entries.length,
    active: filtered.length,
    fact: filtered.filter((entry) => entry.kind === 'fact').length,
    status: filtered.filter((entry) => entry.kind === 'status').length,
    stream: filtered.filter((entry) => entry.kind === 'stream').length,
  };
}


// 双写：把卡里新增的记录批量补进 structured.jsonl；同一 sourceId 只写一次。
export function syncStructuredFromCard(card, { memoryDir, now = Date.now() } = {}) {
  const paths = structuredPaths(memoryDir);
  const existing = loadStructured(paths.jsonl);
  const ids = new Set(existing.map((entry) => entry.sourceId).filter(Boolean));
  const forgotten = loadForgottenIds(memoryDir);
  const lines = [];
  // t495 B8：新行带 schemaVersion；开关关闭时不带字段（逐字节回退）。
  const schemaTag = readSchemaTag({ memoryDir });
  for (const record of card?.records ?? []) {
    const id = String(record?.id || '').trim();
    const text = normalizeText(record?.text || record?.title);
    // t355 F-1：归档重建时跳过墓碑，删掉的记忆不会被「重建」回来。
    if (id && forgotten.has(id)) continue;
    if (!id || !text || text.length < 2 || ids.has(id) || text.includes('\uFFFD')) continue;
    const createdAt = timeOf(record?.createdAt) || now;
    const owner = normalizeOwner(record?.owner, record?.speaker, record?.isSelf === true);
    const kind = record?.type === 'pref' || record?.type === 'fact'
      ? 'fact'
      : now - createdAt <= 7 * DAY ? 'status' : 'stream';
    lines.push(JSON.stringify(withSchemaVersion({
      v: 1,
      id: `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      owner,
      kind,
      at: new Date(createdAt).toISOString(),
      text: (record?.sensitive === true ? '[敏感已隐藏]' : text),
      source: 'memory-card',
      sourceId: id,
      ...(record?.sensitive === true ? { sensitive: true, maskedAt: new Date(now).toISOString() } : {}),
      speaker: normalizeText(record?.speaker) || OWNER_LABEL[owner],
      status: 'active',
      supersedes: null,
      tags: Array.isArray(record?.tags) ? record.tags : [],
      person: record?.person || null,
      mood: kind === 'fact' ? null : detectMood(text),
    }, { enabled: schemaTag.enabled })));
    ids.add(id);
  }
  if (!lines.length) return 0;
  fs.mkdirSync(paths.dir, { recursive: true });
  // t330：批量追加同样走锁 + 原子替换。
  // t466：并入统一追加写（进程内互斥 + 跨进程 lockfile），锁文件 <jsonl>.lock。
  rewriteAppendJsonlLocked(paths.jsonl, lines);
  return lines.length;
}
