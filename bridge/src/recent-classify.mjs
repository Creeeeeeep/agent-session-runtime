// Original work in this repository (MIT).

// t461：「最近」块的可机械复现分类（life / work / proc / unknown）。
// 只用正则与词表，不用模型判断；同一段文本永远得到同一个类别。
// 规则原文固定在这里，审计脚本与渲染层共用同一份。

export const RECENT_CATEGORIES = ['life', 'work', 'proc', 'unknown'];

// 生活：情绪、身体、吃饭、睡觉、家人朋友、约定、关系。
export const LIFE_RE = /想你|爱你|喜欢|讨厌|难过|开心|累|疼|冷|饿|睡|吃|回家|见面|陪|约|生日|礼物|车票|承诺|答应|别忘|提醒|吵架|委屈|害怕|担心|妈妈|爸爸|家人|哥哥|姐姐|妹妹|老婆|朋友|心情|身体|药|医院|感冒|发烧|晚安|早安/g;

// 工作：任务号、派活、验收、文档、技术词。
export const WORK_RE = /代码|脚本|配置|日志|接口|端口|插件|语音|转写|微信|渲染|训练|模型|权重|峰谷|讲坛|讲座|报名|部署|测试|跑|重启|备份|报错|文件|路径|目录|命令|版本|函数|模块|任务|报告|上线|修复|提交|仓库|代理|PSD|骨骼|拆分|绑定|控制台|网页|浏览器|键盘|鼠标|t\d{2,3}|\.(?:js|mjs|json|jsonl|md|py|ps1|bat|png|jpg)\b|[A-Za-z]:[\/]|https?:\/\//gi;

// 过程话：文件路径、命令、行号、版本号、工具名、连续代码符号、纯日志。
export const PROC_RE = /(?:[A-Za-z]:[\/]|\/(?:[\w.-]+\/)+[\w.-]+|\.(?:mjs|js|json|jsonl|md|py|ps1|bat|png|jpg|log)\b|\b第?\d{1,5}\s*行\b|:\d{2,5}\b|\bv?\d+\.\d+(?:\.\d+)?\b|=>|->|--[a-z][\w-]*|\b(?:npm|pnpm|node|python3?|py|git|curl|bash|taskkill|schtasks|ping|netstat|grep|sed|awk)\b|`[^`]{2,}`|[{}();]{2,}|\b[0-9a-f]{7,40}\b)/gi;

function hitsOf(re, text) {
  const matches = String(text || '').match(re) || [];
  return matches.map((m) => m.toLowerCase());
}

/** 分类结果：{ category, hits: {life, work, proc}, matched: {life, work, proc}, ruleId } */
export function classifyRecent(text) {
  const src = String(text || '');
  const life = hitsOf(LIFE_RE, src);
  const work = hitsOf(WORK_RE, src);
  const proc = hitsOf(PROC_RE, src);
  const matched = { life: [...new Set(life)], work: [...new Set(work)], proc: [...new Set(proc)] };
  const hits = { life: life.length, work: work.length, proc: proc.length };
  let category = 'unknown';
  let ruleId = 'REC-UNKNOWN-0';
  if (hits.life > 0 && hits.life >= hits.work) {
    category = 'life';
    ruleId = 'REC-LIFE-1';
  } else if (hits.proc >= 2 && hits.proc >= hits.work) {
    category = 'proc';
    ruleId = 'REC-PROC-2';
  } else if (hits.work > 0) {
    category = 'work';
    ruleId = 'REC-WORK-3';
  } else if (hits.proc > 0) {
    category = 'proc';
    ruleId = 'REC-PROC-4';
  }
  return { category, hits, matched, ruleId };
}

/** 仅供审计/回放：对一组条目逐条分类并给出汇总。 */
export function classifyEntries(entries) {
  const rows = (entries || []).map((entry) => ({ id: entry.id, ts: entry.ts, kind: entry.kind, text: String(entry.text || ''), ...classifyRecent(entry.text) }));
  const counts = Object.fromEntries(RECENT_CATEGORIES.map((c) => [c, rows.filter((r) => r.category === c).length]));
  return { rows, counts, total: rows.length };
}

/** 规则原文（文档与审计脚本直接引用这份，避免两处抄写漂移）。 */
export function ruleSource() {
  return { LIFE_RE: LIFE_RE.source, WORK_RE: WORK_RE.source, PROC_RE: PROC_RE.source, order: ['life(优先，且 life>=work)', 'proc(proc>=2 且 proc>=work)', 'work(work>0)', 'proc(proc>0)', 'unknown'] };
}
