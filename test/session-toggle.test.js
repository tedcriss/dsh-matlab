/**
 * Per-conversation temporary disable: the durable map, the blank-session
 * guard, and the three per-agent masks (tools, skills, prompt) without a DSH
 * runtime.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createSessionToggleManager,
  DISABLED_PROMPT_SECTION,
  installSessionToggles,
  mcpResourceServersPrompt,
  SESSION_TOGGLES_FILE,
  SESSION_DISABLED_PROMPT,
  sessionHasStarted,
  SessionToggleStore,
} from '../lib/session-toggle.js'

/** One test Agent whose context exposes the scoped registries the manager uses. */
function makeAgent({ id, events = [], header } = {}) {
  const disposers = []
  const restricted = []
  const providers = []
  const sections = []
  const session = {
    id,
    header: header ?? { id },
    snapshotEvents: () => events,
  }
  const tools = {
    restrict(filter) {
      restricted.push(filter)
      const dispose = () => {
        const index = restricted.indexOf(filter)
        if (index >= 0) restricted.splice(index, 1)
        disposers.push(['tools', filter])
      }
      return dispose
    },
  }
  const skills = {
    registerProvider(factory) {
      const provider = factory({ signal: new AbortController().signal, invalidate() {} })
      providers.push(provider)
      return () => {
        const index = providers.indexOf(provider)
        if (index >= 0) providers.splice(index, 1)
        disposers.push(['skills', provider.name])
      }
    },
  }
  const systemPrompt = {
    getSectionOrder: () => 500,
    section(section) {
      sections.push(section)
      return () => {
        const index = sections.indexOf(section)
        if (index >= 0) sections.splice(index, 1)
        disposers.push(['prompt', section.name])
      }
    },
  }
  const ctx = {
    get: name => ({ tools, skills, systemPrompt })[name],
    tools,
    skills,
    systemPrompt,
  }
  return { id, session, ctx, restricted, providers, sections, disposers }
}

/** A host double whose `get` returns the global registries by name. */
function makeHost({ agents, tools, skills, mcpResources, mcpManager }) {
  const services = { agents, tools, skills, mcpResources, mcpManager }
  return { get: name => services[name] }
}

/** The small subset of the Session tool registry the manager reads. */
function makeGlobalTools(toolNames) {
  const state = {
    names: [...toolNames],
    guards: [],
    disposedGuards: 0,
  }
  state.getAll = () => state.names.map(name => ({ name }))
  state.guard = guard => {
    state.guards.push(guard)
    return () => {
      state.disposedGuards += 1
      const index = state.guards.indexOf(guard)
      if (index >= 0) state.guards.splice(index, 1)
    }
  }
  return state
}

const SKILLS = [
  { name: 'matlab-plot', description: 'Plot data', provider: 'matlab', source: 'custom', path: '/matlab/plot' },
  { name: 'matlab-code', description: 'Write code', provider: 'matlab', source: 'custom', path: '/matlab/code' },
  { name: 'scansci-pdf', description: 'Read papers', provider: 'scansci', source: 'custom', path: '/scansci/pdf' },
]

function makeGlobalSkills() {
  return {
    summaries: SKILLS,
    async list() { return this.summaries },
  }
}

test('sessionHasStarted sees the first human prompt before turn/start', () => {
  assert.equal(sessionHasStarted({ snapshotEvents: () => [] }), false)
  assert.equal(sessionHasStarted({ snapshotEvents: () => [{ type: 'turn/start' }] }), true)
  assert.equal(sessionHasStarted({
    snapshotEvents: () => [{ type: 'user/message', data: { source: { kind: 'user' } } }],
  }), true)
  assert.equal(sessionHasStarted({
    snapshotEvents: () => [{ type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'user' } }] } }],
  }), true)
  // Injected context is not the user starting the conversation.
  assert.equal(sessionHasStarted({
    snapshotEvents: () => [
      { type: 'user/message', data: { source: { kind: 'skill-catalog' } } },
      { type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'system' } }] } },
      { type: 'assistant/message' },
    ],
  }), false)
})

