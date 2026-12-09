// Rewritten for this repository from surfcore bridge.js (v0.8.9).
// MIT License — Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors.
// Behavior re-implemented, not a copy of upstream code.

// 记忆注入：把记忆卡压进 prompt 的固定预算里。
//
// 记忆卡会长到几万字，而每轮上下文是有限的。这里做三件事：
//   1. 过滤：敏感条目（maskedAt）不进；状态型条目（kind === 'state'）超过 7 天不注入，
//      未超期但不满 7 天时加「（截至 MM-DD，可能已过期，以实测为准）」——状态会变，结论会过时；
//   2. 排序：置顶 > 重要性 > 最近，保证被截断时丢的是最不重要的；
//   3. 装箱：按字符预算从高到低装，单条放不下就跳过下一条（不切断句子）。
//
// 与原始实现的差别：原版渲染、过滤、计数都在 memory-card.js（3,500 行）里；
// 这里只保留「过滤 + 排序 + 装箱」的纯函数，输入是已经归一化的条目数组。

export const STATE_TTL_DAYS = 7;
export const ASOF_NOTE = (asOf) => `（截至 ${asOf}，可能已过期，以实测为准）`;

/**
 * @param {Array<object>} entries 归一化条目：{id,type,text,title,owner,importance,kind,asOf,pinned,maskedAt}
 * @param {{budget?:number, now?:number, stateTtlDays?:number}} [opts]
 */
export function buildInjection(entries, { budget = 6000, now = Date.now(), stateTtlDays = STATE_TTL_DAYS } = {}) {
  const kept = [];
  const dropped = [];
  for (const e of entries) {
    if (!e || !e.text) continue;
    if (e.maskedAt) { dropped.push({ id: e.id, reason: 'sensitive' }); continue; }
    let text = e.text;
    if (e.kind === 'state') {
      const ageDays = e.asOf ? (now - Date.parse(e.asOf)) / 86400000 : 0;
      if (ageDays > stateTtlDays) { dropped.push({ id: e.id, reason: 'state-expired' }); continue; }
      if (e.asOf) text = `${text}${ASOF_NOTE(formatDay(e.asOf))}`;
    }
    kept.push({ ...e, text });
  }

  const ranked = kept
    .map((e, i) => ({ e, i, score: (e.pinned ? 1e6 : 0) + Number(e.importance || 0) * 10 + i }))
    .sort((a, b) => b.score - a.score);

  const lines = [];
  let used = 0;
  let truncated = 0;
  for (const { e } of ranked) {
    const line = formatLine(e);
    if (used + line.length > budget) { truncated += 1; continue; }
    lines.push(line);
    used += line.length;
  }
  for (const d of dropped) if (d.reason === 'state-expired') truncated += 0;

  return {
    text: lines.join('\n'),
    chars: used,
    injected: lines.length,
    skipped: truncated,
    dropped,
  };
}

function formatLine(e) {
  const head = e.type === 'fact' ? '· ' : '- ';
  return `${head}${e.text}`;
}

function formatDay(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
