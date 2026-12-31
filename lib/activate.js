/**
 * The binding itself: resolve MathWorks artifacts, mount DSH transports.
 *
 * This module deliberately imports no DSH runtime package. The two transports
 * are loaded through {@link DEFAULT_TOOLS}, which a test can replace, so the
 * binding is exercised without the installed runtime.
 *
 * The plugin owns its dependencies. `$DSH_HOME/matlab` is the only place they
 * live: nothing is read from `~/.matlab/agentic-toolkits`, so a machine with a
 * MathWorks installer install does not silently supply a second copy. Missing
 * artifacts are fetched, and newer ones can be requested from the Settings page
 * ({@link updateDependencies}).
 *
 * A first-time fetch is the one thing that must not happen on the boot path:
 * DSH Desktop fails a host that has not started within 60 seconds, while the
 * MATLAB MCP Server release asset is 19.9 MB and the toolkit is a release
 * archive of its own. So activation mounts whatever already exists, and when an
 * artifact is missing it starts the fetch in the background — reporting progress
 * over {@link module:dsh-matlab/api} for the GUI's progress dialog — and
 * mounts that half when the fetch lands ({@link provision}).
 *
 * Settings are live. DSH commits volatile fields without restarting the plugin,
 * so this module listens for `loader/volatile-update` and remounts the halves a
 * change affects ({@link remount}); the Settings page writes through the same
 * `settings` service, so a change made in `cordis.patch.yml` behaves identically.
 *
 * @module dsh-matlab/activate
 */

import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdir, rm, stat } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { mountPluginApi, mountWhenWebServer } from './api.js'
import { syncBundledDependencies } from './bundled.js'
import { ELECTRON_RUN_AS_NODE } from './mcp-bridge.js'
import { buildMcpServerArgs, serverEnvironment } from './args.js'
import { resolveDownloadRoute, routeLabel } from './github.js'
import { directFetch, throwIfAborted } from './http.js'
import { downloadHint } from './download-hint.js'
import { discoverMatlabRoot } from './matlab-root.js'
import { ensureMcpServer, findMcpServer, serverVersion, updateMcpServer } from './mcp-binary.js'
import { DEFAULT_AGENT_NAME, PLUGIN_ID, resolveOptions } from './options.js'
import { probeMcpServer } from './probe.js'
import { installToolkit, readToolkitRelease, TOOLKIT_KINDS, TOOLKIT_SOURCES, toolkitDirectory, updateToolkit } from './provision.js'
import { createProxyFetch } from './proxy.js'
import { binaryFileName } from './release.js'
import { installSessionToggles, SESSION_TOGGLES_FILE, SessionToggleStore } from './session-toggle.js'
import { collectDisabledSkillNames, externalMathWorksSkillNames, installGlobalSkillGuard } from './skill-guard.js'
import { countSkills, discoverToolkits, groupId, selectSkillGroups } from './toolkit.js'
import { formatVersion, isNewer, latestRelease, latestServerRelease, parseVersion } from './updates.js'
import { PACKAGE_NAME, readVersion } from './version.js'

/** Provider name the MATLAB skill catalog registers under. */
const SKILL_PROVIDER_NAME = 'matlab'

/** The stdio bridge that names the agent to MATLAB (see mcp-bridge.js). */
const BRIDGE_SCRIPT = fileURLToPath(new URL('./mcp-bridge.js', import.meta.url))

/** HTTP path serving the resolved connectivity state. */
export const STATUS_PATH = '/plugin/matlab/status'

/** Transports and platform seams; tests replace entries to run without the runtime. */
export const DEFAULT_TOOLS = {
  loadSkillProvider: () => import('@deepseek-ai/dsh-skill-filesystem'),
  loadMcpClient: () => import('@deepseek-ai/dsh-mcp-client'),
  discoverMatlabRoot,
  findMcpServer,
  ensureMcpServer,
  updateMcpServer,
  serverVersion,
  probeMcpServer,
  installToolkit,
  updateToolkit,
  readToolkitRelease,
  countSkills,
  resolveDownloadRoute,
  directFetch,
  // Compare the plugin-managed dependencies with the package bundle and bring
  // older copies up to date before discovery. Kept injectable so a test can
  // prove activation does not depend on a real release bundle.
  syncBundledDependencies,
  // The transport a configured proxy uses. Injectable so a test can activate
  // with the Proxy switch on without opening a socket.
  createProxyFetch,
  latestServerRelease,
  latestToolkitRelease: (kind, options) => latestRelease({
    ...options,
    slug: toolkitSource(kind).slug,
    label: toolkitSource(kind).displayName,
  }),
}

/**
 * The install source of one toolkit kind, with a message a log can carry.
 * @param kind - `matlab` or `simulink`.
 * @returns the source record.
 */
function toolkitSource(kind) {
  const source = TOOLKIT_SOURCES[kind]
  if (source === undefined) throw new Error(`matlab-agentic: unknown toolkit kind ${String(kind)}`)
  return source
}

/**
 * Resolve the Harness home the same way the launcher does.
 * @param env - environment map.
 * @returns the DSH home folder.
 */
export function resolveDshHome(env = process.env) {
  const configured = env.DSH_HOME
  return typeof configured === 'string' && configured.trim().length > 0
    ? configured.trim()
    : join(homedir(), '.dsh')
}

function messageOf(cause) {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * Mount one child plugin with the API the running Cordis provides.
 *
 * Cordis 4.3.1 (DSH 0.4.1) deprecates `ctx.plugin()` in favor of `ctx.use()`;
 * older DSH releases have only `ctx.plugin()`. Calling `use` first keeps the
 * plugin on the supported API without dropping the declared older runtimes.
 * @param ctx - owning context.
 * @param plugin - child plugin module.
 * @param config - child configuration.
 * @returns the child fiber.
 */
export function mountChildPlugin(ctx, plugin, config) {
  // Read `use` from the registry, not from `ctx`: on Cordis 4.1–4.3 a context
  // proxy throws when an unknown property is read as a service. DSH 0.4.0-rc.2
  // (Cordis 4.3.0) has no `use` yet, so probing `ctx.use` broke activation there.
  const registry = ctx.registry
  if (typeof registry?.use === 'function') return registry.use(plugin, config)
  return ctx.plugin(plugin, config)
}

/** Whether a path exists, without caring what kind it is. */
async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** The idle progress record served to the progress dialog before anything runs. */
function idleProgress() {
  return { kind: 'install', active: false, stage: 'idle', toolkit: null, bytes: 0, totalBytes: undefined, route: undefined, startedAt: undefined, error: undefined }
}

/**
 * Let the harness stop the plugin cleanly.
 *
 * DSH 0.4.0 bundles Cordis 4.3, whose fiber has a `signal` that aborts as soon
 * as unloading starts. Use it to drop the pending remount timer and mark the
 * state disposed, so a background continuation does not try to mount children
 * on a fiber that has gone away. Older runtimes have no `signal`; their
 * `effect` disposer marks the same state once the fiber unloads.
 * @param state - activation state.
 */
function mountShutdown(state) {
  const { ctx } = state
  const signal = ctx.fiber?.signal
  const onUnload = () => {
    state.disposed = true
    clearTimeout(state.remountTimer)
    state.remountTimer = undefined
  }
  if (signal === undefined) {
    if (typeof ctx.effect === 'function') ctx.effect(() => onUnload, 'matlab-agentic: shutdown cleanup')
    return
  }
  if (signal.aborted === true) {
    onUnload()
    return
  }
  signal.addEventListener('abort', onUnload, { once: true })
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      signal.removeEventListener('abort', onUnload)
      onUnload()
    }, 'matlab-agentic: shutdown cleanup')
  }
}

/**
 * Declare that this plugin draws its own settings page.
 *
 * DSH's settings service can generate a page from the Config schema. This
 * plugin already ships a page for every field it marks volatile, so it registers
 * the documented `auto: false` policy when the service is present. The policy
 * only controls schema-generated UI: the same fields are still read and written
 * through `ctx.settings`. An older runtime without `configure` keeps its
 * default behavior.
 * @param ctx - plugin context.
 */
export function configureSettingsPresentation(ctx) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['settings'], child => {
    child.effect(() => {
      const settings = child.settings ?? child.get?.('settings')
      if (settings === undefined || typeof settings.configure !== 'function') return
      return settings.configure({ auto: false }, ctx.fiber)
    }, 'matlab-agentic: custom settings page')
  })
}

/**
 * Update the shared progress record and its status mirror.
 * @param state - activation state.
 * @param patch - fields to overwrite.
 */
function setProgress(state, patch) {
  state.progress = { ...state.progress, ...patch }
  state.status.progress = state.progress
}

/**
 * Mount the skill provider for the selected groups.
 * @param state - activation state.
 * @param groups - selected skill groups.
 * @returns the mounted group descriptors with skill counts.
 */
