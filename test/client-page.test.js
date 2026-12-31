/**
 * Render the Settings page without a browser.
 *
 * The page is the one part of this plugin that a unit test cannot reach through
 * its Host seam: `client/client.js` is a plain script that asks the Web shell
 * for React and registers three slots. This test supplies the smallest React
 * that can run it — `createElement`, six hooks, and a synchronous re-render
 * loop — plus a `fetch` that answers from the real {@link stateView}, so the
 * component sees exactly the JSON the Host serves.
 *
 * What it can prove is the page's own logic: which sections and switches it
 * draws for the payload it is given, and what it writes when a switch is
 * toggled. What it cannot prove is anything visual — layout, CSS, or focus.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { stateView } from '../lib/api.js'
import { resolveOptions } from '../lib/options.js'

const CLIENT_SOURCE = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'client', 'client.js'), 'utf8')

test('the bundle detail hides its duplicate single-component row list', () => {
  // DSH 0.4 has no manifest or slot API to hide a bundle's "Included
  // components" rows. The detail page of this one-row bundle therefore scopes a
  // presentation rule to its own data-plugin-detail attribute, leaving the
  // bundle-level switch as the only control shown for enabling the plugin.
  assert.match(CLIENT_SOURCE, /\[data-plugin-detail='dsh-matlab'\] \[data-plugin-rows\]\{display:none\}/u)
})

/**
 * The Web shell's module loader, captured once: the script registers a factory,
 * and every page under test calls that factory for its own module instance.
 */
let factory
globalThis.window = { __ModuleLoader__: { load: options => { factory = options.factory } } }
globalThis.document = { baseURI: 'http://127.0.0.1/' }
globalThis.window.innerWidth = 1024
globalThis.window.innerHeight = 768
globalThis.window.addEventListener = () => {}
globalThis.window.removeEventListener = () => {}
globalThis.document.addEventListener = () => {}
globalThis.document.removeEventListener = () => {}
vm.runInThisContext(CLIENT_SOURCE, { filename: 'client.js' })

const Fragment = Symbol('Fragment')

function sameDeps(left, right) {
  return left === undefined || (left.length === right.length && left.every((value, index) => Object.is(value, right[index])))
}

/**
 * One page's React runtime.
 *
 * Component identity is its position in the tree (`parent|Name#n`), which is
 * stable for this page because its sections are fixed. A state setter only
 * marks the render dirty; {@link settle} re-renders until nothing is pending,
 * which lets an async `load()` finish between passes.
 */
