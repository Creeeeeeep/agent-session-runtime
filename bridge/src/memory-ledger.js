// Original work in this repository (MIT).

import fs from 'node:fs';
import path from 'node:path';

import { truncateSafe } from './truncate-safe.mjs';

const DAY = 86400000;
const CN = { owner: 'owner', spouse: 'partner', sister: 'sister', friend: 'friend', self: 'me' };
// 身份映射：默认用样例 key；真实部署由 BRIDGE_PEOPLE 环境变量覆盖
// 形如 "10001=owner,10002=partner,10003=sister,10004=friend"
const KEY_PERSON = [
  [/^private:10001$/, 'owner'],
  [/^private:10002$/, 'partner'],
  [/^private:10003$/, 'sister'],
  [/^private:10004$/, 'friend'],
];

export function personForKey(key = '') {
  for (const [re, person] of KEY_PERSON) if (re.test(key)) return person;
  return 'owner';
}

function atHour(base, hour) {
  const d = new Date(base);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
}

function startOfLocalDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function sameLocalDay(a, b) {
  return startOfLocalDay(a) === startOfLocalDay(b);
}

// t483：认完整日期（「11-13 11:00」「11月13日上午11:00」）。解析不了返回 null，调用方保原行为。
function parseFullDue(text, base) {
  const m = /(\d{1,2})\s*(?:月|[-/])\s*(\d{1,2})\s*(?:日|号)?/.exec(String(text || ''));
  if (!m) return null;
  const month = Number(m[1]);
  const day = Number(m[2]);
  if (!(month >= 1 && month <= 12) || !(day >= 1 && day <= 31)) return null;
  const baseDate = new Date(base);
  const d = new Date(base);
  d.setHours(12, 0, 0, 0);
  d.setMonth(month - 1, day);
  if (d.getMonth() !== month - 1 || d.getDate() !== day) return null; // 11-31 之类
  // 跨年：完整日期比基准早 180 天以上，视为明年
  if (d.getTime() < baseDate.getTime() - 180 * 86400000) d.setFullYear(d.getFullYear() + 1);
  const tail = String(text || '').slice(m.index);
  const hm = /(\d{1,2})\s*[:：]\s*(\d{2})/.exec(tail);
  let hour = null;
  let minute = 0;
  if (hm) {
    hour = Number(hm[1]);
    minute = Number(hm[2]);
  } else {
    const hh = /(\d{1,2})\s*点(半|\d{1,2}分?)?/.exec(tail);
    if (hh) {
      hour = Number(hh[1]);
      if (hh[2] === '半') minute = 30;
      else if (hh[2]) minute = Number(String(hh[2]).replace(/[^\d]/g, '')) || 0;
    }
  }
  if (hour != null) {
    if (/下午|晚上|今晚/.test(tail) && hour < 12) hour += 12;
    if (/中午/.test(tail) && hour < 11) hour += 12;
    if (hour > 23 || minute > 59) return null;
    d.setHours(hour, minute, 0, 0);
  } else if (/今晚|晚上/.test(tail)) d.setHours(20, 0, 0, 0);
  else if (/中午/.test(tail)) d.setHours(12, 0, 0, 0);
  else if (/下午/.test(tail)) d.setHours(15, 0, 0, 0);
  else if (/早上/.test(tail)) d.setHours(9, 0, 0, 0);
  else d.setHours(12, 0, 0, 0);
  return d.getTime();
}

export function inferDue(entry, now = Date.now()) {
  const text = String(entry.text || '');
  if (!text || /^\d+\s*天前/.test(text)) return null;
  if (/[?？]|吗$|呢$|小哥哥|处CP|老公|梦到我|【|地点|主办|报名/.test(text)) return null;
  if (!/答应|说好|约好|提醒我|别忘|记得(要|去|给|发|修|下|买|带|陪|做|看)/.test(text)) return null;
  if (!/明天|后天|今晚|晚上|中午|下午|早上|上午|\d{1,2}\s*点|\d{1,2}\s*[:：]\s*\d{2}|\d{1,2}\s*(?:月|[-/])\s*\d{1,2}/.test(text)) return null;
  const base = Number(entry.ts) || now;
  // t483 C：文本里出现完整月日（11-13 / 11月13日）就以它为准；认不出就返回 null，
  // 不退回猜相对时间（宁可不提醒，也不推错一天）。
  if (/(\d{1,2})\s*(?:月|[-/])\s*(\d{1,2})/.test(text)) return parseFullDue(text, base);
  const at = (h) => { const d = new Date(base); d.setHours(h, 0, 0, 0); return d.getTime(); };
  let due = /后天/.test(text) ? at(12) + 2 * 86400000
    : /明天/.test(text) ? at(12) + 86400000
    : /今晚|晚上/.test(text) ? at(20)
    : /中午/.test(text) ? at(12)
    : /下午/.test(text) ? at(15)
    : /早上/.test(text) ? at(9)
    : at(12);
  const hm = text.match(/(\d{1,2})\s*点/);
  if (hm) { const d = new Date(due); d.setHours(Math.min(23, Number(hm[1])), 0, 0, 0); due = d.getTime(); }
  return due;
}

