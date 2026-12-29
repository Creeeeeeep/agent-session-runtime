/**
 * dsh-team-ops（t195）——让 QQ 会话能建队、把「已存在的会话」挂进队。
 *
 * 为什么另起插件：agent_teams_create 等工具在 QQ 侧被 t96 精简白名单挡着，
 * 而且 create 只建当前会话自己的队。本插件只做两件小事：
 *   team_create     给名字 + 用途（+ 可选队长 sessionId）建一支队
 *   team_add_session 把任意已存在的 DSH 会话 id 挂进指定队当成员
 *
 * 数据与 agent-teams 完全共用：<cwd>/.agent-teams/<teamId>/team.json，
 * 写入前后都用它自己的 state.js（createTeamDir / readTeam / writeTeam / withTeamLock），
 * 不另起一套存储，也不伪造字段。
 */
import { createRequire } from 'node:module'
import { dirname, join, isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { existsSync, readdirSync } from 'node:fs'

const PROFILE_ID = process.env.DSH_PROFILE_DIR
  || 'profiles/desktop'
const FALLBACK_ROOT = process.env.AGENT_TEAMS_ROOT || 'data/agents'

let stateModule = null

/** 动态解析 agent-teams 的 lib/state.js（package exports 不含深路径，按入口目录拼）。 */
export async function agentTeamsState() {
  if (stateModule) return stateModule
  // 单测/离线环境可以用本地 state 实现替换存储层；生产不设置该变量，行为不变。
  const localState = process.env.DSH_TEAM_OPS_STATE
  if (localState) {
    stateModule = await import(pathToFileURL(resolve(localState)).href)
    return stateModule
  }
  // Node 20/22 的 createRequire 只接受绝对路径或 file URL；PROFILE_ID 可能是相对值。
  const require = createRequire(pathToFileURL(resolve(PROFILE_ID, 'package.json')).href)
  const entry = require.resolve('@nanmicoder/dsh-agent-teams')
  const url = pathToFileURL(join(dirname(entry), 'state.js')).href
  stateModule = await import(url)
  return stateModule
}

/** 队伍的落盘根：调用方会话的 cwd + .agent-teams（与 agent-teams 的 stateRoot 同口径）。 */
export function resolveStateRoot(exec) {
  const cwd = exec?.agent?.session?.header?.cwd
    || exec?.agent?.session?.cwd
    || exec?.session?.header?.cwd
    || ''
  const root = typeof cwd === 'string' && isAbsolute(cwd) ? join(cwd, '.agent-teams') : join(FALLBACK_ROOT, '.agent-teams')
  return root
}

/** 调用方自己的会话 id（QQ 会话里就是 session-xxxx）。 */
export function callerSessionId(exec) {
  return String(exec?.agent?.session?.header?.id
    || exec?.agent?.session?.id
    || exec?.agent?.sessionId
    || exec?.sessionId
    || '')
}

const SESSION_ID_RE = /^session-[0-9a-zA-Z][0-9a-zA-Z-]*$/

/**
 * 建队。名字做 sanitizeKey 当 teamId；同名已存在直接报错，不覆盖。
 */
export async function createTeam({ stateRoot, name, description, captainSessionId, now = Date.now() }) {
  const st = await agentTeamsState()
  const cleanName = String(name || '').trim()
  if (cleanName === '') throw new Error('名字不能为空')
  const captain = String(captainSessionId || '').trim()
  if (!SESSION_ID_RE.test(captain)) throw new Error(`队长 sessionId 不合法：${captain || '(空)'}（要以 session- 开头）`)
  const id = st.sanitizeKey(cleanName)
  if (existsSync(join(stateRoot, id, 'team.json'))) throw new Error(`队伍已存在：${id}`)
  const team = {
    id,
    name: cleanName,
    description: String(description || '').trim(),
    captainSessionId: captain,
    createdAt: now,
    members: [],
    tasks: [],
    taskSeq: 0,
    phase: 'running',
  }
  await st.createTeamDir(stateRoot, team)
  // 真正的契约校验是 readTeam（内部 coerceTeamState）；读不回来就撤掉刚建的目录。
  const reread = await st.readTeam(stateRoot, id).catch(() => undefined)
  if (!reread) {
    await st.removeTeamDir(stateRoot, id).catch(() => {})
    throw new Error('agent-teams 拒绝了这份 team.json（结构不符合契约），已撤销')
  }
  return reread
}

/** 队名或 teamId → 已存在的队（先按 id，再按 name 精确匹配）。 */
export async function findTeam(stateRoot, ref) {
  const st = await agentTeamsState()
  const text = String(ref || '').trim()
  if (text === '') throw new Error('要指定队名或 teamId')
  const direct = await st.readTeam(stateRoot, st.sanitizeKey(text))
  if (direct) return direct
  const names = existsSync(stateRoot) ? readdirSync(stateRoot, { withFileTypes: true }).filter((d) => d.isDirectory()) : []
  for (const dir of names) {
    if (dir.name === 'archive' || dir.name === 'inbox') continue
    const team = await st.readTeam(stateRoot, dir.name).catch(() => undefined)
    if (team && team.name === text) return team
  }
  throw new Error(`找不到队伍：${text}（可用 team_list 看有哪些）`)
}

/**
 * 把已存在的会话挂进队当成员。id 直接写 sessionId——agent-teams 认这个字段，
 * 名单里就会出现一个「existing 会话」成员（id=session-…），scheduler 派活时按 id 找会话。
 */
export async function addSession({ stateRoot, team: teamRef, sessionId, name, role, now = Date.now() }) {
  const st = await agentTeamsState()
  const target = await findTeam(stateRoot, teamRef)
  const sid = String(sessionId || '').trim()
  if (!SESSION_ID_RE.test(sid)) throw new Error(`sessionId 不合法：${sid || '(空)'}（要以 session- 开头，例如 session-4b2cba0a-7a8a-47c0-939b-68245bd2f479）`)

  const result = await st.withTeamLock(target.id, async () => {
    const fresh = await st.readTeam(stateRoot, target.id)
    if (!fresh) throw new Error(`队伍在加成员时消失了：${target.id}`)
    if (fresh.captainSessionId === sid) throw new Error('这个会话已经是这支队的队长，不用再加成员')
    if (fresh.members.some((m) => m.id === sid && m.status !== 'removed')) throw new Error(`会话已在队里：${sid}`)
    const memberName = String(name || `existing-${sid.slice(8, 16)}`).trim()
    const key = st.sanitizeKey(memberName)
    if (key === st.CAPTAIN_KEY) throw new Error(`名字不能用 captain：${memberName}`)
    const clash = fresh.members.find((m) => st.sanitizeKey(m.name) === key && m.status !== 'removed')
    if (clash) throw new Error(`队里已有同名成员：${memberName}（换个名字）`)
    const member = {
      id: sid,
      name: memberName,
      role: String(role || '').trim(),
      status: 'idle',
      joinedAt: now,
    }
    const before = JSON.stringify(fresh)
    fresh.members.push(member)
    await st.writeTeam(stateRoot, fresh)
    const reread = await st.readTeam(stateRoot, fresh.id).catch(() => undefined)
    const wrote = reread?.members?.some((m) => m.id === sid && m.status !== 'removed')
    if (!wrote) {
      const { writeFileSync } = await import('node:fs')
      writeFileSync(join(stateRoot, fresh.id, 'team.json'), before, 'utf8')
      throw new Error('agent-teams 拒绝了这次写入（回滚到写入前）')
    }
    return { team: reread, member }
  })
  return result
}

/** 只读：列出这个 stateRoot 下的队伍（id / 名字 / 成员数 / 队长）。 */
export async function listTeams(stateRoot) {
  const st = await agentTeamsState()
  if (!existsSync(stateRoot)) return []
  const dirs = readdirSync(stateRoot, { withFileTypes: true }).filter((d) => d.isDirectory())
  const out = []
  for (const dir of dirs) {
    if (dir.name === 'archive' || dir.name === 'inbox') continue
    const team = await st.readTeam(stateRoot, dir.name).catch(() => undefined)
    if (!team) continue
    out.push({
      id: team.id,
      name: team.name,
      captainSessionId: team.captainSessionId,
      members: team.members.filter((m) => m.status !== 'removed').length,
      tasks: team.tasks.length,
      description: team.description || '',
    })
  }
  return out
}