function createRuntime() {
  const instances = new Map()
  const effects = []
  let hookStack = []
  let dirty = false
  let counts = new Map()

  const current = () => hookStack[hookStack.length - 1]

  const React = {
    createElement(type, props, ...children) {
      const raw = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
      return { type, props: { ...(props ?? {}), children: raw }, key: props?.key }
    },
    Fragment,
    useState(initial) {
      const instance = current()
      const index = instance.cursor++
      if (instance.slots[index] === undefined) {
        instance.slots[index] = { value: typeof initial === 'function' ? initial() : initial }
      }
      const slot = instance.slots[index]
      return [slot.value, value => {
        slot.value = typeof value === 'function' ? value(slot.value) : value
        dirty = true
      }]
    },
    useRef(initial) {
      const instance = current()
      const index = instance.cursor++
      if (instance.slots[index] === undefined) instance.slots[index] = { value: { current: initial } }
      return instance.slots[index].value
    },
    useCallback(fn, deps) {
      const instance = current()
      const index = instance.cursor++
      const slot = instance.slots[index]
      if (slot === undefined) {
        instance.slots[index] = { deps, value: fn }
      } else if (!sameDeps(slot.deps, deps)) {
        slot.deps = deps
        slot.value = fn
      }
      return instance.slots[index].value
    },
    useMemo(fn, deps) {
      const instance = current()
      const index = instance.cursor++
      let slot = instance.slots[index]
      if (slot === undefined || !sameDeps(slot.deps, deps)) {
        slot = instance.slots[index] = { deps, value: fn() }
      }
      return slot.value
    },
    useEffect(fn, deps) {
      const instance = current()
      const index = instance.cursor++
      let slot = instance.slots[index]
      if (slot === undefined) {
        slot = instance.slots[index] = { deps: undefined, run: true, cleanup: undefined }
      } else if (!sameDeps(slot.deps, deps)) {
        slot.run = true
      }
      slot.deps = deps
      effects.push({ slot, fn })
    },
  }

  function path(parent, type) {
    const key = `${parent}|${type.name || 'anonymous'}`
    const count = counts.get(key) ?? 0
    counts.set(key, count + 1)
    return `${key}#${count}`
  }

  function evaluate(value, parent) {
    if (value === null || value === undefined || typeof value === 'boolean') return []
    if (typeof value === 'string' || typeof value === 'number') return [String(value)]
    if (Array.isArray(value)) return value.flatMap(item => evaluate(item, parent))
    if (typeof value !== 'object' || !('type' in value)) return []

    const { type, props } = value
    if (type === Fragment) return evaluate(props.children, parent)
    if (typeof type === 'function') {
      const key = path(parent, type)
      let instance = instances.get(key)
      if (instance === undefined) {
        instance = { slots: [], cursor: 0 }
        instances.set(key, instance)
      }
      instance.cursor = 0
      hookStack.push(instance)
      let output
      try {
        output = type(props)
      } finally {
        hookStack.pop()
      }
      return [{ kind: 'component', props, children: evaluate(output, key) }]
    }
    return [{ kind: 'element', tag: type, props, children: evaluate(props.children, `${parent}>${type}`) }]
  }

  /** Render from scratch, then run the effects the render registered. */
  function render(element) {
    dirty = false
    counts = new Map()
    hookStack = []
    const nodes = evaluate(element, 'root')
    const pending = effects.splice(0)
    for (const { slot, fn } of pending) {
      if (slot.run !== true) continue
      slot.run = false
      if (typeof slot.cleanup === 'function') slot.cleanup()
      slot.cleanup = fn()
    }
    return nodes
  }

  /** Re-render until a state setter has been quiet for a few turns. */
  async function settle(element) {
    let nodes = null
    let stable = 0
    for (let step = 0; step < 80; step += 1) {
      if (dirty || nodes === null) {
        nodes = render(element)
        stable = 0
      }
      await new Promise(resolve => setTimeout(resolve, 5))
      if (!dirty) {
        stable += 1
        if (stable >= 3) return nodes
      }
    }
    throw new Error('the page never settled')
  }

  /** Run every effect disposer so timers created by overlays do not outlive a test. */
  function cleanup() {
    for (const instance of instances.values()) {
      for (const slot of instance.slots) {
        if (typeof slot?.cleanup === 'function') {
          try {
            slot.cleanup()
          } catch {
            // A cleanup is best effort in this minimal runtime.
          }
          slot.cleanup = undefined
        }
      }
    }
  }

  return { React, render, settle, cleanup }
}

/** Text content of one rendered node, joining the leaves with a space. */
function textOf(node) {
  if (typeof node === 'string') return node
  return node.children.map(textOf).join(' ')
}

function walk(nodes, visit) {
  for (const node of nodes) {
    if (typeof node === 'string') continue
    visit(node)
    walk(node.children, visit)
  }
}

function elements(nodes, tag) {
  const found = []
  walk(nodes, node => {
    if (node.kind === 'element' && node.tag === tag) found.push(node)
  })
  return found
}

function buttons(nodes) {
  return elements(nodes, 'button').map(node => ({ node, text: textOf(node).replace(/\s+/gu, ' ').trim() }))
}

