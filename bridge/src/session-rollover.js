// Adapted from surfcore v0.8.9 — src/session-rollover.js
// MIT License — Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors.
// Modified for this repository; see NOTICE and docs/SOURCES.md for details.

/**
 * 会话滚动（session rollover）：一条 DSH 会话聊太久，每次请求都要把整段历史重发一遍。
 *
 * 实测（2026-10-30 报告）：同一条会话 19.5 小时后，单步输入从 6.9 万涨到 43.5 万 token，
 * 常见 25~33 万；而每一轮还会因为工具调用重发 5 次左右。所以"换会话"是成本第一杠杆。
 *
 * 本文件只放**纯逻辑**（零 I/O、零副作用）：
 *   · 该不该换（shouldRollSession）
 *   · 换的时候给下一段会话留什么交接（buildHandoffBlock）
 *
 * 真正的副作用（retireSession / 落盘 / 提示词注入）留在 bridge。
 */

/** 默认关闭：新用户不主动换会话；开启前必须理解上下文会被重置。 */
export const DEFAULT_ROLLOVER = Object.freeze({
  enabled: false,
  tokens: 500000,
  turns: 0,
  // 2026-11-11（t147）：token 数会被 ACP 压缩压住，永远到不了阈值，补两个兜底触发。
  // 代码默认 0（关闭），是否启用由 socialV2.context 决定，默认行为与改造前一致。
  maxAgeHours: 0,
  maxTurns: 0,
  summary: true,
  keepRecent: 24,
  recentChars: 800,
  summaryMaxChars: 1200,
  // 刚建出来的会话（第 1 轮）不滚，否则交接摘要会变成"和空气交接"。
  minTurnsBeforeRoll: 2
});

