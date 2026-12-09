// Original work in this repository (MIT).

// t353 E 阶段：安全截断（离线草案，未接线）
// 规则：只在「句 / 条目」边界处截断；绝不切进否定、时间、限定、数字+单位的词内部；
//       预算不够就整条保留或整条丢弃，不产出半句。
// 无全局状态：纯函数，输入字符串/数组，输出结果与被丢条目清单。

const SENTENCE_END = /[。！？!?；;\n]/;
const CLAUSE_END = /[，、,]/;

// 受保护词素：出现这些词素的位置不允许成为切点（切点前一个字符是它们，或切点落在它们内部）。
const PROTECTED = [
  // 否定
  /不|别|没|未|非|无|勿|甭/g,
  // 时间
  /今|明|昨|前|后|三天|今天|明天|昨天|后天|前天|上周|下周|本月|上个月/g,
  // 限定 / 范围
  /只|仅|除|除了|才|就|都|也/g,
  // 数字 + 单位（整体保护，不允许切开数字与单位）
  /\d+(?:\.\d+)?\s*(?:个|条|次|天|小时|分钟|秒|分|元|块|GB|G|MB|M|KB|K|%|字|行|人|遍|轮|级)/g,
];

const TERMINAL = new Set(['。', '！', '？', '!', '?', '；', ';', '\n']);

function protectedSpans(text) {
  const spans = [];
  for (const re of PROTECTED) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

function insideSpan(pos, spans) {
  return spans.some(([a, b]) => pos > a && pos < b);
}

/** 可切点：位于「完整句子结束符之后」的索引（1..text.length-1）。 */
export function sentenceCuts(text) {
  const spans = protectedSpans(text);
  const cuts = [];
  for (let i = 1; i < text.length; i += 1) {
    const prev = text[i - 1];
    if (!TERMINAL.has(prev)) continue;
    if (insideSpan(i, spans)) continue;
    // 切点后的第一个字符若是跳过空格/标点，仍算同一句起点；不需要特殊处理
    cuts.push(i);
  }
  // 末尾即整段保留
  cuts.push(text.length);
  return cuts;
}

/** 一段文本在预算内能保留的最长「整句前缀」；返回 {text,cut,truncated}。 */
export function safePrefix(text, maxChars) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return { text: s, cut: s.length, truncated: false };
  const cuts = sentenceCuts(s).filter((c) => c <= maxChars);
  if (!cuts.length) return { text: '', cut: 0, truncated: true, reason: 'budget-below-first-sentence' };
  const cut = cuts[cuts.length - 1];
  let kept = s.slice(0, cut);
  // 只去掉尾部的逗号/顿号/空格/制表符；换行与 。！？； 都是合法终止符，保留
  kept = kept.replace(/[，、, \t]+$/u, '');
  if (kept && !/[。！？!?]$/u.test(kept) && TERMINAL.has(s[cut - 1])) {
    // 原句以 ；/\n 结尾：保留原样（仍是完整分句），不额外补标点
  }
  return { text: kept, cut, truncated: true, reason: 'over-budget' };
}

/**
 * truncateSafe(text, maxChars, opts)
 *  - 返回 { text, truncated, cut, dropped, reason? }
 *  - text 要么是原文的真实前缀（在完整句边界处），要么是 ''；
 *  - dropped 是被丢掉的尾部原文（可用于 forgot / skip 记录）。
 */
export function truncateSafe(text, maxChars, opts = {}) {
  const s = String(text ?? '');
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : s.length;
  const res = safePrefix(s, limit);
  const dropped = res.text ? s.slice(res.cut) : s;
  const out = {
    text: res.text,
    truncated: res.truncated,
    cut: res.cut,
    dropped,
    reason: res.reason,
  };
  if (res.truncated && opts.ellipsis && out.text) out.text = `${out.text}…`;
  return out;
}

/** 断言用：结果必须是原文前缀且结束在完整句边界（或为空）。 */
export function isSafeResult(original, result) {
  const s = String(original ?? '');
  const t = String(result ?? '');
  if (t === '') return { ok: true, why: 'dropped-whole' };
  // 允许末尾的省略号标记：校验时先去掉再判定前缀与边界
  const body = t.endsWith('…') ? t.slice(0, -1) : t;
  if (!s.startsWith(body)) return { ok: false, why: 'not-a-prefix' };
  if (body === s) return { ok: true, why: 'whole' };
  const last = body[body.length - 1];
  if (!TERMINAL.has(last)) return { ok: false, why: `ends-mid-clause(${JSON.stringify(last)})` };
  return { ok: true, why: 'sentence-boundary' };
}

/**
 * truncateItems(items, maxChars, { idOf, textOf, joiner })
 * 条目级截断：整条保留 / 整条丢弃，绝不切半条。
 * 返回 { text, keptIds, droppedIds, dropped, truncated }
 */
export function truncateItems(items, maxChars, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : Infinity;
  const idOf = opts.idOf || ((item, i) => item?.id ?? item?.sourceId ?? `#${i}`);
  const textOf = opts.textOf || ((item) => String(item?.text ?? item ?? ''));
  const joiner = opts.joiner ?? '\n';
  const kept = [];
  const dropped = [];
  let used = 0;
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const text = textOf(item);
    const id = idOf(item, i);
    const need = kept.length === 0 ? text.length : joiner.length + text.length;
    if (used + need <= limit) {
      kept.push(text);
      used += need;
    } else {
      dropped.push({ id, text, index: i, reason: 'over-budget' });
    }
  }
  return {
    text: kept.join(joiner),
    keptIds: list.map(idOf).filter((id) => !dropped.some((d) => d.id === id)),
    droppedIds: dropped.map((d) => d.id),
    dropped,
    truncated: dropped.length > 0,
  };
}

export const TRUNCATE_RULES = {
  boundaries: { sentence: '。！？!?；;\\n', clause: '，、,（仅用于解释，不作为切点）' },
  protected: ['否定：不/别/没/未/非/无/勿/甭', '时间：今/明/昨/前/后/三天/今天/明天/昨天/后天/前天/上周/下周/本月', '限定：只/仅/除/除了/才/就/都/也', '数字+单位：\\d+(?:\\.\\d+)?\\s*(个|条|次|天|小时|分钟|秒|分|元|块|GB|G|MB|M|KB|K|%|字|行|人|遍|轮|级)'],
  policy: '整条保留或整条丢弃；不切半条；不跨句拼贴；不补写原文没有的字',
};
