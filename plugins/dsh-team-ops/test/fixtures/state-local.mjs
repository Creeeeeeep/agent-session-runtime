/**
 * 单测用的本地 state 实现（与 @nanmicoder/dsh-agent-teams 的 state.js 最小契约同名同义）。
 *
 * 为什么需要它：dsh-team-ops 在生产环境复用 agent-teams 的 state.js（createTeamDir /
 * readTeam / writeTeam / removeTeamDir / withTeamLock / sanitizeKey）。CI 里没有 DSH
 * 运行时，也没法把闭源包装进来，所以单测通过 DSH_TEAM_OPS_STATE 指向本文件，
 * 只替换「存储实现」，插件自身的建队/挂人逻辑仍走真实代码。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const CAPTAIN_KEY = 'captain'

export function sanitizeKey(name) {
  return String(name || '')
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function teamFile(stateRoot, id) {
  return join(stateRoot, id, 'team.json')
}

export async function createTeamDir(stateRoot, team) {
  mkdirSync(join(stateRoot, team.id), { recursive: true })
  writeFileSync(teamFile(stateRoot, team.id), JSON.stringify(team, null, 2) + '\n', 'utf8')
}

export async function readTeam(stateRoot, id) {
  const file = teamFile(stateRoot, id)
  if (!existsSync(file)) return undefined
  const raw = readFileSync(file, 'utf8')
  const parsed = JSON.parse(raw)
  if (!parsed || parsed.id !== id || !Array.isArray(parsed.members) || !Array.isArray(parsed.tasks)) {
    return undefined
  }
  return parsed
}

export async function writeTeam(stateRoot, team) {
  const file = teamFile(stateRoot, team.id)
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(team, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
}

export async function removeTeamDir(stateRoot, id) {
  rmSync(join(stateRoot, id), { recursive: true, force: true })
}

let lockChain = Promise.resolve()

export async function withTeamLock(_teamId, fn) {
  const run = lockChain.then(fn, fn)
  lockChain = run.catch(() => undefined)
  return run
}
