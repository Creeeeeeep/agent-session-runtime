// Original work in this repository (MIT).

// t1309：状态类记忆（服务/进程/开关/依赖/索引「现在是什么样」）的识别与过期判定。
//
// 背景：t1308 手动清了 8 条过期状态，但写入侧不设防，旧话还会再进来。
// 本模块只做判定，不做 I/O：
//   · detectStateMemory(text)  → { matched, reason }：写入侧把记录标成 kind='state' + asOf=now；
//   · stateAsOf(record)        → 时间戳：状态断言是什么时候成立的（优先 asOf，退回 createdAt）；
//   · isStateExpired(record, now) → 超过 STATE_TTL_DAYS 的状态不再注入（渲染侧负责记日志）。
//
// 口径（故意宽松，只标类不拒收；误标代价是「7 天后不再注入」）：
//   1) 「在」只认「在跑/在运行/还在/还没起」这类谓词，不认光杆「在」（中文里太常见，会全军覆没）；
//   2) 「开关」可以单独成信号——它本身就是服务状态话题；
//   3) 「进度/待定/停用」按任务单原词收，宁可多标；
//   4) 「待确认」不收——那是冲突裁决（t1260 status 那套）的词，不归状态过期管。
export const STATE_KIND = 'state';
export const STATE_TTL_DAYS = 7;

// 系统主体：没有它，「在跑/停了/开关」这些词会被日常聊天大量误伤（「现在跑团」「电影停了」）。
const SYSTEM_SUBJECT = /(服务|进程|端口|接口|网关|桥接|索引|依赖|语义|向量|知识图谱|模型|插件|引擎|后台|worker|daemon|pid|semanticSearch|semantic_search|Milvus|GraphRAG|Ollama|ComfyUI|8798|bert_np|GPU|显存|节点|队列|定时|计划任务|LLM)/i;

// 主体 + 谓词；只有「待补/缺依赖/待定/进度」这类本身就在说状态的词不要求主体。
const STATE_PATTERNS = [
  { re: /(没起|没起来|起没起|没在跑|没运行|没拉起来|拉不起来|起不来|停了|挂了|崩了|掉线|离线)/, reason: 'run-state', subject: true },
  { re: /(在跑|在运行|还在|活着|正常运行|服务正常|已经开着)/, reason: 'alive', subject: true },
  // 「开关」本身是主体，但后面必须跟状态词，光提「开关的事」不算。
  { re: /开关[^。；\n]{0,12}(开|关|false|true|没|未|启用|禁|on|off)/i, reason: 'switch', subject: false },
  { re: /(?:^|[^a-z])false(?:[^a-z]|$)/i, reason: 'bool-false', subject: true },
  { re: /(待补|待装|缺依赖|缺着|依赖[^。；\n]{0,8}(缺|没装|未装|没配|缺失)|bert_np[^。；\n]{0,10}(缺失|没装|缺))/i, reason: 'dependency', subject: false },
  { re: /(未启用|没启用|未开启|未安装|没安装|停用|已停用|禁用)/, reason: 'disabled', subject: true },
  { re: /(进度[^。；\n]{0,8}(\d+%|百分之|成|待|没|未))/, reason: 'progress', subject: false },
  { re: /(待定)/, reason: 'pending', subject: false },
];

export function detectStateMemory(text) {
  const body = String(text ?? '');
  if (!body.trim()) return { matched: false, reason: '' };
  const hasSubject = SYSTEM_SUBJECT.test(body);
  for (const { re, reason, subject } of STATE_PATTERNS) {
    if (subject && !hasSubject) continue;
    if (re.test(body)) return { matched: true, reason };
  }
  return { matched: false, reason: '' };
}

export function stateAsOf(record) {
  const raw = record?.asOf ?? record?.validFrom ?? record?.createdAt ?? '';
  const t = Date.parse(String(raw));
  return Number.isNaN(t) ? 0 : t;
}

export function isStateExpired(record, now = Date.now()) {
  if (!record || record.kind !== STATE_KIND) return false;
  const at = stateAsOf(record);
  if (!at) return true; // 标了 state 却没有时间：无法证明新鲜，按过期处理
  return (Number(now) - at) > STATE_TTL_DAYS * 24 * 60 * 60 * 1000;
}