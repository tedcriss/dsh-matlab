import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import { API_PATHS, applyConfigPatch, mountPluginApi, progressView, stateView, updateNoticeView } from '../lib/api.js'

/** A Node request carrying an optional JSON body, as the carrier's handler receives. */
function nodeRequest({ method = 'POST', body, headers = {} } = {}) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(body)])
  stream.method = method
  stream.headers = { host: '127.0.0.1:3000', 'content-type': 'application/json', ...headers }
  return stream
}

/** A Node response recording what the handler wrote. */
function nodeResponse() {
  const record = { status: 0, headers: {}, body: '' }
  return {
    record,
    response: {
      writableEnded: false,
      writeHead(status, headers) {
        record.status = status
        record.headers = headers
        return this
      },
      end(text) {
        record.body = text ?? ''
        this.writableEnded = true
      },
      destroy() {},
    },
  }
}

/** Run one registered handler the way the carrier does over HTTP. */
async function invoke(route, options) {
  const { response, record } = nodeResponse()
  await route.handler(nodeRequest(options), response)
  return { ...record, json: record.body === '' ? undefined : JSON.parse(record.body) }
}

/** A context with the two services the API reaches for, recording registrations. */
function fakeContext({ settings, webServer } = {}) {
  const registered = []
  const disposers = []
  const ctx = {
    get: name => (name === 'settings' ? settings : name === 'webServer' ? webServer : undefined),
    effect: factory => {
      const dispose = factory()
      disposers.push(dispose)
      return dispose
    },
  }
  if (webServer !== undefined) {
    webServer.register = route => {
      registered.push(route)
      return () => {
        const index = registered.indexOf(route)
        if (index >= 0) registered.splice(index, 1)
      }
    }
  }
  return { ctx, registered, disposers }
}

/** An activation state with every field the API reads. */
function fakeState(overrides = {}) {
  const status = {
    plugin: 'dsh-matlab',
    version: '1.1.2',
    phase: 'ready',
    matlab: undefined,
    server: { path: 'C:\\bin\\matlab-mcp-server.exe', source: 'download', version: 'v0.16.0', downloaded: true, route: 'gh-proxy.com' },
    toolkit: [{ root: 'C:\\t', displayName: 'MATLAB', kind: 'matlab', groups: ['core'], extensionFiles: [] }],
    toolkitReleases: [{ root: 'C:\\t', kind: 'matlab', displayName: 'MATLAB', tag: 'MATK-2026.11.a', installedAt: '2026-11-05T23:18:23.000Z', managed: true }],
    github: { mode: 'prefix', routes: ['gh-proxy.com'], trafficProxy: null },
    progress: { active: false, stage: 'idle' },
    skills: [],
    probe: { ok: true, tools: [{ name: 'evaluate_matlab_code' }], resources: [{ uri: 'guidelines://coding' }] },
    warnings: [],
    error: undefined,
    installer: { root: 'C:\\i', configFound: false },
    ...overrides.status,
  }
  return {
    ctx: undefined,
    ns: 'matlab-agentic',
    status,
    progress: { active: false, stage: 'idle', bytes: 0, totalBytes: undefined, route: undefined, startedAt: undefined },
    groups: [
      { id: 'matlab:core', name: 'core', kind: 'matlab', displayName: 'Core', description: '', required: true, skills: 6, toolkit: 'MATLAB', selected: true },
      { id: 'matlab:radar', name: 'radar', kind: 'matlab', displayName: 'Radar', description: '', required: false, skills: 4, toolkit: 'MATLAB', selected: false },
      { id: 'simulink:simulink-modeling', name: 'simulink-modeling', kind: 'simulink', displayName: 'Simulink Modeling', description: '', required: false, skills: 3, toolkit: 'Simulink', selected: true },
    ],
    matlab: { root: 'C:\\Program Files\\MATLAB\\R2023b', source: 'registry', exists: true },
    options: {
      serverName: 'matlab',
      toolCallTimeoutMs: 600_000,
      matlabRoot: undefined,
      mcpServerPath: undefined,
      displayMode: 'desktop',
      sessionMode: 'auto',
      initialWorkingFolder: undefined,
      initializeMatlabOnStartup: false,
      disableTelemetry: false,
      githubProxy: undefined,
      downloadMode: 'direct',
      provisionTimeoutMs: 300_000,
      provisionWaitMs: 0,
      toolkitRoots: [],
      skillGroups: [],
      extensionFiles: [],
      watchSkills: true,
    },
    log: () => {},
    updates: null,
    startProvisioning: async () => ({ started: false, phase: 'ready', missing: [] }),
    ...overrides,
  }
}