test('the durable store writes, reloads, and clears one conversation at a time', async t => {
  const root = await mkdtemp(join(tmpdir(), 'matlab-session-toggle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, SESSION_TOGGLES_FILE)
  const store = new SessionToggleStore(file)
  await store.load()
  assert.equal(store.isDisabled('a'), false)

  await Promise.all([store.setDisabled('a', true), store.setDisabled('b', true)])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    version: 1,
    sessions: { a: { disabled: true }, b: { disabled: true } },
  })

  const reopened = new SessionToggleStore(file)
  await reopened.load()
  assert.equal(reopened.isDisabled('a'), true)
  assert.equal(reopened.isDisabled('b'), true)
  assert.equal(reopened.isDisabled('c'), false)

  await reopened.setDisabled('a', false)
  assert.equal(reopened.isDisabled('a'), false)
  assert.equal(reopened.isDisabled('b'), true)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).sessions, { b: { disabled: true } })
})

test('a malformed or unexpectedly shaped state file is reported to the loader', async t => {
  const root = await mkdtemp(join(tmpdir(), 'matlab-session-toggle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, SESSION_TOGGLES_FILE)
  await writeFile(file, '{not json', 'utf8')
  await assert.rejects(() => new SessionToggleStore(file).load(), /not valid JSON/u)
  await writeFile(file, JSON.stringify({ version: 2, sessions: {} }), 'utf8')
  await assert.rejects(() => new SessionToggleStore(file).load(), /unexpected shape/u)
})

test('a disabled conversation gets tool, skill, and MCP-instruction masks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'matlab-session-toggle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new SessionToggleStore(join(root, SESSION_TOGGLES_FILE))
  await store.load()
  await store.setDisabled('s1', true)

  const agent = makeAgent({ id: 's1' })
  const agents = { list: () => [agent], get: id => (id === 's1' ? agent : undefined) }
  const tools = makeGlobalTools([
    'read',
    'mcp__matlab__evaluate_matlab_code',
    'mcp__matlab__run_matlab_file',
    'mcp__scansci__search',
    'list_mcp_resources',
  ])
  const skills = makeGlobalSkills()
  const mcpResources = {}
  const mcpManager = {
    list: () => [
      { name: 'matlab', configured: false, status: { state: 'connected' } },
      { name: 'scansci', configured: true, status: { state: 'connected' } },
      { name: 'retired', configured: true, status: { state: 'disabled' } },
      { name: 'broken-load', configured: true, status: { state: 'failed', reason: 'load' } },
    ],
  }
  const state = { options: { serverName: 'matlab' }, log: () => {} }
  const manager = createSessionToggleManager(state, store, makeHost({ agents, tools, skills, mcpResources, mcpManager }))
  manager.setGuard(tools.guard(exec => manager.checkGuard(exec)))
  manager.refreshAll()

  // Only this server's tool names are denied; the other MCP server stays.
  assert.deepEqual(agent.restricted, [{
    deny: ['mcp__matlab__evaluate_matlab_code', 'mcp__matlab__run_matlab_file'],
  }])

  assert.equal(agent.providers.length, 1)
  const shadowed = await agent.providers[0].list()
  assert.deepEqual(shadowed.map(skill => skill.name), ['matlab-code', 'matlab-plot'])
  assert.ok(shadowed.every(skill => skill.invocation.modelInvocable === false
    && skill.invocation.userInvocable === false))
  // The registry-internal placeholders keep their names for shadowing, but
  // neither the real routing descriptions nor any prompt names reach the model.
  assert.ok(shadowed.every(skill => skill.description === 'Unavailable in this conversation.'
    && skill.whenToUse === undefined))
  assert.equal(agent.sections.find(section => section.name === 'mcp:matlab')?.text, '')
  assert.equal(agent.sections.find(section => section.name === 'mcp:matlab:tools')?.text, '',
    'the on-demand MCP tool catalog is shadowed with the server instructions')
  const resourceSection = agent.sections.find(section => section.name === 'mcp-resource-servers')
  assert.ok(resourceSection, 'the shared MCP resource name list is shadowed per Agent')
  const resourceText = resourceSection.text()
  assert.ok(!resourceText.includes('matlab'))
  assert.ok(!resourceText.includes('retired'))
  assert.ok(!resourceText.includes('broken-load'))
  assert.ok(resourceText.includes('scansci'))
  assert.equal(agent.sections.find(section => section.name === DISABLED_PROMPT_SECTION)?.text,
    SESSION_DISABLED_PROMPT)
  assert.match(SESSION_DISABLED_PROMPT, /Do not answer, plan, suggest, write, review, debug, or execute/u)
  assert.match(SESSION_DISABLED_PROMPT, /start a new conversation with MATLAB enabled/u)

  const guard = tools.guards[0]
  assert.equal(guard({
    name: 'mcp__matlab__evaluate_matlab_code',
    arguments: {},
    agent,
  })?.info?.code, 'MATLAB_SESSION_DISABLED')
  assert.equal(guard({ name: 'mcp__scansci__search', arguments: {}, agent }), undefined)
  assert.equal(guard({ name: 'read_mcp_resource', arguments: { server: 'matlab', uri: 'x' }, agent })?.reason,
    'MATLAB resources are temporarily disabled for this conversation.')
  assert.equal(guard({ name: 'read_mcp_resource', arguments: { server: 'scansci', uri: 'x' }, agent }), undefined)
  assert.equal(guard({ name: 'mcp__matlab__evaluate_matlab_code', arguments: {}, agent: makeAgent({ id: 'other' }) }), undefined)
  // A guessed hidden skill takes the exact unknown-skill error path; a
  // non-MATLAB skill still goes through the official loader unaltered.
  const hiddenSkill = guard({ name: 'skill', arguments: { name: 'matlab-plot' }, agent })
  assert.deepEqual(hiddenSkill, {
    reason: 'skill "matlab-plot" is unknown or no longer available',
    info: { name: 'SkillError', code: 'SKILL_NOT_FOUND' },
  })
  assert.equal(guard({ name: 'skill', arguments: { name: 'scansci-pdf' }, agent }), undefined)
  assert.equal(guard({ name: 'skill', arguments: { name: 'never-existed' }, agent }), undefined)

  // Re-enabling before the first message restores every capability.
  const enabled = await manager.set('s1', false)
  assert.equal(enabled.status, 200)
  assert.equal(enabled.payload.disabled, false)
  assert.deepEqual(agent.restricted, [])
  assert.equal(agent.providers.length, 0)
  assert.deepEqual(agent.sections, [])
  assert.equal(guard({ name: 'mcp__matlab__evaluate_matlab_code', arguments: {}, agent }), undefined)
  manager.dispose()
})

test('a started conversation refuses to change and keeps its mask', async t => {
  const root = await mkdtemp(join(tmpdir(), 'matlab-session-toggle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new SessionToggleStore(join(root, SESSION_TOGGLES_FILE))
  await store.load()
  await store.setDisabled('s1', true)

  const events = []
  const agent = makeAgent({ id: 's1', events })
  const agents = { list: () => [agent], get: id => (id === 's1' ? agent : undefined) }
  const tools = makeGlobalTools(['mcp__matlab__a'])
  const state = { options: { serverName: 'matlab' }, log: () => {} }
  const manager = createSessionToggleManager(state, store, makeHost({
    agents,
    tools,
    skills: makeGlobalSkills(),
  }))
  manager.refreshAll()
  assert.equal(agent.restricted.length, 1)

  events.push({ type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'user' } }] } })
  const refused = await manager.set('s1', false)
  assert.equal(refused.status, 409)
  assert.equal(refused.payload.code, 'session-started')
  assert.equal(store.isDisabled('s1'), true)
  assert.equal(agent.restricted.length, 1)
  assert.equal(agent.sections.length, 3)
  assert.equal(manager.read('s1').payload.blank, false)
  assert.equal(manager.read('s1').payload.locked, true)
  manager.dispose()
})

