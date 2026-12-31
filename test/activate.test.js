import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, stat, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { activate, configureSettingsPresentation, mountChildPlugin, STATUS_PATH } from '../lib/activate.js'
import { API_PATHS } from '../lib/api.js'
import { resolveOptions } from '../lib/options.js'
import { binaryFileName } from '../lib/release.js'
import { VERSION } from '../lib/version.js'

const MANIFEST = `display-name: "Example Agentic Toolkit"
skill-groups:
  - name: core
    display-name: "Core"
    path: skills-catalog/core
    required: true
  - name: extra
    display-name: "Extra"
    path: skills-catalog/extra
`

/** Every field the schema supplies, so the test only varies what it means to vary. */
function baseConfig(overrides = {}) {
  return {
    serverName: 'matlab',
    toolCallTimeoutMs: 600_000,
    failOnStartupError: false,
    matlabRoot: '',
    displayMode: 'desktop',
    sessionMode: 'auto',
    initialWorkingFolder: '',
    initializeMatlabOnStartup: false,
    disableTelemetry: false,
    mcpServerPath: '',
    toolLoading: 'eager',
    startupTimeoutMs: 0,
    autoProvision: false,
    githubProxy: '',
    downloadRegion: 'auto',
    provisionTimeoutMs: 300_000,
    provisionWaitMs: 0,
    toolkitRoots: [],
    skillGroups: [],
    extensionFiles: [],
    watchSkills: true,
    probe: true,
    probeTimeoutMs: 20_000,
    statusRoute: true,
    ...overrides,
  }
}

/** A context recording what the binding mounts, plus the services it asks for. */
function fakeContext(services = { skills: {}, webServer: { register: () => () => {} } }) {
  const mounts = []
  const routes = []
  const logs = []
  const disposers = []
  const listeners = []
  const disposed = []
  return {
    mounts,
    routes,
    logs,
    listeners,
    disposed,
    ctx: {
      logger: {
        info: message => logs.push(['info', message]),
        warn: message => logs.push(['warn', message]),
        error: message => logs.push(['error', message]),
        debug: () => {},
      },
      get: name => services[name],
      on: (name, callback) => {
        listeners.push({ name, callback })
        return () => {}
      },
      plugin: (module, config) => {
        mounts.push({ module, config })
        // The MCP client is the child a connection reset disposes; the skill
        // provider needs no teardown in these tests.
        return Promise.resolve(module?.name === 'fake-mcp-client'
          ? { dispose: async () => { disposed.push(module.name) } }
          : undefined)
      },
      effect: (factory, label) => {
        const dispose = factory()
        disposers.push({ dispose, label })
        const server = services.webServer
        if (server !== undefined && typeof server.register === 'function') {
          // The route factory already called register; capture the arguments it received.
          routes.push(...(server.registered ?? []))
        }
        return dispose
      },
    },
    disposers,
  }
}

/** A web server stub recording registered routes. */
function recordingWebServer() {
  const registered = []
  return {
    registered,
    register: route => {
      registered.push(route)
      return () => {}
    },
  }
}

/** Invoke a registered mutation the way the carrier's handler receives it. */
async function postJson(route, body) {
  const request = Readable.from([Buffer.from(JSON.stringify(body ?? {}))])
  request.method = 'POST'
  request.headers = { host: '127.0.0.1', 'content-type': 'application/json' }
  const record = {}
  const response = {
    writableEnded: false,
    writeHead(status, headers) {
      record.status = status
      record.headers = headers
    },
    end(text) {
      record.body = text
      this.writableEnded = true
    },
    destroy() {},
  }
  await route.handler(request, response)
  return { status: record.status, json: record.body === '' ? undefined : JSON.parse(record.body) }
}

/** Six-byte placeholder standing in for the downloaded server binary. */
async function makeBinary(directory) {
  const path = join(directory, process.platform === 'win32' ? 'matlab-mcp-server.exe' : 'matlab-mcp-server')
  await writeFile(path, 'stub')
  return path
}


async function makeToolkit(directory, groups = ['core', 'extra']) {
  const root = join(directory, 'matlab-agentic-toolkit')
  await mkdir(join(root, 'skills-catalog'), { recursive: true })
  for (const group of groups) {
    const skillDir = join(root, 'skills-catalog', group, `${group}-skill`)
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), `---\nname: ${group}-skill\ndescription: d\n---\n`)
  }
  await writeFile(join(root, 'manifest.yaml'), MANIFEST)
  return root
}

const SIMULINK_MANIFEST = `display-name: "Simulink Agentic Toolkit"
skill-groups:
  - name: sm-core
    display-name: "Model-Based Design Core"
    path: skills-catalog/sm-core
    required: true
  - name: simulink-modeling
    display-name: "Simulink Modeling"
    path: skills-catalog/simulink-modeling
mcp-server-extensions:
  - name: simulink-agentic-toolkit
    server: matlab
    path: tools/tools.json
`

/** The second MathWorks toolkit: same server, its own catalog and extension. */
async function makeSimulinkToolkit(directory, groups = ['sm-core', 'simulink-modeling']) {
  const root = join(directory, 'simulink-agentic-toolkit')
  await mkdir(join(root, 'skills-catalog'), { recursive: true })
  for (const group of groups) {
    const skillDir = join(root, 'skills-catalog', group, `${group}-skill`)
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), `---\nname: ${group}-skill\ndescription: d\n---\n`)
  }
  await mkdir(join(root, 'tools'), { recursive: true })
  await writeFile(join(root, 'tools', 'tools.json'), '{"tools":[]}\n')
  await writeFile(join(root, 'manifest.yaml'), SIMULINK_MANIFEST)
  return root
}

/** Resolve test seams that never touch MATLAB, the network, or the runtime packages. */
function seams(binary) {
  return {
    discoverMatlabRoot: async () => ({ root: '/fake/MATLAB/R2025b', source: 'config', exists: true }),
    ensureMcpServer: async () => ({ path: binary, source: 'config', downloaded: false }),
    serverVersion: async () => 'v9.9.9',
    probeMcpServer: async () => ({
      ok: true,
      protocolVersion: '2025-06-18',
      tools: [{ name: 'evaluate_matlab_code', description: '' }],
      resources: [{ uri: 'guidelines://coding', name: 'coding' }],
    }),
    installToolkit: async () => {
      throw new Error('installToolkit must not run when a toolkit exists')
    },
    syncBundledDependencies: async () => ({
      available: false,
      key: null,
      reason: 'no-bundle',
      installed: [],
      updated: [],
      skipped: [],
      failed: [],
    }),
    readToolkitRelease: async () => undefined,
    latestToolkitRelease: async () => {
      throw new Error('latestToolkitRelease must not run without an explicit check')
    },
    countSkills: async () => 1,
    loadSkillProvider: async () => ({ apply: () => {}, name: 'fake-skill-filesystem' }),
    loadMcpClient: async () => ({ apply: () => {}, name: 'fake-mcp-client' }),
  }
}

test('mounts the skill provider and the MCP bridge against MathWorks artifacts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx, mounts } = fakeContext()

  const status = await activate(ctx, baseConfig({ toolkitRoots: [toolkit],
    mcpServerPath: binary,
  }), seams(binary))

  assert.equal(status.phase, 'ready')
  assert.equal(status.plugin, 'dsh-matlab')
  assert.equal(status.version, VERSION)
  assert.equal(status.platform, process.platform)
  assert.equal(mounts.length, 2)

  const skills = mounts[0].config
  assert.equal(skills.providerName, 'matlab')
  assert.equal(skills.includeDefaultRoots, false)
  // The default selection is every group, so both fixture groups mount.
  assert.deepEqual(skills.customSkillDirs, [
    join(toolkit, 'skills-catalog', 'core'),
    join(toolkit, 'skills-catalog', 'extra'),
  ])
  assert.equal(status.skills.length, 2)
  assert.deepEqual(status.skills.map(group => group.name), ['core', 'extra'])

  const bridge = mounts[1].config
  assert.equal(bridge.transport, 'stdio')
  assert.equal(bridge.serverName, 'matlab')
  // The client runs the naming bridge, which in turn runs the server binary.
  assert.equal(bridge.command, process.execPath)
  assert.match(String(bridge.args[0]), /mcp-bridge\.js$/u)
  assert.equal(bridge.args[4], binary)
  assert.equal(bridge.toolCallTimeoutMs, 600_000)
  // The two connection-shape fields the plugin forwards: `eager` keeps the
  // default, and an unset startup budget is omitted instead of sent as an
  // invalid 0.
  assert.equal(bridge.toolLoading, 'eager')
  assert.equal('startupTimeoutMs' in bridge, false)
  assert.ok(bridge.args.includes('--matlab-session-mode=auto'))
  assert.ok(bridge.args.includes('--matlab-root=/fake/MATLAB/R2025b'))
  assert.ok(bridge.args.includes('--matlab-display-mode=desktop'))
  assert.ok(bridge.args.some(arg => arg.startsWith('--log-folder=')))
  assert.equal(status.probe.ok, true)
})