const clampInt = (value, fallback, min, max) => {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

/**
 * 把 `socialV2.context` 里那一小段配置收成可用形态。
 * 注意：读的是真配置对象，缺省一律回落到 DEFAULT_ROLLOVER。
 */
export function normalizeRolloverConfig(context = {}) {
  const src = context && typeof context === 'object' ? context : {};
  const rawEnabled = src.rolloverEnabled;
  const enabled = rawEnabled === undefined ? DEFAULT_ROLLOVER.enabled : rawEnabled !== false;
  return {
    enabled,
    // 2026-11-07：口径从「累计计费」改为「当前上下文」。
    // 旧字段 rolloverTokens 是累计账单含义，不能继续拿来当上下文阈值；
    // 新字段 rolloverContextTokens 缺省 50 万，老配置里的 8 万不会再误触发。
    tokens: clampInt(src.rolloverContextTokens, DEFAULT_ROLLOVER.tokens, 0, 2_000_000),
    turns: clampInt(src.rolloverTurns, DEFAULT_ROLLOVER.turns, 0, 100_000),
    // t147：存活时长（小时）与回合数兜底，0=关闭。
    maxAgeHours: clampInt(src.rolloverMaxAgeHours, DEFAULT_ROLLOVER.maxAgeHours, 0, 24 * 365),
    maxTurns: clampInt(src.rolloverMaxTurns, DEFAULT_ROLLOVER.maxTurns, 0, 100_000),
    summary: src.rolloverSummary === undefined ? DEFAULT_ROLLOVER.summary : src.rolloverSummary !== false,
    keepRecent: clampInt(src.rolloverKeepRecent, DEFAULT_ROLLOVER.keepRecent, 4, 200),
    recentChars: clampInt(src.rolloverRecentChars, DEFAULT_ROLLOVER.recentChars, 200, 2000),
    summaryMaxChars: clampInt(src.rolloverSummaryMaxChars, DEFAULT_ROLLOVER.summaryMaxChars, 400, 4000),
    minTurnsBeforeRoll: clampInt(src.rolloverMinTurns, DEFAULT_ROLLOVER.minTurnsBeforeRoll, 0, 1000)
  };
}

/**
 * 该不该换会话。
 *
 * 阈值之间是"或"关系：谁先到都算。
 *   · tokens  —— 本轮真正带入模型的上下文（ACP 压缩后会一直偏低，见 t147）；
 *   · turns   —— 旧字段 rolloverTurns（回合数）；
 *   · maxTurns—— t147 新增回合上限（与 turns 同义，保留旧字段兼容）；
 *   · maxAgeHours —— t147 新增：会话存活超过 N 小时就滚，兜住"token 永远到不了阈值"。
 * 任一维度 <= 0 表示该维度不启用；全关就等于完全不滚。
 *
 * `contextTokens` 是当前这一轮真正带入模型的上下文（不是会话累计账单）。
 * 保留 `usedTokens` 作为旧名兼容测试/调用方；`ageHours` 由调用方按 sessionStartedAt 计算。
 */
export function shouldRollSession({ usedTokens = 0, contextTokens, turns = 0, ageHours = 0, config = DEFAULT_ROLLOVER } = {}) {
  const cfg = { ...DEFAULT_ROLLOVER, ...(config || {}) };
  if (cfg.enabled === false) return false;
  const used = Math.max(0, Math.round(Number(contextTokens ?? usedTokens) || 0));
  const count = Math.max(0, Math.round(Number(turns) || 0));
  const age = Math.max(0, Number(ageHours) || 0);
  if (count < cfg.minTurnsBeforeRoll) return false;
  const byTokens = cfg.tokens > 0 && used >= cfg.tokens;
  const byTurns = (cfg.turns > 0 && count >= cfg.turns) || (cfg.maxTurns > 0 && count >= cfg.maxTurns);
  const byAge = cfg.maxAgeHours > 0 && age >= cfg.maxAgeHours;
  return byTokens || byTurns || byAge;
}

/** 一条记忆消息压成一行：`谁：内容`，去掉换行、截断。 */
function oneLine(who, text, limit = 48) {
  const name = String(who ?? '').replace(/\s+/g, ' ').trim() || '某人';
  const body = String(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/【[^】]*】/g, '')
    .trim();
  if (!body) return '';
  const clipped = body.length > limit ? `${body.slice(0, limit)}…` : body;
  return `· ${name}：${clipped}`;
}

/**
 * 生成"交接块"：下一段会话第一屏会看到它。
 *
 * 为什么需要它：换会话会丢掉**对话流**（不是记忆——记忆卡每轮都注入）。
 * 所以交接只需要说清"刚才在聊什么、聊到哪"，不需要复述全部历史。
 * 这里刻意用规则拼（不额外花一次模型调用），并且明确要求"别提前进换过会话"。
 */
const HANDOFF_FIELDS = ['在等谁', '没交的活', '答应过没做的'];

// 2026-11-11（t151）：交接块新增两栏——「走偏与修正」「为什么这么定」。
const HANDOFF_EXTRA_FIELDS = ['走偏与修正', '为什么这么定'];
// 2026-11-18（t657）：常驻通道栏（跑团群等），内容来自 socialV2.handoffExtraLines；为空时不渲染。
const HANDOFF_CHANNEL_FIELD = '常驻通道';
// t1235：原话栏。最后几轮**逐字**，让接手的新窗口先读到语域再开口（不 oneLine 截断）。
const VOICE_FIELD = '原话';
const VOICE_ITEM_MAX = 200;
const VOICE_BUDGET_DEFAULT = 600;
const VOICE_MAX_ITEMS = 5;
const DECISION_HINT = /(决定|定成|改成|改为|结论|因为|所以|不再|放弃|采用|方案|优先|原因是)/;

/**
 * 从最近消息里提取「为什么这么定」：只认自己（isSelf）说过的、带判断词的两句。
 * 纯规则，提取不到返回空数组，调用方写「理由未记录」，不编。
 */
export function extractDecisionRationale(recent = [], limit = 50) {
  const arr = Array.isArray(recent) ? recent : [];
  const out = [];
  for (let i = arr.length - 1; i >= 0 && out.length < 2; i -= 1) {
    const msg = arr[i];
    if (!msg || msg.isSelf !== true) continue;
    const text = String(msg.plain ?? msg.text ?? '').replace(/\s+/g, ' ').trim();
    if (text.length < 8 || !DECISION_HINT.test(text)) continue;
    const clipped = text.length > limit ? `${text.slice(0, limit)}…` : text;
    if (!out.includes(clipped)) out.push(clipped);
  }
  return out;
}

/**
 * 「没交的活」对账：逐条查真实状态（agent-teams team.json），已完成的改写成
 * 「已落地（证据：…）」，查不到/超时保留原文并标「未核实」。整块有 2.5s 预算。
 * lookup(id) 由调用方注入（读 team.json / 报告文件 mtime），返回
 * { status, subject, assignee, evidence } 或 null。
 */
export function reconcileHandoffTasks(tasks = [], { lookup = null, now = () => Date.now(), budgetMs = 2500, maxItems = 4 } = {}) {
  const arr = (Array.isArray(tasks) ? tasks : [tasks])
    .map((t) => String(t ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, maxItems);
  const started = now();
  const out = [];
  for (const line of arr) {
    if (now() - started > budgetMs) {
      out.push(`${line}（未核实：核实超时）`);
      continue;
    }
    const id = (/^(t\d+)/.exec(line) || [])[1] || '';
    if (!id || typeof lookup !== 'function') {
      out.push(`${line}（未核实）`);
      continue;
    }
    let info = null;
    try { info = lookup(id); } catch { info = null; }
    if (!info) {
      out.push(`${line.replace(/（[^）]*）$/, '')}（未核实）`);
      continue;
    }
    const status = String(info.status || '').trim() || 'unknown';
    const subject = String(info.subject || '').trim() || line.replace(/^t\d+\s*/, '');
    const done = status === 'completed' || status === 'cancelled';
    if (done) {
      const evidence = String(info.evidence || '').trim() || `team.json 状态 ${status}`;
      out.push(`✅ ${id} ${subject}（已落地：${status}；证据：${evidence}）`);
    } else {
      out.push(`${id} ${subject}（真实状态：${status}${info.assignee ? `，${info.assignee}` : ''}）`);
    }
  }
  return out;
}

function clipLine(text, limit) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

/** handoff 文件名时间戳：YYYYMMDD-HHmmss（本地时间）。 */
export function handoffFileStamp(now = Date.now()) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 交接文件名：handoff-<YYYYMMDD-HHmmss>.md（桥接负责写盘与保 30 份）。 */
export function handoffFileName(now = Date.now()) {
  return `handoff-${handoffFileStamp(now)}.md`;
}

/**
 * 交接自检行：新会话第一次醒来时贴在交接块后面。
 *
 * 2026-11-10（t74）：交接块在旧会话里生成，那时代码还不知道新令牌；retireSession 之后
 * 会话令牌才轮换，12:22 的事故就是交接里带了旧令牌、qq_* 全部 401。所以令牌不能进
 * 落盘文件，只能在**注入时**（新会话已建好、token 已轮换）由桥接用当前值补这一行。
 * 会话 id 同样在注入时取，确保说的是「现在这条新会话」。
 */
export function handoffSelfCheckLine({ sessionId = '', token = '', handoffSeq = 0 } = {}) {
  const sid = String(sessionId ?? '').trim();
  const tok = String(token ?? '').trim();
  if (!sid || !tok) return '';
  const seq = Number(handoffSeq) > 0 ? `第 ${Number(handoffSeq)} 份` : '本次';
  return `【交接自检】接的是${seq} handoff（新会话 ${sid}）；本轮令牌：${tok}（旧令牌已失效，调用 qq_* 时用它；若仍 401 说明桥接未重启或令牌又被轮换）。`;
}

/**
 * 生成「交接块」：下一段会话第一屏会看到它。
 *
 * 2026-11-10：除「最近聊了什么」外，固定三栏（在等谁 / 没交的活 / 答应过没做的）。
 * 三栏数据由桥接从最近消息、会话任务板、自己说过的承诺里规则推导；没内容写「无」，不编。
 * 块尾带接收回执：新会话第一次醒来只需认下，不要复述、不要主动开工（2026-11-18 按owner要求改）。
 */
export function buildHandoffBlock({
  key = '',
  recent = [],
  closure = '',
  waitingFor = '',
  pendingTasks = [],
  promises = [],
  handoffSeq = 0,
  handoffFile = '',
  corrections = '',
  rationale = [],
  identity = null,
  // t657：常驻通道（如跑团群）。默认空数组；为空时交接块与改造前逐字节一致。
  handoffExtraLines = [],
  // t1235：原话栏（最后 3~5 轮逐字）。默认空数组；为空时输出与改造前逐字节一致。
  voice = [],
  voiceBudget = VOICE_BUDGET_DEFAULT,
  now = Date.now(),
  config = DEFAULT_ROLLOVER
} = {}) {
  const cfg = { ...DEFAULT_ROLLOVER, ...(config || {}) };
  // t1235：只有真的有原话时才把整块预算抬到 1600（不改 1200 的默认语义）。
  const hasVoiceInput = (Array.isArray(voice) ? voice : [voice]).some((v) => v && String(v.text ?? v.plain ?? '').trim());
  const maxChars = hasVoiceInput
    ? Math.max(200, Math.max(Number(cfg.summaryMaxChars) || DEFAULT_ROLLOVER.summaryMaxChars, 1600))
    : Math.max(200, Number(cfg.summaryMaxChars) || DEFAULT_ROLLOVER.summaryMaxChars);
  const recentBudget = Math.max(120, Number(cfg.recentChars) || DEFAULT_ROLLOVER.recentChars);
  const saidFull = clipLine(closure, Math.max(60, Math.floor(maxChars / 3)));
  const waiting = clipLine(waitingFor, 120);
  const tasks = (Array.isArray(pendingTasks) ? pendingTasks : [pendingTasks]).map((t) => clipLine(t, 80)).filter(Boolean).slice(0, 4);
  const promised = (Array.isArray(promises) ? promises : [promises]).map((t) => clipLine(t, 80)).filter(Boolean).slice(0, 3);
  const correctionsText = clipLine(corrections, 160);
  let rationaleLines = (Array.isArray(rationale) ? rationale : [rationale]).map((t) => clipLine(t, 80)).filter(Boolean).slice(0, 2);

  // t154：身份段——新窗口最常带错的假设是「我是谁、在哪个队、能不能派活」。
  // 硬事实由桥接在生成时算好传进来；这里只负责渲染，不再二次推断。
  const idn = identity && typeof identity === 'object' ? identity : {};
  const identityLines = [];
  if (idn.sessionId || idn.team || idn.handoffNo) {
    identityLines.push(`【身份】handoff #${Number(idn.handoffNo) || 0} · session ${clipLine(idn.sessionId, 60) || '未知'} · 队伍 ${clipLine(idn.team, 40) || '无'} · 队长 ${clipLine(idn.captain, 60) || '—'} · 角色 ${clipLine(idn.role, 40) || '—'}`);
    if (idn.toolFace) identityLines.push(`【工具面】${clipLine(idn.toolFace, 160)}（守卫口径，预设可能再收）`);
    identityLines.push(`【自检】先拿上面三行硬事实对照你自己：session、team、captain 任一不符，第一条消息先明确回「自检不一致：<项>（期望 …，实际 …）」，不要静默继续。`);
  }
  const mismatch = (Array.isArray(idn.mismatch) ? idn.mismatch : []).map((t) => clipLine(t, 120)).filter(Boolean);
  if (mismatch.length) identityLines.push(`⚠️ 自检不一致：${mismatch.join('；')}`);

  // t657：常驻通道段。只有真的配了内容才出现；空数组时不产生任何行（保证与旧输出逐字节一致）。
  const extraLines = (Array.isArray(handoffExtraLines) ? handoffExtraLines : [handoffExtraLines])
    .map((line) => clipLine(line, 300))
    .filter(Boolean)
    .slice(0, 6);
  const extraSection = extraLines.length
    ? [`【${HANDOFF_CHANNEL_FIELD}】`, ...extraLines.map((line) => `- ${line}`)]
    : [];

  const head = '【会话交接】上一段聊太长了，已经换了一段新的接上。';
  const tail = '接着聊就行；不要提「换过会话」这件事，也不用重新自我介绍。';
  const receipt = handoffSeq > 0
    ? `交接已接收：在读第 ${handoffSeq} 份 handoff 文件${handoffFile ? `（${handoffFile}）` : ''}；接着聊就行，不用复述，也别自己开工。`
    : '';

  const lines = [];
  for (const msg of (Array.isArray(recent) ? recent.slice(-cfg.keepRecent) : [])) {
    if (!msg || msg.isSelf === true) continue;
    const line = oneLine(msg.who ?? msg.name ?? msg.sender ?? '', msg.plain ?? msg.text ?? '');
    if (line) lines.push(line);
  }

  // t1235：原话栏——逐字，不做 oneLine 截断；单条 ≤200 字，总额超预算时从最早整条丢（不切半句）。
  const voiceItems = (Array.isArray(voice) ? voice : [voice])
    .map((v) => {
      if (!v) return null;
      const raw = String(v.text ?? v.plain ?? '').replace(/\r\n?/g, '\n').trim();
      if (!raw) return null;
      const text = raw.length > VOICE_ITEM_MAX ? `${raw.slice(0, VOICE_ITEM_MAX)}…` : raw;
      const self = v.isSelf === true;
      const who = String(v.who ?? v.name ?? v.sender ?? '').trim() || (self ? '我' : '对方');
      return `· ${who}：${text}`;
    })
    .filter(Boolean)
    .slice(-VOICE_MAX_ITEMS);
  const voiceBudgetN = Math.max(200, Number(voiceBudget) || VOICE_BUDGET_DEFAULT);
  const voiceChars = (arr) => arr.reduce((n, line) => n + line.length + 1, 0);
  let voiceLines = [...voiceItems];
  while (voiceLines.length && voiceChars(voiceLines) > voiceBudgetN) voiceLines.shift();
  const voiceHead = `【${VOICE_FIELD}】最后 ${voiceLines.length} 条原话，逐字照抄——先看清我平时怎么说话（语气词、断句都别改），再开口。`;

  const compose = ({ recentLines, said, taskLines, promiseLines, receiptText }) => {
    const body = [head, ...identityLines, ...extraSection,
      `【${HANDOFF_FIELDS[0]}】${waiting || '无'}`,
      `【${HANDOFF_FIELDS[1]}】${taskLines.length ? taskLines.join('；') : '无'}`,
      `【${HANDOFF_FIELDS[2]}】${promiseLines.length ? promiseLines.join('；') : '无'}`,
      `【${HANDOFF_EXTRA_FIELDS[0]}】${correctionsText || '无'}`,
      `【${HANDOFF_EXTRA_FIELDS[1]}】${rationaleLines.length ? rationaleLines.join('；') : '理由未记录'}`];
    if (said) body.push(`刚才收在：${said}`);
    if (voiceLines.length) body.push(voiceHead, ...voiceLines);
    if (recentLines.length) body.push('最近几句：', ...recentLines);
    body.push(tail);
    if (receiptText) body.push(receiptText);
    return body.join('\n');
  };

  let recentLines = [...lines];

  // t222: rationale 与最近几句去重——同一件事只在「为什么这么定」里留一次。
  const dedupeNorm = (v) => String(v).replace(/[s，。！？；：、,.!?;:'"“”‘’…-]/g, '')
  const rationaleNorm = rationaleLines.map(dedupeNorm).filter((v) => v.length >= 8)
  if (rationaleNorm.length) {
    recentLines = recentLines.filter((line) => {
      const n = dedupeNorm(line)
      if (n.length < 8) return true
      return !rationaleNorm.some((r) => r.includes(n) || n.includes(r))
    })
  }
  let said = saidFull;
  let taskLines = [...tasks];
  let promiseLines = [...promised];

  // t222b: 「为什么这么定」与「刚才收在」/「最近几句」去重，同一件事只留一处。
  {
    const norm2 = (v) => String(v).replace(/[s，。！？；：、,.!?;:'"“”‘’…-]/g, '')
    const saidNorm = norm2(said)
    const recentNorm = recentLines.map(norm2).filter((v) => v.length >= 8)
    rationaleLines = rationaleLines.filter((r) => {
      const n = norm2(r)
      if (!n) return false
      if (saidNorm && saidNorm.includes(n)) return false
      return !recentNorm.some((x) => x.includes(n))
    })
  }

  // 1) 「最近几句」先压到 recentChars 预算内
  const recentChars = (arr) => arr.reduce((n, line) => n + line.length + 1, 0);
  while (recentLines.length && recentChars(recentLines) > recentBudget) recentLines.shift();
  // 2) 再按总额上限：先让承诺/任务行让位，再压「最近几句」，最后才动收尾摘要（三栏本身保留）
  const tooLong = () => compose({ recentLines, said, taskLines, promiseLines, receiptText: receipt }).length > maxChars;
  while (promiseLines.length && tooLong()) promiseLines.pop();
  while (taskLines.length && tooLong()) taskLines.pop();
  while (recentLines.length && tooLong()) recentLines.shift();
  for (let guard = 0; said && tooLong() && guard < 50; guard += 1) {
    said = said.length > 21 ? said.slice(0, said.length - 20) : '';
  }
  // t1235：原话栏最后让位（优先保留）；超限时仍从最早一条整条丢。
  while (voiceLines.length && tooLong()) voiceLines.shift();
  // 3) 仍超时硬截断（三栏在最前，不会被截掉）
  let block = compose({ recentLines, said, taskLines, promiseLines, receiptText: receipt });
  if (block.length > maxChars) block = `${block.slice(0, Math.max(80, maxChars - 1))}…`;
  return block;
}

/** 交接块是不是「有内容」（没有对话、收尾与三栏内容时就不注入）。 */
export function handoffIsUseful(block) {
  const text = String(block ?? '').trim();
  if (!text) return false;
  if (/最近几句|刚才收在/.test(text)) return true;
  return text.split('\n').some((line) => {
    const m = /^【(在等谁|没交的活|答应过没做的|走偏与修正|为什么这么定)】(.*)$/.exec(line.trim());
    if (!m) return false;
    const value = m[2].trim();
    return value !== '' && value !== '无' && value !== '理由未记录';
  });
}

/**
 * t193：交接文件落盘，失败重试一次（同名覆盖，幂等，不会写两份）。
 * io 由调用方注入，方便测试；失败通过 onWarn 上报，绝不静默。
 * 返回 { ok, file, retried, error }。
 */
export function writeHandoffWithRetry({ dir, file, body, keep = 30, io, join = (d, f) => `${d}/${f}`, onInfo = () => {}, onWarn = () => {} }) {
  const writeOnce = () => {
    io.mkdirSync(dir, { recursive: true });
    io.writeFileSync(join(dir, file), body, 'utf8');
    const kept = io.readdirSync(dir).filter((f) => /^handoff-\d{8}-\d{6}\.md$/.test(f)).sort();
    for (const old of kept.slice(0, Math.max(0, kept.length - keep))) {
      try { io.unlinkSync(join(dir, old)); } catch {}
    }
  };
  try {
    writeOnce();
    return { ok: true, file, retried: false };
  } catch (firstError) {
    onWarn(`交接文件首次写入失败：${firstError?.message ?? firstError}；重试一次（同名覆盖）`);
  }
  try {
    writeOnce();
    return { ok: true, file, retried: true };
  } catch (secondError) {
    return { ok: false, file: '', retried: true, error: String(secondError?.message ?? secondError) };
  }
}
