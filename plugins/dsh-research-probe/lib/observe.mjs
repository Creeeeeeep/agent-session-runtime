/**
 * 观测状态机（t496）：只算「这次动手之前 windowMin 内有没有搜索」，不参与放行。
 *
 * 内存里每个会话记 lastSearchAt；启动时用 events.jsonl 里最近的 search 行热身，
 * 这样插件热装/进程重启后不会把「刚查过」当成「没查过」。
 */
const MIN_MS = 60 * 1000;

export function createProbe({ config, journal, log, now = Date.now, warmRows = [] }) {
  const state = new Map(); // sessionId -> { lastSearchAt }
  let actions = 0;
  let missed = 0;

  function slot(sessionId) {
    const key = sessionId || '';
    let s = state.get(key);
    if (!s) {
      s = { lastSearchAt: 0 };
      state.set(key, s);
    }
    return s;
  }

  for (const row of warmRows) {
    if (row && row.kind === 'search' && Number.isFinite(row.at)) {
      const s = slot(row.sessionId);
      if (row.at > s.lastSearchAt) s.lastSearchAt = row.at;
    }
  }

  const windowMs = () => Math.max(1, Number(config.windowMin) || 30) * MIN_MS;

  function emit(event) {
    // guard 不等写盘：排到下一轮事件循环，失败只记 probe.log。
    setImmediate(() => {
      try {
        journal.append(JSON.stringify(event));
      } catch (error) {
        try {
          log(`落盘失败（丢这一条）：${error && error.message ? error.message : error}`);
        } catch {
          /* 连日志都失败就算了 */
        }
      }
    });
  }

  function search(sessionId, member, tool) {
    const at = now();
    slot(sessionId).lastSearchAt = at;
    emit({ at, sessionId: sessionId || null, member: member || null, tool, kind: 'search', searched: null, gapMin: null });
  }

  function action(sessionId, member, tool) {
    const at = now();
    const last = slot(sessionId).lastSearchAt;
    const win = windowMs();
    const searched = Boolean(last && at - last <= win);
    const gapMin = last ? Math.round(((at - last) / MIN_MS) * 10) / 10 : null;
    actions += 1;
    if (!searched) missed += 1;
    emit({ at, sessionId: sessionId || null, member: member || null, tool, kind: 'action', searched, gapMin });
    const every = Number(config.reportEveryN) || 0;
    if (every > 0 && actions % every === 0) {
      const pct = actions ? Math.round((missed / actions) * 1000) / 10 : 0;
      log(`已记 ${actions} 次动手，其中未查就动手 ${missed} 次（${pct}%）`);
    }
    return { searched, gapMin };
  }

  return { search, action, stats: () => ({ actions, missed }), windowMin: () => config.windowMin };
}