test('the reset route rebuilds only the MCP connection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const webServer = recordingWebServer()
  const { ctx, mounts, disposed } = fakeContext({ skills: {}, webServer })

  const status = await activate(ctx, baseConfig({ toolkitRoots: [toolkit], mcpServerPath: binary }), seams(binary))
  assert.equal(status.phase, 'ready')
  const mounted = mounts.length
  assert.deepEqual(disposed, [])

  const route = webServer.registered.find(entry => entry.path === API_PATHS.reset)
  assert.ok(route, 'the composer reset route must be registered')
  const response = await postJson(route, {})
  assert.equal(response.status, 200)
  assert.equal(response.json.reset, true)
  assert.equal(response.json.phase, 'ready')
  // The old child is disposed and exactly one new MCP client is mounted; the
  // skill catalog is not remounted by a connection reset.
  assert.deepEqual(disposed, ['fake-mcp-client'])
  assert.equal(mounts.length, mounted + 1)
  assert.equal(mounts.at(-1).module.name, 'fake-mcp-client')
})

/** Wait for the off-path server diagnosis to finish, which activation does not. */
async function diagnosed(status) {
  for (let attempt = 0; attempt < 200 && status.diagnostics !== 'done'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return status
}

test('activation does not wait for the server version or the startup probe', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx } = fakeContext()

  // Both answers are held open: a host that measures activation (the market's
  // live mount allows ten seconds) must be able to mount this plugin while the
  // server is still being interrogated.
  let finishVersion
  let finishProbe
  const versionGate = new Promise(resolve => { finishVersion = resolve })
  const probeGate = new Promise(resolve => { finishProbe = resolve })
  const status = await activate(ctx, baseConfig({
    toolkitRoots: [toolkit],
    mcpServerPath: binary,
  }), {
    ...seams(binary),
    serverVersion: async () => {
      await versionGate
      return 'v9.9.9'
    },
    probeMcpServer: async () => {
      await probeGate
      return { ok: true, tools: [{ name: 'evaluate_matlab_code', description: '' }], resources: [] }
    },
  })

  assert.equal(status.phase, 'ready')
  assert.equal(status.diagnostics, 'pending')
  assert.equal(status.server.version, undefined)
  assert.equal(status.probe, undefined)

  finishVersion()
  finishProbe()
  await diagnosed(status)
  assert.equal(status.server.version, 'v9.9.9')
  assert.equal(status.probe.ok, true)
})

test('a diagnosis that throws is a warning, not a failed activation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx } = fakeContext()

  const status = await activate(ctx, baseConfig({
    toolkitRoots: [toolkit],
    mcpServerPath: binary,
  }), {
    ...seams(binary),
    serverVersion: async () => {
      throw new Error('binary cannot start')
    },
  })
  await diagnosed(status)

  assert.equal(status.phase, 'ready')
  assert.equal(status.diagnostics, 'done')
  assert.ok(status.warnings.some(warning => /server diagnosis failed: binary cannot start/u.test(warning)))
})

test('runs the MCP server through the naming bridge, with the agent name MATLAB shows', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx, mounts } = fakeContext()
  const probed = []
  const status = await activate(ctx, baseConfig({
    toolkitRoots: [toolkit],
    mcpServerPath: binary,
    agentName: 'DeepSeek Harness',
  }), {
    ...seams(binary),
    probeMcpServer: async options => {
      probed.push(options)
      return { ok: true, tools: [], resources: [] }
    },
  })

  const bridge = mounts[1].config
  assert.equal(bridge.command, process.execPath)
  assert.match(String(bridge.args[0]), /mcp-bridge\.js$/u)
  assert.deepEqual(bridge.args.slice(1, 5), ['--client-title', 'DeepSeek Harness', '--', binary])
  assert.equal(bridge.args[5], '--matlab-session-mode=auto')
  assert.equal(bridge.env.ELECTRON_RUN_AS_NODE, '1')

  // The startup probe goes through the same bridge, so it cannot greet MATLAB
  // under the MCP client's package name either.
  assert.equal(probed.length, 1)
  assert.equal(probed[0].command, process.execPath)
  assert.deepEqual(probed[0].args.slice(0, 5), bridge.args.slice(0, 5))
  assert.equal(status.phase, 'ready')
})

test('forwards the connection shape the MCP client accepts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx, mounts } = fakeContext()

  await activate(ctx, baseConfig({
    toolkitRoots: [toolkit],
    mcpServerPath: binary,
    toolLoading: 'on-demand',
    startupTimeoutMs: 45_000,
  }), seams(binary))

  const bridge = mounts[1].config
  // `on-demand` keeps the MATLAB tool definitions out of every request until
  // the model loads the ones it needs; `startupTimeoutMs` bounds one whole
  // connection attempt, so a MATLAB that never answers cannot hold the mount.
  assert.equal(bridge.toolLoading, 'on-demand')
  assert.equal(bridge.startupTimeoutMs, 45_000)
})

test('serves the resolved state on the status route', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const webServer = recordingWebServer()
  const { ctx } = fakeContext({ skills: {}, webServer })

  await activate(ctx, baseConfig({ toolkitRoots: [toolkit], mcpServerPath: binary }), seams(binary))
  const status = webServer.registered.find(route => route.path === STATUS_PATH)
  assert.ok(status, 'the status route must be registered')
  assert.equal(status.kind, 'exact')
  const response = await status.resource()
  const body = await response.json()
  assert.equal(body.phase, 'ready')
  assert.equal(body.server.version, 'v9.9.9')
})

test('an unknown skill group fails activation and names what is available', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx } = fakeContext()

  await assert.rejects(
    () => activate(ctx, baseConfig({ toolkitRoots: [toolkit], mcpServerPath: binary, skillGroups: ['nope'] }), seams(binary)),
    /unknown skill group\(s\) nope\. Available: core, extra/u,
  )
})

test('a shared session drops the target flags MATLAB refuses to combine', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx, mounts } = fakeContext()

  const status = await activate(ctx, baseConfig({ toolkitRoots: [toolkit],
    mcpServerPath: binary,
    sessionMode: 'existing',
    matlabRoot: '/fake/MATLAB/R2025b',
    displayMode: 'nodesktop',
  }), seams(binary))

  const args = mounts[1].config.args
  assert.ok(args.includes('--matlab-session-mode=existing'))
  assert.ok(!args.some(arg => arg.startsWith('--matlab-root=')))
  assert.ok(!args.some(arg => arg.startsWith('--matlab-display-mode=')))
  assert.equal(status.warnings.length, 2)
})

test('a failed connection is reported instead of aborting the profile', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx, logs } = fakeContext()

  const status = await activate(ctx, baseConfig({ toolkitRoots: [toolkit],
    mcpServerPath: binary,
  }), {
    ...seams(binary),
    loadMcpClient: async () => {
      throw new Error('bridge unavailable')
    },
  })

  assert.equal(status.phase, 'failed')
  assert.match(status.error, /bridge unavailable/u)
  assert.ok(logs.some(([level, message]) => level === 'error' && message.includes('bridge unavailable')))
})

test('failOnStartupError turns the same failure into a load error', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx } = fakeContext()

  await assert.rejects(
    () => activate(ctx, baseConfig({ toolkitRoots: [toolkit],
      mcpServerPath: binary,
      failOnStartupError: true,
    }), {
      ...seams(binary),
      loadMcpClient: async () => {
        throw new Error('bridge unavailable')
      },
    }),
    /bridge unavailable/u,
  )
})

test('every configured group is loaded when the user names them', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx, mounts } = fakeContext()

  await activate(ctx, baseConfig({ toolkitRoots: [toolkit],
    mcpServerPath: binary,
    skillGroups: ['core', 'extra'],
  }), seams(binary))
  assert.deepEqual(mounts[0].config.customSkillDirs, [
    join(toolkit, 'skills-catalog', 'core'),
    join(toolkit, 'skills-catalog', 'extra'),
  ])
})

test('rejects a duplicated group name before mounting anything', () => {
  assert.throws(
    () => resolveOptions(baseConfig({ skillGroups: ['core', 'core'] })),
    /lists core more than once/u,
  )
})