test('new MATLAB tools, a server-name change, and a subagent all follow the mask', async t => {
  const root = await mkdtemp(join(tmpdir(), 'matlab-session-toggle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new SessionToggleStore(join(root, SESSION_TOGGLES_FILE))
  await store.load()
  await store.setDisabled('parent', true)

  const parent = makeAgent({ id: 'parent' })
  const child = makeAgent({
    id: 'child',
    header: { id: 'child', origin: 'subagent', parentSession: 'parent' },
  })
  const fork = makeAgent({
    id: 'fork',
    header: { id: 'fork', origin: undefined, parentSession: 'parent' },
  })
  const agents = { list: () => [parent, child, fork], get: id => ({ parent, child, fork })[id] }
  const tools = makeGlobalTools(['mcp__matlab__a'])
  const state = { options: { serverName: 'matlab' }, log: () => {} }
  const manager = createSessionToggleManager(state, store, makeHost({
    agents,
    tools,
    skills: makeGlobalSkills(),
  }))
  manager.refreshAll()
  assert.equal(parent.restricted.length, 1)
  assert.equal(child.restricted.length, 1, 'a subagent inherits its conversation disable')
  assert.equal(fork.restricted.length, 0, 'a user fork is a new conversation')

  tools.names.push('mcp__matlab__b')
  manager.refreshAll()
  assert.deepEqual(parent.restricted[0], { deny: ['mcp__matlab__a', 'mcp__matlab__b'] })

  state.options = { serverName: 'matlab2' }
  tools.names.push('mcp__matlab2__c')
  manager.refreshAll()
  assert.equal(parent.sections.filter(section => section.name === 'mcp:matlab').length, 0)
  assert.equal(parent.sections.find(section => section.name === 'mcp:matlab2')?.text, '')
  assert.ok(parent.sections.some(section => section.name === DISABLED_PROMPT_SECTION))
  assert.deepEqual(parent.restricted[0], { deny: ['mcp__matlab2__c'] })
  manager.dispose()
  assert.deepEqual(parent.restricted, [])
  assert.deepEqual(child.restricted, [])
})

test('disposing the manager tears down the guard and every mask', async t => {
  const root = await mkdtemp(join(tmpdir(), 'matlab-session-toggle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new SessionToggleStore(join(root, SESSION_TOGGLES_FILE))
  await store.load()
  await store.setDisabled('s1', true)
  const agent = makeAgent({ id: 's1' })
  const agents = { list: () => [agent], get: () => agent }
  const tools = makeGlobalTools(['mcp__matlab__a'])
  const state = { options: { serverName: 'matlab' }, log: () => {} }
  const manager = createSessionToggleManager(state, store, makeHost({
    agents,
    tools,
    skills: makeGlobalSkills(),
  }))
  manager.setGuard(tools.guard(exec => manager.checkGuard(exec)))
  manager.refreshAll()
  assert.equal(tools.guards.length, 1)
  manager.dispose()
  assert.equal(tools.guards.length, 0)
  assert.equal(tools.disposedGuards, 1)
  assert.deepEqual(agent.restricted, [])
  assert.equal(agent.providers.length, 0)
  assert.deepEqual(agent.sections, [])
})

test('a permanently disabled skill is shadowed for enabled conversations without the temporary notice', async t => {
  const root = await mkdtemp(join(tmpdir(), 'matlab-session-toggle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new SessionToggleStore(join(root, SESSION_TOGGLES_FILE))
  await store.load()
  const agent = makeAgent({ id: 's1' })
  const agents = { list: () => [agent], get: id => (id === 's1' ? agent : undefined) }
  const tools = makeGlobalTools(['mcp__matlab__a'])
  const globalSkills = {
    async list() {
      return [
        { name: 'matlab-code', description: 'Write code', provider: 'filesystem', source: 'user-agents', path: '/home/me/.agents/skills/matlab-code/SKILL.md' },
        { name: 'roadrunner-author-scenario', description: 'Author scenario', provider: 'matlab-disabled-guard', source: 'runtime' },
        { name: 'matlab-plot', description: 'Plot data', provider: 'matlab', source: 'custom', path: '/matlab/plot' },
        { name: 'scansci-pdf', description: 'Read papers', provider: 'filesystem', source: 'user-agents', path: '/home/me/.agents/skills/scansci-pdf/SKILL.md' },
      ]
    },
  }
  const state = {
    options: { serverName: 'matlab' },
    log: () => {},
    // MATLAB is enabled, Simulink is enabled, but these two names were
    // permanently disabled (for example two unselected groups).
    skillGuard: { hidden: new Set(['matlab-code', 'roadrunner-author-scenario']) },
  }
  const manager = createSessionToggleManager(state, store, makeHost({
    agents,
    tools,
    skills: globalSkills,
  }))
  manager.refreshAll()

  // Only the permanently hidden names are shadowed. The enabled MATLAB skill
  // and every unrelated skill stay untouched, and temporary-disable UI state
  // still reports this conversation as enabled.
  assert.equal(agent.restricted.length, 0)
  assert.equal(agent.sections.length, 0)
  assert.equal(manager.read('s1').payload.disabled, false)
  assert.equal(agent.providers.length, 1)
  const shadowed = await agent.providers[0].list()
  assert.deepEqual(shadowed.map(skill => skill.name), ['matlab-code', 'roadrunner-author-scenario'])
  assert.ok(shadowed.every(skill => skill.invocation.modelInvocable === false
    && skill.invocation.userInvocable === false
    && skill.description === 'Unavailable in this conversation.'))

  // Changing settings updates the same registration's effective catalog.
  state.skillGuard.hidden = new Set(['matlab-code'])
  manager.refreshAll()
  assert.deepEqual((await agent.providers[0].list()).map(skill => skill.name), ['matlab-code'])
  state.skillGuard.hidden = new Set()
  manager.refreshAll()
  assert.equal(agent.providers.length, 0)
  assert.equal(agent.restricted.length, 0)
  manager.dispose()
})

test('installSessionToggles wires the injected host and exposes its read/write face', async t => {
  const root = await mkdtemp(join(tmpdir(), 'matlab-session-toggle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new SessionToggleStore(join(root, SESSION_TOGGLES_FILE))
  await store.load()

  const agent = makeAgent({ id: 's1' })
  const agents = { list: () => [agent], get: id => (id === 's1' ? agent : undefined) }
  const tools = makeGlobalTools(['mcp__matlab__a'])
  const skills = makeGlobalSkills()
  const listeners = {}
  const disposers = []
  const child = {
    get: name => ({ agents, tools, skills })[name],
    on: (name, callback) => {
      listeners[name] = callback
      return () => { delete listeners[name] }
    },
    effect: factory => {
      const dispose = factory()
      disposers.push(dispose)
      return dispose
    },
  }
  const state = {
    options: { serverName: 'matlab' },
    log: () => {},
    disposed: false,
    sessionToggles: store,
    ctx: {
      inject: (dependencies, callback) => {
        assert.deepEqual(dependencies, ['agents', 'tools'])
        callback(child)
      },
    },
  }
  assert.equal(installSessionToggles(state), true)
  assert.equal(typeof state.readSessionState, 'function')
  assert.equal(typeof state.setSessionDisabled, 'function')
  assert.equal(state.readSessionState('s1').payload.disabled, false)
  assert.equal(state.readSessionState('s1').payload.blank, true)

  const changed = await state.setSessionDisabled('s1', true)
  assert.equal(changed.status, 200)
  assert.equal(changed.payload.disabled, true)
  assert.deepEqual(agent.restricted, [{ deny: ['mcp__matlab__a'] }])
  assert.equal(agent.providers.length, 1)
  assert.deepEqual(agent.sections.map(section => section.name).sort(),
    ['mcp:matlab', 'mcp:matlab:tools', DISABLED_PROMPT_SECTION].sort())

  // A newly created Agent also picks the durable decision up through its event.
  listeners['agent/created']({ agent })
  assert.equal(store.isDisabled('s1'), true)
  await state.setSessionDisabled('s1', false)
  assert.deepEqual(agent.restricted, [])

  for (const dispose of disposers) dispose()
  assert.equal(state.sessionManager, undefined)
  assert.equal(state.readSessionState, undefined)
})

test('the MCP resource prompt filters only the disabled server and disappears when none remain', () => {
  const views = [
    { name: 'matlab', status: { state: 'connected' } },
    { name: 'zotero', status: { state: 'reconnecting', attempt: 1 } },
    { name: 'off', status: { state: 'disabled' } },
    { name: 'matlab', status: { state: 'disabled' } },
  ]
  assert.equal(
    mcpResourceServersPrompt({ list: () => views }, 'matlab'),
    '## MCP resource servers\n\n'
      + 'Use list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names '
      + 'as the server argument: ["zotero"].',
  )
  assert.equal(mcpResourceServersPrompt({ list: () => [{ name: 'matlab', status: { state: 'connected' } }] }, 'matlab'), '')
  assert.equal(mcpResourceServersPrompt(undefined, 'matlab'), '', 'privacy wins when no public manager is available')
  assert.equal(mcpResourceServersPrompt({ list: () => { throw new Error('not ready') } }, 'matlab'), '')
})