async function mountSkills(state, groups) {
  const { ctx, options, tools } = state
  const described = []
  for (const group of groups) {
    described.push({
      name: group.name,
      toolkit: group.toolkit,
      path: group.path,
      skills: await tools.countSkills(group.path),
    })
  }
  if (ctx.get('skills') === undefined) {
    tools.log('warn', 'no skill registry is loaded in this profile, so MATLAB skills cannot be registered')
    return described
  }
  if (described.length === 0) {
    if (options.disableMatlabSkills === true || options.disableSimulinkSkills === true) {
      tools.log('info', 'no skill directory is mounted: every catalog the selection names is switched off')
    } else {
      tools.log('warn', 'no MATLAB skill group is selected; set skillGroups or install a toolkit checkout')
    }
    return described
  }
  const skillFilesystem = await tools.loadSkillProvider()
  state.skillFiber = mountChildPlugin(ctx, skillFilesystem, {
    providerName: SKILL_PROVIDER_NAME,
    // The MATLAB groups are the only roots this provider owns; project and user
    // roots stay with the profile's own filesystem provider.
    includeDefaultRoots: false,
    customSkillDirs: described.map(group => group.path),
    watch: options.watchSkills,
  })
  return described
}

/**
 * Synchronize the global shadow with the toolkits and groups this activation
 * actually exposes. This also covers MathWorks skills linked into DSH's
 * ordinary user roots by the vendor installer, which are not owned by this
 * connector but must obey the same permanent/temporary switches.
 * @param state - activation state.
 * @param enabledGroups - groups selected and not switched off.
 */
async function updateGlobalSkillGuard(state, enabledGroups) {
  if (state.skillGuard === undefined) return
  try {
    const external = await externalMathWorksSkillNames()
    state.skillGuard.update(await collectDisabledSkillNames(state.toolkits, enabledGroups, external))
    // Permanently disabled skills need an Agent-scoped shadow as well as the
    // global one: a preset/user filesystem provider can live in a nearer layer.
    state.sessionManager?.refreshAll()
  } catch (cause) {
    state.log('warn', `could not refresh disabled MathWorks skill names: ${messageOf(cause)}`)
  }
}

/**
 * Whether one toolkit is switched off as a whole.
 *
 * The switch covers everything the repository provides to the agent: its skill
 * groups and the MCP tool extension it declares. It does not touch the MCP
 * server itself, and the dependency stays on disk so switching back on needs no
 * download.
 * @param options - resolved plugin options.
 * @param kind - `matlab`, `simulink`, or `other`.
 * @returns whether nothing from that toolkit is loaded.
 */
function toolkitDisabled(options, kind) {
  if (kind === 'matlab') return options.disableMatlabSkills === true
  if (kind === 'simulink') return options.disableSimulinkSkills === true
  // A toolkit the plugin cannot classify has no switch of its own; it stays on.
  return false
}

/**
 * Whether any MATLAB MCP surface should be mounted.
 *
 * The two MathWorks toolkits share one MCP server. Switching off either toolkit
 * removes that repository's skills and extension tools; switching off both
 * removes the connector too, so no MATLAB MCP tools or resources are reachable.
 * Explicit user-supplied `extensionFiles` are independent of the toolkits and
 * keep the server mounted for those files.
 * @param state - activation state.
 * @returns whether the MCP client should be mounted.
 */
function mcpEnabled(state) {
  if (state.options.extensionFiles.length > 0) return true
  return state.toolkits.some(toolkit => !toolkitDisabled(state.options, toolkit.kind))
}

/**
 * Select groups, record them (for the Settings page), and mount the catalog.
 * @param state - activation state.
 * @param toolkits - discovered toolkits.
 * @param strict - whether an unknown group name fails activation, or is only reported.
 */
async function mountSkillCatalog(state, toolkits, strict, missingKinds = []) {
  const { ctx, options, tools, status } = state
  state.toolkits = toolkits
  const selection = selectSkillGroups(toolkits, options.skillGroups)
  // A catalog switched off as a whole mounts nothing, not even a group its
  // manifest marks required: the switch is the user's decision, and the page
  // resolves its own switches from the stored selection, not from this subset.
  const mounted = selection.groups.filter(group => !toolkitDisabled(options, group.kind))
  if (selection.unknown.length > 0) {
    const available = toolkits.flatMap(toolkit => toolkit.groups.map(group => group.name))
    // A group that names a toolkit which is not installed yet is not a
    // configuration error: the background fetch is installing that toolkit, and
    // its groups will match once it lands. Only a name that cannot match
    // anything already on disk is fatal.
    const present = new Set(toolkits.map(toolkit => toolkit.kind))
    const deferred = name => {
      const separator = name.indexOf(':')
      if (separator > 0) return !present.has(name.slice(0, separator))
      return missingKinds.length > 0
    }
    const fatal = strict ? selection.unknown.filter(name => !deferred(name)) : []
    const reported = selection.unknown.filter(name => !fatal.includes(name))
    const message = `unknown skill group(s) ${reported.join(', ')}. `
      + `Available: ${available.join(', ') || 'none'}.`
    // A group name that matches nothing is a configuration error, but once the
    // fetch already ran in the background there is no activation left to fail:
    // report it the same way a failed fetch is reported.
    if (fatal.length > 0) {
      throw new Error(`matlab-agentic: unknown skill group(s) ${fatal.join(', ')}. Available: ${available.join(', ') || 'none'}.`)
    }
    if (reported.length > 0) {
      state.log('error', message)
      status.warnings.push(message)
    }
  }
  await describeGroups(state, toolkits, mounted)
  status.toolkit = toolkits.map(toolkit => ({
    root: toolkit.root,
    displayName: toolkit.displayName,
    kind: toolkit.kind,
    groups: toolkit.groups.map(group => group.name),
    extensionFiles: toolkit.extensionFiles,
  }))
  // The page reports which published release each local catalog came from, so a
  // checkout the plugin did not install (a `git clone`, or `toolkitRoots`) is
  // reported without a tag instead of with an invented one.
  status.toolkitReleases = await describeToolkitReleases(state, toolkits)
  status.skills = await mountSkills(state, mounted)
  await updateGlobalSkillGuard(state, mounted)
  for (const kind of TOOLKIT_KINDS) {
    if (toolkitDisabled(options, kind)) {
      state.log('info', `the ${kind} toolkit is switched off: none of its skills or tool extensions are loaded`)
    }
  }
  state.log('info', `skills: ${String(status.skills.length)} group(s), `
    + `${String(status.skills.reduce((total, group) => total + group.skills, 0))} skill(s)`)
}

/**
 * Describe the release each installed catalog came from.
 * @param state - activation state.
 * @param toolkits - the discovered toolkits.
 * @returns one `{ kind, root, tag, installedAt, managed }` record per toolkit.
 */
async function describeToolkitReleases(state, toolkits) {
  const releases = []
  for (const toolkit of toolkits) {
    const record = await state.tools.readToolkitRelease(toolkit.root)
    releases.push({
      kind: toolkit.kind,
      displayName: toolkit.displayName,
      root: toolkit.root,
      tag: record?.tag,
      installedAt: record?.installedAt,
      managed: isManagedRoot(state.dataRoot, toolkit.root),
    })
  }
  return releases
}

/**
 * Whether a toolkit root is one of the folders this plugin installs.
 *
 * Only those are replaced by a download; a `toolkitRoots` folder or an old
 * `git clone` belongs to the user.
 * @param dataRoot - the plugin data folder.
 * @param root - the toolkit root in use.
 * @returns whether the root is a managed install.
 */
function isManagedRoot(dataRoot, root) {
  const target = resolve(root)
  return TOOLKIT_KINDS.some(kind => resolve(toolkitDirectory(dataRoot, kind)) === target)
}

/**
 * Record every group a toolkit offers, with its skill count and selection state.
 * @param state - activation state.
 * @param toolkits - discovered toolkits.
 * @param selected - the groups this activation mounted.
 */
async function describeGroups(state, toolkits, selected) {
  const chosen = new Set(selected.map(groupId))
  const groups = []
  for (const toolkit of toolkits) {
    for (const group of toolkit.groups) {
      groups.push({
        id: groupId(group),
        name: group.name,
        kind: group.kind,
        displayName: group.displayName,
        description: group.description,
        required: group.required === true,
        skills: await state.tools.countSkills(group.path),
        toolkit: toolkit.displayName,
        selected: chosen.has(groupId(group)),
      })
    }
  }
  state.groups = groups
}

/**
 * Mount the MCP client bridge against the MATLAB MCP Server.
 * @param state - activation state.
 * @param binding - executable path, arguments, and working directory.
 * @returns the mounted fiber.
 */