/** Keep the developer's own DSH acceleration settings out of the assertion. */
function isolatedGithubEnv(t) {
  for (const name of ['DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSHM_GITHUB_PROXY']) {
    const previous = process.env[name]
    delete process.env[name]
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }
}

test('provisions over the configured GitHub acceleration and reports the route', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx } = fakeContext()
  let requested

  const status = await activate(ctx, baseConfig({ toolkitRoots: [toolkit],
    autoProvision: true,
    githubProxy: 'https://gh-proxy.com',
    provisionWaitMs: 2_000,
  }), {
    ...seams(binary),
    ensureMcpServer: async options => {
      requested = options
      return { path: binary, source: 'download', downloaded: true, route: 'https://gh-proxy.com' }
    },
  })

  // The download and the clone share the one selected prefix. There is no
  // direct fallback: a dead prefix reports its failure.
  assert.deepEqual(requested.routes, ['https://gh-proxy.com'])
  assert.equal(requested.provisionTimeoutMs, 300_000)
  assert.deepEqual(status.github, {
    mode: 'prefix',
    routes: ['gh-proxy.com'],
    // No traffic proxy: the prefix is how the bytes travel.
    trafficProxy: null,
  })
  assert.equal(status.server.downloaded, true)
  assert.equal(status.server.route, 'gh-proxy.com')
})

test('a missing toolkit is installed from its newest release over the same routes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx } = fakeContext()
  const installs = []

  const status = await activate(ctx, baseConfig({ autoProvision: true,
    mcpServerPath: binary,
    githubProxy: 'https://gh-proxy.com/',
    provisionTimeoutMs: 120_000,
    provisionWaitMs: 2_000,
  }), {
    ...seams(binary),
    installToolkit: async options => {
      installs.push(options)
      return { root: toolkit, tag: 'MATK-2026.11.a', route: 'https://gh-proxy.com' }
    },
    readToolkitRelease: async () => ({ tag: 'MATK-2026.11.a', installedAt: '2026-11-05T23:18:23.000Z' }),
  })

  // Both toolkits are dependencies, so both are fetched, MATLAB first.
  assert.deepEqual(installs.map(options => options.kind), ['matlab', 'simulink'])
  assert.deepEqual(installs[0].routes, ['https://gh-proxy.com'])
  assert.equal(installs[0].timeoutMs, 120_000)
  assert.equal(typeof installs[0].onProgress, 'function')
  assert.equal(status.skills.length, 2)
  assert.equal(status.toolkitReleases[0].tag, 'MATK-2026.11.a')
  assert.deepEqual(status.github.routes, ['gh-proxy.com'])
})

test('the install button fetches even when automatic provisioning is off', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const webServer = recordingWebServer()
  const { ctx } = fakeContext({ skills: {}, webServer })
  let installed = 0

  await activate(ctx, baseConfig({ autoProvision: false, mcpServerPath: binary }), {
    ...seams(binary),
    installToolkit: async () => {
      installed += 1
      return { root: await makeToolkit(dir), tag: 'MATK-2026.11.a', route: null }
    },
  })
  // Activation obeys autoProvision: no fetch while it is off.
  assert.equal(installed, 0)

  const response = await postJson(webServer.registered.find(entry => entry.path === API_PATHS.provision), {})
  assert.equal(response.status, 202)
  assert.equal(response.json.started, true)
  assert.deepEqual(response.json.missing, ['matlab-toolkit', 'simulink-toolkit'])

  for (let attempt = 0; attempt < 60 && installed < 2; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal(installed, 2, 'the explicit install action must not be vetoed by autoProvision')

  // Let the background mount finish before the temporary folder is removed.
  const stateRoute = webServer.registered.find(entry => entry.path === API_PATHS.state)
  const view = async () => (await stateRoute.resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()
  let current = await view()
  for (let attempt = 0; attempt < 60 && current.progress.stage !== 'done'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 50))
    current = await view()
  }
  assert.equal(current.progress.stage, 'done')
  assert.equal(current.phase, 'ready')
})

test('both toolkits mount their own groups behind one server', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const matlabToolkit = await makeToolkit(dir)
  const simulinkToolkit = await makeSimulinkToolkit(dir)
  const webServer = recordingWebServer()
  const { ctx, mounts } = fakeContext({ skills: {}, webServer })

  const status = await activate(ctx, baseConfig({
    toolkitRoots: [matlabToolkit, simulinkToolkit],
    mcpServerPath: binary,
  }), seams(binary))

  assert.deepEqual(status.toolkit.map(toolkit => toolkit.kind), ['matlab', 'simulink'])
  assert.deepEqual(status.toolkitReleases.map(release => release.kind), ['matlab', 'simulink'])
  assert.deepEqual(mounts[0].config.customSkillDirs, [
    join(matlabToolkit, 'skills-catalog', 'core'),
    join(matlabToolkit, 'skills-catalog', 'extra'),
    join(simulinkToolkit, 'skills-catalog', 'sm-core'),
    join(simulinkToolkit, 'skills-catalog', 'simulink-modeling'),
  ])
  // The Simulink toolkit's own `mcp-server-extensions` reach the same server:
  // one connection carries both catalogs' MCP tools.
  assert.ok(mounts[1].config.args.includes(`--extension-file=${join(simulinkToolkit, 'tools', 'tools.json')}`))

  const route = webServer.registered.find(entry => entry.path === API_PATHS.state)
  const view = await (await route.resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()
  assert.deepEqual(view.groups.map(group => group.id), [
    'matlab:core',
    'matlab:extra',
    'simulink:sm-core',
    'simulink:simulink-modeling',
  ])
  assert.deepEqual(view.groups.map(group => group.kind), ['matlab', 'matlab', 'simulink', 'simulink'])
  assert.ok(view.groups.every(group => group.selected), 'every group is loaded by default')
})

test('a stored group names the toolkit it belongs to', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const matlabToolkit = await makeToolkit(dir)
  const simulinkToolkit = await makeSimulinkToolkit(dir)
  const { ctx, mounts } = fakeContext()

  await activate(ctx, baseConfig({
    toolkitRoots: [matlabToolkit, simulinkToolkit],
    mcpServerPath: binary,
    skillGroups: ['simulink:simulink-modeling'],
  }), seams(binary))

  // The named group plus each toolkit's required group load; toggling one
  // toolkit's switch must not take the other toolkit's groups along.
  assert.deepEqual(mounts[0].config.customSkillDirs, [
    join(matlabToolkit, 'skills-catalog', 'core'),
    join(simulinkToolkit, 'skills-catalog', 'sm-core'),
    join(simulinkToolkit, 'skills-catalog', 'simulink-modeling'),
  ])
})

test('installing the missing toolkit keeps the catalog already on disk', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkitsRoot = join(dir, 'dsh-home', 'matlab', 'toolkits')
  const matlabToolkit = await makeToolkit(toolkitsRoot)
  const simulinkToolkit = await makeSimulinkToolkit(toolkitsRoot)
  await rm(simulinkToolkit, { recursive: true, force: true })
  const webServer = recordingWebServer()
  const { ctx, mounts } = fakeContext({ skills: {}, webServer })
  const installedKinds = []

  const status = await activate(ctx, baseConfig({ autoProvision: true, provisionWaitMs: 2_000 }), {
    ...seams(binary),
    installToolkit: async options => {
      installedKinds.push(options.kind)
      // Only the missing toolkit is fetched; the MATLAB one stays as it is.
      const root = await makeSimulinkToolkit(toolkitsRoot)
      return { root, tag: 'SATK-2026.12.b', route: null }
    },
  })

  assert.deepEqual(installedKinds, ['simulink'])
  assert.equal(status.phase, 'ready')
  assert.deepEqual(status.toolkit.map(toolkit => toolkit.kind), ['matlab', 'simulink'])
  // The catalog is mounted once before the fetch (what was on disk) and once
  // after it (both toolkits); the last mount is the one that stays.
  const skillMount = mounts.filter(entry => Array.isArray(entry.config?.customSkillDirs)).at(-1)
  assert.deepEqual(skillMount.config.customSkillDirs, [
    join(matlabToolkit, 'skills-catalog', 'core'),
    join(matlabToolkit, 'skills-catalog', 'extra'),
    join(simulinkToolkit, 'skills-catalog', 'sm-core'),
    join(simulinkToolkit, 'skills-catalog', 'simulink-modeling'),
  ])
  const toolMount = mounts.filter(entry => entry.config?.transport === 'stdio').at(-1)
  assert.ok(
    toolMount.config.args.includes(`--extension-file=${join(simulinkToolkit, 'tools', 'tools.json')}`),
    'the fetched toolkit’s extension file must reach the first connection',
  )
})