test('reports the live state the Settings page renders', () => {
  const state = fakeState()
  state.ctx = fakeContext().ctx
  const view = stateView(state)
  assert.equal(view.phase, 'ready')
  // The status card's first row is the plugin's own version.
  assert.equal(view.version, '1.1.2')
  assert.equal(view.config.matlabRoot, '')
  assert.equal(view.config.sessionMode, 'auto')
  assert.equal(view.config.disableMatlabSkills, false)
  assert.equal(view.config.disableSimulinkSkills, false)
  assert.equal(view.groups.length, 3)
  assert.equal(view.groups[0].selected, true)
  // The switches come from the stored selection, not from the mount: a save is
  // visible before the catalog is remounted.
  assert.deepEqual(view.selectedGroups, ['matlab:core', 'matlab:radar', 'simulink:simulink-modeling'])
  assert.equal(view.server.route, 'gh-proxy.com')
  // The page shows which release the local catalog came from; the update table
  // needs it for its "local tag" column.
  assert.equal(view.toolkitReleases[0].tag, 'MATK-2026.11.a')
  assert.deepEqual(view.probe.tools, ['evaluate_matlab_code'])
  assert.deepEqual(view.github.routes, ['gh-proxy.com'])
  assert.equal(view.editable, false)
  assert.equal(view.revision, null)
})

test('reports the Host platform so path examples match the machine', () => {
  const state = fakeState({ status: { platform: 'linux' } })
  state.ctx = fakeContext().ctx
  assert.equal(stateView(state).platform, 'linux')
})

test('a download error carries its raw cause and a Chinese remedy in state and progress', () => {
  const state = fakeState({
    status: { phase: 'failed', error: 'could not download: timed out after 30000 ms' },
    config: {
      downloadMode: { get: () => 'prefix' },
      githubProxy: { get: () => 'https://gh-proxy.com' },
      provisionTimeoutMs: { get: () => 45000 },
    },
    progress: {
      active: false,
      stage: 'failed',
      bytes: 0,
      error: 'checksum mismatch: the release publishes sha256 a, the download hashed to b',
    },
  })
  state.ctx = fakeContext().ctx
  const view = stateView(state)
  assert.match(view.error, /timed out/u, 'the raw error stays above the suggestion')
  assert.match(view.errorHint, /^建议：/u)
  assert.match(view.errorHint, /前缀加速/u)
  assert.match(view.errorHint, /gh-proxy\.com/u)
  assert.match(view.errorHint, /准备预算（ms）/u)
  assert.match(view.errorHint, /45000 ms/u)
  assert.match(view.progress.errorHint, /^建议：/u)
  assert.match(view.progress.errorHint, /校验失败/u)
  // progressView alone uses the same options and keeps the same order.
  const progress = progressView(state.progress, state.options)
  assert.match(progress.errorHint, /校验失败/u)
})