async function mountMcpTools(state, binding) {
  const { ctx, options, tools } = state
  const mcpClient = await tools.loadMcpClient()
  return await mountChildPlugin(ctx, mcpClient, {
    transport: 'stdio',
    serverName: options.serverName,
    command: binding.command,
    args: binding.args,
    env: binding.env,
    cwd: binding.cwd,
    toolCallTimeoutMs: options.toolCallTimeoutMs,
    // `eager` is the client's own default; sending it keeps the resolved shape
    // in the log line rather than depending on a version's default.
    toolLoading: options.toolLoading,
    // 0 means no whole-attempt deadline, so the field is left out instead of
    // being sent as an invalid 0: a cold MATLAB start may legitimately outlast
    // any budget this plugin could pick.
    ...options.startupTimeoutMs > 0 ? { startupTimeoutMs: options.startupTimeoutMs } : {},
    failOnStartupError: options.failOnStartupError,
  })
}

/**
 * Tell the MCP bridge which folder the calling conversation is working in.
 *
 * An MCP `tools/call` carries no session identity, so the shared bridge cannot
 * ask DSH which conversation a call belongs to. The host knows: every tool call
 * passes through `tools/pre-execute` with its agent, and that agent's session
 * owns the working directory. The folder is written to a small record the bridge
 * reads for each call and passes as the tool's `project_path`.
 *
 * Last writer wins, which matches what the setting can mean: one MATLAB session
 * has one current folder, so two conversations cannot hold two different ones at
 * the same time. A failure here never blocks the call.
 * @param state - activation state.
 */
function mountWorkspaceFolderHook(state) {
  state.ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      if (state.options.useWorkspaceFolder === true) {
        const prefix = `mcp__${state.options.serverName}__`
        const session = exec?.agent?.session
        if (String(exec?.name ?? '').startsWith(prefix) && session !== undefined) {
          const workingDirectory = state.ctx.get?.('workingDirectory')
          const cwd = workingDirectory === undefined ? undefined : workingDirectory.get(session)
          if (typeof cwd === 'string' && cwd !== '') {
            writeFileSync(state.workspaceFile, `${JSON.stringify({ cwd, at: Date.now() })}\n`)
          }
        }
      }
    } catch {
      // The record is a hint for the bridge, not part of the call.
    }
    return next()
  })
}

/**
 * Build the MCP arguments, mount the bridge, and diagnose the server.
 *
 * The diagnosis — `--version` and the startup probe — starts the server twice,
 * and neither answer is needed to serve a tool call. So the bridge is mounted
 * first and {@link collectDiagnostics} reports afterwards, which keeps
 * activation inside the few seconds a host measures it by. A failed probe still
 * matters when `failOnStartupError` is on: then the answer has to exist before
 * the plugin counts as started, so that path collects first and may reject.
 * @param state - activation state.
 * @param binary - the server executable to run.
 */
async function bindTools(state, binary) {
  const { options, tools, status, log, matlab } = state
  if (!mcpEnabled(state)) {
    status.probe = undefined
    status.diagnostics = 'done'
    log('info', 'all MathWorks toolkits are switched off; no MATLAB MCP client is mounted')
    return
  }
  status.server = {
    path: binary.path,
    source: binary.source,
    // Filled in by the diagnosis; the page shows "—" until it lands.
    version: undefined,
    downloaded: binary.downloaded,
    route: binary.route === undefined ? undefined : routeLabel(binary.route),
    // Only a fresh download knows these. A copy found on disk (installed by an
    // earlier process) has no record here, and an explicit `mcpServerPath` is
    // the user's own file, which this plugin never hashes.
    tag: binary.tag,
    verified: binary.verified,
  }
  const extensionFiles = [
    ...options.extensionFiles,
    // A toolkit switched off contributes nothing, its `tools.json` included:
    // the switch means "pretend this repository is not installed", while the
    // MCP server and the files on disk stay.
    ...state.toolkits
      .filter(toolkit => !toolkitDisabled(options, toolkit.kind))
      .flatMap(toolkit => toolkit.extensionFiles),
  ]
  const built = buildMcpServerArgs({
    matlabRoot: matlab?.root,
    sessionMode: options.sessionMode,
    displayMode: options.displayMode,
    // A per-conversation folder cannot be a server-wide start flag: one MATLAB
    // serves every conversation. In workspace mode the folder travels with each
    // call instead (`project_path`), so the start flag is left out.
    initialWorkingFolder: options.useWorkspaceFolder ? undefined : options.initialWorkingFolder,
    initializeMatlabOnStartup: options.initializeMatlabOnStartup,
    disableTelemetry: options.disableTelemetry,
    // MathWorks' OS-temp default cannot create its log folder on some Windows
    // installations, so the plugin data folder is the default log target.
    logFolder: state.logFolder,
    logLevel: 'info',
    extensionFiles,
  })
  for (const warning of built.warnings) {
    // A remount re-runs this builder; the same warning once is enough.
    if (!status.warnings.includes(warning)) status.warnings.push(warning)
    log('warn', warning)
  }
  const bridgeArgs = [BRIDGE_SCRIPT, '--client-title', options.agentName]
  if (options.useWorkspaceFolder) bridgeArgs.push('--workspace-file', state.workspaceFile)
  bridgeArgs.push('--', binary.path, ...built.args)
  const binding = {
    command: process.execPath,
    // The bridge rewrites the MCP initialize request so MATLAB shows the agent
    // name this profile chose, not the MCP client package's own name; in
    // workspace mode it also fills `project_path` from the calling conversation.
    args: bridgeArgs,
    env: { ...serverEnvironment(), [ELECTRON_RUN_AS_NODE]: '1' },
    cwd: options.useWorkspaceFolder ? process.cwd() : (options.initialWorkingFolder ?? process.cwd()),
  }
  log('info', `tools: ${binary.path} as "${options.agentName}" ${built.args.join(' ')}`)

  status.diagnostics = 'pending'
  if (options.failOnStartupError) await collectDiagnostics(state, binary, binding)

  try {
    state.toolFiber = await mountMcpTools(state, binding)
    log('info', `connected; tools appear as mcp__${options.serverName}__<tool>`)
  } catch (cause) {
    status.error = messageOf(cause)
    if (options.failOnStartupError) throw cause
    log('error', `tool connection failed: ${status.error}`)
  }
  // A denied scope names tools before they are offered; after a reconnect or a
  // server-name change the new names must join that mask immediately.
  state.sessionManager?.refreshAll()

  // Not awaited: the mount above is what activation promised, and a host that
  // measures the start (the market's live mount gives a plugin ten seconds)
  // must not wait for two extra process starts. The probe's own budget still
  // bounds it, and a failure is reported through the same warnings. The catch
  // keeps a failure in the reporting itself from becoming an unhandled
  // rejection in a host that has already moved on.
  if (!options.failOnStartupError) {
    void collectDiagnostics(state, binary, binding).catch(cause => {
      status.diagnostics = 'done'
      log('warn', `server diagnosis could not be reported: ${messageOf(cause)}`)
    })
  }
}

/**
 * Read the server version and — when enabled — probe it.
 *
 * Runs off the activation path, so every failure is reported rather than
 * thrown: there is no activation left to reject. `status.diagnostics` turns
 * `done` when the answers are in, which is what the Settings page and the tests
 * wait for instead of guessing from a timer.
 * @param state - activation state.
 * @param binary - the server executable that was mounted.
 * @param binding - the process shape the probe repeats.
 */
async function collectDiagnostics(state, binary, binding) {
  const { options, tools, status, log } = state
  if (state.disposed === true) return
  const snapshot = status.server
  status.diagnostics = 'pending'
  try {
    const version = await tools.serverVersion(binary.path)
    // A remount may have replaced `status.server` while this ran; only the
    // record this diagnosis started from describes this binary.
    if (status.server === snapshot) status.server.version = version
    log('info', `server: ${version ?? 'did not report a version'}`)

    if (options.probe) {
      const probe = await tools.probeMcpServer({
        command: binding.command,
        args: binding.args,
        env: binding.env,
        cwd: binding.cwd,
        timeoutMs: options.probeTimeoutMs,
        // DSH 0.4.0's fiber signal aborts when the plugin unloads; the probe
        // forwards it to the child process instead of waiting out its budget.
        signal: state.ctx.fiber?.signal,
      })
      status.probe = probe
      if (probe.ok) {
        log('info', `probe: ${String(probe.tools.length)} tool(s), `
          + `${String(probe.resources.length)} resource(s)`)
      } else {
        const message = `probe failed: ${probe.error ?? 'unknown cause'}`
        status.warnings.push(message)
        if (options.failOnStartupError) throw new Error(`matlab-agentic: ${message}`)
        log('warn', message)
      }
    }
  } catch (cause) {
    if (options.failOnStartupError) throw cause
    const message = `server diagnosis failed: ${messageOf(cause)}`
    status.warnings.push(message)
    log('warn', message)
  } finally {
    status.diagnostics = 'done'
  }
}

