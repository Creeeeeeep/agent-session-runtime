import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

export const name = 'agent-teams-bridge'
export const inject = ['tools']

const DELIVER = Symbol.for('dsh.subagent.deliverPrompt')
const STATE_DIR = '.agent-teams'
const EXTERNAL_FILE = 'external-members.json'
const MEMBER_PREFIX = 'agent-teams:'

/**
 * Session ids attached in this Host process mapped to their team/state root.
 * The captain that dispatches may be a subagent whose `observeSession` view is
 * not writable, so resolving the workspace from the parent session is not
 * reliable for every caller. The attach tool runs in the same Host process, so
 * remembering the binding here keeps dispatch independent of who calls it.
 */
const attachedMembers = new Map()

const REGISTRY_FILE = 'attached-members.json'
let registryCache = { mtimeMs: 0, entries: new Map() }

function registryPath() {
  return join(process.cwd(), STATE_DIR, REGISTRY_FILE)
}

function loadAttachedRegistry() {
  try {
    const stat = statSync(registryPath())
    if (stat.mtimeMs !== registryCache.mtimeMs) {
      const parsed = readJson(registryPath(), undefined)
      const entries = parsed && typeof parsed.members === 'object' && parsed.members !== null
        ? Object.entries(parsed.members)
        : []
      registryCache = { mtimeMs: stat.mtimeMs, entries: new Map(entries) }
    }
  } catch {
    // No registry yet (fresh profile) — the in-memory map still works.
  }
  return registryCache.entries
}

function rememberAttached(sessionId, entry) {
  attachedMembers.set(sessionId, entry)
  try {
    const current = Object.fromEntries(loadAttachedRegistry())
    current[sessionId] = entry
    writeJson(registryPath(), { members: current })
    registryCache = { mtimeMs: statSync(registryPath()).mtimeMs, entries: new Map(Object.entries(current)) }
  } catch {
    // Persistence is best-effort; the in-process map is enough until a reload.
  }
}

function forgetAttached(sessionId) {
  attachedMembers.delete(sessionId)
  try {
    const current = Object.fromEntries(loadAttachedRegistry())
    delete current[sessionId]
    writeJson(registryPath(), { members: current })
    registryCache = { mtimeMs: statSync(registryPath()).mtimeMs, entries: new Map(Object.entries(current)) }
  } catch {
    // best-effort
  }
}

function parentCwd(parent) {
  const cwd = parent?.session?.header?.cwd
  return typeof cwd === 'string' ? cwd : undefined
}

function logPath() {
  return join(process.cwd(), STATE_DIR, 'bridge.log')
}