/** The payload the page reads, built by the Host's own projection. */
function pagePayload({ legacy = false, previousRelease = false, platform = 'win32', unresolved = false, progress } = {}) {
  const group = (kind, index, required = false) => ({
    id: `${kind}:group-${index}`,
    name: `group-${index}`,
    kind,
    displayName: `${kind} group ${index}`,
    description: '',
    required,
    skills: 4,
    toolkit: kind === 'matlab' ? 'MATLAB Agentic Toolkit' : 'Simulink Agentic Toolkit',
    selected: true,
  })
  const groups = [
    ...Array.from({ length: 24 }, (_, index) => group('matlab', index)),
    ...Array.from({ length: 15 }, (_, index) => group('simulink', index, index === 0)),
  ]
  const status = {
    plugin: 'dsh-matlab',
    version: '1.3.0',
    phase: 'ready',
    matlab: { root: 'C:\\MATLAB\\R2025b', source: 'config', exists: true },
    server: { path: 'C:\\matlab-mcp-server.exe', source: 'download', version: 'v0.16.0', downloaded: true },
    toolkit: [
      { root: 'C:\\matlab', displayName: 'MATLAB Agentic Toolkit', kind: 'matlab', groups: [], extensionFiles: [] },
      { root: 'C:\\simulink', displayName: 'Simulink Agentic Toolkit', kind: 'simulink', groups: [], extensionFiles: [] },
    ],
    toolkitReleases: [
      { kind: 'matlab', displayName: 'MATLAB Agentic Toolkit', root: 'C:\\matlab', tag: 'MATK-2026.11.a', managed: true },
      { kind: 'simulink', displayName: 'Simulink Agentic Toolkit', root: 'C:\\simulink', tag: 'SATK-2026.12.b', managed: true },
    ],
    github: { mode: 'direct', routes: ['direct'], trafficProxy: null },
    progress: progress ?? { active: false, stage: 'idle' },
    skills: [],
    probe: { ok: true, tools: [], resources: [] },
    warnings: [],
    error: undefined,
    diagnostics: 'done',
  }
  status.platform = platform
  if (unresolved) {
    // No discovered MATLAB root or server path, so the page falls back to its
    // platform examples instead of showing a resolved path.
    status.matlab = undefined
    delete status.server
  }
  const state = {
    ctx: { get: name => name === 'settings' ? { describe: () => [{ ns: 'matlab-agentic', revision: 1 }] } : undefined },
    ns: 'matlab-agentic',
    status,
    progress: status.progress,
    groups,
    matlab: status.matlab,
    options: resolveOptions({
      serverName: 'matlab', toolCallTimeoutMs: 600_000, failOnStartupError: false, matlabRoot: '',
      displayMode: 'desktop', sessionMode: 'auto', initialWorkingFolder: '', useWorkspaceFolder: false,
      initializeMatlabOnStartup: false, disableTelemetry: true, mcpServerPath: '', toolLoading: 'eager',
      startupTimeoutMs: 0, autoProvision: true, githubProxy: '', downloadMode: 'direct',
      provisionTimeoutMs: 300_000, provisionWaitMs: 0, toolkitRoots: [], skillGroups: [],
      extensionFiles: [], watchSkills: true, probe: true, probeTimeoutMs: 20_000, statusRoute: true,
    }),
    log: () => {},
    updates: null,
  }
  const payload = stateView(state)
  if (previousRelease) {
    // The release that introduced the Simulink module, before the catalog
    // master switches existed: everything else is current.
    const config = { ...payload.config }
    delete config.disableMatlabSkills
    delete config.disableSimulinkSkills
    return { payload: { ...payload, config }, groups }
  }
  if (!legacy) return { payload, groups }

  // What the release before the Simulink support answered: no resolved
  // selection, no per-toolkit releases, no group kind and no group id.
  const config = { ...payload.config }
  delete config.disableMatlabSkills
  delete config.disableSimulinkSkills
  return {
    payload: {
      ...payload,
      config,
      selectedGroups: undefined,
      toolkitReleases: undefined,
      groups: groups.map(entry => ({
        name: `${entry.kind}-${entry.name}`,
        displayName: entry.displayName,
        description: '',
        required: entry.required,
        skills: entry.skills,
        toolkit: entry.toolkit,
        selected: true,
      })),
    },
    groups,
  }
}

/**
 * Load the page module once per test and render its Settings section.
 * @param options - `legacy` builds the older Host's payload.
 * @returns the rendered tree, the posted mutations, and the helpers to drive it.
 */
async function openPage(options = {}) {
  const { payload } = pagePayload(options)
  if (options.statePatch !== undefined) Object.assign(payload, options.statePatch)
  if (options.configPatch !== undefined) Object.assign(payload.config, options.configPatch)
  const { React, render, settle, cleanup } = createRuntime()
  const posts = []
  let pagePayloadCurrent = payload
  let pendingAutoUpdate = options.autoUpdate ?? null
  globalThis.fetch = async (url, init = {}) => {
    const address = String(url)
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    if (method === 'POST') posts.push({ url: address, body })
    let answer = { ok: true }
    if (address.endsWith('/state')) {
      answer = pagePayloadCurrent
    } else if (address.endsWith('/progress')) {
      answer = {
        active: false,
        stage: 'idle',
        ...(options.progressPayload ?? {}),
        autoUpdate: pendingAutoUpdate,
      }
    } else if (method === 'POST' && address.endsWith('/update-notice')) {
      const acknowledged = pendingAutoUpdate !== null && pendingAutoUpdate.id === body?.id
      if (acknowledged) pendingAutoUpdate = null
      answer = { ok: true, acknowledged }
    }
    return { ok: true, status: 200, json: async () => answer }
  }

  const module = factory(name => {
    if (name === 'react') return React
    throw new Error(`the page asked for an unexpected module: ${name}`)
  })
  const registered = []
  let copy
  module.apply({
    effect: run => { run(); return () => {} },
    locale: {
      register: (namespace, dictionary) => { copy = dictionary },
      bind: () => key => copy?.zh?.[key] ?? key,
    },
    slots: {
      inject: (name, register) => { register() },
      register: (spec, component) => {
        registered.push({ spec, component })
        return () => {}
      },
    },
  })
  const section = registered.find(entry => entry.spec.name === 'settings.section')
  assert.ok(section, 'the Settings section must be registered')
  const element = React.createElement(section.component, {})
  let rendered = await settle(element)
  pagePayloadCurrent = payload

  return {
    get rendered() { return rendered },
    posts,
    settle: async () => { rendered = await settle(element) },
    cleanup,
    registered,
    renderSlot: name => {
      const entry = registered.find(item => item.spec.name === name)
      assert.ok(entry, `${name} must be registered`)
      const injected = typeof entry.spec.inject === 'function' ? entry.spec.inject() : {}
      return render(React.createElement(entry.component, injected))
    },
    mountEntry: async (name, extraProps = {}) => {
      const entry = registered.find(item => item.spec.name === name)
      assert.ok(entry, `${name} must be registered`)
      const injected = typeof entry.spec.inject === 'function' ? entry.spec.inject() : {}
      const element = React.createElement(entry.component, { ...injected, ...extraProps })
      let nodes = await settle(element)
      return {
        get nodes() { return nodes },
        refresh: async () => {
          nodes = await settle(element)
          return nodes
        },
      }
    },
  }
}