/**
 * Dispose one mounted child so a replacement can take its place.
 * @param state - activation state.
 * @param key - `skillFiber` or `toolFiber`.
 */
async function disposeChild(state, key) {
  const fiber = state[key]
  state[key] = undefined
  if (fiber === undefined) return
  try {
    await fiber.dispose?.()
  } catch {
    // A child that is already gone needs no second teardown.
  }
}

/** Dispose both mounted children. */
async function disposeChildren(state) {
  await disposeChild(state, 'toolFiber')
  await disposeChild(state, 'skillFiber')
}

/**
 * Rebuild the MCP connection without touching the skills or the files on disk.
 *
 * The MATLAB MCP Server publishes no session list and no per-session stop, so
 * this is deliberately a connection action: disposing the mounted client
 * closes the stdio transport, the server's watchdog stops the MATLAB process it
 * started, and the fresh mount starts MATLAB again on the next tool call. A
 * MATLAB the server merely attached to in `auto`/`existing` mode is not its
 * child, so it keeps running — this plugin never kills a MATLAB it did not
 * start.
 *
 * Every other half of the binding stays in place: the skill catalog, the
 * workspace record, and the resolved options are not remounted.
 * @param state - activation state.
 * @returns whether the connection was rebuilt, with the server record when it was.
 */
async function resetConnection(state) {
  if (state.resetting === true) {
    return { reset: false, reason: 'a connection reset is already running' }
  }
  if (!mcpEnabled(state)) {
    return { reset: false, reason: 'all MathWorks toolkits are switched off; the MATLAB MCP connection is not mounted' }
  }
  if (state.status.phase === 'starting' || state.status.phase === 'skills' || state.status.phase === 'tools') {
    return { reset: false, reason: 'the plugin is still starting' }
  }
  if (state.provisioning !== undefined) {
    return { reset: false, reason: 'a dependency download is running' }
  }
  if (state.remounting === true || state.remountRequested === true || state.remountTimer !== undefined) {
    return { reset: false, reason: 'settings are being applied; try again in a moment' }
  }
  state.resetting = true
  try {
    const fiber = state.toolFiber
    if (fiber !== undefined) {
      try {
        await fiber.dispose?.()
      } catch (cause) {
        // Keep the reference so a retry can try the same teardown again instead
        // of mounting a second connection beside a half-closed one.
        return { reset: false, reason: `the previous MCP connection did not close: ${messageOf(cause)}` }
      }
      state.toolFiber = undefined
    }
    const binary = await state.tools.findMcpServer({
      explicit: state.options.mcpServerPath,
      dataRoot: state.dataRoot,
    })
    if (binary === undefined) {
      return { reset: false, reason: 'no MATLAB MCP Server is installed' }
    }
    // The previous probe described the connection that just closed. The new
    // mount reports its own answer; the page must not present the old tool list
    // as if it belonged to this connection.
    state.status.probe = undefined
    state.status.diagnostics = 'pending'
    try {
      await bindTools(state, binary)
    } catch (cause) {
      return { reset: false, reason: messageOf(cause) }
    }
    state.status.error = undefined
    state.status.phase = 'ready'
    state.log('info', 'MCP connection reset; MATLAB starts again on the next tool call')
    return { reset: true, phase: state.status.phase, server: state.status.server ?? null }
  } finally {
    state.resetting = false
  }
}

/**
 * The artifacts one toolkit kind needs, in the names the plan and the page use.
 * @param kind - `matlab` or `simulink`.
 * @returns the artifact name, for example `simulink-toolkit`.
 */
function toolkitArtifact(kind) {
  return `${kind}-toolkit`
}

/**
 * Which artifacts are still missing, as names the provisioning plan uses.
 *
 * This answers disk truth for the explicit "install what is missing" action, so
 * it does not consult `autoProvision`: that field decides whether activation
 * fetches on its own, not whether the user's button may fetch.
 * @param state - activation state.
 * @returns the missing artifacts, for example `['simulink-toolkit', 'server']`.
 */
async function missingArtifacts(state) {
  // Always re-discover: the user may have deleted or installed a checkout since
  // activation, and the manual "install now" action must answer for disk truth.
  const toolkits = await discoverToolkits({
    explicitRoots: state.options.toolkitRoots,
    dataRoots: [state.dataRoot],
  })
  return missingFrom(toolkits, await state.tools.findMcpServer({
    explicit: state.options.mcpServerPath,
    dataRoot: state.dataRoot,
  }))
}

/**
 * The artifacts a discovered set of toolkits and a server binary still lack.
 *
 * Both MathWorks toolkits are dependencies of this plugin, so a profile that
 * already has the MATLAB one still needs the Simulink one fetched.
 * @param toolkits - discovered toolkits.
 * @param binary - the server executable, when it exists.
 * @returns artifact names; empty when nothing is missing.
 */
function missingFrom(toolkits, binary) {
  const present = new Set(toolkits.map(toolkit => toolkit.kind))
  const missing = TOOLKIT_KINDS
    .filter(kind => !present.has(kind))
    .map(kind => toolkitArtifact(kind))
  if (binary === undefined) missing.push('server')
  return missing
}

/**
 * Turn the flat artifact names into the plan {@link applyPlan} executes.
 * @param missing - artifact names.
 * @returns a plan that only installs: nothing is missing *and* outdated at once,
 *   because an absent artifact has no version to compare.
 */
function installPlanFrom(missing) {
  return {
    install: {
      toolkits: TOOLKIT_KINDS.filter(kind => missing.includes(toolkitArtifact(kind))),
      server: missing.includes('server'),
    },
    update: { toolkits: [], server: false },
  }
}

/**
 * A plan with no steps.
 * @returns the empty plan.
 */
function emptyPlan() {
  return { install: { toolkits: [], server: false }, update: { toolkits: [], server: false } }
}

/**
 * Whether a plan would do anything.
 * @param plan - the plan {@link applyPlan} executes.
 * @returns true when no artifact is installed and none is replaced.
 */
function planIsEmpty(plan) {
  return plan.install.toolkits.length === 0
    && plan.install.server !== true
    && plan.update.toolkits.length === 0
    && plan.update.server !== true
}

/**
 * The artifact names one plan covers.
 * @param plan - the plan {@link applyPlan} executes.
 * @returns artifact names, for the API's `missing` field.
 */
function planArtifacts(plan) {
  return [
    ...plan.install.toolkits.map(toolkitArtifact),
    ...(plan.install.server ? ['server'] : []),
    ...plan.update.toolkits.map(toolkitArtifact),
    ...(plan.update.server ? ['server'] : []),
  ]
}

/** Whether a plan replaces anything: that is what makes it an update. */
function planReplaces(plan) {
  return plan.update.toolkits.length > 0 || plan.update.server === true
}

/** The stage and toolkit the first step of a plan reports. */
function firstStep(plan) {
  const installing = plan.install.toolkits[0]
  if (installing !== undefined) return { stage: 'toolkit', toolkit: installing }
  if (plan.install.server === true) return { stage: 'download', toolkit: null }
  const updating = plan.update.toolkits[0]
  if (updating !== undefined) return { stage: 'toolkit', toolkit: updating }
  return { stage: 'download', toolkit: null }
}

/**
 * Start fetching whatever is missing, unless a fetch is already running.
 * @param state - activation state.
 * @param plan - a plan activation already decided; omitted when the caller asks
 *   for a fresh check ("install now" in the Settings page).
 * @returns what was missing and whether a fetch started.
 */
async function startProvisioning(state, plan) {
  if (state.provisioning !== undefined) {
    return { started: false, phase: 'provisioning', missing: [] }
  }
  const missing = plan === undefined
    ? await missingArtifacts(state)
    : planArtifacts(plan)
  if (missing.length === 0) {
    return { started: false, phase: state.status.phase, missing }
  }
  return beginJob(state, plan === undefined ? installPlanFrom(missing) : plan, undefined)
}

/**
 * Start one dependency job and report it through the progress record.
 *
 * A job owns an `AbortController` from the moment it starts: that is what the
 * cancel route pulls, and what every download inside the job listens to.
 * @param state - activation state.
 * @param plan - install and replace steps.
 * @param check - the comparison the plan was derived from, when it had one.
 * @returns whether the job started, and which artifacts it covers.
 */