test('a catalog switched off mounts no group but leaves the other one alone', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const matlabToolkit = await makeToolkit(dir)
  const simulinkToolkit = await makeSimulinkToolkit(dir)
  const webServer = recordingWebServer()
  const { ctx, mounts } = fakeContext({ skills: {}, webServer })

  const status = await activate(ctx, baseConfig({
    toolkitRoots: [matlabToolkit, simulinkToolkit],
    mcpServerPath: binary,
    disableSimulinkSkills: true,
  }), seams(binary))

  // Only the MATLAB directories are mounted; the switch is stronger than a
  // required group, and the Simulink toolkit itself stays installed.
  assert.deepEqual(mounts[0].config.customSkillDirs, [
    join(matlabToolkit, 'skills-catalog', 'core'),
    join(matlabToolkit, 'skills-catalog', 'extra'),
  ])
  assert.deepEqual(status.skills.map(group => group.name), ['core', 'extra'])
  assert.deepEqual(status.toolkit.map(toolkit => toolkit.kind), ['matlab', 'simulink'])

  // The switch covers everything the repository provides, its `tools.json`
  // included; the MCP server itself is still mounted.
  assert.ok(
    !mounts[1].config.args.includes(`--extension-file=${join(simulinkToolkit, 'tools', 'tools.json')}`),
    'a switched-off toolkit must not contribute its MCP tool extension',
  )

  const route = webServer.registered.find(entry => entry.path === API_PATHS.state)
  const view = await (await route.resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()
  assert.equal(view.config.disableSimulinkSkills, true)
  assert.ok(view.groups.filter(group => group.kind === 'simulink').every(group => group.selected === false))
  // The stored selection still resolves over both catalogs, so the page can
  // show what switching the module back on would restore.
  assert.ok(view.selectedGroups.includes('simulink:sm-core'))
})

test('switching both catalogs off keeps only explicitly configured extension files mounted', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const matlabToolkit = await makeToolkit(dir)
  const simulinkToolkit = await makeSimulinkToolkit(dir)
  const { ctx, mounts } = fakeContext()

  const status = await activate(ctx, baseConfig({
    toolkitRoots: [matlabToolkit, simulinkToolkit],
    mcpServerPath: binary,
    disableMatlabSkills: true,
    disableSimulinkSkills: true,
    extensionFiles: [join(dir, 'user-tools.json')],
  }), seams(binary))

  assert.equal(status.phase, 'ready')
  assert.deepEqual(status.skills, [])
  // One mount only: the MCP client. No skill provider is registered at all.
  assert.equal(mounts.length, 1)
  assert.equal(mounts[0].config.transport, 'stdio')
  // No repository tool extension is passed; a file the user configured is
  // their own and still reaches the server.
  assert.deepEqual(
    mounts[0].config.args.filter(argument => String(argument).startsWith('--extension-file=')),
    [`--extension-file=${join(dir, 'user-tools.json')}`],
  )
})

test('switching both catalogs off without extra extension files mounts no MATLAB capability', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const matlabToolkit = await makeToolkit(dir)
  const simulinkToolkit = await makeSimulinkToolkit(dir)
  const { ctx, mounts } = fakeContext()

  const status = await activate(ctx, baseConfig({
    toolkitRoots: [matlabToolkit, simulinkToolkit],
    mcpServerPath: binary,
    disableMatlabSkills: true,
    disableSimulinkSkills: true,
  }), seams(binary))

  assert.equal(status.phase, 'ready')
  assert.deepEqual(status.skills, [])
  assert.deepEqual(mounts, [], 'neither skills nor any MCP client may be mounted')
  assert.equal(status.probe, undefined)
})

test('a permanently disabled plugin does not require an MCP binary at activation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const matlabToolkit = await makeToolkit(dir)
  const { ctx, mounts } = fakeContext()

  const status = await activate(ctx, baseConfig({
    toolkitRoots: [matlabToolkit],
    autoProvision: false,
    disableMatlabSkills: true,
    disableSimulinkSkills: true,
  }), seams(join(dir, 'missing-binary')))

  assert.equal(status.phase, 'ready')
  assert.deepEqual(mounts, [])
})

test('permanently disabling both catalogs live unmounts the MCP client and locks reset', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const matlabToolkit = await makeToolkit(dir)
  const webServer = recordingWebServer()
  const { ctx, mounts, listeners, disposed } = fakeContext({ skills: {}, webServer })
  let disableMatlabSkills = false
  let disableSimulinkSkills = false
  const config = baseConfig({
    toolkitRoots: [matlabToolkit],
    mcpServerPath: binary,
    disableMatlabSkills: { get: () => disableMatlabSkills },
    disableSimulinkSkills: { get: () => disableSimulinkSkills },
  })

  const status = await activate(ctx, config, seams(binary))
  assert.equal(mounts.length, 2)
  assert.equal(mounts[1].config.transport, 'stdio')

  disableMatlabSkills = true
  disableSimulinkSkills = true
  const listener = listeners.find(entry => entry.name === 'loader/volatile-update')
  listener.callback([['disableMatlabSkills'], ['disableSimulinkSkills']])
  await new Promise(resolve => setTimeout(resolve, 400))

  assert.ok(disposed.includes('fake-mcp-client'), 'the live MCP client is disposed on permanent disable')
  assert.equal(mounts.filter(entry => entry.config?.transport === 'stdio').length, 1,
    'no new MCP client is mounted while both catalogs are off')
  assert.equal(status.probe, undefined)
  assert.equal(status.phase, 'ready')

  const reset = webServer.registered.find(entry => entry.path === API_PATHS.reset)
  const response = await postJson(reset, {})
  assert.equal(response.status, 409)
  assert.equal(response.json.ok, false)
  assert.match(response.json.error, /switched off/u)
})

test('a first-time fetch never holds activation, because DSH abandons a slow start', async t => {  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const { ctx } = fakeContext()
  // A fetch that never finishes stands in for a mirror that is merely slow: the
  // 60-second host-startup limit must be somebody else's problem, not the boot's.
  const never = new Promise(() => {})

  const started = Date.now()
  const status = await activate(ctx, baseConfig({ autoProvision: true }), {
    ...seams(binary),
    installToolkit: () => never,
  })

  assert.ok(Date.now() - started < 5_000, `activation took ${String(Date.now() - started)} ms`)
  assert.equal(status.phase, 'provisioning')
  assert.equal(status.skills.length, 0)
  assert.equal(status.server, undefined)
})

test('toolkit extension files reach the first connection even when the toolkit is fetched in the background', async t => {  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir, ['core'])
  await writeFile(join(toolkit, 'manifest.yaml'), `display-name: "Example Agentic Toolkit"
skill-groups:
  - name: core
    display-name: "Core"
    path: skills-catalog/core
    required: true
mcp-server-extensions:
  - path: tools/tools.json
`)
  const { ctx, mounts } = fakeContext()

  const status = await activate(ctx, baseConfig({ autoProvision: true,
    mcpServerPath: binary,
    provisionWaitMs: 2_000,
  }), {
    ...seams(binary),
    installToolkit: async () => ({ root: toolkit, tag: 'MATK-2026.11.a', route: null }),
  })

  // Binding tools before the install would drop the toolkit's extensions from the
  // one and only connection; the background task must fetch the catalog first.
  assert.equal(status.phase, 'ready')
  assert.ok(mounts[1].config.args.includes(`--extension-file=${join(toolkit, 'tools', 'tools.json')}`))
})

test('the settings page can read the groups it toggles', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const webServer = recordingWebServer()
  const { ctx } = fakeContext({ skills: {}, webServer })

  await activate(ctx, baseConfig({ toolkitRoots: [toolkit], mcpServerPath: binary }), seams(binary))

  const route = webServer.registered.find(entry => entry.path === API_PATHS.state)
  assert.ok(route, 'the state route must be registered')
  const view = await (await route.resource(new Request('http://127.0.0.1' + API_PATHS.state))).json()
  assert.deepEqual(view.groups.map(group => group.name), ['core', 'extra'])
  assert.ok(view.groups.every(group => group.selected), 'every group is loaded by default')
  assert.equal(view.groups[0].skills, 1)
  assert.equal(view.config.sessionMode, 'auto')
})

