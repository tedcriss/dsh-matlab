import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveOptions } from '../lib/options.js'

function baseConfig(overrides = {}) {
  return {
    serverName: 'matlab',
    agentName: 'DeepSeek',
    toolCallTimeoutMs: 600_000,
    failOnStartupError: false,
    matlabRoot: '',
    displayMode: 'desktop',
    sessionMode: 'auto',
    initialWorkingFolder: '',
    useWorkspaceFolder: false,
    initializeMatlabOnStartup: false,
    disableTelemetry: false,
    mcpServerPath: '',
    toolLoading: 'eager',
    startupTimeoutMs: 0,
    autoProvision: true,
    githubProxy: '',
    downloadRegion: 'auto',
    provisionTimeoutMs: 600_000,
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

test('treats an empty string as "discover it", not as a value', () => {
  const options = resolveOptions(baseConfig())
  assert.equal(options.matlabRoot, undefined)
  assert.equal(options.mcpServerPath, undefined)
  assert.equal(options.initialWorkingFolder, undefined)
  assert.equal(options.useWorkspaceFolder, false)
  assert.equal(resolveOptions(baseConfig({ useWorkspaceFolder: true })).useWorkspaceFolder, true)
})

test('keeps a non-boolean workspace flag off instead of trusting it', () => {
  assert.equal(resolveOptions(baseConfig({ useWorkspaceFolder: 'yes' })).useWorkspaceFolder, false)
})

test('trims whitespace-only settings to absence', () => {
  const options = resolveOptions(baseConfig({ matlabRoot: '   ' }))
  assert.equal(options.matlabRoot, undefined)
})

test('keeps real values and trims them', () => {
  const options = resolveOptions(baseConfig({
    matlabRoot: ' /opt/MATLAB/R2025b ',
    skillGroups: [' matlab-core ', ''],
    extensionFiles: [' /tools/a.json '],
    toolkitRoots: [' /srv/toolkit '],
  }))
  assert.equal(options.matlabRoot, '/opt/MATLAB/R2025b')
  assert.deepEqual(options.skillGroups, ['matlab-core'])
  assert.deepEqual(options.extensionFiles, ['/tools/a.json'])
  assert.deepEqual(options.toolkitRoots, ['/srv/toolkit'])
})

test('unwraps volatile fields instead of ignoring the live value', () => {
  // A `.volatile()` field arrives as an object exposing get(); reading it as a
  // plain value would silently drop the user's setting.
  const volatile = current => ({ get: () => current })
  const options = resolveOptions(baseConfig({
    matlabRoot: volatile('C:\\MATLAB\\R2025b'),
    skillGroups: volatile(['matlab-core', 'signal-processing']),
    sessionMode: volatile('existing'),
    probe: volatile(false),
  }))
  assert.equal(options.matlabRoot, 'C:\\MATLAB\\R2025b')
  assert.deepEqual(options.skillGroups, ['matlab-core', 'signal-processing'])
  assert.equal(options.sessionMode, 'existing')
  assert.equal(options.probe, false)
})

test('rejects a duplicated group name', () => {
  assert.throws(() => resolveOptions(baseConfig({ skillGroups: ['core', 'core'] })), /more than once/u)
})

test('normalizes a githubProxy prefix and rejects one it cannot use', () => {
  assert.equal(resolveOptions(baseConfig()).githubProxy, undefined)
  assert.equal(
    resolveOptions(baseConfig({ githubProxy: ' https://gh-proxy.com/ ' })).githubProxy,
    'https://gh-proxy.com',
  )
  // A configured prefix is a statement the plugin can check, so a broken one
  // must fail activation instead of quietly downloading direct.
  for (const broken of ['http://gh-proxy.com', 'ftp://mirror.example', 'https://user:pw@mirror.example', 'https://mirror.example/?a=1']) {
    assert.throws(() => resolveOptions(baseConfig({ githubProxy: broken })), /githubProxy must be a single HTTPS prefix/u)
  }
  assert.throws(() => resolveOptions(baseConfig({ githubProxy: 'not a url' })), /githubProxy must be a single HTTPS prefix/u)
})

test('keeps only the first prefix of a legacy list, with no list left to fall back through', () => {
  const options = resolveOptions(baseConfig({ githubProxy: 'https://gh-proxy.com, https://ghfast.top/' }))
  assert.equal(options.githubProxy, 'https://gh-proxy.com')
  assert.equal(options.githubProxies, undefined)
  assert.equal(options.downloadMode, 'prefix')
})

test('resolves direct, prefix and proxy modes, with the legacy fields only as a migration', () => {
  assert.equal(resolveOptions(baseConfig()).downloadMode, 'direct')
  assert.equal(resolveOptions(baseConfig({ downloadRegion: 'china' })).downloadMode, 'direct')
  assert.equal(resolveOptions(baseConfig({ githubProxy: 'https://gh-proxy.com' })).downloadMode, 'prefix')
  assert.equal(
    resolveOptions(baseConfig({ useProxy: true, proxyUrl: ' socks5://127.0.0.1:1080 ' })).downloadMode,
    'proxy',
  )

  // An explicit mode always wins, even when the hidden legacy fields still
  // hold values from an earlier release.
  const direct = resolveOptions(baseConfig({
    downloadMode: 'direct',
    githubProxy: 'https://gh-proxy.com',
    useProxy: true,
    proxyUrl: 'http://127.0.0.1:8080',
  }))
  assert.equal(direct.downloadMode, 'direct')
  assert.equal(direct.proxy, undefined, 'the proxy is parsed only in proxy mode')
  const prefix = resolveOptions(baseConfig({
    downloadMode: 'prefix',
    githubProxy: 'https://gh-proxy.com',
    useProxy: true,
    proxyUrl: 'http://127.0.0.1:8080',
  }))
  assert.equal(prefix.downloadMode, 'prefix')
  assert.equal(prefix.proxy, undefined)
})

test('turns the proxy mode into a parsed transport, and only in that mode', () => {
  const direct = resolveOptions(baseConfig({ proxyUrl: 'http://127.0.0.1:8080' }))
  assert.equal(direct.downloadMode, 'direct')
  assert.equal(direct.proxy, undefined, 'an address in the form is not a decision to use it')
  assert.equal(direct.proxyUrl, 'http://127.0.0.1:8080', 'the stored address stays readable for the page')

  const on = resolveOptions(baseConfig({ downloadMode: 'proxy', proxyUrl: ' socks5://127.0.0.1:1080 ' }))
  assert.equal(on.downloadMode, 'proxy')
  assert.deepEqual(on.proxy, { protocol: 'socks5:', host: '127.0.0.1', port: 1080 })
  assert.equal(on.proxyUrl, 'socks5://127.0.0.1:1080')
})

test('refuses a selected mode that names no usable prefix or proxy', () => {
  // The mode and the address are one decision: saving half of it would leave
  // a setting that cannot download anything.
  assert.throws(
    () => resolveOptions(baseConfig({ downloadMode: 'prefix' })),
    /githubProxy must be set when downloadMode is "prefix"/u,
  )
  assert.throws(
    () => resolveOptions(baseConfig({ downloadMode: 'proxy' })),
    /proxyUrl must be set when downloadMode is "proxy"/u,
  )
  assert.throws(
    () => resolveOptions(baseConfig({ downloadMode: 'proxy', proxyUrl: '   ' })),
    /proxyUrl must be set when downloadMode is "proxy"/u,
  )
  for (const broken of ['127.0.0.1:8080', 'socks4://h:1080', 'http://h:1/path', 'not a url']) {
    assert.throws(
      () => resolveOptions(baseConfig({ downloadMode: 'proxy', proxyUrl: broken })),
      /proxyUrl must be an http:\/\/, https:\/\/ or socks5:\/\/ address/u,
      `accepted ${broken}`,
    )
  }
})

test('names the agent MATLAB displays, and rejects a name that could break the greeting', () => {
  assert.equal(resolveOptions(baseConfig()).agentName, 'DeepSeek')
  assert.equal(resolveOptions(baseConfig({ agentName: '  DeepSeek Harness  ' })).agentName, 'DeepSeek Harness')
  assert.equal(resolveOptions(baseConfig({ agentName: '' })).agentName, 'DeepSeek')
  assert.throws(() => resolveOptions(baseConfig({ agentName: 'two\nlines' })), /single line of at most 80 characters/u)
  assert.throws(() => resolveOptions(baseConfig({ agentName: 'x'.repeat(81) })), /single line of at most 80 characters/u)
})

test('bounds a first-time transfer with a positive budget', () => {
  assert.equal(resolveOptions(baseConfig({ provisionTimeoutMs: undefined })).provisionTimeoutMs, 600_000)
  assert.equal(resolveOptions(baseConfig({ provisionTimeoutMs: 0 })).provisionTimeoutMs, 600_000)
  assert.equal(resolveOptions(baseConfig({ provisionTimeoutMs: 90_000 })).provisionTimeoutMs, 90_000)
})

test('keeps every default the schema supplies', () => {
  const options = resolveOptions(baseConfig())
  assert.equal(options.serverName, 'matlab')
  assert.equal(options.toolCallTimeoutMs, 600_000)
  assert.equal(options.toolLoading, 'eager')
  assert.equal(options.startupTimeoutMs, 0)
  assert.equal(options.displayMode, 'desktop')
  assert.equal(options.sessionMode, 'auto')
  assert.equal(options.autoProvision, true)
  assert.equal(options.watchSkills, true)
  assert.equal(options.probeTimeoutMs, 20_000)
})

test('keeps the two connection-shape values the MCP client understands', () => {
  assert.equal(resolveOptions(baseConfig({ toolLoading: 'on-demand' })).toolLoading, 'on-demand')
  // Anything the schema cannot have produced falls back to the eager default
  // rather than reaching the client as an unknown mode.
  assert.equal(resolveOptions(baseConfig({ toolLoading: 'sometimes' })).toolLoading, 'eager')
  // An unset or nonsensical budget means "no whole-attempt deadline", which is
  // the only safe answer when the server wait includes a cold MATLAB start.
  assert.equal(resolveOptions(baseConfig({ startupTimeoutMs: undefined })).startupTimeoutMs, 0)
  assert.equal(resolveOptions(baseConfig({ startupTimeoutMs: -1 })).startupTimeoutMs, 0)
  assert.equal(resolveOptions(baseConfig({ startupTimeoutMs: 45_000 })).startupTimeoutMs, 45_000)
})
