// t195 单测：真文件系统、临时 stateRoot，不碰生产队伍目录。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fileURLToPath } from 'node:url'

// CI 没有 DSH 运行时：把 team-ops 的存储层指到本地 fixture，插件逻辑仍走真实实现。
process.env.DSH_TEAM_OPS_STATE = fileURLToPath(new URL('./fixtures/state-local.mjs', import.meta.url))
const { createTeam, addSession, findTeam, listTeams, agentTeamsState } = await import('../lib/teams.mjs')

function freshRoot() {
  return mkdtempSync(join(tmpdir(), 'team-ops-'))
}

const CAPTAIN = 'session-aaaa1111-2222-3333-4444-555566667777'
const OTHER = 'session-4b2cba0a-7a8a-47c0-939b-68245bd2f479'

test('建队：name/description/captain 落盘，结构过 agent-teams 校验', async () => {
  const root = freshRoot()
  try {
    const team = await createTeam({ stateRoot: root, name: '二队', description: '学习相关', captainSessionId: CAPTAIN })
    assert.equal(team.id, '二队')
    assert.equal(team.name, '二队')
    assert.equal(team.captainSessionId, CAPTAIN)
    assert.equal(team.phase, 'running')
    const st = await agentTeamsState()
    const reread = await st.readTeam(root, team.id)
    assert.ok(reread, 'readTeam 必须能读回来')
    assert.equal(reread.captainSessionId, CAPTAIN)
    assert.ok(readFileSync(join(root, team.id, 'team.json'), 'utf8').includes('学习相关'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('建队：重名拒绝，不覆盖已有队', async () => {
  const root = freshRoot()
  try {
    await createTeam({ stateRoot: root, name: '二队', captainSessionId: CAPTAIN })
    await assert.rejects(
      () => createTeam({ stateRoot: root, name: '二队', captainSessionId: CAPTAIN }),
      /队伍已存在/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('建队：非法队长 sessionId 拒绝', async () => {
  const root = freshRoot()
  try {
    await assert.rejects(() => createTeam({ stateRoot: root, name: 'x队', captainSessionId: 'abc' }), /不合法/)
    await assert.rejects(() => createTeam({ stateRoot: root, name: '  ', captainSessionId: CAPTAIN }), /名字不能为空/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('挂会话：id 直接写 sessionId，名单里能看到', async () => {
  const root = freshRoot()
  try {
    const team = await createTeam({ stateRoot: root, name: '二队', captainSessionId: CAPTAIN })
    const { team: after, member } = await addSession({ stateRoot: root, team: '二队', sessionId: OTHER, name: '考研政治', role: '学习' })
    assert.equal(after.id, team.id)
    assert.equal(member.id, OTHER)
    assert.equal(member.name, '考研政治')
    assert.equal(member.status, 'idle')
    const reread = await findTeam(root, '二队')
    const found = reread.members.find((m) => m.id === OTHER)
    assert.ok(found, '重新读回来必须有这个成员')
    assert.equal(found.role, '学习')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('挂会话：重复挂同一个会话要拒绝', async () => {
  const root = freshRoot()
  try {
    await createTeam({ stateRoot: root, name: '二队', captainSessionId: CAPTAIN })
    await addSession({ stateRoot: root, team: '二队', sessionId: OTHER, name: '考研政治' })
    await assert.rejects(
      () => addSession({ stateRoot: root, team: '二队', sessionId: OTHER, name: '考研政治2' }),
      /会话已在队里/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('挂会话：队长不能被当成员挂、名字不能叫 captain、同名要拒', async () => {
  const root = freshRoot()
  try {
    await createTeam({ stateRoot: root, name: '二队', captainSessionId: CAPTAIN })
    await assert.rejects(() => addSession({ stateRoot: root, team: '二队', sessionId: CAPTAIN }), /已经是这支队的队长/)
    await assert.rejects(() => addSession({ stateRoot: root, team: '二队', sessionId: OTHER, name: 'captain' }), /不能用 captain/)
    await addSession({ stateRoot: root, team: '二队', sessionId: OTHER, name: '考研政治' })
    await assert.rejects(
      () => addSession({ stateRoot: root, team: '二队', sessionId: 'session-cccc1111-2222-3333-4444-555566667777', name: '考研政治' }),
      /同名成员/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('挂会话：找不到队伍时报错，sessionId 非法报错', async () => {
  const root = freshRoot()
  try {
    await createTeam({ stateRoot: root, name: '二队', captainSessionId: CAPTAIN })
    await assert.rejects(() => addSession({ stateRoot: root, team: '不存在', sessionId: OTHER }), /找不到队伍/)
    await assert.rejects(() => addSession({ stateRoot: root, team: '二队', sessionId: 'not-a-session' }), /不合法/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('listTeams：只列有效队伍，含队长/成员数/任务数', async () => {
  const root = freshRoot()
  try {
    await createTeam({ stateRoot: root, name: '二队', description: '学习相关', captainSessionId: CAPTAIN })
    await createTeam({ stateRoot: root, name: '三队', captainSessionId: CAPTAIN })
    await addSession({ stateRoot: root, team: '二队', sessionId: OTHER, name: '考研政治' })
    const teams = await listTeams(root)
    assert.equal(teams.length, 2)
    const er = teams.find((t) => t.id === '二队')
    assert.equal(er.members, 1)
    assert.equal(er.captainSessionId, CAPTAIN)
    assert.equal(er.description, '学习相关')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('工具注册：apply() 注册三个工具并返回 dispose', async () => {
  const { apply } = await import('../index.js')
  const registered = []
  const ctx = {
    tools: { register: (def) => { registered.push(def.name); return () => {} } },
    effect: () => () => {},
    logger: { warn: () => {} },
  }
  await apply(ctx)
  assert.deepEqual(registered.sort(), ['team_add_session', 'team_create', 'team_list'])
})