test('the composer menu offers a connection reset and the plugin page', async () => {
  const page = await openPage()
  const nodes = page.renderSlot('conversation.input.left')
  const trigger = elements(nodes, 'button').find(node => node.props['aria-haspopup'] === 'menu')
  assert.ok(trigger, 'the composer entry must render a menu button')
  assert.equal(trigger.props['aria-label'], 'MATLAB 连接菜单')
  assert.equal(trigger.props['aria-expanded'], false)
  assert.match(textOf(trigger), /MATLAB/u)

  // The rows are drawn only while the menu is open, but the registration must
  // still inject the navigation the "plugin details" row calls.
  const entry = page.registered.find(item => item.spec.name === 'conversation.input.left')
  const injected = entry.spec.inject()
  assert.equal(typeof injected.openPlugin, 'function')
  assert.equal(typeof injected.t, 'function')
})

/** Fetch fake for the composer's two per-session routes, recording every call. */
function armSessionFetch(initial) {
  let current = { ok: true, sessionId: 's1', blank: true, available: true, locked: false, ...initial }
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url)
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ url: target, method, body })
    if (target.includes('/plugin/matlab/session?')) {
      return { ok: true, status: 200, json: async () => current }
    }
    if (target.endsWith('/plugin/matlab/session-toggle')) {
      current = { ...current, disabled: body.disabled === true, locked: false }
      return { ok: true, status: 200, json: async () => ({ ok: true, ...current }) }
    }
    if (target.endsWith('/plugin/matlab/reset')) {
      return { ok: true, status: 200, json: async () => ({ reset: true }) }
    }
    return { ok: true, status: 200, json: async () => ({}) }
  }
  return { calls, current: () => current }
}

/** Mount the composer entry with a session snapshot the test can change. */
async function mountComposer({ session, snapshot }) {
  const page = await openPage()
  const fetch = armSessionFetch(session)
  const composer = await page.mountEntry('conversation.input.left', {
    sessionId: 's1',
    useSession: selector => selector(snapshot),
  })
  return { page, composer, fetch }
}

function triggerButton(nodes) {
  return elements(nodes, 'button').find(node => node.props['aria-haspopup'] === 'menu')
}

function menuItems(nodes) {
  return buttons(nodes).filter(entry => entry.node.props.role === 'menuitem')
}

test('a new conversation can temporarily disable and re-enable MATLAB from the menu', async () => {
  const snapshot = { blank: true, promptAttempted: false, running: false }
  const { composer, fetch } = await mountComposer({
    session: { disabled: false, blank: true },
    snapshot,
  })

  let trigger = triggerButton(composer.nodes)
  assert.ok(trigger)
  assert.equal(trigger.props['data-disabled'], 'false')
  assert.equal(trigger.props.disabled, false)

  trigger.props.onClick()
  await composer.refresh()
  let toggle = menuItems(composer.nodes).find(entry => entry.node.props['data-action'] === 'toggle-session')
  assert.ok(toggle, 'the menu must offer the per-conversation toggle')
  assert.equal(toggle.text, '临时禁用')
  assert.equal(toggle.node.props.disabled, false)
  assert.match(toggle.node.props.title, /尚未发送第一条消息/u)

  toggle.node.props.onClick()
  await composer.refresh()
  trigger = triggerButton(composer.nodes)
  assert.equal(trigger.props['data-disabled'], 'true', 'the MATLAB icon turns grey while disabled')
  assert.equal(trigger.props.disabled, false, 'an unstarted conversation can still re-enable it')
  assert.ok(elements(composer.nodes, 'div').some(node =>
    String(node.props.className).includes('mp-matlab-notice')
    && textOf(node).includes('已临时禁用此对话的 MATLAB 能力')))

  trigger.props.onClick()
  await composer.refresh()
  toggle = menuItems(composer.nodes).find(entry => entry.node.props['data-action'] === 'toggle-session')
  assert.equal(toggle.text, '启用')
  toggle.node.props.onClick()
  await composer.refresh()
  assert.equal(triggerButton(composer.nodes).props['data-disabled'], 'false')

  assert.deepEqual(fetch.calls.filter(call => call.method === 'POST').map(call => [call.url, call.body]), [
    ['/plugin/matlab/session-toggle', { sessionId: 's1', disabled: true }],
    ['/plugin/matlab/session-toggle', { sessionId: 's1', disabled: false }],
  ])
})