function beginJob(state, plan, check) {
  // Cordis 4.3.1 (DSH 0.4.1) rejects task registration on a fiber that is
  // already unloading or disposed. A route or timer can still call in during
  // that transition, so report that no job started instead of throwing a
  // lifecycle error out of an HTTP handler.
  const fiber = state.ctx.fiber
  if (state.disposed === true || fiber?.isLive === false) {
    return { started: false, phase: state.status.phase, missing: planArtifacts(plan) }
  }
  state.plan = plan
  state.jobCheck = check
  state.jobSwaps = 0
  const controller = new AbortController()
  state.abort = controller
  // Cordis 4.3 (DSH 0.4.0) aborts the fiber's signal when unloading starts.
  // Forward that stop to the transfer so a download cannot outlive the plugin.
  // On older runtimes there is no signal, and the controller has only the
  // user's cancel and timeout, as before.
  const fiberSignal = state.ctx.fiber?.signal
  let detachAbort = () => {}
  if (fiberSignal !== undefined) {
    const onAbort = () => controller.abort(new Error('matlab-agentic: plugin unloaded'))
    if (fiberSignal.aborted === true) onAbort()
    else {
      fiberSignal.addEventListener('abort', onAbort, { once: true })
      detachAbort = () => fiberSignal.removeEventListener('abort', onAbort)
    }
  }
  const first = firstStep(plan)
  setProgress(state, {
    kind: planReplaces(plan) ? 'update' : 'install',
    active: true,
    stage: first.stage,
    toolkit: first.toolkit,
    bytes: 0,
    totalBytes: undefined,
    route: undefined,
    error: undefined,
    startedAt: Date.now(),
  })
  state.status.phase = 'provisioning'
  const run = () => applyPlan(state, plan, controller.signal)
  // `Fiber.task` (Cordis 4.3, DSH 0.4.0) delays unloading until the job has
  // settled. Together with the abort above this lets the host wait for the
  // cleanup without keeping the transfer running past the plugin.
  state.provisioning = Promise.resolve(
    typeof fiber?.task === 'function' ? fiber.task(run) : run(),
  ).finally(() => {
    detachAbort()
    state.provisioning = undefined
    state.abort = undefined
  })
  return { started: true, phase: 'provisioning', missing: planArtifacts(plan) }
}

/**
 * Stop the running dependency job.
 *
 * The job stops itself: every transfer in it listens for this abort, so the
 * socket closes at once and the partial file is removed by the same `finally`
 * that already guards a failed download. Nothing is deleted here — a cancelled
 * job has not replaced anything yet, because every replacement happens only
 * after its download has completed.
 * @param state - activation state.
 * @returns whether a job was running, and whether it was asked to stop.
 */
function cancelDependencies(state) {
  if (state.provisioning === undefined || state.abort === undefined) {
    return { cancelled: false, reason: 'no dependency download is running' }
  }
  if (state.abort.signal.aborted !== true) {
    state.abort.abort(new Error('the dependency download was cancelled'))
    state.log('info', 'cancelling the dependency download; the partial copy is deleted and nothing installed is replaced')
  }
  // The next progress poll reports `cancelled` once the job has unwound.
  return { cancelled: true }
}

/**
 * Delete the artifacts the plugin installed, after stopping what runs from them.
 *
 * Windows refuses to delete an executable a process has open, and the skill
 * watcher should not watch its own tree disappear, so the mounted halves stop
 * first. Only the plugin's own copies are removed: an explicit `mcpServerPath`
 * or `toolkitRoots` folder is the user's, not this plugin's, and stays.
 * @param state - activation state.
 * @returns which artifact kinds were actually on disk.
 */
async function removeArtifacts(state) {
  const removed = []
  for (const kind of TOOLKIT_KINDS) {
    const toolkitRoot = toolkitDirectory(state.dataRoot, kind)
    if (await exists(toolkitRoot)) {
      await rm(toolkitRoot, { recursive: true, force: true })
      removed.push(toolkitArtifact(kind))
    }
  }
  const binary = join(state.dataRoot, 'bin', binaryFileName(process.platform))
  if (await exists(binary)) {
    await rm(binary, { force: true })
    removed.push('server')
  }
  return removed
}

/** Forget every artifact-derived status field the page reads. */
function clearArtifactStatus(state) {
  const { status } = state
  state.toolkits = []
  state.groups = []
  status.toolkit = []
  status.toolkitReleases = []
  status.server = undefined
  status.skills = []
  status.probe = undefined
  status.diagnostics = 'done'
  state.updates = undefined
}

/**
 * Stop the mounted halves and delete the local dependencies.
 * @param state - activation state.
 * @returns whether anything was deleted, and what.
 */
async function removeDependencies(state) {
  if (state.provisioning !== undefined) {
    return { removed: false, reason: 'a download is already running' }
  }
  await disposeChildren(state)
  const artifacts = await removeArtifacts(state)
  clearArtifactStatus(state)
  state.progress = idleProgress()
  state.status.progress = state.progress
  state.status.phase = state.status.error === undefined ? 'ready' : 'failed'
  state.log('info', `removed the local MATLAB dependencies (${artifacts.join(', ') || 'nothing was installed'})`)
  return { removed: true, artifacts }
}

/**
 * Bring every dependency the plugin owns to the newest published release.
 *
 * "The newest" is decided, not assumed: the check runs first, and only the
 * artifacts whose published tag actually differs are downloaded. A dependency
 * that is already current is left exactly where it is — its bytes are not
 * replaced, and the half that runs from it is not restarted. Missing artifacts
 * are installed, outdated ones are replaced, and each replacement keeps the old
 * copy until the new download has completed.
 * @param state - activation state.
 * @returns whether a job started, or why there was nothing to do.
 */
async function downloadDependencies(state) {
  if (state.provisioning !== undefined) {
    return { started: false, phase: 'provisioning' }
  }
  // A toolkit the user supplies through `toolkitRoots` is not this plugin's to
  // replace: downloading a second copy of that kind would mount the same groups
  // twice, once per checkout.
  const supplied = await discoverToolkits({ explicitRoots: state.options.toolkitRoots })
  const suppliedKinds = new Set(supplied.map(toolkit => toolkit.kind))
  // The click usually follows "check for updates" by seconds; reusing that
  // answer keeps the button from spending another round of probes on a question
  // the page already asked, while a stale comparison is still taken again.
  const check = recentCheck(state) ?? await checkDependencies(state)
  const plan = emptyPlan()
  for (const kind of TOOLKIT_KINDS) {
    if (suppliedKinds.has(kind)) continue
    const entry = check.toolkits[kind]
    if (entry.installed !== true) plan.install.toolkits.push(kind)
    else if (entry.outdated === true) plan.update.toolkits.push(kind)
  }
  if (check.server.installed !== true) plan.install.server = true
  else if (check.server.outdated === true) plan.update.server = true
  if (planIsEmpty(plan)) {
    return { started: false, upToDate: true, phase: state.status.phase, check }
  }
  return { ...beginJob(state, plan, check), check }
}

/**
 * The last version comparison, when it is recent enough to act on.
 * @param state - activation state.
 * @returns the cached comparison, or `undefined` when there is none or it is stale.
 */
function recentCheck(state) {
  const check = state.updates
  if (check === undefined || check === null) return undefined
  return Date.now() - check.checkedAt < 30_000 ? check : undefined
}

/**
 * Execute one dependency plan.
 *
 * Every step downloads first and swaps second: the archive is extracted into
 * `<install>.incoming`, the binary into `<binary>.download`, and only a
 * complete, verified copy replaces what is installed. {@link takeDown} runs at
 * that boundary — not earlier — so a cancelled or failed transfer leaves the
 * previous artifacts in place *and* still mounted.
 *
 * Failures are reported instead of thrown: activation already resolved, so
 * there is nothing left to reject. The status route, the progress record and
 * the log carry the reason, and the next start retries from discovery.
 * @param state - activation state.
 * @param plan - what to install and what to replace.
 * @param signal - the job's abort signal, shared with every transfer.
 */