test('a settings change remounts the catalog with the new selection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx, mounts, listeners } = fakeContext()
  // Stands in for the live wrappers DSH refreshes without restarting the plugin.
  let skillGroups = []
  const config = baseConfig({
    toolkitRoots: [toolkit],
    mcpServerPath: binary,
    skillGroups: { get: () => skillGroups },
  })

  await activate(ctx, config, seams(binary))
  assert.equal(mounts.length, 2)

  skillGroups = ['core']
  const listener = listeners.find(entry => entry.name === 'loader/volatile-update')
  assert.ok(listener, 'the plugin must follow volatile config updates')
  listener.callback([['skillGroups']])
  await new Promise(resolve => setTimeout(resolve, 400))

  assert.equal(mounts.length, 4, 'both halves remount against the new config')
  assert.deepEqual(mounts[2].config.customSkillDirs, [join(toolkit, 'skills-catalog', 'core')])
})

test('a settings change re-resolves the MATLAB root and the download route', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx, mounts, listeners } = fakeContext()
  let matlabRoot = ''
  let githubProxy = ''
  const config = baseConfig({
    toolkitRoots: [toolkit],
    mcpServerPath: binary,
    matlabRoot: { get: () => matlabRoot },
    githubProxy: { get: () => githubProxy },
  })
  const resolution = []
  await activate(ctx, config, {
    ...seams(binary),
    discoverMatlabRoot: async options => {
      resolution.push({ root: options.explicit })
      return { root: options.explicit ?? '/auto/MATLAB', source: 'config', exists: true }
    },
    resolveDownloadRoute: options => {
      resolution.push({ proxy: options.githubProxy })
      return options.githubProxy
        ? { mode: 'prefix', route: options.githubProxy, routes: [options.githubProxy], prefix: options.githubProxy, trafficProxy: null }
        : { mode: 'direct', route: null, routes: [null], prefix: null, trafficProxy: null }
    },
  })

  matlabRoot = '/new/MATLAB/R2026a'
  githubProxy = 'https://gh-proxy.com'
  const listener = listeners.find(entry => entry.name === 'loader/volatile-update')
  listener.callback([['matlabRoot'], ['githubProxy']])
  await new Promise(resolve => setTimeout(resolve, 400))

  // A remount must not reuse the activation-time root or route: the MCP bridge
  // would otherwise keep starting the old MATLAB over the old acceleration.
  assert.equal(resolution.filter(entry => entry.root !== undefined).at(-1).root, '/new/MATLAB/R2026a')
  assert.equal(resolution.filter(entry => entry.proxy !== undefined).at(-1).proxy, 'https://gh-proxy.com')
  const args = mounts.at(-1).config.args
  assert.ok(args.includes('--matlab-root=/new/MATLAB/R2026a'), args.join(' '))
})

test('a background download reports its progress to the dialog', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const webServer = recordingWebServer()
  const { ctx } = fakeContext({ skills: {}, webServer })

  const status = await activate(ctx, baseConfig({
    toolkitRoots: [toolkit],
    autoProvision: true,
    provisionWaitMs: 5_000,
  }), {
    ...seams(binary),
    ensureMcpServer: async options => {
      options.onProgress({ bytes: 5_000_000, totalBytes: 10_000_000 })
      return { path: binary, source: 'download', downloaded: true, route: 'https://gh-proxy.com' }
    },
  })

  assert.equal(status.phase, 'ready')
  assert.equal(status.progress.stage, 'done')
  const route = webServer.registered.find(entry => entry.path === API_PATHS.progress)
  const view = await (await route.resource(new Request('http://127.0.0.1' + API_PATHS.progress))).json()
  assert.equal(view.percent, 50)
  assert.equal(view.route, 'gh-proxy.com')
})

test('ignores MathWorks installer artifacts outside the DSH home', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // A home that looks like a MathWorks install: ~/.matlab/agentic-toolkits with
  // both artifacts. The plugin must not find them, because they are not its own.
  const installerRoot = join(dir, '.matlab', 'agentic-toolkits')
  await mkdir(join(installerRoot, 'bin'), { recursive: true })
  await writeFile(join(installerRoot, 'bin', process.platform === 'win32' ? 'matlab-mcp-server.exe' : 'matlab-mcp-server'), 'stub')
  const installedToolkit = join(installerRoot, 'matlab')
  await mkdir(join(installedToolkit, 'skills-catalog', 'core', 'core-skill'), { recursive: true })
  await writeFile(join(installedToolkit, 'skills-catalog', 'core', 'core-skill', 'SKILL.md'), '---\nname: core-skill\ndescription: d\n---\n')
  await writeFile(join(installedToolkit, 'manifest.yaml'), MANIFEST)

  const previous = {}
  for (const name of ['USERPROFILE', 'HOME', 'DSH_HOME']) {
    previous[name] = process.env[name]
    if (name === 'DSH_HOME') process.env.DSH_HOME = join(dir, 'dsh-home')
    else process.env[name] = dir
    t.after(() => {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    })
  }
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const { ctx } = fakeContext()

  // With the external artifacts ignored, nothing is found and only an explicit
  // path (or provisioning) can satisfy the requirement.
  await assert.rejects(
    () => activate(ctx, baseConfig({ autoProvision: false, toolkitRoots: [installedToolkit] }), seams(binary)),
    /the MATLAB MCP Server binary was not found/u,
  )
})

test('an update replaces only the outdated artifact and remounts it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  // Both catalogs are the plugin's own: only those are replaceable by a release.
  const toolkitsRoot = join(dir, 'dsh-home', 'matlab', 'toolkits')
  const matlabToolkit = await makeToolkit(toolkitsRoot)
  const simulinkToolkit = await makeSimulinkToolkit(toolkitsRoot)
  const webServer = recordingWebServer()
  const { ctx, mounts } = fakeContext({ skills: {}, webServer })
  const calls = []

  const status = await activate(ctx, baseConfig({
    mcpServerPath: binary,
  }), {
    ...seams(binary),
    serverVersion: async () => 'github.com/matlab/matlab-mcp-server v0.16.0',
    latestServerRelease: async () => ({ tag: 'v0.17.0', version: 'v0.17.0', route: 'https://gh-proxy.com' }),
    readToolkitRelease: async root => ({
      tag: root === matlabToolkit ? 'MATK-2026.10.a' : 'SATK-2026.11.a',
      installedAt: '2026-10-22T00:00:00.000Z',
    }),
    latestToolkitRelease: async kind => ({
      tag: kind === 'matlab' ? 'MATK-2026.11.a' : 'SATK-2026.12.b',
      route: 'https://gh-proxy.com',
    }),
    updateMcpServer: async () => {
      calls.push('download')
      return { path: binary, source: 'download', downloaded: true, route: 'https://gh-proxy.com' }
    },
    updateToolkit: async options => {
      calls.push(`update-${options.kind}`)
      return {
        root: options.kind === 'matlab' ? matlabToolkit : simulinkToolkit,
        tag: options.kind === 'matlab' ? 'MATK-2026.11.a' : 'SATK-2026.12.b',
        route: 'https://gh-proxy.com',
      }
    },
  })
  assert.equal(status.phase, 'ready')
  assert.equal(mounts.length, 2)

  const route = path => webServer.registered.find(entry => entry.path === path)
  const post = body => postJson(route(API_PATHS.update), body)
  const state = async () => (await route(API_PATHS.state).resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()

  const check = (await post({ check: true })).json
  assert.equal(check.server.current, 'v0.16.0')
  assert.equal(check.server.latest, 'v0.17.0')
  assert.equal(check.server.outdated, true)
  assert.equal(check.toolkits.matlab.current, 'MATK-2026.10.a')
  assert.equal(check.toolkits.matlab.latest, 'MATK-2026.11.a')
  assert.equal(check.toolkits.matlab.outdated, true)
  assert.equal(check.toolkits.simulink.current, 'SATK-2026.11.a')
  assert.equal(check.toolkits.simulink.latest, 'SATK-2026.12.b')
  assert.equal(check.toolkits.simulink.outdated, true)
  assert.deepEqual(calls, [], 'checking must not download')

  const accepted = await post()
  assert.equal(accepted.status, 202)
  let view = await state()
  for (let attempt = 0; attempt < 60 && view.progress.stage !== 'done'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 50))
    view = await state()
  }

  assert.deepEqual(calls, ['update-matlab', 'update-simulink', 'download'])
  assert.equal(mounts.length, 4, 'both halves are remounted around the update')
  assert.equal(view.phase, 'ready')
  assert.equal(view.progress.kind, 'update')
  assert.equal(view.progress.stage, 'done')
})