function note(message) {
  try {
    mkdirSync(dirname(logPath()), { recursive: true })
    appendFileSync(logPath(), `${new Date().toISOString()} ${message}\n`)
  } catch {
    // logging must never break delivery
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

async function sessionHeader(ctx, sessionId) {
  const query = ctx.get('sessionQuery')
  if (!query) return undefined
  const observation = await query.observeSession(sessionId, { projectionMode: 'none' })
  try {
    return observation.header
  } finally {
    observation[Symbol.dispose]?.()
  }
}

async function cwdOf(ctx, sessionId) {
  try {
    return (await sessionHeader(ctx, sessionId))?.cwd
  } catch {
    return undefined
  }
}

function stateRootIn(cwd) {
  return cwd ? join(cwd, STATE_DIR) : undefined
}

function listTeams(stateRoot) {
  if (!stateRoot || !existsSync(stateRoot)) return []
  const entries = readdirSync(stateRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  const teams = []
  for (const entry of entries) {
    const dir = join(stateRoot, entry.name)
    const team = readJson(join(dir, 'team.json'), undefined)
    if (team && typeof team === 'object') teams.push({ dir, team })
  }
  return teams
}

function captainIdOf(team) {
  const captain = team?.captain
  const candidates = [
    captain?.sessionId,
    captain?.id,
    captain?.agentId,
    team?.captainId,
    team?.captainSessionId,
  ]
  return candidates.filter((value) => typeof value === 'string' && value.length > 0)
}

function findTeam(stateRoot, captainId) {
  return listTeams(stateRoot).find(({ team }) => captainIdOf(team).includes(String(captainId)))
}

function membersOf(team) {
  return Array.isArray(team.members) ? team.members : []
}

function externalFileOf(dir) {
  return join(dir, EXTERNAL_FILE)
}

function externalRecords(dir) {
  const parsed = readJson(externalFileOf(dir), undefined)
  return Array.isArray(parsed?.members) ? parsed.members : []
}

function saveExternalRecords(dir, members) {
  writeJson(externalFileOf(dir), { members })
}

function externalMemberBySession(stateRoot, sessionId) {
  for (const { dir, team } of listTeams(stateRoot)) {
    const record = externalRecords(dir).find((entry) => entry.sessionId === sessionId)
    if (record) {
      const member = membersOf(team).find((entry) => entry.id === sessionId && entry.status !== 'removed')
      if (member) return { dir, team, member, record }
    }
  }
  return undefined
}

function identityOfSession(observation) {
  // A session that already joined a team carries a descriptor label like
  // "agent-teams:<teamId>:<memberName>"; reuse the last one to keep the
  // AgentTeams admission gate happy.
  const events = observation?.events ?? []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const text = JSON.stringify(events[index]?.data ?? {})
    const marker = text.lastIndexOf(MEMBER_PREFIX)
    if (marker === -1) continue
    const tail = text.slice(marker + MEMBER_PREFIX.length)
    const match = /^([^"\\:]+):([^"\\]+)/.exec(tail)
    if (match) return { teamId: match[1], name: match[2] }
  }
  return undefined
}

async function assertAttachable(ctx, sessionId) {
  const agents = ctx.get('agents')
  const live = agents?.get(sessionId)
  if (live) return { live: true, cwd: live?.session?.header?.cwd }
  const sessions = ctx.get('sessions')
  const known = sessions?.get?.(sessionId)
  if (known) return { live: false, cwd: known?.header?.cwd }
  const query = ctx.get('sessionQuery')
  if (query) {
    const observation = await query.observeSession(sessionId, { projectionMode: 'none' })
    try {
      const identity = identityOfSession(observation)
      return { live: false, identity, cwd: observation.header.cwd }
    } finally {
      observation[Symbol.dispose]?.()
    }
  }
  throw new Error(`session "${sessionId}" does not exist`)
}

async function ensureLiveAgent(ctx, sessionId) {
  const agents = ctx.get('agents')
  if (!agents) throw new Error('cannot wake session: agents service is unavailable')
  const existing = agents.get(sessionId)
  if (existing) return existing

  const query = ctx.get('sessionQuery')
  if (!query) throw new Error(`cannot wake session "${sessionId}": sessionQuery service is unavailable`)

  const observation = await query.observeSession(sessionId, { projectionMode: 'all' })
  try {
    const presetId = observation.header.agentPreset
    const presets = ctx.get('agentPresets')
    let setup
    if (presets && typeof presetId === 'string' && presetId.length > 0) {
      setup = async (agentCtx) => {
        try {
          await presets.mount(agentCtx, presetId)
        } catch (error) {
          note(`preset mount failed for ${sessionId} (${presetId}): ${error?.message ?? error}`)
        }
      }
    }
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    const agentOptions = selection?.provider && selection?.model
      ? { provider: selection.provider, model: selection.model }
      : undefined
    const handle = await agents.resume({ resumeSessionId: sessionId, agentOptions, setup })
    return handle?.agent ?? agents.get(sessionId)
  } finally {
    observation[Symbol.dispose]?.()
  }
}

const shimmedAgents = new WeakSet()
const shimDisposers = []

/**
 * A view of the live member agent whose session header reports the team
 * workspace. AgentTeams resolves `.agent-teams` from `agent.session.header.cwd`,
 * so a member session living in another workspace would look for the team in
 * the wrong place and fail every claim/update/report. The header is frozen, so
 * this uses prototype-backed copies instead of Proxy (a proxy may not lie about
 * a non-configurable, read-only data property).
 */
function workspaceProxy(agent, workspace) {
  const header = { ...agent.session.header, cwd: workspace }
  const session = Object.create(agent.session)
  Object.defineProperty(session, 'header', { value: header, enumerable: true })
  const view = Object.create(agent)
  Object.defineProperty(view, 'session', { value: session, enumerable: true })
  return view
}

/**
 * Shadow every global `agent_teams_*` tool in this agent's scope with a copy
 * that runs against a workspace-pinned agent view. Scoped tools shadow globals,
 * so the member's own model keeps the same tool names and schemas, but the
 * team-state lookups (and the in-process team locks, which are keyed by the
 * resolved state root) land on the captain's canonical directory.
 */
function installWorkspaceShim(ctx, agent, workspace) {
  if (!agent || typeof workspace !== 'string' || workspace.length === 0) return 0
  if (shimmedAgents.has(agent)) return 0
  const tools = ctx.get('tools')
  const scopeCtx = agent.ctx
  if (!tools || typeof tools.get !== 'function' || !scopeCtx?.tools?.register) {
    note(`workspace shim unavailable for ${agent.id}: scoped tool registration is not reachable`)
    return 0
  }
  shimmedAgents.add(agent)
  const shimmedAgent = workspaceProxy(agent, workspace)
  let installed = 0
  // DSH 0.3 起 tools.schemas() 被 tools.getAll() 取代；保留旧调用做 0.2 兜底。
  const entries = typeof tools.getAll === 'function' ? tools.getAll() : tools.schemas()
  for (const schema of entries) {
    const name = schema?.name
    if (typeof name !== 'string' || !name.startsWith('agent_teams_') || name.startsWith('agent_teams_bridge')) continue
    const definition = tools.get(name)
    if (!definition || typeof definition.execute !== 'function') continue
    const execute = (args, exec) => {
      const run = Object.create(exec)
      Object.defineProperty(run, 'agent', { value: shimmedAgent, enumerable: true })
      return definition.execute(args, run)
    }
    try {
      shimDisposers.push(scopeCtx.tools.register({ ...definition, execute }))
      installed += 1
    } catch (error) {
      note(`workspace shim could not shadow ${name} for ${agent.id}: ${error?.message ?? error}`)
    }
  }
  note(`workspace shim for ${agent.id} -> ${workspace} (${installed} team tools)`)
  return installed
}

/**
 * Re-install the workspace shim for every attached member that is already live.
 * Shim state lives in this module's memory, so a plugin reload (or a host
 * restart) would otherwise leave members unable to reach their team until the
 * captain dispatches to them again.
 */
function installWorkspaceShims(ctx) {
  const agents = ctx.get('agents')
  if (!agents || typeof agents.get !== 'function') return 0
  let restored = 0
  for (const [sessionId, entry] of loadAttachedRegistry()) {
    const stateRoot = entry?.stateRoot
    if (typeof stateRoot !== 'string' || stateRoot.length === 0) continue
    const agent = agents.get(sessionId)
    if (!agent) continue
    if (installWorkspaceShim(ctx, agent, dirname(stateRoot)) > 0) restored += 1
  }
  if (restored > 0) note(`restored workspace shims for ${restored} attached member(s)`)
  return restored
}

function messageFor(content) {
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n')
      : String(content ?? '')
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    // agent-loop reads `message.source.kind` for every admitted message; native
    // subagent delivery supplies a source, so the bridged message must too.
    source: { kind: 'agent-teams' },
  }
}

async function deliverToExistingMember(ctx, parent, childId, content, source, signal, delivery) {
  const parentId = parent?.id
  const registered = attachedMembers.get(childId) ?? loadAttachedRegistry().get(childId)
  const cwd = registered?.stateRoot ? undefined : (parentCwd(parent) ?? await cwdOf(ctx, parentId))
  const stateRoot = registered?.stateRoot ?? stateRootIn(cwd)
  const found = stateRoot ? externalMemberBySession(stateRoot, childId) : undefined
  let registeredHit
  if (!found && registered && stateRoot) {
    const teamFile = listTeams(stateRoot).find(({ team }) => String(team.id) === registered.teamId)
    const member = teamFile && membersOf(teamFile.team).find((entry) => entry.id === childId && entry.status !== 'removed')
    if (teamFile && member) {
      registeredHit = { dir: teamFile.dir, team: teamFile.team, member, record: registered }
    }
  }
  const hit = found ?? registeredHit
  if (!hit) return undefined

  const agent = await ensureLiveAgent(ctx, childId)
  if (!agent) throw new Error(`agent-teams-bridge: could not wake "${hit.member.name}" (${childId})`)

  // Pin the member's team-state lookups to the captain's workspace. Sessions
  // attached from another workspace keep their own cwd for file work, but the
  // agent_teams_* tools must resolve the team where it actually lives.
  if (typeof stateRoot === 'string' && stateRoot.length > 0) installWorkspaceShim(ctx, agent, dirname(stateRoot))

  const message = messageFor(content)
  const mode = delivery === 'queue' && typeof agent.followup !== 'function' ? 'steer' : delivery
  note(`delivering to ${childId} (${hit.member.name}) mode=${mode}`)
  if (mode === 'steer' && typeof agent.steer === 'function') {
    agent.steer(message)
  } else if (typeof agent.followup === 'function') {
    agent.followup(message)
  } else if (typeof agent.steer === 'function') {
    agent.steer(message)
  } else {
    throw new Error(`agent-teams-bridge: session "${childId}" cannot receive prompts`)
  }
  return message.id
}

function installDeliveryHook(ctx) {
  let disposed = false
  let restore
  let timer

  const attempt = () => {
    if (disposed || restore) return
    const runtime = ctx.get('subagents')
    if (!runtime) return
    const original = runtime[DELIVER]
    if (typeof original !== 'function') return

    const patched = async function deliverPrompt(parent, childId, content, source, signal, delivery) {
      let delivered
      try {
        delivered = await deliverToExistingMember(ctx, parent, childId, content, source, signal, delivery)
      } catch (error) {
        note(`delivery failed for ${childId}: ${error?.message ?? error}`)
        throw error
      }
      if (delivered !== undefined) return delivered
      return original.call(this, parent, childId, content, source, signal, delivery)
    }

    let installed = false
    try {
      Object.defineProperty(runtime, DELIVER, {
        value: patched,
        writable: true,
        configurable: true,
        enumerable: false,
      })
      installed = runtime[DELIVER] === patched
    } catch (error) {
      note(`instance patch failed: ${error?.message ?? error}`)
    }
    if (!installed) {
      const proto = Object.getPrototypeOf(runtime)
      try {
        proto[DELIVER] = patched
        installed = runtime[DELIVER] === patched
      } catch (error) {
        note(`prototype patch failed: ${error?.message ?? error}`)
      }
    }
    if (!installed) {
      note('deliverPrompt hook not installed; retrying')
      return
    }
    note(installed ? 'hook installed on instance' : 'hook installed on prototype')
    restore = () => {
      try {
        if (Object.getOwnPropertyDescriptor(runtime, DELIVER)) Reflect.deleteProperty(runtime, DELIVER)
      } catch {
        // ignore
      }
      try {
        const proto = Object.getPrototypeOf(runtime)
        if (proto?.[DELIVER] === patched) proto[DELIVER] = original
      } catch {
        // ignore
      }
    }
  }

  attempt()
  timer = setInterval(attempt, 2000)
  if (typeof timer.unref === 'function') timer.unref()

  ctx.effect(() => () => {
    disposed = true
    if (timer) clearInterval(timer)
    restore?.()
    while (shimDisposers.length > 0) {
      try {
        shimDisposers.pop()()
      } catch {
        // the scope may already be gone
      }
    }
  })
}

const CLIENT_PATCH_SYMBOL = Symbol.for('agent-teams-bridge.client-patched')
const CLIENT_PATCH_LOGGED = new Set()
const clientPatchState = { installed: false, patched: [], lastError: null }

const CLIENT_PATCH_RULES = [
  {
    label: 'scope',
    from: 'const scope = owners.size === 1 ? owners.values().next().value : void 0;',
    to: 'const scope = void 0;',
  },
  {
    label: 'session-query',
    from: 'const sessionQuery = scope ? new URLSearchParams({ session: scope }).toString() : "";',
    to: 'const sessionQuery = "";',
  },
  {
    label: 'panel-teams',
    from: 'current === void 0 ? [] : teams.filter((team) => team.captainSessionId === current)',
    to: 'teams',
  },
  {
    label: 'panel-historic-owner',
    from: '({ data, owner }) => owner === current && ',
    to: '({ data, owner }) => ',
  },
  {
    label: 'panel-historic-live',
    from: 'live.captainSessionId === current && live.teamId === data.teamId',
    to: 'live.teamId === data.teamId',
  },
  {
    label: 'panel-historic-archived',
    from: 'archived.captainSessionId === current && archived.teamId === data.teamId',
    to: 'archived.teamId === data.teamId',
  },
  {
    label: 'panel-archived',
    from: 'archivedTeams.filter((team) => team.captainSessionId === current && ',
    to: 'archivedTeams.filter((team) => ',
  },
  {
    label: 'panel-archived-live',
    from: 'live.captainSessionId === current && live.teamId === team.teamId',
    to: 'live.teamId === team.teamId',
  },
  {
    label: 'workspace-live',
    from: 'const live = snapshots.teams.filter((team) => team.captainSessionId === sessionId);',
    to: 'const live = snapshots.teams;',
  },
  {
    label: 'workspace-archived',
    from: 'snapshots.archivedTeams.filter((team) => team.captainSessionId === sessionId && ',
    to: 'snapshots.archivedTeams.filter((team) => ',
  },
  {
    label: 'workspace-historic',
    from: '[...local.history.values()].filter((team) => team.captainSessionId === sessionId && ',
    to: '[...local.history.values()].filter((team) => ',
  },
]

export function patchAgentTeamsClient(source) {
  const applied = []
  let text = source
  for (const rule of CLIENT_PATCH_RULES) {
    if (!text.includes(rule.from)) continue
    text = text.split(rule.from).join(rule.to)
    applied.push(rule.label)
  }
  return { text, applied }
}

/**
 * The AgentTeams activity panel scopes its rows to one captain session, so
 * teams created under another workspace never show up. The host route already
 * aggregates every registered workspace; only the shipped client bundle
 * filters them out. Patch the bundle on its way out of the client-module
 * registry instead of touching node_modules or rebuilding the package.
 */
function installClientPatch(ctx) {
  const registry = ctx.get('clientModules')
  if (!registry) {
    note('clientModules unavailable; AgentTeams UI patch skipped')
    return
  }
  const proto = Object.getPrototypeOf(registry)
  const original = proto?.bundleResource
  if (typeof original !== 'function') {
    note('bundleResource unavailable; AgentTeams UI patch skipped')
    return
  }
  if (original[CLIENT_PATCH_SYMBOL]) return

  const patched = async function bundleResourceWithGlobalTeams(method, url) {
    const resource = await original.call(this, method, url)
    try {
      if (method !== 'GET' || !resource || resource.status !== 200 || !resource.body) return resource
      const path = String(url ?? '')
      if (!path.includes('dsh-agent-teams') || !path.includes('/client.js') || path.includes('.map')) return resource
      const bytes = typeof resource.body === 'string' ? new TextEncoder().encode(resource.body) : resource.body
      const result = patchAgentTeamsClient(new TextDecoder().decode(bytes))
      if (result.applied.length === 0) return resource
      if (!CLIENT_PATCH_LOGGED.has(path)) {
        CLIENT_PATCH_LOGGED.add(path)
        clientPatchState.patched.push({ url: path, rules: result.applied.length, at: Date.now() })
        note(`AgentTeams UI patched (${result.applied.join(',')}) for ${path}`)
      }
      // The bundle URL is versioned by rev and served as immutable; drop the
      // long cache lifetime so a plain refresh picks up the patched bytes.
      return {
        ...resource,
        headers: { ...resource.headers, 'cache-control': 'no-store' },
        body: new TextEncoder().encode(result.text),
      }
    } catch (error) {
      clientPatchState.lastError = String(error?.message ?? error)
      note(`AgentTeams UI patch failed: ${clientPatchState.lastError}`)
      return resource
    }
  }
  patched[CLIENT_PATCH_SYMBOL] = true

  try {
    proto.bundleResource = patched
    clientPatchState.installed = true
  } catch (error) {
    clientPatchState.lastError = String(error?.message ?? error)
    note(`AgentTeams UI patch could not be installed: ${clientPatchState.lastError}`)
    return
  }
  ctx.effect(() => () => {
    if (proto.bundleResource === patched) proto.bundleResource = original
    clientPatchState.installed = false
  })
}

export function apply(ctx) {
  installDeliveryHook(ctx)
  installClientPatch(ctx)
  installWorkspaceShims(ctx)
  // Tools from sibling plugins may not be visible during early boot; retry once.
  const shimRetry = setTimeout(() => {
    try { installWorkspaceShims(ctx) } catch (error) { note(`workspace shim retry failed: ${error?.message ?? error}`) }
  }, 3000)
  ctx.effect(() => () => clearTimeout(shimRetry))

  const tool = (definition) => ctx.tools.register(definition)

  tool(buildAgentTeamsAttachSessionTool(ctx))

  tool(buildAgentTeamsDetachSessionTool(ctx))

  tool(buildAgentTeamsListSessionsTool(ctx))

  tool(buildAgentTeamsBridgeUiStatusTool(ctx))

  note('plugin activated')
}

function buildAgentTeamsAttachSessionTool(ctx) {
  return {
    name: 'agent_teams_attach_session',
    description: [
      'Attach an existing DSH session (a sidebar conversation or resident agent) to the current AgentTeams team as an extra member.',
      'The member row is written into the team roster and the session receives scheduler dispatches directly.',
      'Closed sessions are woken on demand when the team sends work.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Unique member name shown to the captain.' },
        session_id: { type: 'string', description: 'Session id of the existing conversation to attach.' },
        role: { type: 'string', description: 'Optional role hint (defaults to "existing-session").' },
      },
      required: ['name', 'session_id'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          team_id: { type: 'string' },
          member_name: { type: 'string' },
          session_id: { type: 'string' },
          live: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['team_id', 'member_name', 'session_id', 'live', 'message'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: value.message }]
      },
    },
    async execute(args, exec) {
      const captain = exec?.agent
      if (!captain?.id) throw new Error('agent_teams_attach_session must be called by an agent inside a team')
      const sessionId = String(args.session_id)
      const memberName = String(args.name)
      const cwd = await cwdOf(ctx, captain.id)
      const stateRoot = stateRootIn(cwd)
      if (!stateRoot) throw new Error('cannot resolve the workspace of this session')

      const found = findTeam(stateRoot, captain.id)
      if (!found) {
        throw new Error(`no AgentTeams team found for session "${captain.id}" under ${stateRoot}; create a team first`)
      }
      const { dir, team } = found
      const members = membersOf(team)
      if (members.some((member) => member.name === memberName && member.status !== 'removed')) {
        throw new Error(`team "${team.id}" already has a member named "${memberName}"`)
      }
      if (members.some((member) => member.id === sessionId && member.status !== 'removed')) {
        throw new Error(`session "${sessionId}" is already attached to team "${team.id}"`)
      }

      const source = await assertAttachable(ctx, sessionId)
      const sameWorkspace = (left, right) => {
        if (typeof left !== 'string' || typeof right !== 'string') return true
        const normalize = (value) => value.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase()
        return normalize(left) === normalize(right)
      }
      if (!sameWorkspace(source.cwd, cwd)) {
        // Allowed: the member keeps its own cwd for file work, while the
        // scoped tool shim pins agent_teams_* lookups to this team's real
        // state root (installed before the first dispatch).
        note(`cross-workspace attach: ${sessionId} (${source.cwd}) -> team workspace ${cwd}`)
      }
      if (source.identity && (source.identity.teamId !== String(team.id) || source.identity.name !== memberName)) {
        throw new Error(
          `session "${sessionId}" is already a member of team "${source.identity.teamId}" as "${source.identity.name}"; ` +
          'attach it under that same team and name, or remove it from that team first',
        )
      }

      const now = Date.now()
      const member = {
        id: sessionId,
        name: memberName,
        role: String(args.role ?? 'existing-session'),
        provider: 'existing',
        model: 'existing',
        joinedAt: now,
        status: 'idle',
      }
      team.members = [...members.filter((entry) => entry.status !== 'removed' || entry.id !== sessionId), member]
      team.updatedAt = now
      writeJson(join(dir, 'team.json'), team)
      saveExternalRecords(dir, [
        ...externalRecords(dir).filter((entry) => entry.sessionId !== sessionId),
        { sessionId, name: memberName, role: member.role, teamId: String(team.id), attachedAt: now },
      ])
      note(`attached ${sessionId} as ${memberName} to ${team.id}`)
      rememberAttached(sessionId, { name: memberName, teamId: String(team.id), stateRoot })

      // A live target already has an agent to shadow; a cold one gets the shim
      // right after ensureLiveAgent() wakes it on the first dispatch.
      const liveAgent = ctx.get('agents')?.get(sessionId)
      if (liveAgent) installWorkspaceShim(ctx, liveAgent, cwd)

      return {
        team_id: String(team.id),
        member_name: memberName,
        session_id: sessionId,
        live: Boolean(ctx.get('agents')?.get(sessionId)),
        message: `Attached ${memberName} (${sessionId}) to team ${team.id}. The captain can assign tasks to this member now.`,
      }
    },
  }
}