export function applyLifecycle(entries, now = Date.now()) {
  return entries.map((entry) => {
    if (entry.lifecycle && entry.lifecycle.due) return entry;
    if (!['status', 'stream'].includes(entry.kind)) return entry;
    const due = inferDue(entry, now);
    if (due == null) return entry;
    const text = String(entry.text || '');
    const byMatch = text.match(/答应(owner|partner|sister|friend|他|她)/);
    const by = byMatch ? byMatch[1] : (entry.owner === 'self' ? 'owner' : CN[entry.owner] || '');
    return { ...entry, lifecycle: { status: 'open', due, by, inferred: true } };
  });
}

// t488：给到期行的「正文」加硬上限。正文之外的日期段（11-13 11:00，已过 1 天）
// 与（我猜）标记由调用方拼在行尾，不参与截断，所以这里只处理 text 本体。
// 只在 35% 之后的标点处断，避免把「答应owner：」这种前缀切成空；断不出就硬切。
const BODY_PUNCT = '。！？；，、,.;!?' + ' ' + String.fromCharCode(10, 9);
function lastBodyPunct(s) {
  let best = -1;
  for (let i = 0; i < s.length; i += 1) if (BODY_PUNCT.includes(s[i])) best = i;
  return best;
}

export function capBodyText(text, max) {
  const s = String(text ?? '');
  const limit = Number(max) || 0;
  if (limit <= 0 || s.length <= limit) return s;
  let body = s.slice(0, limit - 1);
  const idx = lastBodyPunct(body);
  if (idx > 0 && idx >= Math.floor(limit * 0.35)) body = body.slice(0, idx);
  body = body.replace(/[。！？；，、,.;!?\s]+$/u, '');
  return `${body}…`;
}