async function applyPlan(state, plan, signal) {
  const { tools, status, log } = state
  const replaces = planReplaces(plan)
  try {
    const steps = [
      ...plan.install.toolkits.map(kind => ({ kind, mode: 'install' })),
      ...plan.update.toolkits.map(kind => ({ kind, mode: 'update' })),
    ]
    const changedRoots = []
    for (const step of steps) {
      throwIfAborted(signal)
      setProgress(state, {
        kind: step.mode,
        stage: 'toolkit',
        toolkit: step.kind,
        active: true,
        bytes: 0,
        totalBytes: undefined,
        route: undefined,
      })
      const obtain = step.mode === 'install' ? tools.installToolkit : tools.updateToolkit
      const obtained = await obtain({
        kind: step.kind,
        dataRoot: state.dataRoot,
        routes: state.acceleration.routes,
        fetchImpl: state.fetchImpl,
        signal,
        timeoutMs: state.options.provisionTimeoutMs,
        // The skill watcher must not watch the catalog being swapped, and the
        // swap is the first moment that matters: the download above ran while
        // the previous catalog was still mounted and readable.
        beforeReplace: () => takeDown(state, 'skillFiber'),
        onAttempt: attempt => setProgress(state, { route: routeLabel(attempt.route) }),
        onProgress: progress => setProgress(state, { bytes: progress.bytes, totalBytes: progress.totalBytes }),
        log: entry => log(entry.level === 'info' ? 'info' : 'warn', entry.message),
      })
      if (typeof obtained?.root === 'string') changedRoots.push(obtained.root)
    }
    if (changedRoots.length > 0) {
      // Discovery, not the install result: the toolkit that was already on disk
      // belongs in the same catalog, and its extension file in the same connection.
      await mountSkillCatalog(state, await discoverToolkits({
        explicitRoots: [...state.options.toolkitRoots, ...changedRoots],
        dataRoots: [state.dataRoot],
      }), false)
    }
    if (plan.install.server === true || plan.update.server === true) {
      throwIfAborted(signal)
      const mode = plan.install.server === true ? 'install' : 'update'
      setProgress(state, {
        kind: mode,
        stage: 'download',
        toolkit: null,
        active: true,
        bytes: 0,
        totalBytes: undefined,
        route: undefined,
      })
      const common = {
        dataRoot: state.dataRoot,
        platform: process.platform,
        arch: process.arch,
        routes: state.acceleration.routes,
        fetchImpl: state.fetchImpl,
        signal,
        provisionTimeoutMs: state.options.provisionTimeoutMs,
        // Windows will not replace an executable a process still holds, so the
        // mounted server is closed once the verified download is waiting beside
        // it — never before, because a cancelled download must not cost the
        // connection it was going to replace.
        beforeReplace: () => takeDown(state, 'toolFiber'),
        onProgress: progress => setProgress(state, { bytes: progress.bytes, totalBytes: progress.totalBytes }),
        log: entry => log(entry.level === 'info' ? 'info' : 'warn', entry.message),
      }
      const binary = mode === 'install'
        ? await tools.ensureMcpServer({
          ...common,
          explicit: state.options.mcpServerPath,
          // An explicit "download the newest" from the page means "fetch it",
          // even when activation was told not to provision on its own.
          autoProvision: true,
        })
        : await tools.updateMcpServer(common)
      await bindTools(state, binary)
      if (binary.route !== undefined) setProgress(state, { route: routeLabel(binary.route) })
    }
    throwIfAborted(signal)
    setProgress(state, { active: false, stage: 'done', error: undefined })
    status.phase = status.error === undefined ? 'ready' : 'failed'
    // An install makes disk truth newer than the comparison that preceded it,
    // so the page falls back to what the toolkits recorded. A pure replacement
    // knows its own result and reports it without another network round trip.
    if (planReplaces(plan)) state.updates = appliedState(state.jobCheck, plan)
    else if (plan.install.toolkits.length > 0 || plan.install.server === true) state.updates = undefined
    log('info', replaces ? `MATLAB dependencies updated (${describeUpdate(state.jobCheck)})` : 'MATLAB dependencies are ready')
  } catch (cause) {
    if (signal.aborted === true) {
      // A cancel is an expected outcome, not a failure: whatever was installed
      // is still installed, and whatever was running is remounted below.
      setProgress(state, { active: false, stage: 'cancelled', error: undefined })
      status.phase = status.error === undefined ? 'ready' : 'failed'
      log('info', 'the dependency download was cancelled; the partial copy was deleted and nothing installed was replaced')
      // On unload the fiber is going away; there is nothing to remount into.
      if (state.jobSwaps > 0 && state.disposed !== true) {
        await remountFromDisk(state, 'remounted the MATLAB artifacts left on disk after the cancelled download')
      }
    } else {
      const message = messageOf(cause)
      setProgress(state, { active: false, stage: 'failed', error: message })
      status.phase = 'failed'
      status.error = message
      log('error', `background fetch failed: ${message}`)
      // An update that stopped halfway must not cost the profile its capability:
      // whatever was already taken down is mounted back from disk.
      if (state.jobSwaps > 0) await remountFromDisk(state, 'kept the previously installed MATLAB artifacts after the failed update')
    }
  } finally {
    if (state.remountRequested === true && state.disposed !== true) {
      state.remountRequested = false
      void remount(state)
    }
  }
}

/**
 * Close the half that runs from an artifact, just before it is replaced.
 *
 * `jobSwaps` is what tells a later cancel or failure that something was already
 * taken down and has to be mounted back.
 * @param state - activation state.
 * @param key - `skillFiber` or `toolFiber`.
 */
async function takeDown(state, key) {
  state.jobSwaps += 1
  await disposeChild(state, key)
}

/**
 * Compare the installed artifacts with the published latest ones.
 *
 * Two small probes: the release tag from GitHub's `releases/latest` (or the
 * repository's tags when a mirror refuses the API host) and the toolkit's remote
 * `HEAD`. Nothing is downloaded; the result is cached on `state.updates` for the
 * Settings page.
 * @param state - activation state.
 * @returns which artifact is installed, its version, the latest, and whether it is outdated.
 */
async function checkDependencies(state) {
  const check = {
    checkedAt: Date.now(),
    server: { installed: false, current: undefined, latest: undefined, outdated: false, error: undefined, errorHint: undefined },
    toolkits: {},
  }

  const binary = await state.tools.findMcpServer({
    explicit: state.options.mcpServerPath,
    dataRoot: state.dataRoot,
  })
  check.server.installed = binary !== undefined
  const reported = binary === undefined ? undefined : await state.tools.serverVersion(binary.path)
  const currentVersion = parseVersion(reported)
  check.server.current = currentVersion === undefined ? reported : formatVersion(currentVersion)
  try {
    const latest = await state.tools.latestServerRelease({
      routes: state.acceleration.routes,
      // A proxy is a transport: the metadata probe travels through it exactly
      // like the download it precedes, so a network that only reaches GitHub
      // through a proxy can also answer "is there a newer one?".
      fetchImpl: state.fetchImpl,
      timeoutMs: 30_000,
      log: state.log,
    })
    check.server.latest = latest.version
    check.server.outdated = check.server.installed && isNewer(latest.version, currentVersion)
  } catch (cause) {
    check.server.error = messageOf(cause)
    check.server.errorHint = downloadHint(check.server.error, state.options)
  }

  const toolkits = await discoverToolkits({
    explicitRoots: state.options.toolkitRoots,
    dataRoots: [state.dataRoot],
  })
  // One row per toolkit, because the page lists them as separate dependencies.
  // A catalog the plugin did not install (an explicit `toolkitRoots` entry) is
  // never replaced by a download, so asking for its newest release would offer an
  // update that writes somewhere else.
  for (const kind of TOOLKIT_KINDS) check.toolkits[kind] = {
    installed: false,
    current: undefined,
    latest: undefined,
    outdated: false,
    error: undefined,
    errorHint: undefined,
  }
  for (const kind of TOOLKIT_KINDS) {
    const entry = check.toolkits[kind]
    const toolkit = toolkits.find(candidate => candidate.kind === kind)
    if (toolkit !== undefined) {
      entry.installed = true
      entry.current = (await state.tools.readToolkitRelease(toolkit.root))?.tag
      if (!isManagedRoot(state.dataRoot, toolkit.root)) continue
    }
    try {
      const latest = await state.tools.latestToolkitRelease(kind, {
        routes: state.acceleration.routes,
        fetchImpl: state.fetchImpl,
        timeoutMs: 30_000,
        log: state.log,
      })
      entry.latest = latest.tag
      entry.outdated = latest.tag !== entry.current
    } catch (cause) {
      entry.error = messageOf(cause)
      entry.errorHint = downloadHint(entry.error, state.options)
    }
  }

  state.updates = check
  return check
}

/**
 * Mount whatever is on disk after a replacement was interrupted.
 * @param state - activation state.
 * @param message - what the log says happened.
 */
async function remountFromDisk(state, message) {
  try {
    await disposeChildren(state)
    const toolkits = await discoverToolkits({
      explicitRoots: state.options.toolkitRoots,
      dataRoots: [state.dataRoot],
    })
    if (toolkits.length > 0) await mountSkillCatalog(state, toolkits, false)
    const binary = await state.tools.findMcpServer({
      explicit: state.options.mcpServerPath,
      dataRoot: state.dataRoot,
    })
    if (binary !== undefined) await bindTools(state, binary)
    state.log('warn', message)
  } catch {
    // The original failure stays the reported one; this is only a best effort.
  }
}

/**
 * The comparison, after the artifacts it planned for have been replaced.
 *
 * Only the replaced rows move: an artifact the check could not compare keeps
 * whatever it reported, so a failed probe is never silently upgraded to
 * "current".
 * @param check - the comparison the plan came from.
 * @param plan - what was replaced.
 * @returns the update record the page reads, with no network round trip.
 */
