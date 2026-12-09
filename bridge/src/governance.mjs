// Original work in this repository (MIT).

// 治理字段读取 + shadow 规则（t362，A-2 第一阶段：只读，不生效）。
//
// 目标：渲染层能看见 P1-1 写进主表的治理标注（weight / neverProactive / mode / ...），
// 并按「最小集」规则算出「若生效会隐藏哪些条目」，但**不真的隐藏**——
// shadow 模式只记录计划，注入文本必须逐字节不变。
//
// 规则（本单只接这一条）：
//   G1：kind === 'fact' 且 weight === 1 → 不进入【记忆·定论】。
//   neverProactive 本单不接（它是「主动提」判定用的，不影响【最近】这个上下文块）。

export const GOVERNANCE_FIELDS = ['weight', 'neverProactive', 'mode', 'whenToRaise', 'ruleId', 'reasonCode', 'govVersion'];

export const GOVERNANCE_RULES = [
  {
    id: 'G2_g_protected',
    scope: 'fact',
    when: 'reasonCode ∈ {"identity_core","explicit_rule","voice_identity","relation_core"} 或 id ∈ G2_PROTECTED_IDS（12 要害 id）',
    action: '即使低权重也不隐藏（护栏，优先于 G1）',
    why: '身份/规矩/声音/关系类记忆藏掉是改人格，不是省预算',
  },
  {
    id: 'G1_fact_low_weight',
    scope: 'fact',
    when: 'kind === "fact" && weight === 1',
    action: '按规则隐藏（shadow 下只记录）',
    why: 'weight=1 的定论条目是低价值事实，不值得占定论块预算',
  },
];

/** G2 保护的 reasonCode 集合（身份 / 明确规矩 / 声音身份 / 关系核心）。 */
export const G2_PROTECTED_REASON_CODES = ['identity_core', 'explicit_rule', 'voice_identity', 'relation_core'];

/** G2 的 id 兜底清单（t689/t698：reasonCode 被误标/漏标时仍护住要害）。 */
export const G2_PROTECTED_IDS = [
  'demo_rule_01', // 示例：受保护条目（票务）
  'demo_rule_02', // 示例：受保护条目（伴侣）
  'demo_rule_03', // 示例：受保护条目（家人）
  'demo_rule_04', // 示例：受保护条目（好友）
  'demo_birthday',   // 示例：生日类条目
  'demo_alias',      // 示例：自取名与称呼
  'demo_voice',      // 示例：声音身份
  'demo_relation',   // 示例：关系核心
];

/** 读条目上的治理字段；没有任何治理字段时返回 undefined（未标注条目行为完全不变）。 */
export function readGovernance(entry) {
  if (!entry || typeof entry !== 'object') return undefined;
  const out = {};
  let annotated = false;
  for (const field of GOVERNANCE_FIELDS) {
    const value = entry[field];
    if (value === undefined || value === null) continue;
    out[field] = value;
    annotated = true;
  }
  if (!annotated) return undefined;
  return out;
}

/** 取出可直接展开进条目的治理字段（不含 annotated 标记）。 */
export function governanceFields(entry) {
  const gov = readGovernance(entry);
  if (!gov) return {};
  const { annotated, ...rest } = gov;
  return rest;
}

/** 单条判定：返回 {hide, ruleId, reason} —— 只回答「规则会不会隐藏它」。
 *  优先级：G2 护栏先于 G1（G2 命中即 raise，不看 weight）。 */
export function decideEntry(entry) {
  if (!entry || typeof entry !== 'object') return { hide: false };
  if (entry.kind === 'fact' && (
    G2_PROTECTED_REASON_CODES.includes(String(entry.reasonCode ?? '')) ||
    G2_PROTECTED_IDS.includes(String(entry.id ?? ''))
  )) {
    return { hide: false, ruleId: 'G2_g_protected', reason: '身份/规矩/声音/关系类记忆受保护，不隐藏' };
  }
  if (entry.kind === 'fact' && Number(entry.weight) === 1) {
    return { hide: true, ruleId: 'G1_fact_low_weight', reason: 'weight=1 的 fact 不进入定论块' };
  }
  return { hide: false };
}

/**
 * 对一批候选条目算 shadow 计划。
 *
 * shadow=true（默认）：hidden 里的条目只是「若生效会被隐藏」，调用方不得据此删条目。
 * shadow=false：仅用于离线验证判定是否正确（本单不接进渲染，也不写盘）。
 */
export function planFactShadow(items, { shadow = true, lineOf = null } = {}) {
  const list = Array.isArray(items) ? items : [];
  const hidden = [];
  let annotated = 0;
  for (const entry of list) {
    const gov = readGovernance(entry);
    if (gov) annotated += 1;
    const decision = decideEntry(entry);
    if (!decision.hide) continue;
    const chars = typeof lineOf === 'function' ? String(lineOf(entry) || '').length : String(entry.text || '').length;
    hidden.push({
      id: String(entry.id ?? ''),
      owner: entry.owner ?? null,
      kind: entry.kind ?? null,
      weight: Number(entry.weight),
      chars,
      reason: decision.reason,
      ruleId: decision.ruleId,
    });
  }
  const hiddenChars = hidden.reduce((sum, item) => sum + item.chars + 1, 0);
  return {
    shadow: shadow === true,
    total: list.length,
    annotated,
    hidden,
    hiddenCount: hidden.length,
    hiddenChars,
    keptCount: list.length - hidden.length,
    rules: GOVERNANCE_RULES.map((rule) => rule.id),
  };
}

/** 渲染层用的紧凑摘要（写进 renderStructured 的 stats.governance）。 */
export function governanceSummary(plan) {
  if (!plan) return undefined;
  return {
    shadow: plan.shadow,
    rules: plan.rules,
    annotated: plan.annotated,
    hidden: plan.hidden.map(({ id, chars, ruleId }) => ({ id, chars, ruleId })),
    wouldHide: plan.hidden.map((item) => item.id),
    wouldHideCount: plan.hiddenCount,
    wouldSaveChars: plan.hiddenChars,
  };
}