test('reports a saved field before the remount catches up', () => {
  // DSH commits volatile fields in place; `state.options` is only the last
  // applied snapshot, which remount refreshes a moment later. The page reloads
  // immediately after saving, so it must read the stored values, not the stale
  // snapshot — otherwise every control snaps back to its previous value.
  const state = fakeState({
    config: {
      skillGroups: { get: () => ['radar'] },
      sessionMode: { get: () => 'nodesktop' },
      matlabRoot: { get: () => 'C:\\MATLAB\\R2026a' },
    },
  })
  state.ctx = fakeContext().ctx
  const view = stateView(state)
  assert.deepEqual(view.config.skillGroups, ['radar'])
  // `radar` plus the required core group; the unlisted Simulink group stays off,
  // because a saved list means "these groups" for both toolkits.
  assert.deepEqual(view.selectedGroups, ['matlab:core', 'matlab:radar'])
  assert.equal(view.config.sessionMode, 'nodesktop')
  assert.equal(view.config.matlabRoot, 'C:\\MATLAB\\R2026a')
  // `state.options` still describes the previous activation.
  assert.deepEqual(state.options.skillGroups, [])
  assert.equal(state.options.sessionMode, 'auto')
})

test('keeps the applied snapshot when the stored config cannot be resolved', () => {
  const state = fakeState({ config: { githubProxy: 'http://plain.example' } })
  state.ctx = fakeContext().ctx
  const view = stateView(state)
  // The remount reports the bad value as an activation error; the page keeps
  // rendering the configuration that is actually running.
  assert.equal(view.config.githubProxy, '')
  assert.equal(view.config.sessionMode, 'auto')
})

test('reads the schema revision DSH holds for this plugin', () => {
  const settings = {
    describe: () => [
      { ns: 'other', revision: 1 },
      { ns: 'matlab-agentic', revision: 7 },
    ],
  }
  const state = fakeState({ ctx: fakeContext({ settings }).ctx })
  const view = stateView(state)
  assert.equal(view.editable, true)
  assert.equal(view.revision, 7)
})

test('turns a download into a percentage the dialog can draw', () => {
  const progress = progressView({ active: true, stage: 'download', bytes: 5_000_000, totalBytes: 19_905_376, startedAt: Date.now() - 1000 })
  assert.equal(progress.active, true)
  assert.equal(progress.percent, 25)
  assert.equal(progress.stage, 'download')
  // No declared length keeps the bar indeterminate rather than inventing one.
  assert.equal(progressView({ active: true, stage: 'toolkit', bytes: 10 }).percent, null)
})

test('writes only volatile fields through the settings service', async () => {
  const calls = []
  const settings = { update: async (ns, patch, revision) => calls.push({ ns, patch, revision }) }
  const state = fakeState({ ctx: fakeContext({ settings }).ctx })

  assert.deepEqual(await applyConfigPatch(state, { skillGroups: ['core'] }, 3), { status: 200 })
  assert.deepEqual(calls, [{ ns: 'matlab-agentic', patch: { skillGroups: ['core'] }, revision: 3 }])

  assert.equal((await applyConfigPatch(state, { statusRoute: false }, 3)).status, 400)
  assert.equal((await applyConfigPatch(state, 'nope', 3)).status, 400)
  assert.equal(calls.length, 1)
})

test('reports a missing settings service and a stale revision', async () => {
  const withoutSettings = fakeState({ ctx: fakeContext().ctx })
  assert.equal((await applyConfigPatch(withoutSettings, { skillGroups: [] }, 1)).status, 503)

  const settings = {
    update: async () => {
      const error = new Error('settings changed since revision 2')
      error.code = 'SETTINGS_CONFLICT'
      throw error
    },
  }
  const conflicted = fakeState({ ctx: fakeContext({ settings }).ctx })
  const outcome = await applyConfigPatch(conflicted, { skillGroups: [] }, 2)
  assert.equal(outcome.status, 409)
  assert.match(outcome.error, /changed since revision/u)
})