test('a toolkit the user configured is never compared with a release or replaced', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const webServer = recordingWebServer()
  const { ctx } = fakeContext({ skills: {}, webServer })

  await activate(ctx, baseConfig({
    toolkitRoots: [toolkit],
    mcpServerPath: binary,
  }), {
    ...seams(binary),
    latestServerRelease: async () => ({ tag: 'v0.16.0', version: 'v0.16.0', route: null }),
    updateToolkit: async () => {
      throw new Error('an explicit toolkit must not be replaced')
    },
  })

  const route = path => webServer.registered.find(entry => entry.path === path)
  const check = (await postJson(route(API_PATHS.update), { check: true })).json
  assert.equal(check.toolkits.matlab.installed, true)
  assert.equal(check.toolkits.matlab.latest, undefined)
  assert.equal(check.toolkits.matlab.outdated, false)
  // The probe the plugin would use for its own install is never asked about a
  // folder the user pointed at, so nothing offers to overwrite it.
  const outcome = (await postJson(route(API_PATHS.update), {})).json
  assert.equal(outcome.started, false)
})

test('workspace mode drops the start folder and records the conversation folder per call', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const toolkit = await makeToolkit(dir)
  const { ctx, mounts, listeners } = fakeContext({
    skills: {},
    // The service a live host publishes: one folder per session.
    workingDirectory: { get: () => 'C:\\work\\project' },
  })

  await activate(ctx, baseConfig({
    toolkitRoots: [toolkit],
    mcpServerPath: binary,
    initialWorkingFolder: 'C:\\ignored',
    useWorkspaceFolder: true,
  }), seams(binary))

  const bridge = mounts[1].config
  const index = bridge.args.indexOf('--workspace-file')
  assert.ok(index > 0, 'the bridge must be told where the record lives')
  const workspaceFile = bridge.args[index + 1]
  assert.equal(workspaceFile, join(dir, 'dsh-home', 'matlab', 'workspace-folder.json'))
  // One MATLAB serves every conversation, so a start-time folder would be a lie.
  assert.equal(bridge.args.some(arg => String(arg).startsWith('--initial-working-folder=')), false)

  const listener = listeners.find(entry => entry.name === 'tools/pre-execute')
  assert.ok(listener, 'the host must see tool calls to know the conversation folder')
  const verdict = await listener.callback(
    { name: 'mcp__matlab__evaluate_matlab_code', agent: { session: {} } },
    async () => ({ kind: 'allow' }),
  )
  assert.deepEqual(verdict, { kind: 'allow' })
  const record = JSON.parse(await readFile(workspaceFile, 'utf8'))
  assert.equal(record.cwd, 'C:\\work\\project')

  // A tool outside this server leaves the record alone.
  await writeFile(workspaceFile, JSON.stringify({ cwd: 'C:\\previous' }))
  await listener.callback({ name: 'pwsh', agent: { session: {} } }, async () => ({ kind: 'allow' }))
  assert.deepEqual(JSON.parse(await readFile(workspaceFile, 'utf8')), { cwd: 'C:\\previous' })
})

/** Whether a path exists, whatever kind it is. */
async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

test('the remove action deletes only the plugin-managed artifacts and clears the status', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await mkdir(join(dataRoot, 'bin'), { recursive: true })
  const binary = await makeBinary(join(dataRoot, 'bin'))
  const toolkit = await makeToolkit(join(dataRoot, 'toolkits'))
  const simulinkToolkit = await makeSimulinkToolkit(join(dataRoot, 'toolkits'))
  const webServer = recordingWebServer()
  const { ctx } = fakeContext({ skills: {}, webServer })

  await activate(ctx, baseConfig({ mcpServerPath: binary }), seams(binary))
  const route = path => webServer.registered.find(entry => entry.path === path)

  const removed = await postJson(route(API_PATHS.dependencies), { action: 'remove' })
  assert.equal(removed.status, 200)
  assert.deepEqual(removed.json.artifacts, ['matlab-toolkit', 'simulink-toolkit', 'server'])
  assert.equal(await exists(binary), false)
  assert.equal(await exists(toolkit), false)
  assert.equal(await exists(simulinkToolkit), false)

  const view = await (await route(API_PATHS.state).resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()
  assert.deepEqual(view.toolkit, [])
  assert.equal(view.server, null)
  assert.deepEqual(view.toolkitReleases, [])
  assert.equal(view.updates, null)
})

test('the download action replaces only the artifact that is actually outdated', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await mkdir(join(dataRoot, 'bin'), { recursive: true })
  const installedBinary = await makeBinary(join(dataRoot, 'bin'))
  const installedToolkit = await makeToolkit(join(dataRoot, 'toolkits'))
  // Both catalogs are present at their published tags, so the only thing behind
  // is the server binary.
  await makeSimulinkToolkit(join(dataRoot, 'toolkits'))
  const webServer = recordingWebServer()
  const { ctx, disposed, mounts } = fakeContext({ skills: {}, webServer })
  const calls = []
  let requestedUpdate

  await activate(ctx, baseConfig({ mcpServerPath: installedBinary }), {
    ...seams(installedBinary),
    readToolkitRelease: async root => ({
      tag: root.endsWith('simulink-agentic-toolkit') ? 'SATK-2026.12.b' : 'MATK-2026.11.a',
      installedAt: '2026-11-05T23:18:23.000Z',
    }),
    serverVersion: async () => 'github.com/matlab/matlab-mcp-server v0.16.0',
    latestServerRelease: async () => ({ tag: 'v0.17.0', version: 'v0.17.0', route: null }),
    latestToolkitRelease: async kind => ({ tag: kind === 'matlab' ? 'MATK-2026.11.a' : 'SATK-2026.12.b', route: null }),
    installToolkit: async options => {
      calls.push(`install-${options.kind}`)
      return { root: installedToolkit, tag: 'MATK-2026.11.a', route: null }
    },
    updateToolkit: async options => {
      calls.push(`update-${options.kind}`)
      return { root: installedToolkit, tag: 'MATK-2026.11.a', route: null }
    },
    updateMcpServer: async options => {
      calls.push('update-server')
      requestedUpdate = options
      // The promise the button makes: the new bytes are already verified beside
      // the old file, and the old file is still there when the swap is offered.
      assert.equal(await exists(installedBinary), true, 'the installed binary must survive its own download')
      assert.equal(typeof options.beforeReplace, 'function', 'the swap must wait for the caller to close the old server')
      // Run the swap boundary exactly as downloadMcpServer does: the mounted
      // MCP connection has to be stopped before the file is replaced.
      await options.beforeReplace()
      return { path: installedBinary, source: 'download', downloaded: true, route: null }
    },
  })

  const route = path => webServer.registered.find(entry => entry.path === path)
  const accepted = await postJson(route(API_PATHS.dependencies), { action: 'download' })
  assert.equal(accepted.status, 202)

  let view = await (await route(API_PATHS.state).resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()
  for (let attempt = 0; attempt < 60 && view.phase !== 'ready'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 50))
    view = await (await route(API_PATHS.state).resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()
  }
  // The current toolkit is neither downloaded nor replaced; the outdated
  // server is the only artifact the button touches.
  assert.deepEqual(calls, ['update-server'])
  assert.equal(requestedUpdate.provisionTimeoutMs, 300_000)
  assert.equal(requestedUpdate.signal.aborted, false)
  assert.deepEqual(disposed, ['fake-mcp-client'], 'the running MCP connection was stopped at the swap boundary')
  assert.equal(
    mounts.filter(mount => mount.module?.name === 'fake-mcp-client').length,
    2,
    'the connection is mounted again from the replaced binary',
  )
  assert.equal(view.phase, 'ready')
  assert.equal(view.toolkitReleases[0].tag, 'MATK-2026.11.a')
  assert.equal(view.updates.server.current, 'v0.17.0')
  assert.equal(view.updates.server.outdated, false)
  assert.equal(view.updates.toolkits.matlab.outdated, false)
})

