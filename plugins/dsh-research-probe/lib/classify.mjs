/**
 * 工具分类（t496）：搜索类 / 动手类。全部可被 config 覆盖（追加）。
 * 只用于「记什么」，不参与任何放行/拒绝。
 */

/** 名字里出现这些就按搜索类（大小写不敏感）。 */
export const SEARCH_NAME_RE = /web_search|websearch|web_fetch|webfetch|research|bilibili_extract|bilibili_debrief|video_probe|video_zoom|platform_search|free_search_test|advanced_search|domain_search|multi_search|video_search/i;

/** 动手类：精确名 + 前缀/正则。宁缺勿滥——不确定的不算。 */
export const ACTION_TOOLS = new Set([
  'write', 'edit', 'multiedit', 'apply_patch', 'str_replace_editor', 'str_replace_based_edit_tool',
  'run_code', 'bash', 'shell', 'execute_command',
  'qq_ws_write', 'ops_write_file', 'ops_edit_file', 'ops_bash',
  'diagram_apply', 'diagram_read_write',
  'memory_manager_save',
]);

/** mcp__* 里「明显写入」的后缀（保守；命不中就不算动手类）。 */
export const ACTION_MCP_RE = /__(?:write|edit|save|create|delete|remove|update|apply|run|exec|shell|upload|import|install|patch|set)$/i;

/** 壳类工具名：这些的工具参数里会出现 command，才去查 bili.mjs。 */
export const SHELL_TOOLS = new Set(['bash', 'shell', 'run_code', 'execute_command', 'ops_bash', 'qq_ws_shell']);

export const BILI_RE = /bili\.mjs/i;

/** 从 exec 里尽量便宜地取 command（只碰已知字段，避免 JSON.stringify 大对象）。 */
export function commandOf(exec) {
  const args = (exec && (exec.args || exec.input || exec.parameters)) || {};
  if (typeof args === 'string') return args;
  const cmd = args.command ?? args.cmd ?? args.script ?? args.code;
  return typeof cmd === 'string' ? cmd : '';
}

export function toolNameOf(exec) {
  if (!exec) return '';
  const name = exec.name ?? exec.tool ?? (exec.tool && exec.tool.name);
  return typeof name === 'string' ? name : '';
}

/**
 * 分类结果：{ kind: 'search' | 'action' | null, reason }
 * - search 优先（先查再动手的那一步要记账）
 * - action 只认白名单与保守的 MCP 后缀
 */
export function classify(exec, config = {}) {
  const name = toolNameOf(exec);
  if (!name) return { kind: null, reason: 'no-name' };
  const extraSearch = Array.isArray(config.searchPatterns) ? config.searchPatterns : [];
  const extraAction = Array.isArray(config.actionTools) ? config.actionTools : [];
  for (const pattern of extraSearch) {
    try {
      if (new RegExp(pattern, 'i').test(name)) return { kind: 'search', reason: 'config-search' };
    } catch {
      /* 坏正则忽略 */
    }
  }
  if (SEARCH_NAME_RE.test(name)) return { kind: 'search', reason: 'name-search' };
  if (SHELL_TOOLS.has(name) && BILI_RE.test(commandOf(exec))) return { kind: 'search', reason: 'bili-command' };

  if (extraAction.includes(name)) return { kind: 'action', reason: 'config-action' };
  if (ACTION_TOOLS.has(name)) return { kind: 'action', reason: 'name-action' };
  if (name.startsWith('mcp__') && ACTION_MCP_RE.test(name)) return { kind: 'action', reason: 'mcp-action' };
  return { kind: null, reason: 'not-classified' };
}
