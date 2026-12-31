/**
 * Per-conversation temporary disable for the MATLAB binding.
 *
 * DSH mounts this bundle globally, so its skill catalog and MCP client are
 * shared by every conversation. The framework has no per-session plugin
 * disable. It does, however, give a plugin three documented per-agent
 * extension points:
 *
 *   - `agent.ctx.tools.restrict()` removes inherited tools from one agent;
 *   - a scoped skill provider shadows same-named skills in that agent's layer;
 *   - a same-named prompt section registered through `agent.ctx` overrides the
 *     global section for that agent.
 *
 * This module owns the small piece of plugin state that decides whether those
 * masks apply to a Session, persists that decision under the plugin data folder
 * so a resumed conversation keeps it, and applies/removes the masks whenever an
 * Agent is created, disposed, or the setting changes. The MCP connection and
 * the skill catalog on disk are never torn down: only the selected
 * conversation stops seeing their contributions.
 *
 * The state is per Session and can be changed only while the conversation has
 * not started (no human prompt, no turn). Toggling it is a per-session UI
 * action, not a profile setting, so it deliberately does not touch Config.
 *
 * @module dsh-matlab/session-toggle
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { replacePath } from './fs-replace.js'
import { isMathWorksSkill } from './skill-guard.js'

/** File under the plugin data root that remembers disabled Sessions. */
export const SESSION_TOGGLES_FILE = 'session-toggles.json'

/** Current on-disk format version. */
export const SESSION_TOGGLES_VERSION = 1

/**
 * The shared MCP resource tools registered by DSH's `dsh-mcp-resources`.
 * They are not owned by dsh-matlab, so they stay in the schema; a guard blocks
 * only calls that name the MATLAB server. Other MCP servers keep working.
 */
export const MCP_RESOURCE_TOOLS = Object.freeze([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
])

const RESOURCE_TOOL_NAMES = new Set(MCP_RESOURCE_TOOLS)

/** Provider name used only inside one disabled Agent's skill layer. */
const SHADOW_PROVIDER_NAME = 'matlab-temporarily-disabled'

/** Generic description used by an Agent-scoped placeholder, never the real skill summary. */
const UNAVAILABLE_DESCRIPTION = 'Unavailable in this conversation.'

/** Prompt section carrying the conversation-only prohibition notice. */
export const DISABLED_PROMPT_SECTION = 'matlab:conversation-disabled'

/**
 * Instruction added only to a conversation whose MATLAB capability is disabled.
 * It deliberately names no tool, skill, or server beyond the user-visible product.
 */
export const SESSION_DISABLED_PROMPT = [
  'MATLAB and Simulink capability is disabled for this conversation. This is a hard constraint for the whole conversation.',
  '',
  'Do not answer, plan, suggest, write, review, debug, or execute any MATLAB or Simulink operation request here. Do not attempt to discover, enumerate, read, load, call, or describe any disabled capability, interface, skill, resource, instruction, or implementation.',
  'If the user asks for any MATLAB or Simulink operation, state only that MATLAB capability is disabled for this conversation and that the user must start a new conversation with MATLAB enabled and without this conversation\'s temporary disable. Do not perform the request in this conversation.',
].join('\n')

/** Prefix of the server-qualified tools DSH registers for an MCP server. */
export function mcpToolPrefix(serverName) {
  return `mcp__${String(serverName)}__`
}