function appliedState(check, plan) {
  if (check === undefined) return undefined
  const now = Date.now()
  const tools = { ...check.toolkits }
  for (const kind of plan.update.toolkits) {
    tools[kind] = {
      ...check.toolkits[kind],
      installed: true,
      current: check.toolkits[kind].latest,
      outdated: false,
      error: undefined,
      errorHint: undefined,
    }
  }
  const server = plan.update.server
    ? { ...check.server, installed: true, current: check.server.latest, outdated: false, error: undefined, errorHint: undefined }
    : { ...check.server }
  return { ...check, checkedAt: now, server, toolkits: tools }
}

/** One log line naming what changed. */
function describeUpdate(check) {
  if (check === undefined) return 'no comparison was taken'
  const parts = TOOLKIT_KINDS
    .filter(kind => check.toolkits[kind].outdated === true)
    .map(kind => `${kind} toolkit ${check.toolkits[kind].current ?? 'unknown'} -> ${String(check.toolkits[kind].latest)}`)
  if (check.server.outdated === true) parts.push(`server ${String(check.server.current)} -> ${String(check.server.latest)}`)
  return parts.join(', ')
}

/**
 * Check for newer artifacts and start replacing only the outdated ones.
 * @param state - activation state.
 * @returns whether an update started, and the comparison it acted on.
 */
async function updateDependencies(state) {
  if (state.provisioning !== undefined) {
    return { started: false, phase: 'provisioning', check: state.updates }
  }
  const check = await checkDependencies(state)
  const plan = emptyPlan()
  plan.update.toolkits = TOOLKIT_KINDS.filter(kind => check.toolkits[kind].outdated === true)
  plan.update.server = check.server.outdated === true
  if (planIsEmpty(plan)) return { started: false, upToDate: true, check }
  const started = beginJob(state, plan, check)
  return { ...started, check }
}

/**
 * Resolve the one download route the next transfer uses, and its transport.
 *
 * The route and the fetch implementation are resolved together because they
 * must agree: direct and prefix both use a direct socket connection (prefix
 * only changes the URL), while proxy uses a fetch whose every request opens its
 * tunnel through the configured proxy. No branch falls back to another route.
 * @param state - activation state (its resolved options are read).
 * @returns the route record.
 */
async function resolveAcceleration(state) {
  const route = state.tools.resolveDownloadRoute({
    mode: state.options.downloadMode,
    githubProxy: state.options.githubProxy,
    proxy: state.options.proxy,
  })
  state.acceleration = route
  state.fetchImpl = route.mode === 'proxy'
    ? state.tools.createProxyFetch(state.options.proxy)
    : state.tools.directFetch
  const label = route.mode === 'proxy'
    ? route.trafficProxy
    : routeLabel(route.route)
  state.status.github = {
    mode: route.mode,
    // Exactly one entry: the page says which route the next request will use.
    routes: [label],
    // Never carries credentials.
    trafficProxy: route.trafficProxy ?? null,
  }
  state.log('info', route.mode === 'proxy'
    ? `github: through the proxy ${label}`
    : `github: ${route.mode}${route.mode === 'prefix' ? ` via ${label}` : ''}`)
  return route
}

/**
 * Apply the settings DSH just committed: remount the halves they affect.
 *
 * Discovery and mounting are local, so a remount costs milliseconds; the
 * binary and the toolkits are already on disk. A remount requested while a
 * fetch is running waits for it ({@link provision}).
 * @param state - activation state.
 */
async function remount(state) {
  if (state.disposed === true) return
  if (state.remounting === true || state.provisioning !== undefined) {
    state.remountRequested = true
    return
  }
  state.remounting = true
  try {
    state.options = resolveOptions(state.config)
    // A saved field must take effect without a restart, including the two
    // inputs the MCP argv is built from: the GitHub acceleration the next fetch
    // will use, and the MATLAB root a remounted bridge would start.
    await resolveAcceleration(state)
    state.matlab = await state.tools.discoverMatlabRoot({
      explicit: state.options.matlabRoot,
    })
    state.status.matlab = state.matlab
    if (state.matlab !== undefined && state.matlab.exists === false) {
      state.log('warn', `matlabRoot does not exist: ${state.matlab.root}`)
    }
    await disposeChildren(state)
    const toolkits = await discoverToolkits({
      explicitRoots: state.options.toolkitRoots,
      dataRoots: [state.dataRoot],
    })
    await mountSkillCatalog(state, toolkits, false)
    state.status.probe = undefined
    state.status.diagnostics = 'done'
    if (mcpEnabled(state)) {
      const binary = await state.tools.findMcpServer({
        explicit: state.options.mcpServerPath,
        dataRoot: state.dataRoot,
      })
      if (binary !== undefined) await bindTools(state, binary)
    } else {
      state.status.server = undefined
      state.status.probe = undefined
      state.status.diagnostics = 'done'
      state.status.error = undefined
      state.log('info', 'all MathWorks toolkits are switched off; the MATLAB MCP client is unmounted')
    }
    state.status.phase = state.status.error === undefined ? 'ready' : 'failed'
    state.sessionManager?.refreshAll()
    state.log('info', 'settings applied')
  } catch (cause) {
    const message = messageOf(cause)
    state.status.error = message
    state.status.phase = 'failed'
    state.log('error', `could not apply the new settings: ${message}`)
  } finally {
    state.remounting = false
    if (state.remountRequested === true) {
      state.remountRequested = false
      void remount(state)
    }
  }
}

/**
 * Coalesce the several `loader/volatile-update` events one save may produce.
 * @param state - activation state.
 */
function scheduleRemount(state) {
  if (state.disposed === true) return
  clearTimeout(state.remountTimer)
  state.remountTimer = setTimeout(() => {
    state.remountTimer = undefined
    void remount(state)
  }, 120)
  state.remountTimer.unref?.()
}

/**
 * Expose the resolved connectivity state over HTTP for diagnosis.
 *
 * The carrier may arrive after this plugin (see `mountWhenWebServer`), so the
 * route is registered through the same deferred path the JSON API uses.
 * @param state - activation state.
 */
function mountStatusRoute(state) {
  mountWhenWebServer(state, 'matlab-agentic: status route', webServer => [
    webServer.register({
      kind: 'exact',
      path: STATUS_PATH,
      // Same reason as the JSON routes: a read-only snapshot of paths and
      // versions is still this profile's business, so the policy is stated here
      // instead of inherited from the carrier's default.
      auth: 'required',
      resource: async () => new Response(`${JSON.stringify(state.status, null, 2)}\n`, {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      }),
    }),
  ])
}

/**
 * Activate the binding.
 * @param ctx - plugin context.
 * @param config - schema-validated configuration.
 * @param overrides - replacements for {@link DEFAULT_TOOLS}.
 * @returns the resolved status object.
 */