test('a conversation loaded with MATLAB disabled shows grey and can re-enable before it starts', async () => {
  const { composer } = await mountComposer({
    session: { disabled: true, blank: true },
    snapshot: { blank: true, promptAttempted: false, running: false },
  })
  const trigger = triggerButton(composer.nodes)
  assert.equal(trigger.props['data-disabled'], 'true')
  assert.equal(trigger.props.disabled, false)
  trigger.props.onClick()
  await composer.refresh()
  const toggle = menuItems(composer.nodes).find(entry => entry.node.props['data-action'] === 'toggle-session')
  assert.equal(toggle.text, '启用')
})

test('once a disabled conversation starts, its MATLAB menu is locked and grey', async () => {
  const { composer } = await mountComposer({
    session: { disabled: true, blank: false, locked: true },
    snapshot: { blank: false, promptAttempted: true, running: false },
  })
  const trigger = triggerButton(composer.nodes)
  assert.equal(trigger.props['data-disabled'], 'true')
  assert.equal(trigger.props.disabled, true, 'a started disabled conversation cannot open the menu')
  assert.equal(menuItems(composer.nodes).length, 0)
})

test('once a conversation starts, the menu stays available but the toggle is locked', async () => {
  const { composer } = await mountComposer({
    session: { disabled: false, blank: false },
    snapshot: { blank: false, promptAttempted: true, running: true },
  })
  const trigger = triggerButton(composer.nodes)
  assert.equal(trigger.props.disabled, false)
  trigger.props.onClick()
  await composer.refresh()
  const items = menuItems(composer.nodes)
  const toggle = items.find(entry => entry.node.props['data-action'] === 'toggle-session')
  assert.equal(toggle.node.props.disabled, true)
  assert.match(toggle.node.props.title, /对话已开始/u)
  assert.ok(items.some(entry => entry.text === '重置 MCP 连接'))
  assert.ok(items.some(entry => entry.text === '插件详情'))
})

test('an open menu closes when the first prompt locks a disabled conversation', async () => {
  const snapshot = { blank: true, promptAttempted: false, running: false }
  const { composer } = await mountComposer({
    session: { disabled: true, blank: true },
    snapshot,
  })
  triggerButton(composer.nodes).props.onClick()
  await composer.refresh()
  assert.equal(menuItems(composer.nodes).length, 3)
  snapshot.blank = false
  snapshot.promptAttempted = true
  await composer.refresh()
  assert.equal(triggerButton(composer.nodes).props.disabled, true)
  assert.equal(menuItems(composer.nodes).length, 0)
})

test('the path examples follow the Host platform, not the browser', async () => {
  const cases = [
    {
      platform: 'linux',
      root: '/usr/local/MATLAB/R2025b',
      folder: '/home/you/MATLAB',
      server: '/home/you/.dsh/matlab/bin/matlab-mcp-server',
    },
    {
      platform: 'darwin',
      root: '/Applications/MATLAB_R2025b.app',
      folder: '/Users/you/Documents/MATLAB',
      server: '/Users/you/.dsh/matlab/bin/matlab-mcp-server',
    },
    {
      platform: 'win32',
      root: 'C:\\Program Files\\MATLAB\\R2025b',
      folder: 'C:\\Users\\you\\Documents\\MATLAB',
      server: 'C:\\Users\\you\\.dsh\\matlab\\bin\\matlab-mcp-server.exe',
    },
  ]
  for (const entry of cases) {
    const page = await openPage({ platform: entry.platform, unresolved: true })
    const byId = id => elements(page.rendered, 'input').find(node => node.props.id === id)
    assert.equal(byId('mp-section-matlab-root').props.placeholder, entry.root)
    assert.equal(byId('mp-section-working-folder').props.placeholder, entry.folder)
    assert.equal(byId('mp-section-server-path').props.placeholder, entry.server)
  }
})