test('the download action installs what is missing and leaves the current copy alone', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await mkdir(join(dataRoot, 'bin'), { recursive: true })
  const binary = await makeBinary(join(dataRoot, 'bin'))
  const matlabToolkit = await makeToolkit(join(dataRoot, 'toolkits'))
  const webServer = recordingWebServer()
  const { ctx } = fakeContext({ skills: {}, webServer })
  const calls = []

  await activate(ctx, baseConfig({
    mcpServerPath: binary,
    // The missing toolkit is a dependency of the plugin, not of activation:
    // pressing the button is what fetches it here.
    autoProvision: false,
  }), {
    ...seams(binary),
    readToolkitRelease: async () => ({ tag: 'MATK-2026.11.a', installedAt: '2026-11-05T23:18:23.000Z' }),
    serverVersion: async () => 'github.com/matlab/matlab-mcp-server v0.17.0',
    latestServerRelease: async () => ({ tag: 'v0.17.0', version: 'v0.17.0', route: null }),
    latestToolkitRelease: async kind => ({
      tag: kind === 'matlab' ? 'MATK-2026.11.a' : 'SATK-2026.12.b',
      route: null,
    }),
    installToolkit: async options => {
      calls.push(`install-${options.kind}`)
      const root = await makeSimulinkToolkit(join(dataRoot, 'toolkits'))
      return { root, tag: 'SATK-2026.12.b', route: null }
    },
    updateToolkit: async options => {
      calls.push(`update-${options.kind}`)
      return { root: matlabToolkit, tag: 'MATK-2026.11.a', route: null }
    },
    updateMcpServer: async () => {
      calls.push('update-server')
      return { path: binary, source: 'download', downloaded: true, route: null }
    },
  })

  const route = path => webServer.registered.find(entry => entry.path === path)
  const accepted = await postJson(route(API_PATHS.dependencies), { action: 'download' })
  assert.equal(accepted.status, 202)

  let view = await (await route(API_PATHS.state).resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()
  for (let attempt = 0; attempt < 60 && view.phase !== 'ready'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 50))
    view = await (await route(API_PATHS.state).resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()
  }
  assert.deepEqual(calls, ['install-simulink'])
  assert.deepEqual(view.toolkitReleases.map(release => release.kind), ['matlab', 'simulink'])
})

test('the download action reports nothing to do when every dependency is current', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await mkdir(join(dataRoot, 'bin'), { recursive: true })
  const binary = await makeBinary(join(dataRoot, 'bin'))
  // Every dependency is installed at its published tag: the button has nothing
  // to do, and must say so instead of downloading 20 MB again.
  await makeToolkit(join(dataRoot, 'toolkits'))
  await makeSimulinkToolkit(join(dataRoot, 'toolkits'))
  const webServer = recordingWebServer()
  const { ctx } = fakeContext({ skills: {}, webServer })
  const calls = []

  await activate(ctx, baseConfig({ mcpServerPath: binary }), {
    ...seams(binary),
    readToolkitRelease: async root => ({
      tag: root.endsWith('simulink-agentic-toolkit') ? 'SATK-2026.12.b' : 'MATK-2026.11.a',
    }),
    serverVersion: async () => 'github.com/matlab/matlab-mcp-server v0.17.0',
    latestServerRelease: async () => ({ tag: 'v0.17.0', version: 'v0.17.0', route: null }),
    latestToolkitRelease: async kind => ({
      tag: kind === 'matlab' ? 'MATK-2026.11.a' : 'SATK-2026.12.b',
      route: null,
    }),
    installToolkit: async options => {
      calls.push(`install-${options.kind}`)
      return undefined
    },
    updateToolkit: async options => {
      calls.push(`update-${options.kind}`)
      return undefined
    },
    updateMcpServer: async () => {
      calls.push('update-server')
      return undefined
    },
  })

  const route = path => webServer.registered.find(entry => entry.path === path)
  const outcome = await postJson(route(API_PATHS.dependencies), { action: 'download' })
  assert.equal(outcome.status, 200)
  assert.equal(outcome.json.started, false)
  assert.equal(outcome.json.upToDate, true)
  assert.deepEqual(calls, [], 'a current install must not be downloaded again')
})

test('the cancel route stops the running download and leaves no partial copy', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await mkdir(join(dataRoot, 'bin'), { recursive: true })
  const binary = await makeBinary(join(dataRoot, 'bin'))
  const webServer = recordingWebServer()
  const { ctx } = fakeContext({ skills: {}, webServer })
  let partial

  await activate(ctx, baseConfig({ mcpServerPath: binary, autoProvision: false }), {
    ...seams(binary),
    serverVersion: async () => 'github.com/matlab/matlab-mcp-server v0.16.0',
    latestServerRelease: async () => ({ tag: 'v0.17.0', version: 'v0.17.0', route: null }),
    latestToolkitRelease: async kind => ({ tag: kind === 'matlab' ? 'MATK-2026.11.a' : 'SATK-2026.12.b', route: null }),
    readToolkitRelease: async () => ({ tag: 'MATK-2026.11.a' }),
    installToolkit: async options => {
      // A download that only ever ends when the job's signal fires: exactly the
      // state the reader wants to interrupt.
      partial = options.kind
      await new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
      })
      return undefined
    },
    updateToolkit: async () => undefined,
    updateMcpServer: async () => undefined,
  })

  const route = path => webServer.registered.find(entry => entry.path === path)
  const started = await postJson(route(API_PATHS.dependencies), { action: 'download' })
  assert.equal(started.status, 202)

  // Let the job reach the download before the cancel, so this is a real
  // interruption rather than a refusal.
  let view = await (await route(API_PATHS.state).resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()
  for (let attempt = 0; attempt < 40 && partial === undefined; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(partial, 'matlab', 'the job must reach the toolkit download')

  const cancelled = await postJson(route(API_PATHS.cancel), {})
  assert.equal(cancelled.status, 202)
  assert.equal(cancelled.json.cancelled, true)

  for (let attempt = 0; attempt < 60 && view.progress.stage !== 'cancelled'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 20))
    view = await (await route(API_PATHS.state).resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()
  }
  assert.equal(view.progress.stage, 'cancelled')
  assert.equal(view.progress.active, false)
  assert.equal(view.progress.error, null)
  // A cancelled job is not a failure: the profile keeps what it had.
  assert.equal(view.phase, 'ready')
  assert.equal(view.error, null)
  assert.equal(await exists(binary), true, 'the installed binary must survive the cancel')

  const again = await postJson(route(API_PATHS.cancel), {})
  assert.equal(again.status, 409, 'nothing is running any more')
  assert.equal(again.json.cancelled, false)
})

test('the download action leaves a toolkit the user supplied in place', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await mkdir(join(dataRoot, 'bin'), { recursive: true })
  const binary = await makeBinary(join(dataRoot, 'bin'))
  // The user pointed `toolkitRoots` at their own MATLAB catalog, so the plugin
  // may install the missing Simulink one but must not add a second MATLAB copy.
  const explicitMatlab = await makeToolkit(dir)
  const webServer = recordingWebServer()
  const { ctx } = fakeContext({ skills: {}, webServer })
  const installs = []

  await activate(ctx, baseConfig({
    toolkitRoots: [explicitMatlab],
    mcpServerPath: binary,
  }), {
    ...seams(binary),
    installToolkit: async options => {
      installs.push(options.kind)
      const root = await makeSimulinkToolkit(join(dataRoot, 'toolkits'))
      return { root, tag: 'SATK-2026.12.b', route: null }
    },
  })

  const route = path => webServer.registered.find(entry => entry.path === path)
  const accepted = await postJson(route(API_PATHS.dependencies), { action: 'download' })
  assert.equal(accepted.status, 202)

  let view = await (await route(API_PATHS.state).resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()
  for (let attempt = 0; attempt < 60 && view.phase !== 'ready'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 50))
    view = await (await route(API_PATHS.state).resource(new Request(`http://127.0.0.1${API_PATHS.state}`))).json()
  }
  assert.deepEqual(installs, ['simulink'], 'only the missing toolkit is downloaded')
  assert.equal(await exists(explicitMatlab), true, 'the user-supplied catalog must survive')
  assert.deepEqual(view.toolkitReleases.map(release => release.kind), ['matlab', 'simulink'])
})

test('declares its own settings page when the settings service arrives', () => {
  const injections = []
  const configured = []
  const disposers = []
  const owner = { id: 'matlab-agentic-fiber' }
  configureSettingsPresentation({
    fiber: owner,
    inject: (deps, callback) => injections.push({ deps, callback }),
  })
  assert.deepEqual(injections.map(entry => entry.deps), [['settings']])

  let effectDisposer
  injections[0].callback({
    settings: {
      configure: (presentation, fiber) => {
        configured.push({ presentation, fiber })
        return () => disposers.push('configure')
      },
    },
    effect: (factory, label) => {
      assert.match(String(label), /settings page/u)
      effectDisposer = factory()
      assert.equal(typeof effectDisposer, 'function')
      return effectDisposer
    },
  })
  assert.deepEqual(configured, [{ presentation: { auto: false }, fiber: owner }])
  effectDisposer()
  assert.deepEqual(disposers, ['configure'])
})