function buildAgentTeamsDetachSessionTool(ctx) {
  return {
    name: 'agent_teams_detach_session',
    description: 'Detach an existing-session member from the current AgentTeams team. The session itself is left untouched.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Member name to detach.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          team_id: { type: 'string' },
          member_name: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['team_id', 'member_name', 'message'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: value.message }]
      },
    },
    async execute(args, exec) {
      const captain = exec?.agent
      if (!captain?.id) throw new Error('agent_teams_detach_session must be called by an agent inside a team')
      const memberName = String(args.name)
      const stateRoot = stateRootIn(await cwdOf(ctx, captain.id))
      const found = stateRoot ? findTeam(stateRoot, captain.id) : undefined
      if (!found) throw new Error('no AgentTeams team found for this session')
      const { dir, team } = found
      const member = membersOf(team).find((entry) => entry.name === memberName && entry.status !== 'removed')
      if (!member) throw new Error(`team "${team.id}" has no active member named "${memberName}"`)

      member.status = 'removed'
      team.updatedAt = Date.now()
      writeJson(join(dir, 'team.json'), team)
      saveExternalRecords(dir, externalRecords(dir).filter((entry) => entry.sessionId !== member.id))
      note(`detached ${member.id} (${memberName}) from ${team.id}`)
      forgetAttached(member.id)

      return {
        team_id: String(team.id),
        member_name: memberName,
        message: `Detached ${memberName} from team ${team.id}.`,
      }
    },
  }
}