test('the page draws both toolkits and one dependency row for each', async () => {
  const page = await openPage()
  const text = textOf(page.rendered[0]).replace(/\s+/gu, ' ')

  // The dependency table names the server and both catalogs, with the tag each
  // install recorded.
  for (const expected of ['MCP Server', 'MATLAB Agentic Toolkit', 'Simulink Agentic Toolkit', 'MATK-2026.11.a', 'SATK-2026.12.b']) {
    assert.ok(text.includes(expected), `the page must show ${expected}`)
  }
  assert.deepEqual(
    elements(page.rendered, 'h2').map(node => textOf(node).trim()),
    ['依赖', '技能目录', 'MATLAB 技能组', 'Simulink 技能组', 'MATLAB', 'MCP Server', '下载'],
  )
  // The watcher belongs to the one skill provider, so the page shows it once,
  // above both modules, followed by each module's own master switch.
  const switchLabels = elements(page.rendered, 'button')
    .filter(node => node.props.role === 'switch')
    .map(node => node.props['aria-label'])
  assert.deepEqual(switchLabels.slice(0, 3), ['监视工具包变化', '启用 MATLAB 技能与工具', '启用 Simulink 技能与工具'])
  assert.equal(switchLabels.filter(label => label === '监视工具包变化').length, 1)
  // Every group of both catalogs has a switch, and all of them start on.
  const switches = elements(page.rendered, 'input').filter(node => node.props.type === 'checkbox')
  assert.equal(switches.length, 39)
  assert.ok(switches.every(node => node.props.checked === true))
})

test('a Simulink switch is saved by its qualified id and leaves MATLAB alone', async () => {
  const page = await openPage()
  let switches = elements(page.rendered, 'input').filter(node => node.props.type === 'checkbox')
  switches.at(-1).props.onChange({ target: { checked: false } })
  await page.settle()

  const save = buttons(page.rendered).find(entry => entry.text === '保存')
  assert.equal(save.node.props.disabled, false, 'an edit must enable the save row')
  save.node.props.onClick()
  await page.settle()

  const posted = page.posts.filter(post => post.url.endsWith('/config')).at(-1)
  const chosen = posted.body.patch.skillGroups
  assert.equal(chosen.length, 38)
  assert.ok(chosen.every(name => /^(matlab|simulink):/u.test(name)), 'every saved name names its toolkit')
  assert.ok(!chosen.includes('simulink:group-14'), 'the switched-off group must not be saved')
  assert.ok(chosen.includes('matlab:group-0'), 'the other toolkit is untouched')
})

test('a Host from before the Simulink support gets one module and bare group names', async () => {
  const page = await openPage({ legacy: true })
  const text = textOf(page.rendered[0]).replace(/\s+/gu, ' ')

  // The Host code is only replaced by a restart; a page refreshed between the
  // two says so rather than showing empty Simulink sections.
  assert.ok(text.includes('宿主仍在运行旧版插件'))
  assert.deepEqual(
    elements(page.rendered, 'h2').map(node => textOf(node).trim()),
    ['依赖', '技能目录', 'MATLAB 技能组', 'MATLAB', 'MCP Server', '下载'],
  )
  const switches = elements(page.rendered, 'input').filter(node => node.props.type === 'checkbox')
  assert.equal(switches.length, 39, 'the old Host reports its whole catalog as MATLAB groups')
  // Its settings service would refuse the new master-switch field, so the page
  // shows the switch locked instead of letting the save fail.
  const master = elements(page.rendered, 'button')
    .filter(node => node.props.role === 'switch')
    .find(node => node.props['aria-label'] === '启用 MATLAB 技能与工具')
  assert.equal(master.props.disabled, true)

  switches.at(-1).props.onChange({ target: { checked: false } })
  await page.settle()
  buttons(page.rendered).find(entry => entry.text === '保存').node.props.onClick()
  await page.settle()

  const posted = page.posts.filter(post => post.url.endsWith('/config')).at(-1)
  const chosen = posted.body.patch.skillGroups
  assert.equal(chosen.length, 38)
  // That Host matches skill groups by bare name, so a qualified name would be an
  // unknown group and fail its remount.
  assert.ok(chosen.every(name => !name.includes(':')), 'the old Host only understands bare names')
})

test('a catalog switched off mounts no switch and keeps the saved selection', async () => {
  const page = await openPage()
  const master = elements(page.rendered, 'button')
    .filter(node => node.props.role === 'switch')
    .find(node => node.props['aria-label'] === '启用 Simulink 技能与工具')
  assert.ok(master, 'the Simulink module must have its own master switch')
  master.props.onClick()
  await page.settle()

  const text = textOf(page.rendered[0]).replace(/\s+/gu, ' ')
  assert.ok(text.includes('已整体关闭'), 'the switched-off module must say so')
  const switches = elements(page.rendered, 'input').filter(node => node.props.type === 'checkbox')
  assert.equal(switches.length, 39)
  // The first 24 stay interactive; the Simulink ones keep the selection the Host
  // resolved and are only disabled, so the page still shows what turning the
  // module back on would mount.
  assert.ok(switches.slice(0, 24).every(node => node.props.checked === true && node.props.disabled === false))
  assert.ok(switches.slice(24).every(node => node.props.checked === true && node.props.disabled === true))

  buttons(page.rendered).find(entry => entry.text === '保存').node.props.onClick()
  await page.settle()
  const posted = page.posts.filter(post => post.url.endsWith('/config')).at(-1)
  assert.equal(posted.body.patch.disableSimulinkSkills, true)
  // Switching the catalog off is not a group edit: the per-group list stays as
  // it was, so switching it back on restores the same switches.
  assert.ok(!('skillGroups' in posted.body.patch))
})

