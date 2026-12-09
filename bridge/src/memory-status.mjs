// Original work in this repository (MIT).

// t1199：记忆记录的状态谓词（B3）。
//
// 判断层设计稿 v2 §4 只要求「读端按 status 过滤」，不要求现在就写 status 字段。
// 规则：
//   · status 存在 → 以它为准，只有 'active' 可注入/渲染；
//     pending_review / conflict / rumor / expired / superseded 以及未知值一律拦；
//     rumor 仍可被检索（拦截只发生在渲染与注入两个点，不在 memory-search）。
//   · status 缺失 → 兼容旧数据：有 supersededBy 就当已取代拦下，否则放行。
export function statusOf(record) {
  const s = typeof record?.status === 'string' ? record.status.trim().toLowerCase() : '';
  if (s) return s;
  return record?.supersededBy ? 'superseded' : 'active';
}

export function isInjectable(record) {
  return statusOf(record) === 'active';
}