test('serves state, progress, config, and provision routes', async () => {
  const settings = { update: async () => {}, describe: () => [{ ns: 'matlab-agentic', revision: 1 }] }
  const webServer = {}
  const { ctx, registered } = fakeContext({ settings, webServer })
  const state = fakeState({ ctx })
  let provisioned = 0
  state.startProvisioning = async () => {
    provisioned += 1
    return { started: true, phase: 'provisioning', missing: ['tools'] }
  }

  mountPluginApi(state)
  assert.deepEqual(registered.map(route => route.path).sort(), Object.values(API_PATHS).sort())
  assert.ok(registered.every(route => route.kind === 'exact'))

  const byPath = path => registered.find(route => route.path === path)
  const stateResponse = await byPath(API_PATHS.state).resource(new Request('http://127.0.0.1/plugin/matlab/state'))
  assert.equal(stateResponse.status, 200)
  assert.equal((await stateResponse.json()).phase, 'ready')

  const progressResponse = await byPath(API_PATHS.progress).resource(new Request('http://127.0.0.1/plugin/matlab/progress'))
  assert.equal((await progressResponse.json()).stage, 'idle')

  const configResponse = await invoke(byPath(API_PATHS.config), {
    body: JSON.stringify({ patch: { provisionWaitMs: 5000 }, revision: 1 }),
  })
  assert.equal(configResponse.status, 200)
  assert.equal(configResponse.json.ok, true)

  const provisionResponse = await invoke(byPath(API_PATHS.provision), { body: '{}' })
  assert.equal(provisionResponse.status, 202)
  assert.equal(provisioned, 1)

  const wrongMethod = await invoke(byPath(API_PATHS.config), { method: 'GET' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.allow, 'POST')
})

test('reads and toggles one conversation’s temporary-disable state', async () => {
  const settings = { update: async () => {}, describe: () => [{ ns: 'matlab-agentic', revision: 1 }] }
  const { ctx, registered } = fakeContext({ settings, webServer: {} })
  const calls = []
  const state = fakeState({
    ctx,
    readSessionState: sessionId => sessionId === 's1'
      ? { status: 200, payload: { ok: true, sessionId, disabled: true, blank: true, available: true, locked: false } }
      : { status: 400, payload: { ok: false, error: 'sessionId is required' } },
    setSessionDisabled: async (sessionId, disabled) => {
      calls.push([sessionId, disabled])
      return {
        status: 200,
        payload: { ok: true, sessionId, disabled, blank: true, available: true, locked: false },
      }
    },
  })
  mountPluginApi(state)
  const read = registered.find(route => route.path === API_PATHS.session)
  const write = registered.find(route => route.path === API_PATHS.sessionToggle)
  assert.equal(typeof read.resource, 'function')
  assert.equal(typeof write.handler, 'function')

  const current = await read.resource(new Request('http://127.0.0.1/plugin/matlab/session?sessionId=s1'))
  assert.equal(current.status, 200)
  assert.deepEqual(await current.json(), {
    ok: true, sessionId: 's1', disabled: true, blank: true, available: true, locked: false,
  })

  const missing = await read.resource(new Request('http://127.0.0.1/plugin/matlab/session'))
  assert.equal(missing.status, 400)

  const changed = await invoke(write, { body: JSON.stringify({ sessionId: 's1', disabled: false }) })
  assert.equal(changed.status, 200)
  assert.equal(changed.json.disabled, false)
  assert.deepEqual(calls, [['s1', false]])
})

test('a host without the per-conversation manager answers 503 for its routes', async () => {
  const settings = { update: async () => {}, describe: () => [{ ns: 'matlab-agentic', revision: 1 }] }
  const { ctx, registered } = fakeContext({ settings, webServer: {} })
  mountPluginApi(fakeState({ ctx }))
  const read = await registered.find(route => route.path === API_PATHS.session)
    .resource(new Request('http://127.0.0.1/plugin/matlab/session?sessionId=s1'))
  assert.equal(read.status, 503)
  const write = await invoke(registered.find(route => route.path === API_PATHS.sessionToggle), {
    body: JSON.stringify({ sessionId: 's1', disabled: true }),
  })
  assert.equal(write.status, 503)
})

test('downloads the newest dependencies or deletes the local ones', async () => {
  const settings = { update: async () => {}, describe: () => [{ ns: 'matlab-agentic', revision: 1 }] }
  const { ctx, registered } = fakeContext({ settings, webServer: {} })
  const calls = []
  const state = fakeState({
    ctx,
    downloadDependencies: async () => {
      calls.push('download')
      return { started: true, phase: 'provisioning' }
    },
    removeDependencies: async () => {
      calls.push('remove')
      return { removed: true, artifacts: ['toolkit', 'server'] }
    },
  })
  mountPluginApi(state)
  const route = registered.find(entry => entry.path === API_PATHS.dependencies)
  assert.ok(route, 'the dependencies route must be registered')

  const download = await invoke(route, { body: JSON.stringify({ action: 'download' }) })
  assert.equal(download.status, 202)
  assert.equal(download.json.ok, true)

  const remove = await invoke(route, { body: JSON.stringify({ action: 'remove' }) })
  assert.equal(remove.status, 200)
  assert.deepEqual(remove.json.artifacts, ['toolkit', 'server'])

  const bad = await invoke(route, { body: JSON.stringify({ action: 'purge' }) })
  assert.equal(bad.status, 400)
  assert.deepEqual(calls, ['download', 'remove'])
})

test('cancels the running download, and says when there is none', async () => {
  const settings = { update: async () => {}, describe: () => [{ ns: 'matlab-agentic', revision: 1 }] }
  const { ctx, registered } = fakeContext({ settings, webServer: {} })
  const state = fakeState({
    ctx,
    cancelDependencies: async () => ({ cancelled: true }),
  })
  mountPluginApi(state)
  const route = registered.find(entry => entry.path === API_PATHS.cancel)
  assert.ok(route, 'the cancel route must be registered')

  const accepted = await invoke(route, { body: '{}' })
  assert.equal(accepted.status, 202)
  assert.equal(accepted.json.ok, true)
  assert.equal(accepted.json.cancelled, true)

  // Nothing to cancel is a refusal of the *request*, not a failed download: the
  // page shows the reason and the profile is untouched.
  state.cancelDependencies = async () => ({ cancelled: false, reason: 'no dependency download is running' })
  const refused = await invoke(route, { body: '{}' })
  assert.equal(refused.status, 409)
  assert.equal(refused.json.ok, false)
  assert.match(refused.json.reason, /no dependency download is running/u)
})

test('reports the proxy switch and the route the Host really uses', () => {
  const state = fakeState({
    status: {
      github: {
        mode: 'proxy',
        routes: ['http://192.168.6.1:38151'],
        trafficProxy: 'http://192.168.6.1:38151',
      },
    },
    config: {
      downloadMode: { get: () => 'proxy' },
      proxyUrl: { get: () => 'http://192.168.6.1:38151' },
    },
  })
  state.ctx = fakeContext().ctx
  const view = stateView(state)
  assert.equal(view.config.downloadMode, 'proxy')
  assert.equal(view.config.proxyUrl, 'http://192.168.6.1:38151')
  assert.equal(view.github.trafficProxy, 'http://192.168.6.1:38151')
  assert.deepEqual(view.github.routes, ['http://192.168.6.1:38151'])
})

test('mutations are handlers and reads are resources, the two carrier shapes', () => {
  const settings = { update: async () => {}, describe: () => [{ ns: 'matlab-agentic', revision: 1 }] }
  const { ctx, registered } = fakeContext({ settings, webServer: {} })
  mountPluginApi(fakeState({ ctx }))
  const byPath = path => registered.find(route => route.path === path)
  assert.equal(typeof byPath(API_PATHS.state).resource, 'function')
  assert.equal(typeof byPath(API_PATHS.progress).resource, 'function')
  // The carrier answers any method but GET/HEAD with its own 405 before a
  // resource runs, so a POST route must be a handler or it can never be called.
  for (const path of [API_PATHS.config, API_PATHS.provision, API_PATHS.update, API_PATHS.dependencies, API_PATHS.updateNotice]) {
    assert.equal(typeof byPath(path).handler, 'function', `${path} must be a handler`)
    assert.equal(byPath(path).resource, undefined, `${path} must not be a resource`)
  }
})

test('a mutation rejects the wrong content type, a foreign origin, and a missing body', async () => {
  const settings = { update: async () => {}, describe: () => [{ ns: 'matlab-agentic', revision: 1 }] }
  const { ctx, registered } = fakeContext({ settings, webServer: {} })
  mountPluginApi(fakeState({ ctx }))
  const config = registered.find(route => route.path === API_PATHS.config)

  const wrongType = await invoke(config, { body: '{}', headers: { 'content-type': 'text/plain' } })
  assert.equal(wrongType.status, 415)

  const crossOrigin = await invoke(config, {
    body: '{}',
    headers: { origin: 'https://evil.example', host: '127.0.0.1:3000' },
  })
  assert.equal(crossOrigin.status, 403)

  const malformed = await invoke(config, { body: '{' })
  assert.equal(malformed.status, 400)
  assert.match(malformed.json.error, /JSON/u)
})

test('a real HTTP POST reaches the handler through the carrier contract', async t => {
  const saved = []
  const settings = {
    update: async (ns, patch, revision) => {
      saved.push({ ns, patch, revision })
    },
    describe: () => [{ ns: 'matlab-agentic', revision: 4 }],
  }
  const { createServer } = await import('node:http')
  const { ctx, registered } = fakeContext({ settings, webServer: {} })
  mountPluginApi(fakeState({ ctx }))

  // The carrier's rule the plugin must live within: only GET/HEAD reaches a
  // resource; everything else reaches the handler (or its own 405 for a
  // resource). Reproducing it here is what makes a POST regression fail.
  const server = createServer((request, response) => {
    const route = registered.find(entry => entry.path === new URL(request.url, 'http://127.0.0.1').pathname)
    if (route === undefined) {
      response.writeHead(404)
      response.end()
      return
    }
    if (route.resource !== undefined) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { allow: 'GET, HEAD' })
        response.end()
        return
      }
      Promise.resolve(route.resource(new Request(`http://127.0.0.1${request.url}`, { method: request.method }))).then(async answer => {
        response.writeHead(answer.status, Object.fromEntries(answer.headers))
        response.end(Buffer.from(await answer.arrayBuffer()))
      }).catch(error => {
        response.writeHead(500)
        response.end(String(error))
      })
      return
    }
    void route.handler(request, response)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    // fetch keeps its socket in a pool; without this the close callback waits
    // on the idle keep-alive connection and the test never finishes.
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const base = `http://127.0.0.1:${server.address().port}`

  const read = await fetch(`${base}${API_PATHS.state}`)
  assert.equal(read.status, 200)
  assert.equal((await read.json()).revision, 4)

  const write = await fetch(`${base}${API_PATHS.config}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ patch: { disableTelemetry: true }, revision: 4 }),
  })
  assert.equal(write.status, 200)
  assert.deepEqual(await write.json(), { ok: true })
  assert.deepEqual(saved, [{ ns: 'matlab-agentic', patch: { disableTelemetry: true }, revision: 4 }])

  const wrongMethod = await fetch(`${base}${API_PATHS.config}`)
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'POST')
})

test('skips the routes when the profile has no web server', () => {
  const state = fakeState({ ctx: fakeContext().ctx })
  assert.equal(mountPluginApi(state), undefined)
})

test('a check reports both artifacts without downloading anything', async () => {
  const webServer = {}
  const { ctx, registered } = fakeContext({ webServer })
  const state = fakeState({ ctx })
  const check = {
    checkedAt: 1,
    server: { installed: true, current: 'v0.16.0', latest: 'v0.17.0', outdated: true },
    toolkit: { installed: true, current: '1234567', latest: '89abcde', outdated: true },
  }
  let checks = 0
  state.checkDependencies = async () => {
    checks += 1
    return check
  }
  mountPluginApi(state)
  const route = registered.find(entry => entry.path === API_PATHS.update)
  const response = await invoke(route, { body: JSON.stringify({ check: true }) })
  assert.equal(response.status, 200)
  const body = response.json
  assert.equal(body.server.outdated, true)
  assert.equal(body.toolkit.latest, '89abcde')
  assert.equal(checks, 1)
})

test('an update starts the replacement and reports it as accepted', async () => {
  const webServer = {}
  const { ctx, registered } = fakeContext({ webServer })
  const state = fakeState({ ctx })
  state.updateDependencies = async () => ({ started: true, check: { checkedAt: 1 } })
  mountPluginApi(state)
  const route = registered.find(entry => entry.path === API_PATHS.update)
  const response = await invoke(route, { body: '{}' })
  assert.equal(response.status, 202)
  assert.equal(response.json.started, true)

  const wrongMethod = await invoke(route, { method: 'GET' })
  assert.equal(wrongMethod.status, 405)
})

test('state carries the last update check and the progress kind', () => {
  const state = fakeState({ ctx: fakeContext().ctx })
  state.updates = {
    checkedAt: 2,
    server: { installed: true, current: 'v0.16.0', latest: 'v0.16.0', outdated: false },
    toolkit: { installed: true, current: '1234567', latest: '1234567', outdated: false },
  }
  state.progress = { kind: 'update', active: true, stage: 'download', bytes: 1, totalBytes: 2, startedAt: 1 }
  const view = stateView(state)
  assert.deepEqual(view.updates, state.updates)
  assert.equal(view.progress.kind, 'update')
  assert.equal(view.progress.percent, 50)
})
test('waits for the web carrier when it is mounted after the plugin', async () => {
  // The production symptom: activation happens before webServer exists, so a
  // plain ctx.get('webServer') check registers nothing and the page sees 404.
  const pending = []
  const state = fakeState({})
  state.ctx = {
    get: () => undefined,
    inject: (deps, callback) => {
      pending.push({ deps, callback })
    },
    effect: factory => factory(),
  }
  mountPluginApi(state)
  assert.equal(pending.length, 1, 'the plugin must inject the carrier instead of giving up')
  assert.deepEqual(pending[0].deps, ['webServer'])

  const registered = []
  const webServer = {
    register: route => {
      registered.push(route)
      return () => {}
    },
  }
  pending[0].callback({
    webServer,
    effect: factory => factory(),
  })

  assert.deepEqual(registered.map(route => route.path).sort(), Object.values(API_PATHS).sort())
  const response = await registered.find(route => route.path === API_PATHS.state).resource(new Request(`http://127.0.0.1${API_PATHS.state}`))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).plugin, 'dsh-matlab')
})

test('disposes its routes with the carrier', async () => {
  const registered = []
  const disposed = []
  const webServer = {
    register: route => {
      registered.push(route)
      return () => disposed.push(route.path)
    },
  }
  let cleanup
  const state = fakeState({})
  state.ctx = {
    get: () => webServer,
    effect: factory => {
      cleanup = factory()
      return cleanup
    },
  }
  mountPluginApi(state)
  assert.equal(registered.length, Object.values(API_PATHS).length)
  cleanup()
  assert.equal(disposed.length, Object.values(API_PATHS).length)
})

test('resets the MCP connection through its own route', async () => {
  const calls = []
  const state = fakeState({
    resetConnection: async () => {
      calls.push('reset')
      return { reset: true, phase: 'ready', server: { path: 'C:\\bin\\matlab-mcp-server.exe' } }
    },
  })
  const context = fakeContext({ webServer: {} })
  state.ctx = context.ctx
  mountPluginApi(state)

  const route = context.registered.find(entry => entry.path === API_PATHS.reset)
  assert.ok(route, 'the reset route must be registered')
  const result = await invoke(route, { body: '{}' })
  assert.equal(result.status, 200)
  assert.equal(result.json.ok, true)
  assert.equal(result.json.reset, true)
  assert.equal(result.json.phase, 'ready')
  assert.deepEqual(calls, ['reset'])
})

test('a reset that cannot run reports the Host reason', async () => {
  const state = fakeState({
    resetConnection: async () => ({ reset: false, reason: 'a dependency download is running' }),
  })
  const context = fakeContext({ webServer: {} })
  state.ctx = context.ctx
  mountPluginApi(state)

  const route = context.registered.find(entry => entry.path === API_PATHS.reset)
  const result = await invoke(route, { body: '{}' })
  assert.equal(result.status, 409)
  assert.equal(result.json.ok, false)
  assert.match(result.json.error, /download/u)
})

test('a pending automatic-update notice reaches the client through progress until its matching id is acknowledged', async () => {
  const { ctx, registered } = fakeContext({ webServer: {} })
  const state = fakeState({ ctx })
  state.status.bundleSync = {
    key: 'win32-x64',
    installed: [],
    updated: [{ artifact: 'server', from: 'v0.17.0', to: 'v0.18.0' }],
    skipped: [],
    failed: [],
  }
  state.dependencyNotice = {
    id: 'auto-update-1',
    updatedAt: '2026-12-30T10:00:00.000Z',
    items: [
      { artifact: 'server', from: 'v0.17.0', to: 'v0.18.0' },
      { artifact: 'matlab-toolkit', from: null, to: 'MATK-2026.12.b' },
    ],
    acknowledged: false,
  }
  mountPluginApi(state)
  const progressRoute = registered.find(entry => entry.path === API_PATHS.progress)
  const ackRoute = registered.find(entry => entry.path === API_PATHS.updateNotice)

  let progress = await (await progressRoute.resource(new Request(`http://127.0.0.1${API_PATHS.progress}`))).json()
  assert.deepEqual(progress.autoUpdate, {
    id: 'auto-update-1',
    updatedAt: '2026-12-30T10:00:00.000Z',
    items: [
      { artifact: 'server', from: 'v0.17.0', to: 'v0.18.0' },
      { artifact: 'matlab-toolkit', from: null, to: 'MATK-2026.12.b' },
    ],
  })
  assert.deepEqual(stateView(state).bundleSync, state.status.bundleSync)

  const missingId = await invoke(ackRoute, { body: '{}' })
  assert.equal(missingId.status, 400)
  const stale = await invoke(ackRoute, { body: JSON.stringify({ id: 'older-notice' }) })
  assert.equal(stale.status, 409)
  assert.equal(stale.json.acknowledged, false)
  assert.equal(state.dependencyNotice.acknowledged, false)

  const accepted = await invoke(ackRoute, { body: JSON.stringify({ id: 'auto-update-1' }) })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.json.acknowledged, true)
  progress = await (await progressRoute.resource(new Request(`http://127.0.0.1${API_PATHS.progress}`))).json()
  assert.equal(progress.autoUpdate, null)
  assert.equal(state.dependencyNotice.acknowledged, true)

  state.dependencyNotice = undefined
  assert.equal(updateNoticeView(state), null)
  const none = await invoke(ackRoute, { body: '{}' })
  assert.equal(none.status, 200)
  assert.equal(none.json.acknowledged, false)
})

test('a Host without the reset operation refuses it instead of answering ok', async () => {
  const state = fakeState()
  const context = fakeContext({ webServer: {} })
  state.ctx = context.ctx
  mountPluginApi(state)

  const route = context.registered.find(entry => entry.path === API_PATHS.reset)
  const result = await invoke(route, { body: '{}' })
  assert.equal(result.status, 503)
  assert.match(result.json.error, /cannot reset/u)
})
