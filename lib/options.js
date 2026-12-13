/**
 * Normalize raw plugin configuration.
 *
 * Kept free of the schema module so the binding logic can be exercised without
 * the DSH runtime packages installed.
 *
 * A field declared `.volatile()` reaches `apply` as a wrapper whose `get()`
 * returns the live value; reading it directly would silently ignore a user's
 * setting. {@link readField} unwraps both kinds so the resolver never has to
 * know which fields are volatile.
 *
 * @module dsh-matlab/options
 */

import { splitGithubProxies } from './github.js'
import { parseProxyUrl } from './proxy.js'

/** Stable Cordis entry id used by `cordis.patch.yml` and settings forms. */
export const PLUGIN_ID = 'matlab-agentic'

/** MCP server namespace; MATLAB's own docs call the server `matlab`. */
export const DEFAULT_SERVER_NAME = 'matlab'

/** Name MATLAB displays for the agent behind the MCP connection. */
export const DEFAULT_AGENT_NAME = 'DeepSeek'

/** MATLAB tool calls run simulations and test suites, so the DSH default of 60 s is too short. */
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 600_000

/** A first-time transfer runs off the boot path, so this bounds a background job rather than a start. */
export const DEFAULT_PROVISION_TIMEOUT_MS = 600_000

/**
 * Read one configuration field, unwrapping a volatile value.
 * @param input - plain value or volatile wrapper.
 * @returns the current value.
 */
function readField(input) {
  if (input !== null && typeof input === 'object' && typeof input.get === 'function') return input.get()
  return input
}

/**
 * Normalize raw config into the shape the resolver consumes.
 * Empty strings and empty arrays mean "discover it", not "use the empty value".
 * @param config - schema-validated plugin config.
 * @returns normalized options with explicit absence.
 */
export function resolveOptions(config) {
  const value = name => readField(config[name])
  const text = name => {
    const current = value(name)
    return typeof current === 'string' && current.trim().length > 0 ? current.trim() : undefined
  }
  const list = name => (value(name) ?? []).map(entry => entry.trim()).filter(entry => entry.length > 0)
  const groups = list('skillGroups')
  const duplicates = groups.filter((name, index) => groups.indexOf(name) !== index)
  if (duplicates.length > 0) {
    throw new Error(`matlab-agentic: skillGroups lists ${duplicates.join(', ')} more than once`)
  }
  const rawProxy = text('githubProxy')
  const githubProxies = rawProxy === undefined ? [] : splitGithubProxies(rawProxy)
  const githubProxy = githubProxies[0]
  if (rawProxy !== undefined && githubProxies.length === 0) {
    // A configured prefix is a statement this plugin can check, so a broken one
    // fails activation with the fix instead of quietly downloading direct.
    throw new Error(
      `matlab-agentic: githubProxy must be one or more HTTPS prefixes without credentials or query, `
      + `separated by commas, for example https://gh-proxy.com or https://gh-proxy.com, https://ghfast.top (got ${rawProxy})`,
    )
  }
  const agentName = text('agentName') ?? DEFAULT_AGENT_NAME
  if (/[\u0000-\u001f\u007f]/u.test(agentName) || [...agentName].length > 80) {
    throw new Error('matlab-agentic: agentName must be a single line of at most 80 characters')
  }
  // The proxy switch is an either/or decision with the acceleration prefixes:
  // a proxy replaces the route the bytes take, while a prefix replaces the host
  // they are asked from, and DSH would be sending one download through two
  // unrelated mechanisms. So the switch demands an address and the address is
  // validated here, where the user can still fix it.
  const useProxy = value('useProxy') === true
  const proxyText = text('proxyUrl')
  const proxy = useProxy ? parseProxyUrl(proxyText) : undefined
  if (useProxy && proxyText === undefined) {
    throw new Error(
      'matlab-agentic: proxyUrl must be set when useProxy is on, '
      + 'for example http://127.0.0.1:8080 or socks5://127.0.0.1:1080',
    )
  }
  if (useProxy && proxy === undefined) {
    throw new Error(
      `matlab-agentic: proxyUrl must be an http://, https:// or socks5:// address with a host and port, `
      + `for example http://127.0.0.1:8080 (got ${String(proxyText)})`,
    )
  }
  const timeout = value('provisionTimeoutMs')
  const wait = value('provisionWaitMs')
  const startupTimeout = value('startupTimeoutMs')
  return {
    serverName: value('serverName'),
    agentName,
    toolCallTimeoutMs: value('toolCallTimeoutMs'),
    failOnStartupError: value('failOnStartupError'),
    matlabRoot: text('matlabRoot'),
    displayMode: value('displayMode'),
    sessionMode: value('sessionMode'),
    initialWorkingFolder: text('initialWorkingFolder'),
    useWorkspaceFolder: value('useWorkspaceFolder') === true,
    initializeMatlabOnStartup: value('initializeMatlabOnStartup'),
    disableTelemetry: value('disableTelemetry'),
    mcpServerPath: text('mcpServerPath'),
    toolLoading: value('toolLoading') === 'on-demand' ? 'on-demand' : 'eager',
    // 0 is "no whole-attempt deadline": the MCP client omits the field then.
    startupTimeoutMs: typeof startupTimeout === 'number' && Number.isFinite(startupTimeout) && startupTimeout > 0
      ? startupTimeout
      : 0,
    autoProvision: value('autoProvision'),
    githubProxy,
    githubProxies,
    downloadRegion: value('downloadRegion') ?? 'auto',
    useProxy,
    proxyUrl: proxyText,
    // The parsed address the transport needs; `undefined` when the switch is
    // off, so nothing downstream has to ask twice whether to use it.
    proxy,
    provisionTimeoutMs: typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
      ? timeout
      : DEFAULT_PROVISION_TIMEOUT_MS,
    provisionWaitMs: typeof wait === 'number' && Number.isFinite(wait) && wait > 0 ? wait : 0,
    toolkitRoots: list('toolkitRoots'),
    skillGroups: groups,
    disableMatlabSkills: value('disableMatlabSkills') === true,
    disableSimulinkSkills: value('disableSimulinkSkills') === true,
    extensionFiles: list('extensionFiles'),
    watchSkills: value('watchSkills'),
    probe: value('probe'),
    probeTimeoutMs: value('probeTimeoutMs'),
    statusRoute: value('statusRoute'),
  }
}