export function dueReminderLines(entries, now = Date.now(), limit = 3, person = '', options = {}) {
  // t483 B：options.sameDay=true 时，due 落在同一自然日也算命中，且当天命中排在
  // 「已过期很多天」的前面（此前只认 due<=now，被 3 条上限挤掉就再也不出现）。
  const sameDay = options.sameDay === true;
  // t488：正文硬上限（默认 60，0 = 关闭；见 memoryCard.dueLineMaxChars）。
  const bodyMax = Number.isFinite(options.bodyMaxChars) ? Math.floor(options.bodyMaxChars) : 0;
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 3;
  // t661：「已过未完成」兜底席位（1-2 条，默认 2）与新增行字数上限（相对旧 3 条基线）。
  const overdueKeep = Number.isFinite(options.overdueKeep) ? Math.max(0, Math.floor(options.overdueKeep)) : 2;
  const extraMaxChars = Number.isFinite(options.extraMaxChars) ? Math.max(0, Math.floor(options.extraMaxChars)) : 120;
  const BASE_CAP = 3; // 旧上限：第 4 条起算「新增行」，受 extraMaxChars 约束

  const pool = entries
    .filter((e) => !person || e.lifecycle?.by === person || e.owner === person)
    .filter((e) => e.lifecycle && e.lifecycle.due && (e.lifecycle.status || 'open') === 'open')
    .filter((e) => e.lifecycle.due <= now || (sameDay && sameLocalDay(e.lifecycle.due, now)));

  const fresh = [];
  const overdue = [];
  for (const e of pool) {
    const due = e.lifecycle.due;
    const isFresh = due >= now - DAY || (sameDay && sameLocalDay(due, now));
    (isFresh ? fresh : overdue).push(e);
  }
  // 新账：24h 内 / 当天到期优先，同档越近越前（保持 t570 行为）。
  fresh.sort((a, b) => {
    const sa = a.lifecycle.due >= now - DAY || (sameDay && sameLocalDay(a.lifecycle.due, now)) ? 0 : 1;
    const sb = b.lifecycle.due >= now - DAY || (sameDay && sameLocalDay(b.lifecycle.due, now)) ? 0 : 1;
    if (sa !== sb) return sa - sb;
    return b.lifecycle.due - a.lifecycle.due;
  });
  // 旧账：按 due 升序（最久远的先保），避免被新账挤光。
  overdue.sort((a, b) => a.lifecycle.due - b.lifecycle.due);

  // 同日 due 去重只作用于「已过未完成」分支：同一自然日只留 due 最早的 1 条；
  // 新账（24h 内/当天）保留原行为，不同任务不因同一天被合并。
  const seenOverdueDays = new Set();
  const takeOverdue = (list, max) => {
    const out = [];
    for (const e of list) {
      if (out.length >= max) break;
      const dayKey = startOfLocalDay(e.lifecycle.due);
      if (seenOverdueDays.has(dayKey)) continue;
      seenOverdueDays.add(dayKey);
      out.push(e);
    }
    return out;
  };

  // 先给旧账留兜底席位（仅当调用方放宽了上限），再装新账；新账不足时空位回填旧账（旧账最多 overdueKeep 条）。
  const overdueReserve = cap > BASE_CAP ? Math.min(overdueKeep, overdue.length, cap) : 0;
  const freshPick = fresh.slice(0, Math.max(0, cap - overdueReserve));
  const overduePick = takeOverdue(overdue, Math.min(overdueKeep, Math.max(0, cap - freshPick.length)));

  // t570：一条都没有时返回空数组，调用方 structured-memory.js 不输出【到期约定】标题。
  const lines = [];
  let extraUsed = 0;
  const picked = [...freshPick, ...overduePick];
  for (let i = 0; i < picked.length; i += 1) {
    const e = picked[i];
    const lc = e.lifecycle;
    const who = lc.by ? `答应${CN[lc.by] || lc.by}` : '待办';
    const d = new Date(lc.due);
    const day = `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const over = lc.due <= now ? Math.floor((now - lc.due) / DAY) : 0;
    // t355：到 60 字预算时只在句末截断；切不出整句就整条保留，绝不切半句。
    const raw = String(e.text);
    const safe = truncateSafe(raw, 60);
    if (safe.truncated && Array.isArray(options.collectDropped)) {
      options.collectDropped.push({ id: e.id, kind: 'reminder', reason: 'truncated' });
    }
    const bodyRaw = safe.text || raw;
    const body = bodyMax > 0 ? capBodyText(bodyRaw, bodyMax) : bodyRaw;
    const line = `· ${who}：${body}（${day}${over >= 1 ? `，已过 ${over} 天` : '，今天到期'}）`;
    // t661：第 4 条起是新增行，累计字数不得超 extraMaxChars（默认 120），超了就停。
    if (i >= BASE_CAP) {
      if (extraUsed + line.length > extraMaxChars) break;
      extraUsed += line.length;
    }
    lines.push(line);
    if (typeof options.onInjected === 'function') options.onInjected(e.id);
  }
  return lines;
}

// options.dropParts：按「与定论重复」的下料（t335 A-1）选择性丢掉某些分句。
// options.recentKeep：'last' = 只留「最近」里最后一句（当前在做的事；前面多半是与定论重复的长期事实）。
// 默认 = 老行为；legacy 注入与其它调用方（memory-card.js）不受影响。
export function traitLineFor(traits, person, maxChars = 250, options = {}) {
  const t = traits && traits[person];
  if (!t) return '';
  const drop = new Set(Array.isArray(options.dropParts) ? options.dropParts : []);
  const parts = [];
  if (!drop.has('address') && t.address && t.address.length) parts.push(`称呼「${t.address.slice(0, 2).join('」「')}」`);
  if (!drop.has('triggers') && t.triggers && t.triggers.length) parts.push(`雷点：${t.triggers.slice(0, 2).join('、')}`);
  if (!drop.has('recent') && t.recent) {
    const recent = options.recentKeep === 'last'
      ? String(t.recent).split(/[；;]/).map((part) => part.trim()).filter(Boolean).slice(-1).join('')
      : t.recent;
    if (recent) parts.push(`最近：${recent}`);
  }
  if (t.tone) parts.push(`语气：${t.tone}`);
  // t1027：提示词里不再显示「亲密 X / 托付 Y」——traits.json 里那两个数是 2026-11-12 的一次性
  // 快照、之后没再刷新，owner确认「不用数值自然」。字段本身保留（其它地方仍在用）。
  const head = `◆ 对${CN[person] || person}：`;
  let text = `${head}${parts.join('；')}。`;
  if (text.length > maxChars) {
    const safe = truncateSafe(text, maxChars, { ellipsis: '…' });
    if (safe.truncated && Array.isArray(options.collectDropped)) {
      options.collectDropped.push({ id: `trait:${person}`, kind: 'trait', reason: 'truncated' });
    }
    // 句末切点切不出来时整句保留（宁可超几个字，也不劈开否定/时间/限定词）。
    text = safe.text || text;
  }
  return text;
}


export function loadTraits(memoryDir) {
  try {
    const file = path.join(memoryDir, 'traits.json');
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, 'utf8')).people || {};
  } catch { return {}; }
}
