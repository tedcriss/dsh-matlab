/**
 * Plugin configuration schema.
 *
 * Every deployment-varying choice is a validated field, so a profile can set
 * it in `cordis.patch.yml` or through the settings form. Volatile fields are
 * the ones a user retargets without reinstalling the package.
 *
 * @module dsh-matlab/config
 */

import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_AGENT_NAME, DEFAULT_SERVER_NAME, DEFAULT_TOOL_CALL_TIMEOUT_MS } from './options.js'

export { PLUGIN_ID, resolveOptions } from './options.js'

/**
 * Default display mode for this host.
 *
 * A MATLAB desktop is a window on the machine running the server. On Linux that
 * is usually a headless host — a server, a container, a build box — where nothing
 * can show it, so the default there is `nodesktop`; while the `desktop` default
 * stays right on the two platforms where the agent and MATLAB share a screen.
 * This is resolved once, where the schema is built, because the schema describes
 * one host rather than a value a page could pick per call.
 */
export const DEFAULT_DISPLAY_MODE = process.platform === 'linux' ? 'nodesktop' : 'desktop'

/** A platform-correct MATLAB root example for the field description. */
export const DEFAULT_MATLAB_ROOT_EXAMPLE = process.platform === 'win32'
  ? 'C:\\Program Files\\MATLAB\\R2025b'
  : process.platform === 'darwin'
    ? '/Applications/MATLAB_R2025b.app'
    : '/usr/local/MATLAB/R2025b'

