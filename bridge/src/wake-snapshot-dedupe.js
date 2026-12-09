// Original work in this repository (MIT).

// t1237：唤醒快照的「同一批未读只投一次」判定。
//
// 背景：会话繁忙时，同一条未读（例如一张 [图片]）会在连续多轮唤醒里被
// buildWakeSnapshotV2 重新生成进快照；模型上一轮已经在上下文里看过它，
// 再投一遍就成了「又给你发了一次」。
//
// 这里把判定抽成纯函数，便于离线验证：
//   - promptedUnreadSeqOf(st)      当前投递水位
//   - pickSnapshotUnread(...)      只挑水位之上的未读，并报已投过多少条
//   - advancePromptedUnreadSeq(...) 投递成功后推进水位
//   - snapshotReadThroughSeq(...)  全部已投过时，让 readThroughSeq 跟上，保证能 mark_read

export function promptedUnreadSeqOf(state) {
  const value = Number(state?.promptedUnreadSeq);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function pickSnapshotUnread(unread, { maxUnread = 12, promptedSeq = 0 } = {}) {
  const list = Array.isArray(unread) ? unread : [];
  const limit = Number.isSafeInteger(maxUnread) && maxUnread > 0 ? maxUnread : 12;
  const watermark = Number.isSafeInteger(promptedSeq) && promptedSeq > 0 ? promptedSeq : 0;
  const items = [];
  let alreadySent = 0;
  for (const msg of list) {
    const seq = Number(msg?.seq);
    if (Number.isSafeInteger(seq) && seq <= watermark) {
      alreadySent += 1;
      continue;
    }
    if (items.length >= limit) break;
    items.push(msg);
  }
  return { items, alreadySent, skippedAll: items.length === 0 && list.length > 0 };
}

export function advancePromptedUnreadSeq(current, messages) {
  const base = Number.isSafeInteger(Number(current)) && Number(current) > 0 ? Number(current) : 0;
  let max = base;
  for (const message of Array.isArray(messages) ? messages : []) {
    const seq = Number(message?.seq);
    if (Number.isSafeInteger(seq) && seq > max) max = seq;
  }
  return max;
}

export function snapshotReadThroughSeq({ skippedAll, lastUnreadSeq, computed }) {
  if (skippedAll) return Number(lastUnreadSeq) || 0;
  return computed;
}

// t1237：状态文件可能被整份写回，lastUnreadSeq 会回退，导致新消息复用旧 seq、
// 把快照里的旧条目「顶掉」。分配 seq 时同时越过 recentMessages 里已有的 seq。
export function nextMessageSeq({ lastUnreadSeq, recentMessages } = {}) {
  const recentMax = (Array.isArray(recentMessages) ? recentMessages : [])
    .reduce((mx, m) => (Number.isSafeInteger(m?.seq) ? Math.max(mx, m.seq) : mx), 0);
  return Math.max(Number(lastUnreadSeq) || 0, recentMax) + 1;
}

// t1237：图/表情入站时没拿到媒体元数据（下载失败、转发消息等）只剩占位文本。
export function isMediaPlaceholder(text) {
  return /^\[(图片|表情|动画表情)\]$/.test(String(text ?? '').trim());
}
// ── t1293：投递幂等（水位会倒退，所以还要按 seq 记一遍） ─────────────────────
//
// 背景：压缩/重启后「已读旧消息」被当新消息重投。水位 promptedUnreadSeq 是
// 单一数字，加载时会被 lastUnreadSeq 的回退夹下去；deliveredSeqs 是真正投进
// 会话的 seq 集合，只增不减。两者取并集判断「这条投过没有」。

/** 这条 seq 是否已经投递过（水位之内，或明确记在 deliveredSeqs 里）。 */
export function isDeliveryDuplicate(state, seq) {
  const n = Number(seq);
  if (!Number.isSafeInteger(n) || n <= 0) return false;
  if (n <= promptedUnreadSeqOf(state)) return true;
  const delivered = Array.isArray(state?.deliveredSeqs) ? state.deliveredSeqs : [];
  return delivered.some((s) => Number(s) === n);
}

/** 还没投进会话的未读（保持原顺序）。 */
export function undeliveredUnread(state, unread) {
  const list = Array.isArray(unread) ? unread : (Array.isArray(state?.unread) ? state.unread : []);
  return list.filter((m) => !isDeliveryDuplicate(state, m?.seq));
}

/** 给一条 seq 打「已投递」标记（返回新的有界、升序数组）。 */
export function markDeliveredSeqs(state, seqs, limit = 300) {
  const seen = new Set((Array.isArray(state?.deliveredSeqs) ? state.deliveredSeqs : [])
    .map((s) => Number(s)).filter((s) => Number.isSafeInteger(s) && s > 0));
  for (const raw of Array.isArray(seqs) ? seqs : []) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) seen.add(n);
  }
  return [...seen].sort((a, b) => a - b).slice(-Math.max(1, limit));
}

/**
 * 繁忙期暂存的唤醒要不要补发。
 *   'replay'  —— 触发它的那条还没投过：现在补一枪
 *   'expired' —— 已经超过 TTL 且没有新的未投递消息：丢掉
 *   'stale'   —— 那条已经被处理（投过/回过），只是还没标读：丢掉
 */
export function decidePendingWakeReplay({ item, state, unread, now = Date.now(), ttlMs = 600000 } = {}) {
  const seq = Number(item?.seq);
  const at = Number(item?.at) || 0;
  const limit = Math.max(0, Number(ttlMs) || 0);
  const expired = at > 0 && limit > 0 && now - at > limit;
  const fresh = undeliveredUnread(state, unread).some((m) => Number(m.seq) >= seq);
  if (fresh) return 'replay';   // 宁可晚回，也不把一条没人回过的消息丢掉
  return expired ? 'expired' : 'stale';
}

/**
 * 加载状态时恢复投递水位：只升不降。
 * 旧实现是 Math.min(promptedUnreadSeq, lastUnreadSeq)，而 lastUnreadSeq 回退是会发生的事
 * （状态文件被整份写回，见本文件 t1237 注释）→ 水位跟着退，投过的未读又变成「没投过」。
 * 唯一例外：seq 编号整体重来（状态被重置/换号），此时不能拿旧水位把新消息全挡住。
 */
export function restoreDeliveryWatermark(val = {}) {
  const prompted = Number(val.promptedUnreadSeq) || 0;
  const deliveredMax = (Array.isArray(val.deliveredSeqs) ? val.deliveredSeqs : [])
    .reduce((mx, s) => (Number.isSafeInteger(Number(s)) && Number(s) > mx ? Number(s) : mx), 0);
  const floor = Math.max(prompted, deliveredMax);
  const lastUnread = Number(val.lastUnreadSeq) || 0;
  return lastUnread > 0 && floor > lastUnread + 1000 ? 0 : floor;
}