test('a settings service without configure leaves activation unchanged', () => {
  let callback
  configureSettingsPresentation({
    inject: (_deps, injected) => { callback = injected },
  })
  assert.doesNotThrow(() => callback({
    settings: {},
    effect: factory => factory(),
  }))
  assert.doesNotThrow(() => configureSettingsPresentation({}))
})

test('a Cordis fiber task ties a background fetch to the plugin lifetime', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const { ctx, mounts } = fakeContext()
  const controller = new AbortController()
  const tasks = []
  ctx.fiber = {
    signal: controller.signal,
    task: callback => {
      const task = Promise.resolve(callback())
      tasks.push(task)
      return task
    },
  }
  let receivedSignal
  const status = await activate(ctx, baseConfig({ autoProvision: true }), {
    ...seams(binary),
    installToolkit: options => {
      receivedSignal = options.signal
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
      })
    },
  })

  assert.equal(status.phase, 'provisioning')
  assert.equal(tasks.length, 1, 'the background fetch runs as a fiber task')
  assert.ok(receivedSignal instanceof AbortSignal, 'the fetch receives an abort signal')

  controller.abort()
  await tasks[0]
  assert.equal(status.progress.stage, 'cancelled')
  assert.equal(status.progress.active, false)
  assert.equal(status.phase, 'ready')
  assert.equal(mounts.length, 0, 'an unloading fiber must not mount a child')
})

test('a provisioning request on an unloading Cordis fiber does not register a task', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const controller = new AbortController()
  const webServer = recordingWebServer()
  const { ctx, routes } = fakeContext({ skills: {}, webServer })
  let tasks = 0
  const fiber = {
    signal: controller.signal,
    isLive: true,
    task: callback => {
      tasks += 1
      return Promise.resolve(callback())
    },
  }
  ctx.fiber = fiber
  const status = await activate(ctx, baseConfig({ autoProvision: false, mcpServerPath: binary }), seams(binary))
  assert.equal(status.phase, 'ready')
  assert.equal(tasks, 0)

  // Cordis 4.3.1 marks the fiber not live as soon as unloading starts; its
  // task() then throws FiberError('NOT_LIVE'). A late route call must answer
  // that no job started instead.
  fiber.isLive = false
  controller.abort()
  const route = routes.find(candidate => candidate.path === API_PATHS.provision)
  assert.ok(route?.handler, 'the provision mutation route is registered')
  const response = await postJson(route, {})
  assert.equal(response.status, 200)
  assert.equal(response.json.started, false)
  assert.equal(tasks, 0, 'no task is registered on a fiber that is not live')
})

test('child plugins use registry.use and fall back to ctx.plugin without probing ctx.use', () => {
  const calls = []
  const modern = {
    registry: {
      use: (plugin, config) => {
        calls.push(['use', plugin, config])
        return 'use-fiber'
      },
    },
    plugin: () => {
      throw new Error('ctx.plugin must not be called when registry.use exists')
    },
  }
  assert.equal(mountChildPlugin(modern, 'child-a', { value: 1 }), 'use-fiber')
  const legacy = {
    // Cordis 4.3.0's context proxy rejects an unknown property read; probing
    // ctx.use here used to abort activation on DSH 0.4.0-rc.2.
    get use() {
      throw new Error('cannot get property "use" without inject')
    },
    registry: {},
    plugin: (plugin, config) => {
      calls.push(['plugin', plugin, config])
      return 'plugin-fiber'
    },
  }
  assert.equal(mountChildPlugin(legacy, 'child-b', { value: 2 }), 'plugin-fiber')
  assert.deepEqual(calls, [
    ['use', 'child-a', { value: 1 }],
    ['plugin', 'child-b', { value: 2 }],
  ])
})

test('every activation synchronizes the package bundle for the current platform before discovery, even with autoProvision off', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const { ctx, mounts } = fakeContext()
  const baseSeams = seams(binary)
  let seen
  let ensured = 0

  const status = await activate(ctx, baseConfig({ autoProvision: false, provisionWaitMs: 1_000 }), {
    ...baseSeams,
    ensureMcpServer: async () => {
      ensured += 1
      throw new Error('the seeded server must be discovered before ensureMcpServer')
    },
    installToolkit: async () => {
      throw new Error('the seeded toolkits must be discovered before installToolkit')
    },
    syncBundledDependencies: async options => {
      seen = options
      await mkdir(join(options.dataRoot, 'bin'), { recursive: true })
      await writeFile(join(options.dataRoot, 'bin', binaryFileName(process.platform)), 'stub')
      await makeToolkit(join(options.dataRoot, 'toolkits'))
      await makeSimulinkToolkit(join(options.dataRoot, 'toolkits'))
      return {
        available: true,
        key: `${process.platform}-${process.arch}`,
        reason: 'synchronized',
        installed: ['server', 'matlab-toolkit', 'simulink-toolkit'],
        updated: [],
        skipped: [],
        failed: [],
      }
    },
  })

  assert.deepEqual(
    {
      dataRoot: seen.dataRoot,
      platform: seen.platform,
      arch: seen.arch,
      includeServer: seen.includeServer,
      includeToolkits: seen.includeToolkits,
    },
    {
    dataRoot: join(dir, 'dsh-home', 'matlab'),
    platform: process.platform,
    arch: process.arch,
    includeServer: true,
    includeToolkits: true,
    },
  )
  assert.equal(seen.serverVersion, baseSeams.serverVersion, 'the local version probe is passed through')
  assert.equal(status.phase, 'ready')
  assert.deepEqual(status.bundleSync.installed, ['server', 'matlab-toolkit', 'simulink-toolkit'])
  assert.deepEqual(status.bundleSync.updated, [])
  assert.equal(ensured, 0)
  assert.equal(mounts.length, 2, 'the seeded binary and both catalogs are mounted')
})

test('an automatic bundled update is exposed once through the progress route until acknowledged', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-activate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(() => delete process.env.DSH_HOME)
  isolatedGithubEnv(t)
  const binary = await makeBinary(dir)
  const webServer = recordingWebServer()
  const { ctx } = fakeContext({ skills: {}, webServer })
  const baseSeams = seams(binary)

  const status = await activate(ctx, baseConfig({ autoProvision: false }), {
    ...baseSeams,
    syncBundledDependencies: async options => {
      await mkdir(join(options.dataRoot, 'bin'), { recursive: true })
      await writeFile(join(options.dataRoot, 'bin', binaryFileName(process.platform)), 'stub')
      await makeToolkit(join(options.dataRoot, 'toolkits'))
      await makeSimulinkToolkit(join(options.dataRoot, 'toolkits'))
      return {
        available: true,
        key: `${process.platform}-${process.arch}`,
        reason: 'synchronized',
        installed: [],
        updated: [
          { artifact: 'server', from: 'v0.17.0', to: 'v0.18.0' },
          { artifact: 'matlab-toolkit', from: 'MATK-2026.11.a', to: 'MATK-2026.12.b' },
        ],
        skipped: ['simulink-toolkit'],
        failed: [],
      }
    },
  })

  assert.equal(status.phase, 'ready')
  assert.deepEqual(status.bundleSync.updated, [
    { artifact: 'server', from: 'v0.17.0', to: 'v0.18.0' },
    { artifact: 'matlab-toolkit', from: 'MATK-2026.11.a', to: 'MATK-2026.12.b' },
  ])
  assert.equal(status.bundleSync.skipped.includes('simulink-toolkit'), true)
  const progressRoute = webServer.registered.find(entry => entry.path === API_PATHS.progress)
  const first = await (await progressRoute.resource(new Request(`http://127.0.0.1${API_PATHS.progress}`))).json()
  assert.equal(first.autoUpdate.items.length, 2)
  assert.deepEqual(first.autoUpdate.items[0], { artifact: 'server', from: 'v0.17.0', to: 'v0.18.0' })
  assert.equal(typeof first.autoUpdate.id, 'string')
  assert.ok(first.autoUpdate.updatedAt.length > 0)

  const ack = await postJson(
    webServer.registered.find(entry => entry.path === API_PATHS.updateNotice),
    { id: first.autoUpdate.id },
  )
  assert.equal(ack.status, 200)
  assert.equal(ack.json.acknowledged, true)
  const second = await (await progressRoute.resource(new Request(`http://127.0.0.1${API_PATHS.progress}`))).json()
  assert.equal(second.autoUpdate, null)
  // The diagnostic record remains after the toast was shown.
  assert.equal(status.bundleSync.updated.length, 2)
})