export const Config = Schema.object({
  // ---- Tool binding -------------------------------------------------------
  serverName: Schema.string()
    .default(DEFAULT_SERVER_NAME)
    .volatile()
    .description('MCP namespace; tools appear as mcp__<serverName>__<tool>.'),
  toolCallTimeoutMs: Schema.number()
    .default(DEFAULT_TOOL_CALL_TIMEOUT_MS)
    .volatile()
    .description('Per-call timeout for MATLAB tools in milliseconds.'),
  agentName: Schema.string()
    .default(DEFAULT_AGENT_NAME)
    .volatile()
    .description('Name MATLAB shows for the agent behind the MCP connection, for example in "… is connected to MATLAB …".'),
  failOnStartupError: Schema.boolean()
    .default(false)
    .description('Reject plugin activation when the MATLAB tool connection fails.'),

  // ---- MATLAB target ------------------------------------------------------
  matlabRoot: Schema.string()
    .default('')
    .volatile()
    .description(`MATLAB installation root, for example ${DEFAULT_MATLAB_ROOT_EXAMPLE}. Empty discovers it.`),
  displayMode: Schema.union([Schema.const('desktop'), Schema.const('nodesktop')])
    .default(DEFAULT_DISPLAY_MODE)
    .volatile()
    .description('Whether MATLAB starts with its desktop. Defaults to nodesktop on Linux, where the server usually has no screen.'),
  sessionMode: Schema.union([Schema.const('auto'), Schema.const('existing'), Schema.const('new')])
    .default('auto')
    .volatile()
    .description('Connect to a shared MATLAB session (shareMATLABSession) or start a new one.'),
  initialWorkingFolder: Schema.string()
    .default('')
    .volatile()
    .description('Folder MATLAB starts in. Empty uses the DSH working directory.'),
  useWorkspaceFolder: Schema.boolean()
    .default(false)
    .volatile()
    .description('Use the calling conversation\'s working folder for each MATLAB call instead of initialWorkingFolder.'),
  initializeMatlabOnStartup: Schema.boolean()
    .default(false)
    .volatile()
    .description('Start MATLAB as soon as the MCP server starts instead of on the first tool call.'),
  disableTelemetry: Schema.boolean()
    .default(true)
    .volatile()
    .description('Pass --disable-telemetry=true to the MATLAB MCP Server. On by default: this connector sends nothing to MathWorks unless the user opts in.'),

  // ---- MATLAB MCP Server --------------------------------------------------
  mcpServerPath: Schema.string()
    .default('')
    .volatile()
    .description('Path to the matlab-mcp-server executable. Empty discovers or downloads it.'),
  toolLoading: Schema.union([Schema.const('eager'), Schema.const('on-demand')])
    .default('eager')
    .volatile()
    .description('How the MATLAB tools enter the tool list: eager registers every tool, on-demand lists them in the prompt and loads each one with mcp__<serverName>__load_tools.'),
  startupTimeoutMs: Schema.number()
    .default(0)
    .volatile()
    .description('Budget in milliseconds for one connection attempt, tool discovery included. 0 leaves the attempt unbounded, which is right when initializeMatlabOnStartup waits for a cold MATLAB.'),
  autoProvision: Schema.boolean()
    .default(true)
    .volatile()
    .description('Download the MATLAB MCP Server binary and the newest releases of the MATLAB and Simulink Agentic Toolkits when absent.'),

  // ---- Download mode ------------------------------------------------------
  downloadMode: Schema.union([Schema.const('direct'), Schema.const('prefix'), Schema.const('proxy')])
    .volatile()
    .description('How GitHub downloads reach github.com: direct (no intermediary), prefix (prepend one HTTPS acceleration prefix), or proxy (tunnel through the configured proxy).'),
  githubProxy: Schema.string()
    .default('')
    .volatile()
    .description('The one HTTPS GitHub acceleration prefix used in prefix mode, for example https://gh-proxy.com. A legacy comma-separated value is reduced to its first prefix; no other route is tried.'),
  useProxy: Schema.boolean()
    .default(false)
    .volatile()
    .description('Legacy switch kept so older profiles keep loading. Set downloadMode to "proxy" instead.'),
  proxyUrl: Schema.string()
    .default('')
    .volatile()
    .description('Proxy address used in proxy mode: http://host:port, https://host:port or socks5://host:port, optionally with user:password@ in front. GitHub is reached directly through it.'),
  downloadRegion: Schema.union([Schema.const('auto'), Schema.const('china'), Schema.const('global')])
    .default('auto')
    .volatile()
    .description('Legacy region setting kept so older profiles keep loading. It no longer selects routes; choose downloadMode instead.'),
  provisionTimeoutMs: Schema.number()
    .default(600_000)
    .volatile()
    .description('Budget in milliseconds for one first-time transfer (binary download or toolkit archive).'),
  provisionWaitMs: Schema.number()
    .default(0)
    .volatile()
    .description('How long activation may wait for a first-time fetch in milliseconds. 0 fetches in the background, so startup is never held by the download.'),

  // ---- Toolkit skills -----------------------------------------------------
  toolkitRoots: Schema.array(Schema.string())
    .default([])
    .volatile()
    .description('Toolkit folders to read skills from instead of the releases the plugin installs under the DSH home. When set, activation does not download toolkits; the Settings page still can.'),
  skillGroups: Schema.array(Schema.string())
    .default([])
    .volatile()
    .description('Skill groups to load, written as <kind>:<name> (for example simulink:signal-processing). Empty loads every group; a bare name matches that group in every toolkit.'),
  disableMatlabSkills: Schema.boolean()
    .default(false)
    .volatile()
    .description('Load nothing from the MATLAB Agentic Toolkit: no skill groups and no MCP tool extension, and hide its skill names from external MathWorks links. The shared MCP Server stays only while Simulink or explicit extensionFiles remain enabled; files on disk stay.'),
  disableSimulinkSkills: Schema.boolean()
    .default(false)
    .volatile()
    .description('Load nothing from the Simulink Agentic Toolkit: no skill groups and no MCP tool extension, and hide its skill names from external MathWorks links. The shared MCP Server stays only while MATLAB or explicit extensionFiles remain enabled; files on disk stay.'),
  extensionFiles: Schema.array(Schema.string())
    .default([])
    .volatile()
    .description('Extra MCP tool definition files passed as --extension-file.'),
  watchSkills: Schema.boolean()
    .default(true)
    .volatile()
    .description('Reload the skill catalog when the toolkit changes on disk.'),

  // ---- Diagnostics --------------------------------------------------------
  probe: Schema.boolean()
    .default(true)
    .description('Probe the MCP server before connecting so failures are reported with a cause.'),
  probeTimeoutMs: Schema.number()
    .default(20_000)
    .description('Budget for one startup probe in milliseconds.'),
  statusRoute: Schema.boolean()
    .default(true)
    .description('Serve GET /plugin/matlab/status with the resolved connectivity state.'),
})