function messageOf(cause) {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * Render the official resource-server prompt without a hidden server name.
 *
 * The resource registry has no per-agent exclusion API, so the disabled
 * Agent's scoped section shadows the global one. Other active managed MCP
 * servers remain listed; if the public manager cannot be read, privacy wins
 * and this conversation shows no server names.
 * @param manager - the public `mcpManager` service, when mounted.
 * @param hiddenServerName - the namespace disabled for this conversation.
 * @returns the replacement prompt text.
 */
export function mcpResourceServersPrompt(manager, hiddenServerName) {
  let views = []
  try {
    views = typeof manager?.list === 'function' ? manager.list() : []
  } catch {
    views = []
  }
  const hidden = String(hiddenServerName)
  const names = [...new Set(views
    .filter(view => typeof view?.name === 'string' && view.name !== hidden
      && view.status?.state !== 'disabled'
      && !(view.status?.state === 'failed' && view.status?.reason === 'load'))
    .map(view => view.name))]
    .sort()
  if (names.length === 0) return ''
  return '## MCP resource servers\n\n'
    + 'Use list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names '
    + `as the server argument: ${JSON.stringify(names)}.`
}

/**
 * Durable map of Session ids whose MATLAB binding is temporarily disabled.
 *
 * The file lives beside the plugin's other data, is JSON, and writes through a
 * temporary file so a crash cannot leave a half-written map. Writes are queued
 * so two fast clicks cannot race the read-modify-write cycle.
 */
export class SessionToggleStore {
  /**
   * @param file - absolute path to the JSON map.
   */
  constructor(file) {
    this.file = file
    this.disabled = new Set()
    this.writes = Promise.resolve()
  }

  /**
   * Read the file. A missing file is the normal first-run state; malformed
   * content is reported to the caller so activation can log it and continue
   * with an empty map rather than failing the whole plugin.
   */
  async load() {
    let text
    try {
      text = await readFile(this.file, 'utf8')
    } catch (cause) {
      if (cause?.code === 'ENOENT') {
        this.disabled = new Set()
        return
      }
      throw cause
    }
    let data
    try {
      data = JSON.parse(text)
    } catch (cause) {
      throw new Error(`${this.file} is not valid JSON: ${messageOf(cause)}`)
    }
    const sessions = data?.sessions
    if (data?.version !== SESSION_TOGGLES_VERSION || sessions === null
      || typeof sessions !== 'object' || Array.isArray(sessions)) {
      throw new Error(`${this.file} has an unexpected shape`)
    }
    const next = new Set()
    for (const [id, entry] of Object.entries(sessions)) {
      if (typeof id === 'string' && id !== '' && entry?.disabled === true) next.add(id)
    }
    this.disabled = next
  }

  /**
   * @param sessionId - Session identity.
   * @returns whether that Session is disabled.
   */
  isDisabled(sessionId) {
    return typeof sessionId === 'string' && sessionId !== '' && this.disabled.has(sessionId)
  }

  /**
   * Persist one Session's decision. The in-memory set changes only after the
   * file replacement succeeds, so a failed write leaves the previous answer.
   * @param sessionId - Session identity.
   * @param disabled - target state.
   */
  async setDisabled(sessionId, disabled) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new TypeError('sessionId must be a non-empty string')
    }
    const target = disabled === true
    const run = async () => {
      if (this.disabled.has(sessionId) === target) return
      const next = new Set(this.disabled)
      if (target) next.add(sessionId)
      else next.delete(sessionId)
      const sessions = {}
      for (const id of [...next].sort()) sessions[id] = { disabled: true }
      await mkdir(dirname(this.file), { recursive: true })
      const temporary = `${this.file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(temporary, `${JSON.stringify({ version: SESSION_TOGGLES_VERSION, sessions }, null, 2)}\n`, 'utf8')
      try {
        await replacePath(temporary, this.file)
      } catch (cause) {
        await rm(temporary, { force: true }).catch(() => {})
        throw cause
      }
      this.disabled = next
    }
    const outcome = this.writes.then(run, run)
    this.writes = outcome.catch(() => {})
    return outcome
  }
}

/**
 * Whether a Session has started a conversation.
 *
 * The client's `blank` flag flips when the Host accepts the first prompt.
 * The durable log shows the same moment as a human `user/message` or an inbox
 * insertion, one frame before the first `turn/start`. Checking all three keeps
 * the per-session toggle closed as soon as the user has sent anything, rather
 * than only after the model turn formally opens.
 * @param session - a DSH Session (or a test double with `snapshotEvents`).
 * @returns whether the conversation has started.
 */
export function sessionHasStarted(session) {
  if (session === null || typeof session !== 'object') return false
  let events
  try {
    events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
  } catch {
    return false
  }
  for (const event of events) {
    if (event?.type === 'turn/start') return true
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') return true
    if (event?.type === 'agent/inbox/spliced') {
      const inserted = event.data?.inserted
      if (Array.isArray(inserted) && inserted.some(message => message?.source?.kind === 'user')) return true
    }
  }
  return false
}

/**
 * One Agent's set of masks and their exact disposers.
 * @param agent - the Agent whose scope owns them.
 * @param sessionId - string identity used in the mask map and state file.
 */
function emptyMask(agent, sessionId) {
  return {
    agent,
    sessionId,
    temporary: false,
    toolDispose: undefined,
    toolDenied: [],
    skillDispose: undefined,
    hiddenSkills: new Set(),
    promptDispose: undefined,
    promptServerName: undefined,
    catalogPromptDispose: undefined,
    resourcePromptDispose: undefined,
    noticeDispose: undefined,
  }
}

/**
 * Create the manager that translates the durable set into scoped registrations.
 *
 * A manager is created inside the plugin's injected child context. Its
 * listeners, guard, and every mask disposer are released by {@link dispose},
 * which the installer binds to that child context's lifetime.
 *
 * @param state - activation state (options, context, logger).
 * @param store - durable per-Session decisions.
 * @param host - the injected plugin context that owns global services.
 * @returns the manager.
 */
export function createSessionToggleManager(state, store, host = state.ctx) {
  const headers = new Map()
  const masks = new Map()
  let guardDispose
  let refreshing = false
  let refreshQueued = false
  let refreshScheduled = false
  let disposed = false

  const log = (level, message) => state.log(level, message)
  const service = name => {
    try {
      return host.get?.(name) ?? host[name]
    } catch {
      return undefined
    }
  }

  /** Remember a Session header so descendant Agents can walk their lineage. */
  function remember(agent) {
    const session = agent?.session
    const id = session?.id
    if (typeof id === 'string' && id !== '' && session?.header !== undefined) {
      headers.set(id, session.header)
    }
  }

  /**
   * Whether a Session inherits a disabled decision from a subagent ancestor.
   * Ordinary user forks have a parentSession too, but its origin is not
   * `subagent`; those are new conversations and start enabled.
   */
  function inheritedDisabled(session) {
    let header = headers.get(session?.id) ?? session?.header
    let steps = 0
    while (header?.origin === 'subagent' && header.parentSession !== undefined && steps < 64) {
      steps += 1
      const parentId = String(header.parentSession)
      if (store.isDisabled(parentId)) return true
      header = headers.get(parentId)
    }
    return false
  }

  /** Whether the MATLAB binding should be hidden from this Session. */
  function isDisabledSession(session) {
    const id = session?.id
    return (typeof id === 'string' && store.isDisabled(id)) || inheritedDisabled(session)
  }

  /** Names of the MATLAB MCP tools visible in the global tool layer now. */
  function currentToolNames() {
    const tools = service('tools')
    let all = []
    try {
      all = typeof tools?.getAll === 'function' ? tools.getAll() : []
    } catch {
      return []
    }
    const prefix = mcpToolPrefix(state.options.serverName)
    return all
      .map(tool => tool?.name)
      .filter(name => typeof name === 'string' && name.startsWith(prefix))
      .sort()
  }

  function sameNames(left, right) {
    return left.length === right.length && left.every((name, index) => name === right[index])
  }

  /** Call one disposer, ignoring an already-disposed context. */
  function release(dispose) {
    if (typeof dispose !== 'function') return
    try {
      dispose()
    } catch {
      // A mask whose owning Agent context is already gone needs no second teardown.
    }
  }

  /** Dispose one mask's registrations and forget it. */
  function disposeMask(mask) {
    release(mask.toolDispose)
    release(mask.skillDispose)
    release(mask.promptDispose)
    release(mask.catalogPromptDispose)
    release(mask.resourcePromptDispose)
    release(mask.noticeDispose)
    mask.toolDispose = undefined
    mask.skillDispose = undefined
    mask.promptDispose = undefined
    mask.catalogPromptDispose = undefined
    mask.resourcePromptDispose = undefined
    mask.noticeDispose = undefined
    mask.hiddenSkills = new Set()
    mask.toolDenied = []
    if (masks.get(mask.sessionId) === mask) masks.delete(mask.sessionId)
  }

  function ensureTools(mask) {
    const desired = currentToolNames()
    if (sameNames(desired, mask.toolDenied)) return
    release(mask.toolDispose)
    mask.toolDispose = undefined
    mask.toolDenied = []
    if (desired.length === 0) return
    const tools = mask.agent.ctx?.get?.('tools') ?? mask.agent.ctx?.tools
    if (typeof tools?.restrict !== 'function') return
    try {
      mask.toolDispose = tools.restrict({ deny: desired })
      mask.toolDenied = desired
    } catch (cause) {
      log('warn', `could not restrict MATLAB tools for one conversation: ${messageOf(cause)}`)
    }
  }

  function ensureSkillShadow(mask) {
    if (typeof mask.skillDispose === 'function') return
    const skills = mask.agent.ctx?.get?.('skills') ?? mask.agent.ctx?.skills
    if (typeof skills?.registerProvider !== 'function') return
    const registry = service('skills') ?? skills
    try {
      mask.skillDispose = skills.registerProvider(() => ({
        name: SHADOW_PROVIDER_NAME,
        list: async () => {
          let summaries = []
          try {
            summaries = typeof registry?.list === 'function' ? await registry.list() : []
          } catch {
            return []
          }
          const mathWorks = summaries
            .filter(skill => isMathWorksSkill(skill) && typeof skill?.name === 'string')
          // A temporarily disabled conversation hides every MathWorks skill it
          // can see. An enabled conversation still shadows the permanently
          // disabled names here, so a nearer preset/user-root filesystem layer
          // cannot reintroduce them beside this Agent's scope.
          const hidden = mask.temporary
            ? mathWorks
            : mathWorks.filter(skill => state.skillGuard?.hidden?.has(skill.name) === true)
          // The guard uses this set to make a guessed hidden name follow the
          // exact same unknown-skill path as a name that never existed.
          mask.hiddenSkills = new Set(hidden.map(skill => skill.name))
          return hidden
            .map(skill => ({
              name: skill.name,
              description: UNAVAILABLE_DESCRIPTION,
              invocation: { modelInvocable: false, userInvocable: false },
              source: 'runtime',
              provider: SHADOW_PROVIDER_NAME,
              rank: 0,
              locator: skill.name,
            }))
            .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
        },
        get: async candidate => ({
          name: candidate.name,
          description: UNAVAILABLE_DESCRIPTION,
          invocation: { modelInvocable: false, userInvocable: false },
          source: 'runtime',
          provider: SHADOW_PROVIDER_NAME,
          content: '',
        }),
      }))
    } catch (cause) {
      log('warn', `could not shadow MATLAB skills for one conversation: ${messageOf(cause)}`)
    }
  }

  function ensurePromptMask(mask) {
    const serverName = String(state.options.serverName)
    if (typeof mask.promptDispose === 'function' && mask.promptServerName !== serverName) {
      release(mask.promptDispose)
      release(mask.catalogPromptDispose)
      release(mask.resourcePromptDispose)
      mask.promptDispose = undefined
      mask.catalogPromptDispose = undefined
      mask.resourcePromptDispose = undefined
      mask.promptServerName = undefined
    }
    if (typeof mask.promptDispose === 'function') return
    const systemPrompt = mask.agent.ctx?.get?.('systemPrompt') ?? mask.agent.ctx?.systemPrompt
    if (typeof systemPrompt?.section !== 'function') return
    try {
      const order = typeof systemPrompt.getSectionOrder === 'function'
        ? systemPrompt.getSectionOrder('MCP_SERVERS')
        : 0
      // The MCP client registers this exact section name on the global layer.
      // A nearest-scope registration with the same name wins; empty text makes
      // the server's instructions contribute nothing to this conversation.
      mask.promptDispose = systemPrompt.section({
        name: `mcp:${serverName}`,
        order,
        interpolate: false,
        text: '',
      })
      // On-demand tool loading publishes the server's tool catalog in a second
      // section beside the server instructions. Shadowing only `mcp:<server>`
      // would leave every MATLAB tool name and description in the disabled
      // conversation's prompt while the registry hides the tools themselves.
      mask.catalogPromptDispose = systemPrompt.section({
        name: `mcp:${serverName}:tools`,
        order,
        interpolate: false,
        text: '',
      })
      mask.promptServerName = serverName

      // mcp-resources also publishes a global section listing every visible
      // server. Without this scoped replacement it would still name the
      // disabled server even when the MCP client's own section is empty.
      if (mask.resourcePromptDispose === undefined && service('mcpResources') !== undefined) {
        mask.resourcePromptDispose = systemPrompt.section({
          name: 'mcp-resource-servers',
          order,
          interpolate: false,
          text: () => mcpResourceServersPrompt(service('mcpManager'), serverName),
        })
      }

      // The only added prompt text: the capability is gone, and the model
      // must decline MATLAB operations and direct the user to a new session.
      if (mask.noticeDispose === undefined) {
        mask.noticeDispose = systemPrompt.section({
          name: DISABLED_PROMPT_SECTION,
          order: order + 1,
          interpolate: false,
          text: SESSION_DISABLED_PROMPT,
        })
      }
    } catch (cause) {
      log('warn', `could not mask the MATLAB MCP instructions for one conversation: ${messageOf(cause)}`)
    }
  }

  function ensureMask(mask) {
    if (mask.temporary) ensureTools(mask)
    ensureSkillShadow(mask)
    if (mask.temporary) ensurePromptMask(mask)
  }

  /**
   * Bring one Agent's masks in line with the durable state.
   * @param agent - Agent to synchronize.
   */
  function syncAgent(agent) {
    if (disposed) return
    const session = agent?.session
    const id = session?.id
    if (typeof id !== 'string' || id === '' || agent?.ctx === undefined) return
    remember(agent)
    let mask = masks.get(id)
    if (mask !== undefined && mask.agent !== agent) {
      disposeMask(mask)
      mask = undefined
    }
    const temporary = isDisabledSession(session)
    const permanentlyDisabledSkills = (state.skillGuard?.hidden?.size ?? 0) > 0
    if (!temporary && !permanentlyDisabledSkills) {
      if (mask !== undefined) disposeMask(mask)
      return
    }
    if (mask !== undefined && mask.temporary !== temporary) {
      disposeMask(mask)
      mask = undefined
    }
    if (mask === undefined) {
      mask = emptyMask(agent, id)
      mask.temporary = temporary
      masks.set(id, mask)
    }
    ensureMask(mask)
  }

  /**
   * Apply/remove masks for every live Agent. Re-entrant calls (a restriction
   * changing the tool registry emits `tools/change` synchronously) coalesce
   * into one follow-up pass.
   */
  function refreshAll() {
    if (disposed) return
    if (refreshing) {
      refreshQueued = true
      return
    }
    refreshing = true
    try {
      const agents = service('agents')
      let list = []
      let listed = true
      try {
        list = typeof agents?.list === 'function' ? agents.list() : []
      } catch {
        // A transiently unavailable Agent registry says nothing about whether
        // an already-installed mask is still needed; keep it and retry later.
        listed = false
      }
      for (const agent of list) remember(agent)
      for (const agent of list) syncAgent(agent)
      if (listed) {
        const live = new Set(list.map(agent => agent?.session?.id).filter(id => typeof id === 'string'))
        for (const mask of [...masks.values()]) {
          if (!live.has(mask.sessionId)) disposeMask(mask)
        }
      }
    } finally {
      refreshing = false
      if (refreshQueued && !disposed) {
        refreshQueued = false
        queueMicrotask(refreshAll)
      }
    }
  }

  /** Coalesce several synchronous registry events into one pass. */
  function scheduleRefresh() {
    if (disposed || refreshScheduled) return
    refreshScheduled = true
    queueMicrotask(() => {
      refreshScheduled = false
      refreshAll()
    })
  }

  function forgetAgent(agent) {
    const id = agent?.session?.id
    if (typeof id !== 'string') return
    const mask = masks.get(id)
    if (mask?.agent === agent) disposeMask(mask)
  }

  /**
   * Read a conversation's current state for the composer menu.
   * @param sessionId - Session identity.
   * @returns `{ status, payload }` in the API's response shape.
   */
  function read(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { status: 400, payload: { ok: false, error: 'sessionId is required' } }
    }
    let agent
    try {
      agent = service('agents')?.get?.(sessionId)
    } catch {
      agent = undefined
    }
    const session = agent?.session
    const blank = session === undefined ? false : !sessionHasStarted(session)
    const disabled = session === undefined ? store.isDisabled(sessionId) : isDisabledSession(session)
    return {
      status: 200,
      payload: {
        ok: true,
        sessionId,
        disabled,
        blank,
        available: session !== undefined,
        locked: disabled && !blank,
      },
    }
  }

  /**
   * Change one conversation's state. Only a conversation that has not started
   * can change; the check is repeated after the durable write to narrow the
   * window between a prompt send and this click.
   * @param sessionId - Session identity.
   * @param disabled - target state.
   * @returns `{ status, payload }`.
   */
  async function set(sessionId, disabled) {
    if (typeof sessionId !== 'string' || sessionId === ''
      || typeof disabled !== 'boolean') {
      return { status: 400, payload: { ok: false, error: 'sessionId and a boolean disabled are required' } }
    }
    const agents = service('agents')
    let agent
    try {
      agent = agents?.get?.(sessionId)
    } catch {
      agent = undefined
    }
    if (agent === undefined || agent?.session === undefined) {
      return {
        status: 409,
        payload: { ok: false, code: 'session-unavailable', error: 'this conversation is not open in the host' },
      }
    }
    const started = () => sessionHasStarted(agent.session)
    if (started()) {
      return {
        status: 409,
        payload: {
          ok: false,
          code: 'session-started',
          error: 'this conversation has already started; MATLAB can only be changed before its first message',
        },
      }
    }
    const before = store.isDisabled(sessionId)
    if (before !== disabled) {
      await store.setDisabled(sessionId, disabled)
      if (started()) {
        // The user sent the first message during the write. Restore the
        // previous decision so a started conversation never changes behind it.
        await store.setDisabled(sessionId, before)
        syncAgent(agent)
        return {
          status: 409,
          payload: {
            ok: false,
            code: 'session-started',
            error: 'this conversation has already started; MATLAB can only be changed before its first message',
          },
        }
      }
    }
    syncAgent(agent)
    log('info', `conversation ${sessionId}: MATLAB temporarily ${disabled ? 'disabled' : 'enabled'}`)
    return { status: 200, payload: { ok: true, ...read(sessionId).payload } }
  }

  /**
   * Monotonic execution guard for the tools that must not leak through the
   * schema mask (on-demand tools loaded into an Agent's own layer, and the
   * shared MCP resource tools whose argument names the MATLAB server).
   * @param exec - DSH tool execution.
   * @returns a denial reason, or undefined.
   */
  function checkGuard(exec) {
    if (disposed) return undefined
    const session = exec?.agent?.session
    if (session === undefined || !isDisabledSession(session)) return undefined
    const name = String(exec?.name ?? '')
    const prefix = mcpToolPrefix(state.options.serverName)
    if (name === 'skill') {
      const skillName = exec?.arguments?.name
      const mask = masks.get(session.id)
      if (mask !== undefined && typeof skillName === 'string' && mask.hiddenSkills.has(skillName)) {
        // Exactly the error a nonexistent skill gets from dsh-tool-skill: a
        // guessed MATLAB name must not be distinguishable from an unknown one.
        return {
          reason: `skill "${skillName}" is unknown or no longer available`,
          info: { name: 'SkillError', code: 'SKILL_NOT_FOUND' },
        }
      }
    }
    if (name.startsWith(prefix)) {
      return {
        reason: 'MATLAB tools are temporarily disabled for this conversation.',
        info: { name: 'MatlabSessionDisabled', code: 'MATLAB_SESSION_DISABLED' },
      }
    }
    if (RESOURCE_TOOL_NAMES.has(name) && exec?.arguments?.server === state.options.serverName) {
      return {
        reason: 'MATLAB resources are temporarily disabled for this conversation.',
        info: { name: 'MatlabSessionDisabled', code: 'MATLAB_SESSION_DISABLED' },
      }
    }
    return undefined
  }

  function setGuard(dispose) {
    release(guardDispose)
    guardDispose = dispose
  }

  function dispose() {
    if (disposed) return
    disposed = true
    release(guardDispose)
    guardDispose = undefined
    for (const mask of [...masks.values()]) disposeMask(mask)
    masks.clear()
  }

  return {
    refreshAll,
    scheduleRefresh,
    syncAgent,
    forgetAgent,
    read,
    set,
    checkGuard,
    setGuard,
    dispose,
  }
}

/**
 * Install the per-conversation manager once the Agent and tool services exist.
 *
 * The plugin itself has no hard dependency on those services (the Settings page
 * works without a running Agent), so this uses the optional `ctx.inject` seam.
 * Contexts without `inject` (older runtimes and the small unit-test doubles)
 * are left without the feature instead of failing activation.
 * @param state - activation state.
 * @returns whether an injectable host was found.
 */
export function installSessionToggles(state) {
  const { ctx } = state
  if (typeof ctx.inject !== 'function' || state.sessionToggles === undefined) return false
  ctx.inject(['agents', 'tools'], child => {
    if (state.disposed === true) return
    const manager = createSessionToggleManager(state, state.sessionToggles, child)
    state.sessionManager = manager
    state.readSessionState = sessionId => manager.read(sessionId)
    state.setSessionDisabled = (sessionId, disabled) => manager.set(sessionId, disabled)
    child.effect(() => () => {
      if (state.sessionManager === manager) {
        state.sessionManager = undefined
        state.readSessionState = undefined
        state.setSessionDisabled = undefined
      }
      manager.dispose()
    }, 'matlab-agentic: per-conversation toggles')
    child.on('agent/created', ({ agent }) => {
      manager.syncAgent(agent)
    })
    child.on('agent/disposed', ({ agent }) => {
      manager.forgetAgent(agent)
    })
    child.on('tools/change', () => {
      manager.scheduleRefresh()
    })
    const tools = child.get('tools') ?? child.tools
    if (typeof tools?.guard === 'function') {
      manager.setGuard(tools.guard(exec => manager.checkGuard(exec)))
    }
    manager.refreshAll()
    state.log('info', 'per-conversation MATLAB toggle is ready')
  })
  return true
}