function buildAgentTeamsListSessionsTool(ctx) {
  return {
    name: 'agent_teams_list_sessions',
    description: 'List attachable DSH sessions (live and persisted) together with their current live status.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          sessions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                session_id: { type: 'string' },
                live: { type: 'boolean' },
                parent_session: { type: 'string' },
                cwd: { type: 'string' },
              },
              required: ['session_id', 'live'],
              additionalProperties: false,
            },
          },
        },
        required: ['sessions'],
        additionalProperties: false,
      },
      render(_args, value) {
        const lines = value.sessions.map((session) => `${session.live ? '[live]' : '[cold]'} ${session.session_id}`)
        return [{ type: 'text', text: lines.length ? lines.join('\n') : 'No sessions found.' }]
      },
    },
    async execute() {
      const seen = new Map()
      const agents = ctx.get('agents')
      for (const agent of agents?.list?.() ?? []) {
        seen.set(agent.id, { session_id: agent.id, live: true })
      }
      const sessions = ctx.get('sessions')
      for (const session of sessions?.list?.() ?? []) {
        if (!seen.has(session.id)) seen.set(session.id, { session_id: session.id, live: false })
      }
      const query = ctx.get('sessionQuery')
      if (query && typeof query.listSessions === 'function') {
        for (const record of await query.listSessions()) {
          const header = record.header ?? record
          if (!seen.has(header.id)) {
            seen.set(header.id, {
              session_id: header.id,
              live: Boolean(record.live),
              parent_session: header.parentSession,
              cwd: header.cwd,
            })
          }
        }
      }
      const rows = []
      for (const row of seen.values()) {
        if (typeof row.session_id !== 'string' && typeof row.session_id !== 'number') continue
        const entry = { session_id: String(row.session_id), live: Boolean(row.live) }
        if (typeof row.parent_session === 'string') entry.parent_session = row.parent_session
        if (typeof row.cwd === 'string') entry.cwd = row.cwd
        rows.push(entry)
      }
      return { sessions: rows }
    },
  }
}