export async function activate(ctx, config, overrides = {}) {
  const options = resolveOptions(config)
  const log = (level, message) => {
    const line = `matlab-agentic: ${message}`
    if (level === 'error') ctx.logger.error(line)
    else if (level === 'warn') ctx.logger.warn(line)
    else if (level === 'debug') ctx.logger.debug?.(line)
    else ctx.logger.info(line)
  }
  const tools = { ...DEFAULT_TOOLS, ...overrides, log }
  const status = {
    plugin: PACKAGE_NAME,
    // The installed version, not the one this process happened to load: a
    // plugin updated and reloaded in place must not keep announcing the old one.
    version: readVersion(),
    // The page chooses its path examples from the host's platform, not from the
    // browser's: a Linux host can be viewed from a Windows browser.
    platform: process.platform,
    phase: 'starting',
    matlab: undefined,
    server: undefined,
    toolkit: undefined,
    toolkitReleases: [],
    github: undefined,
    progress: idleProgress(),
    skills: [],
    probe: undefined,
    // `done` until a server is bound: there is nothing to diagnose yet, and a
    // page must not read "still checking" as the normal resting state.
    diagnostics: 'done',
    warnings: [],
    bundleSync: undefined,
    error: undefined,
  }
  const dshHome = resolveDshHome()
  const dataRoot = join(dshHome, 'matlab')

  /** Everything the mount helpers, the API, and the background fetch share. */
  const state = {
    ctx,
    config,
    options,
    tools,
    status,
    log,
    ns: PLUGIN_ID,
    dataRoot,
    acceleration: { mode: 'direct', route: null, routes: [null], prefix: null, trafficProxy: null },
    matlab: undefined,
    logFolder: join(dataRoot, 'logs'),
    workspaceFile: join(dataRoot, 'workspace-folder.json'),
    toolkits: [],
    groups: [],
    plan: emptyPlan(),
    jobCheck: undefined,
    jobSwaps: 0,
    abort: undefined,
    // The transport downloads use: undefined means each caller's default
    // (the host's global fetch, or the plugin's own node:https for an
    // accelerated route). A configured proxy replaces it wholesale.
    fetchImpl: undefined,
    updates: undefined,
    // One-shot notice for the current activation. The client acknowledges it
    // through the plugin API after showing the bottom-right toast.
    dependencyNotice: undefined,
    progress: idleProgress(),
    provisioning: undefined,
    skillFiber: undefined,
    toolFiber: undefined,
    resetting: false,
    remounting: false,
    remountRequested: false,
    remountTimer: undefined,
    disposed: false,
    skillGuard: undefined,
    sessionToggles: undefined,
    sessionManager: undefined,
    readSessionState: undefined,
    setSessionDisabled: undefined,
  }
  status.progress = state.progress
  state.startProvisioning = plan => startProvisioning(state, plan)
  state.checkDependencies = () => checkDependencies(state)
  state.updateDependencies = () => updateDependencies(state)
  state.downloadDependencies = () => downloadDependencies(state)
  state.cancelDependencies = () => cancelDependencies(state)
  state.removeDependencies = () => removeDependencies(state)
  state.resetConnection = () => resetConnection(state)
  state.sessionToggles = new SessionToggleStore(join(dataRoot, SESSION_TOGGLES_FILE))
  try {
    await state.sessionToggles.load()
  } catch (cause) {
    // A damaged or unreadable per-session map must not disable the plugin's
    // skills and tools for everybody. Keep the empty state and report it.
    log('warn', `could not read the per-conversation MATLAB toggle state: ${messageOf(cause)}`)
  }

  mountShutdown(state)
  configureSettingsPresentation(ctx)
  installGlobalSkillGuard(state)
  installSessionToggles(state)
  if (options.statusRoute) mountStatusRoute(state)
  mountPluginApi(state)

  // ---- GitHub acceleration ------------------------------------------------
  // Both artifacts come from github.com, and a first fetch must still fit in a
  // startup that DSH Desktop abandons after 60 seconds. The route DSH already
  // chose (environment, market setting, or the China table) decides how much of
  // that budget the transfer needs.
  await resolveAcceleration(state)

  // The release package carries the three dependencies for win32-x64 and
  // linux-x64. On EVERY activation — independently of autoProvision, which only
  // controls network downloads — compare the managed copies with the bundle:
  // install missing ones, replace older or unreadable ones, never downgrade an
  // equal or newer local copy. This is local file work awaited before discovery
  // and mounting, so the current start already uses the synchronized copies.
  // Explicit mcpServerPath / toolkitRoots copies belong to the user and are
  // never read or written here. Other platforms have no bundle and keep the
  // normal first-run download path.
  try {
    const bundled = await tools.syncBundledDependencies({
      dataRoot,
      platform: process.platform,
      arch: process.arch,
      includeServer: options.mcpServerPath === undefined,
      includeToolkits: options.toolkitRoots.length === 0,
      serverVersion: tools.serverVersion,
    })
    const installed = bundled?.installed ?? []
    const updated = bundled?.updated ?? []
    const failed = bundled?.failed ?? []
    if (bundled?.available === true) {
      status.bundleSync = {
        key: bundled.key,
        installed,
        updated,
        skipped: bundled.skipped ?? [],
        failed,
      }
    }
    if (installed.length > 0) {
      log('info', `prepared bundled MATLAB dependencies for ${bundled.key} (${installed.join(', ')})`)
    }
    if (updated.length > 0) {
      const items = updated.map(entry => ({
        artifact: entry.artifact,
        from: entry.from ?? null,
        to: entry.to,
      }))
      state.dependencyNotice = {
        id: randomUUID(),
        updatedAt: new Date().toISOString(),
        items,
        acknowledged: false,
      }
      const summary = items.map(entry => `${entry.artifact} ${entry.from ?? 'unknown'} -> ${entry.to}`).join(', ')
      log('info', `automatically updated bundled MATLAB dependencies for ${bundled.key} (${summary})`)
    }
    for (const failure of failed) {
      log('warn', `could not synchronize bundled ${failure.artifact}: ${failure.error}`)
    }
  } catch (cause) {
    // A broken or partially copied bundle must not prevent the ordinary
    // provisioning path from using or downloading what is available.
    log('warn', `could not use bundled MATLAB dependencies: ${messageOf(cause)}`)
  }

  // Settings are committed without a restart, so the running binding has to
  // follow the values rather than the ones captured at activation.
  ctx.on('loader/volatile-update', () => scheduleRemount(state))
  mountWorkspaceFolderHook(state)

  // ---- Toolkit skills -----------------------------------------------------
  status.phase = 'skills'
  state.toolkits = await discoverToolkits({
    explicitRoots: options.toolkitRoots,
    dataRoots: [dataRoot],
  })
  if (options.autoProvision && options.toolkitRoots.length === 0) {
    // Both toolkits are dependencies: a profile that already has the MATLAB one
    // still needs the Simulink one, so absence is decided per kind. A configured
    // `toolkitRoots` means the user supplies the catalogs, and the plugin does
    // not add copies of its own; the Settings page can still install them.
    state.plan.install.toolkits = TOOLKIT_KINDS.filter(kind => !state.toolkits.some(toolkit => toolkit.kind === kind))
  }
  if (state.plan.install.toolkits.length === 0) {
    await mountSkillCatalog(state, state.toolkits, true)
  } else if (state.toolkits.length > 0) {
    // Mount what is already on disk so a background fetch of the other toolkit
    // cannot cost the user the skills they have; names that belong to the
    // missing toolkit are deferred rather than refused.
    await mountSkillCatalog(state, state.toolkits, true, state.plan.install.toolkits)
  }
  if (state.plan.install.toolkits.length > 0) {
    // A toolkit archive is a whole catalog: megabytes over one HTTP response,
    // which is exactly what a startup budget cannot host.
    const names = state.plan.install.toolkits.map(kind => toolkitSource(kind).displayName).join(' and ')
    log('info', `no ${names} found; downloading the newest release in the background so the fetch cannot hold up startup`)
  }

  // ---- MATLAB tools -------------------------------------------------------
  status.phase = state.plan.install.toolkits.length > 0 ? 'provisioning' : 'tools'
  state.matlab = await tools.discoverMatlabRoot({
    explicit: options.matlabRoot,
  })
  status.matlab = state.matlab
  if (state.matlab !== undefined && state.matlab.exists === false) {
    const message = `matlabRoot does not exist: ${state.matlab.root}`
    if (options.failOnStartupError) throw new Error(`matlab-agentic: ${message}`)
    log('warn', message)
  }
  await mkdir(state.logFolder, { recursive: true })

  const existing = await tools.findMcpServer({
    explicit: options.mcpServerPath,
    dataRoot,
  })
  if (existing !== undefined && state.plan.install.toolkits.length === 0) {
    // bindTools itself leaves the connector unmounted when all toolkits are off.
    await bindTools(state, existing)
  } else if (existing !== undefined) {
    // The binary is here, but the toolkit half is still being fetched and its
    // `mcp-server-extensions` belong in the first connection: bind the tools
    // after that fetch, in the background task, rather than connect twice.
    state.plan.install.server = true
    // Publish the binary now so the Settings page does not call an installed
    // server "not installed" for the duration of the toolkit install.
    state.status.server = { path: existing.path, source: existing.source, version: undefined }
  } else if (options.mcpServerPath !== undefined && mcpEnabled(state)) {
    throw new Error(`matlab-agentic: mcpServerPath does not point at a file: ${options.mcpServerPath}`)
  } else if (!mcpEnabled(state)) {
    status.probe = undefined
    status.diagnostics = 'done'
    log('info', 'all MathWorks toolkits are switched off; no MATLAB MCP client will be mounted')
  } else if (options.autoProvision !== true) {
    throw new Error(
      'matlab-agentic: the MATLAB MCP Server binary was not found. Install the plugin dependencies '
      + 'from Settings → MATLAB, or set mcpServerPath.',
    )
  } else {
    // 19.9 MB is the other transfer a 60-second startup cannot host.
    state.plan.install.server = true
    log('info', 'the MATLAB MCP Server binary is missing; downloading it in the background so the fetch cannot hold up startup')
  }

  if (planIsEmpty(state.plan)) {
    state.sessionManager?.refreshAll()
    status.phase = status.error === undefined ? 'ready' : 'failed'
    return status
  }

  // ---- Background fetch ---------------------------------------------------
  const started = await startProvisioning(state, state.plan)
  if (!started.started) {
    state.sessionManager?.refreshAll()
    status.phase = status.error === undefined ? 'ready' : 'failed'
    return status
  }
  if (options.provisionWaitMs > 0) {
    // A profile that would rather hold the start than appear without MATLAB
    // tools can wait, but only as long as it asked: whatever is still fetching
    // when the wait expires keeps going in the background.
    let timer
    const waited = new Promise(resolve => {
      timer = setTimeout(resolve, options.provisionWaitMs)
    })
    try {
      await Promise.race([state.provisioning ?? Promise.resolve(), waited])
    } finally {
      // The loser of the race must not keep the process alive.
      clearTimeout(timer)
    }
  }
  return status
}
