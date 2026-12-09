/**
 * dsh-team-ops —— QQ 会话建队 / 挂会话进队（t195）。
 * 工具：team_create / team_add_session / team_list。
 * 只写 <cwd>/.agent-teams/<teamId>/team.json（agent-teams 自己的存储与校验），不另起一套。
 */
import { createTeam, addSession, listTeams, resolveStateRoot, callerSessionId } from './lib/teams.mjs'

export const name = 'dsh-team-ops'
export const inject = ['tools']

function text(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

const tools = [
  {
    name: 'team_create',
    description: '建一支 AgentTeams 队伍（名字 + 用途），队长默认是当前会话，也可以用 captainSessionId 指定任意已存在的 DSH 会话。队伍落在当前会话 cwd 下的 .agent-teams/<teamId>/team.json，和 agent_teams_status 看到的是同一份数据。',
    parameters: {
      name: { type: 'string', description: '队伍名（「二队」/「学习队」这种，会被转成 teamId）' },
      description: { type: 'string', description: '可选：这支队伍负责什么' },
      captainSessionId: { type: 'string', description: '可选：队长会话 id，留空=当前会话' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => text(value),
    },
    async execute(args = {}, exec) {
      const stateRoot = resolveStateRoot(exec)
      const captain = String(args.captainSessionId || '').trim() || callerSessionId(exec)
      const team = await createTeam({
        stateRoot,
        name: args.name,
        description: args.description,
        captainSessionId: captain,
      })
      const lines = [
        `✅ 建队成功：${team.name}（teamId=${team.id}）`,
        `队长：${team.captainSessionId}`,
        `说明：${team.description || '（未写）'}`,
        `落盘：${stateRoot}\\${team.id}\\team.json`,
        '下一步：用 team_add_session 把已存在的会话挂进来；QQ 里 agent_teams_status 看到的就是这支队的实时状态。',
      ]
      return lines.join('\n')
    },
  },
  {
    name: 'team_add_session',
    description: '把一个已存在的 DSH 会话（session-…）挂进指定队伍当成员。队名或 teamId 都行。成员 id 直接写 sessionId，agent-teams 会把它当成 existing 会话成员，派活时按 id 找会话。',
    parameters: {
      team: { type: 'string', description: '队名或 teamId（例如 二队 / live2d）' },
      sessionId: { type: 'string', description: '要挂进来的会话 id，以 session- 开头' },
      name: { type: 'string', description: '可选：队内显示名，留空自动 existing-<前8位>' },
      role: { type: 'string', description: '可选：这个成员负责什么' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => text(value),
    },
    async execute(args = {}, exec) {
      const stateRoot = resolveStateRoot(exec)
      const { team, member } = await addSession({
        stateRoot,
        team: args.team,
        sessionId: args.sessionId,
        name: args.name,
        role: args.role,
      })
      const active = team.members.filter((m) => m.status !== 'removed')
      const lines = [
        `✅ 已挂进「${team.name}」：${member.name}（id=${member.id}）`,
        `角色：${member.role || '（未写）'} · 状态：${member.status}`,
        `当前成员 ${active.length} 人：${active.map((m) => `${m.name}${m.id === team.captainSessionId ? '(队长)' : ''}`).join('、')}`,
        `落盘：${stateRoot}\\${team.id}\\team.json`,
      ]
      return lines.join('\n')
    },
  },
  {
    name: 'team_list',
    description: '列出当前会话 cwd 下所有 AgentTeams 队伍（teamId / 名字 / 队长 / 成员数 / 任务数）。',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => text(value),
    },
    async execute(_args = {}, exec) {
      const stateRoot = resolveStateRoot(exec)
      const teams = await listTeams(stateRoot)
      if (teams.length === 0) return `没有队伍（${stateRoot}）`
      return [
        `共 ${teams.length} 支队伍（${stateRoot}）`,
        ...teams.map((t) => `- ${t.id} · ${t.name} · 队长 ${t.captainSessionId} · 成员 ${t.members} · 任务 ${t.tasks}${t.description ? ` · ${t.description}` : ''}`),
      ].join('\n')
    },
  },
]

/**
 * 把「参数简写」转成宿主 registry-ready 的标准 JSON Schema。
 *
 * ctx.tools.register 接收的是 defineTool() 产出的定义，其中 parameters 必须是
 * { type: 'object', properties, required? }。宿主不会替调用方转换：直接注册简写
 * （参数名 → { type, description }）会被原样透传给模型 API，而 JSON Schema 的
 * description 是保留注解关键字、值必须是字符串。team_create 恰好有个参数叫
 * description，于是它被当成顶层注解，报
 *   Invalid schema for function 'team_create': {...} is not of type "string"
 *
 * 这里等价于宿主 defineTool() 内部的 parameterSchemaSpecToJsonSchema()，
 * 不引入 @deepseek-ai/dsh-tools 依赖（宿主包不保证能从 profile 解析到）。
 */
function toRegistryTool(definition) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(definition.parameters || {})) {
    const s = spec && typeof spec === 'object' ? spec : {}
    const item = {}
    if (s.type) item.type = s.type
    if (s.description) item.description = s.description
    if (s.enum) item.enum = s.enum
    if (s.items) item.items = s.items
    if (s.default !== undefined) item.default = s.default
    properties[key] = item
    if (s.required === true) required.push(key)
  }
  return {
    ...definition,
    parameters: { type: 'object', properties, ...(required.length ? { required } : {}) },
  }
}

export async function apply(ctx) {
  const disposers = []
  try {
    for (const def of tools) {
      const dispose = ctx.tools.register(toRegistryTool(def))
      if (typeof dispose === 'function') disposers.push(dispose)
    }
  } catch (error) {
    try {
      ctx.logger?.warn?.(`[dsh-team-ops] 工具注册失败：${error?.message ?? error}`)
    } catch { /* ignore */ }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try { dispose() } catch { /* ignore */ }
      }
    }, 'dsh-team-ops: tools')
  }
}