function buildAgentTeamsBridgeUiStatusTool(ctx) {
  return {
    name: 'agent_teams_bridge_ui_status',
    description: 'Report whether the AgentTeams activity panel is patched to list teams from every workspace, and which bundle URLs were rewritten.',
    parameters: {
      type: 'object',
      properties: {
        probe: { type: 'boolean', description: 'Fetch the AgentTeams client bundle through the host and report whether the patched text is served.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          installed: { type: 'boolean' },
          patched: {
            type: 'array',
            items: {
              type: 'object',
              properties: { url: { type: 'string' }, rules: { type: 'number' } },
              required: ['url', 'rules'],
            },
          },
          last_error: { type: 'string' },
          log_path: { type: 'string' },
          entry: {
            type: 'object',
            properties: { id: { type: 'string' }, url: { type: 'string' }, rev: { type: 'string' } },
            required: ['id', 'url', 'rev'],
          },
          probe_url: { type: 'string' },
          probe: {
            type: 'object',
            properties: { status: { type: 'number' }, bytes: { type: 'number' }, patched: { type: 'boolean' } },
            required: ['status', 'bytes', 'patched'],
          },
        },
        required: ['installed', 'patched', 'log_path'],
      },
      render(_args, value) {
        const lines = [
          `panel patch: ${value.installed ? 'installed' : 'not installed'}`,
          `rewritten bundles: ${value.patched.length}`,
          ...value.patched.map((row) => `  ${row.url} (${row.rules} rules)`),
        ]
        if (value.last_error) lines.push(`last error: ${value.last_error}`)
        if (value.probe) lines.push(`probe: status ${value.probe.status}, ${value.probe.bytes} bytes, patched ${value.probe.patched}`)
        if (value.entry) lines.push(`entry: ${value.entry.id} rev ${value.entry.rev}`)
        if (value.probe_url) lines.push(`url: ${value.probe_url}`)
        lines.push(`log: ${value.log_path}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const registry = ctx.get('clientModules')
      const proto = registry ? Object.getPrototypeOf(registry) : undefined
      const current = proto?.bundleResource
      const value = {
        installed: current?.[CLIENT_PATCH_SYMBOL] === true,
        patched: clientPatchState.patched.map((row) => ({ url: row.url, rules: row.rules })),
        log_path: join(process.cwd(), STATE_DIR, 'bridge.log'),
      }
      if (clientPatchState.lastError) value.last_error = clientPatchState.lastError
      if (args?.probe && registry && typeof registry.fetchBundle === 'function') {
        try {
          const origin = ctx.get('webServer')?.getOrigin?.() ?? 'http://127.0.0.1'
          const graph = registry.graph?.()
          const entry = graph?.entries?.find?.((row) => `${row.id} ${row.url ?? ''}`.includes('dsh-agent-teams'))
          value.entry = entry ? { id: String(entry.id), url: String(entry.url ?? ''), rev: String(entry.rev ?? '') } : null
          const target = entry ? new URL(String(entry.url ?? `/plugins/${entry.id}/client.js?rev=${entry.rev}`), origin).toString() : `${origin}/plugins/@nanmicoder/dsh-agent-teams/client.js?rev=probe`
          value.probe_url = target
          const response = await registry.fetchBundle(new Request(target))
          const text = await response.text()
          value.probe = { status: response.status, bytes: text.length, patched: text.includes('const scope = void 0;') }
          note(`ui probe ${target}: status=${value.probe.status} bytes=${value.probe.bytes} patched=${value.probe.patched}`)
        } catch (error) {
          value.probe = { status: 0, bytes: 0, patched: false }
          value.last_error = String(error?.message ?? error)
        }
      }
      return JSON.parse(JSON.stringify(value))
    },
  }
}