test('a Host without the master-switch fields locks them and says why', async () => {
  // The release that added the Simulink module: both catalogs and the qualified
  // group names are there, but `disableMatlabSkills` is not a field it can save.
  const page = await openPage({ previousRelease: true })
  const text = textOf(page.rendered[0]).replace(/\s+/gu, ' ')
  assert.ok(text.includes('宿主仍是上一版插件'))
  assert.deepEqual(
    elements(page.rendered, 'h2').map(node => textOf(node).trim()),
    ['依赖', '技能目录', 'MATLAB 技能组', 'Simulink 技能组', 'MATLAB', 'MCP Server', '下载'],
  )
  const masters = elements(page.rendered, 'button')
    .filter(node => node.props.role === 'switch')
    .filter(node => String(node.props['aria-label'] ?? '').startsWith('启用 '))
  assert.deepEqual(masters.map(node => node.props['aria-label']), ['启用 MATLAB 技能与工具', '启用 Simulink 技能与工具'])
  assert.ok(masters.every(node => node.props.disabled === true))
})

test('the download-mode choice shows only its own settings and demands its value', async () => {
  const page = await openPage()
  const radio = label => buttons(page.rendered)
    .find(entry => entry.node.props.role === 'radio' && entry.text === label)
  const inputById = id => elements(page.rendered, 'input').find(node => node.props.id === id)
  const save = () => buttons(page.rendered).find(entry => entry.text === '保存').node.props.onClick()

  // Direct is the default: neither a prefix nor a proxy field is offered.
  assert.ok(radio('直连'), 'the three-way choice belongs to the download section')
  assert.ok(radio('前缀加速'))
  assert.ok(radio('使用代理'))
  assert.equal(inputById('mp-section-github-proxy'), undefined)
  assert.equal(inputById('mp-section-proxy-url'), undefined)
  assert.ok(textOf(page.rendered[0]).includes('直接连接 github.com'))

  radio('前缀加速').node.props.onClick()
  await page.settle()
  assert.ok(inputById('mp-section-github-proxy'), 'prefix mode shows its prefix field')
  assert.equal(inputById('mp-section-proxy-url'), undefined)
  save()
  await page.settle()
  assert.equal(page.posts.filter(post => post.url.endsWith('/config')).length, 0)
  assert.ok(textOf(page.rendered[0]).includes('选择“前缀加速”后必须填写一个 HTTPS 前缀'))

  inputById('mp-section-github-proxy').props.onChange({ target: { value: 'https://gh-proxy.com' } })
  await page.settle()
  save()
  await page.settle()
  const prefixPost = page.posts.filter(post => post.url.endsWith('/config')).at(-1)
  assert.equal(prefixPost.body.patch.downloadMode, 'prefix')
  assert.equal(prefixPost.body.patch.githubProxy, 'https://gh-proxy.com')
  assert.ok(!('proxyUrl' in prefixPost.body.patch), 'a hidden field must not travel as an edit')

  // This test's fetch stub keeps the original payload, so the page returns to
  // the default direct rendering after the save; choose proxy from there.
  radio('使用代理').node.props.onClick()
  await page.settle()
  assert.equal(inputById('mp-section-github-proxy'), undefined, 'the prefix field must be hidden')
  const address = inputById('mp-section-proxy-url')
  assert.ok(address, 'the proxy address field must appear')
  assert.equal(address.props.placeholder, 'http://127.0.0.1:8080')
  save()
  await page.settle()
  assert.ok(textOf(page.rendered[0]).includes('选择“使用代理”后必须填写代理地址'))

  inputById('mp-section-proxy-url').props.onChange({ target: { value: 'socks5://127.0.0.1:1080' } })
  await page.settle()
  save()
  await page.settle()
  const posted = page.posts.filter(post => post.url.endsWith('/config')).at(-1)
  assert.equal(posted.body.patch.downloadMode, 'proxy')
  assert.equal(posted.body.patch.proxyUrl, 'socks5://127.0.0.1:1080')
  assert.ok(!('githubProxy' in posted.body.patch), 'a hidden field must not travel as an edit')
})

test('a download error shows the raw cause above a Chinese suggestion', async () => {
  const raw = 'could not download: timed out after 30 s'
  const hint = '建议：当前使用前缀加速，请检查前缀；可以在“下载”里适当调大“准备预算（ms）”后重试。'
  const page = await openPage({ statePatch: { error: raw, errorHint: hint } })
  const nodes = page.rendered[0]
  const text = textOf(nodes)
  assert.ok(text.indexOf(raw) >= 0, 'the raw error must stay visible')
  assert.ok(text.indexOf(hint) > text.indexOf(raw), 'the remedy must come below the raw error')
  assert.ok(elements(page.rendered, 'p').some(node => node.props.className === 'mp-error' && textOf(node).includes(raw)))
  assert.ok(elements(page.rendered, 'p').some(node => node.props.className === 'mp-hint' && textOf(node).includes(hint)))

  // A Host from before the hint field still gets a client-side remedy rather
  // than a bare error: the page can derive the selected mode from state.config.
  const fallback = await openPage({
    statePatch: { error: 'checksum mismatch in the downloaded archive' },
    configPatch: { downloadMode: 'prefix', githubProxy: 'https://gh-proxy.com' },
  })
  const fallbackText = textOf(fallback.rendered[0])
  assert.ok(fallbackText.includes('checksum mismatch'))
  assert.ok(fallbackText.includes('建议：'))
  assert.ok(fallbackText.includes('校验失败'))
  assert.ok(fallbackText.includes('前缀加速'))
})

test('the running download offers a cancel in the dependency section', async () => {
  const page = await openPage({
    progress: {
      kind: 'install',
      active: true,
      stage: 'toolkit',
      toolkit: 'matlab',
      bytes: 1_048_576,
      totalBytes: 3_359_163,
      route: 'gh-proxy.com',
      startedAt: Date.now() - 5_000,
    },
  })
  const text = textOf(page.rendered[0]).replace(/\s+/gu, ' ')
  assert.ok(text.includes('已下载'), 'the section must report the transfer it can cancel')
  const cancel = buttons(page.rendered).find(entry => entry.text === '取消下载')
  assert.ok(cancel, 'a running download must offer a cancel')

  cancel.node.props.onClick()
  await page.settle()
  const posted = page.posts.filter(post => post.url.endsWith('/cancel'))
  assert.equal(posted.length, 1, 'the cancel must reach the Host, not only the page')
  assert.ok(textOf(page.rendered[0]).includes('下载已取消'), 'the page must confirm the request')
})

test('an automatic startup dependency update appears in the shell overlay until dismissed and is then acknowledged', async t => {
  const page = await openPage({
    autoUpdate: {
      id: 'auto-update-1',
      updatedAt: '2026-12-30T10:00:00.000Z',
      items: [
        { artifact: 'server', from: 'v0.17.0', to: 'v0.18.0' },
        { artifact: 'matlab-toolkit', from: null, to: 'MATK-2026.12.b' },
      ],
    },
  })
  t.after(() => page.cleanup())
  const registration = page.registered.find(entry => entry.spec.name === 'shell.overlay')
  assert.equal(registration.spec.id, 'matlab-agentic.progress')

  const mounted = await page.mountEntry('shell.overlay')
  const toast = elements(mounted.nodes, 'div').find(node => node.props.className === 'mp-toast')
  assert.ok(toast, 'the update must be rendered as a frame-wide toast')
  assert.equal(toast.props['data-kind'], 'dependency-updated')
  const text = textOf(toast).replace(/\s+/gu, ' ')
  for (const expected of [
    '依赖已自动更新',
    '以下依赖已从插件内置版本自动更新',
    'MCP Server',
    'v0.17.0 → v0.18.0',
    'MATLAB Agentic Toolkit',
    '未知 → MATK-2026.12.b',
  ]) {
    assert.ok(text.includes(expected), `toast should include ${expected}`)
  }
  assert.equal(text.includes('Simulink Agentic Toolkit'), false, 'only dependencies that actually changed are listed')
  assert.equal(elements([toast], 'li').length, 2)
  assert.equal(page.posts.filter(post => post.url.endsWith('/update-notice')).length, 0, 'the notice stays until shown and dismissed')

  const close = buttons(mounted.nodes).find(entry => entry.node.props['aria-label'] === '关闭')
  assert.ok(close, 'the toast has its own close control')
  close.node.props.onClick()
  const after = await mounted.refresh()
  assert.equal(elements(after, 'div').some(node => node.props.className === 'mp-toast'), false)
  const acknowledgements = page.posts.filter(post => post.url.endsWith('/update-notice'))
  assert.equal(acknowledgements.length, 1)
  assert.deepEqual(acknowledgements[0].body, { id: 'auto-update-1' })
})
