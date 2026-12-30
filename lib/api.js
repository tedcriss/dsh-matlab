/**
 * The plugin's own HTTP surface, for the Settings page and the progress dialog.
 *
 * The client half is deliberately thin: it renders what this module reports and
 * posts two kinds of intent — "save these settings" and "fetch what is missing".
 * Everything else (schema validation, the profile patch, the Loader reconcile)
 * stays in DSH's `settings` service, so the Settings page cannot invent config
 * that `cordis.patch.yml` would not accept.
 *
 * Routes are same-origin with the GUI page and answer JSON only. They are
 * registered on the same web carrier as `GET /plugin/matlab/status`, which the
 * page already reads.
 *
 * The carrier has two route shapes, and choosing the wrong one silently breaks
 * half the page: `resource` maps a Fetch `Request` to a `Response` but the
 * carrier answers every method other than `GET`/`HEAD` with its own 405 before
 * the function runs, so a mutation posted through it is never delivered. A
 * `handler` owns the Node request/response pair and therefore is the only shape
 * that can read a `POST` body. Reads stay `resource`; every mutation is a
 * `handler` ({@link answerPost}).
 *
 * @module dsh-matlab/api
 */

import { resolveOptions } from './options.js'
import { selectSkillGroups } from './toolkit.js'
import { downloadHint } from './download-hint.js'

/** Base path of the plugin's JSON routes. */
export const API_BASE = '/plugin/matlab'

/** Largest mutation body the page may post; the whole config form is a few KiB. */
const MAX_BODY_BYTES = 256 * 1024

/** One path per question the client asks. */
export const API_PATHS = Object.freeze({
  state: `${API_BASE}/state`,
  progress: `${API_BASE}/progress`,
  config: `${API_BASE}/config`,
  provision: `${API_BASE}/provision`,
  update: `${API_BASE}/update`,
  dependencies: `${API_BASE}/dependencies`,
  cancel: `${API_BASE}/cancel`,
  reset: `${API_BASE}/reset`,
  updateNotice: `${API_BASE}/update-notice`,
  session: `${API_BASE}/session`,
  sessionToggle: `${API_BASE}/session-toggle`,
})

/**
 * Fields the Settings page may write.
 *
 * The fields the current page may write. DSH's `settings.update` refuses
 * anything not `.volatile()`; keeping this list means a page bug or stale
 * client gets a clear 400 instead of a confusing Loader error. The schema
 * retains the legacy `useProxy` / `downloadRegion` fields so old profiles load
 * and migrate, but the new page never writes them: `downloadMode` and its one
 * matching field are the only download choice.
 */
export const EDITABLE_FIELDS = Object.freeze([
  'matlabRoot',
  'mcpServerPath',
  'toolLoading',
  'startupTimeoutMs',
  'displayMode',
  'sessionMode',
  'initialWorkingFolder',
  'useWorkspaceFolder',
  'initializeMatlabOnStartup',
  'disableTelemetry',
  'serverName',
  'agentName',
  'toolCallTimeoutMs',
  'downloadMode',
  'githubProxy',
  'proxyUrl',
  'provisionTimeoutMs',
  'provisionWaitMs',
  'toolkitRoots',
  'skillGroups',
  'disableMatlabSkills',
  'disableSimulinkSkills',
  'extensionFiles',
  'watchSkills',
])

/**
 * Run route registrations once the host's web carrier exists.
 *
 * `webServer` is typically mounted after this plugin — DSH's own market injects
 * it for the same reason — so `ctx.get('webServer')` at activation time is
 * `undefined` and every route would answer 404 for the life of the process.
 * `ctx.inject` runs the registration when the service appears and disposes it
 * when the service goes away, which is the contract a route has with its
 * carrier.
 * @param state - activation state.
 * @param label - effect label for diagnostics.
 * @param register - receives the web server; returns its route disposers.
 */
export function mountWhenWebServer(state, label, register) {
  const { ctx, log } = state
  const install = webServer => {
    const offs = register(webServer)
    return () => {
      for (const off of offs) off()
    }
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], child => {
      child.effect(() => install(child.webServer), label)
    })
    return
  }
  const webServer = ctx.get?.('webServer')
  if (webServer !== undefined && typeof webServer.register === 'function') {
    ctx.effect(() => install(webServer), label)
    return
  }
  log('debug', 'no web server in this profile; MATLAB routes are not served')
}

/**
 * Register the plugin's JSON routes.
 * @param state - activation state shared with the background fetch.
 * @param state.ctx - plugin context.
 * @returns nothing; the routes are owned by the plugin's fiber.
 */
export function mountPluginApi(state) {
  mountWhenWebServer(state, 'matlab-agentic: settings routes', webServer => {
    // Every route names `auth: 'required'` even though that is the carrier's
    // default: these routes read and rewrite the profile's configuration, so the
    // intent has to be visible in the registration rather than inherited from a
    // framework default that a future release could change. The browser that
    // renders this page holds an admitted peer; anything without one is refused
    // before the handler runs, which is also why `sameOrigin` below is a second
    // line of defence and not the only one.
    const auth = 'required'
    const offs = [
      webServer.register({ kind: 'exact', path: API_PATHS.state, auth, resource: () => jsonResponse(stateView(state)) }),
      webServer.register({
        kind: 'exact',
        path: API_PATHS.progress,
        auth,
        resource: () => jsonResponse({
          ...progressView(state.progress, state.options),
          autoUpdate: updateNoticeView(state),
        }),
      }),
      webServer.register({ kind: 'exact', path: API_PATHS.config, auth, handler: (request, response) => saveConfig(state, request, response) }),
      webServer.register({ kind: 'exact', path: API_PATHS.provision, auth, handler: (request, response) => provisionNow(state, request, response) }),
      webServer.register({ kind: 'exact', path: API_PATHS.update, auth, handler: (request, response) => updateNow(state, request, response) }),
      webServer.register({ kind: 'exact', path: API_PATHS.dependencies, auth, handler: (request, response) => dependenciesNow(state, request, response) }),
      webServer.register({ kind: 'exact', path: API_PATHS.cancel, auth, handler: (request, response) => cancelNow(state, request, response) }),
      webServer.register({ kind: 'exact', path: API_PATHS.reset, auth, handler: (request, response) => resetNow(state, request, response) }),
      webServer.register({ kind: 'exact', path: API_PATHS.updateNotice, auth, handler: (request, response) => updateNoticeNow(state, request, response) }),
      webServer.register({ kind: 'exact', path: API_PATHS.session, auth, resource: request => sessionStateNow(state, request) }),
      webServer.register({ kind: 'exact', path: API_PATHS.sessionToggle, auth, handler: (request, response) => sessionToggleNow(state, request, response) }),
    ]
    // A line in the log now answers "is the Settings page able to talk to the
    // Host?" without making the reader guess from a 404 in the page.
    state.log('info', `settings API ready (${API_BASE}/state, /progress, /config, /provision, /update, /dependencies, /cancel, /reset, /update-notice, /session, /session-toggle)`)
    return offs
  })
}

/**
 * The configuration as it is stored, not as it was last applied.
 *
 * `state.options` is a snapshot: `remount()` replaces it 120 ms after DSH
 * commits a change, so a page that reloaded immediately after saving saw the
 * previous values and its controls snapped back (the checkbox turned itself on
 * again, while a later visit showed the saved state). The plugin's `config`
 * carries the same values as live references — the Loader updates them in place
 * when a volatile field changes — so reading it here reports a save as soon as
 * the write returns.
 *
 * A value the resolver rejects (a malformed `githubProxy`, for example) is not
 * visible in the page either: the remount reports it as the activation error,
 * and the last applied values stay the answer until it is fixed.
 * @param state - activation state.
 * @returns normalized options for every field the page renders.
 */
function committedOptions(state) {
  const config = state.config
  if (config === null || config === undefined) return state.options
  try {
    return resolveOptions(config)
  } catch {
    return state.options
  }
}

/**
 * The page's whole view of the plugin.
 * @param state - activation state.
 * @returns JSON-serializable state.
 */
export function stateView(state) {
  const descriptor = ownDescriptor(state)
  const { status } = state
  const options = committedOptions(state)
  return {
    plugin: 'dsh-matlab',
    // The page shows which plugin release is running; it comes from the same
    // package.json the status route reports.
    version: status.version,
    // `process.platform` of the Host process. The page uses it to show path
    // examples for the machine MATLAB runs on, not for the browser viewing it.
    platform: status.platform ?? process.platform,
    phase: status.phase,
    error: status.error ?? null,
    errorHint: downloadHint(status.error, options) ?? null,
    revision: descriptor?.revision ?? null,
    editable: descriptor !== undefined,
    config: {
      matlabRoot: options.matlabRoot ?? '',
      mcpServerPath: options.mcpServerPath ?? '',
      toolLoading: options.toolLoading,
      startupTimeoutMs: options.startupTimeoutMs,
      displayMode: options.displayMode,
      sessionMode: options.sessionMode,
      initialWorkingFolder: options.initialWorkingFolder ?? '',
      useWorkspaceFolder: options.useWorkspaceFolder === true,
      initializeMatlabOnStartup: options.initializeMatlabOnStartup,
      disableTelemetry: options.disableTelemetry,
      serverName: options.serverName,
      agentName: options.agentName,
      toolCallTimeoutMs: options.toolCallTimeoutMs,
      downloadMode: options.downloadMode,
      githubProxy: options.githubProxy ?? '',
      proxyUrl: options.proxyUrl ?? '',
      provisionTimeoutMs: options.provisionTimeoutMs,
      provisionWaitMs: options.provisionWaitMs,
      toolkitRoots: options.toolkitRoots,
      skillGroups: options.skillGroups,
      disableMatlabSkills: options.disableMatlabSkills === true,
      disableSimulinkSkills: options.disableSimulinkSkills === true,
      extensionFiles: options.extensionFiles,
      watchSkills: options.watchSkills,
    },
    groups: state.groups,
    // Which switches the *stored* configuration selects. The mounted catalog is
    // replaced about a tick after a save, so a page that reads immediately would
    // otherwise show the previous selection and snap the switches back.
    selectedGroups: selectedGroupIds(state, options),
    matlab: state.matlab ?? null,
    server: status.server ?? null,
    github: status.github ?? null,
    toolkit: status.toolkit ?? [],
    toolkitReleases: status.toolkitReleases ?? [],
    probe: status.probe === undefined
      ? null
      : {
        ok: status.probe.ok,
        tools: (status.probe.tools ?? []).map(tool => tool.name),
        resources: (status.probe.resources ?? []).map(resource => resource.uri),
        error: status.probe.error ?? null,
      },
    warnings: status.warnings ?? [],
    // `pending` while the version read and the startup probe are still running;
    // the page shows a dash rather than an empty server version meanwhile.
    diagnostics: status.diagnostics ?? 'done',
    progress: progressView(state.progress, options),
    updates: state.updates ?? null,
    bundleSync: status.bundleSync ?? null,
  }
}

/**
 * Resolve `skillGroups` against the groups this profile knows about.
 *
 * The same matching the mount uses ({@link selectSkillGroups}), so the switches
 * and the catalog cannot disagree about what a bare name or a `kind:name` entry
 * selects. Required groups are always included.
 * @param state - activation state.
 * @param options - the committed options.
 * @returns the ids of the selected groups.
 */
function selectedGroupIds(state, options) {
  const groups = state.groups ?? []
  if (groups.length === 0) return []
  const selection = selectSkillGroups([{ groups }], options.skillGroups ?? [])
  return selection.groups.map(group => group.id)
}

/**
 * Just enough of the fetch state for a progress bar.
 * @param progress - the shared progress record.
 * @returns JSON-serializable progress.
 */
export function progressView(progress, options = {}) {
  const record = progress ?? { active: false, stage: 'idle' }
  const total = record.totalBytes
  const bytes = record.bytes ?? 0
  return {
    active: record.active === true,
    kind: record.kind ?? 'install',
    stage: record.stage ?? 'idle',
    bytes,
    totalBytes: total ?? null,
    percent: typeof total === 'number' && total > 0 ? Math.min(100, Math.round((bytes / total) * 100)) : null,
    route: record.route ?? null,
    // Which toolkit a `toolkit` stage is fetching, so the dialog names it.
    toolkit: record.toolkit ?? null,
    startedAt: record.startedAt ?? null,
    elapsedMs: record.startedAt === undefined ? 0 : Date.now() - record.startedAt,
    error: record.error ?? null,
    errorHint: downloadHint(record.error, options) ?? null,
  }
}

/**
 * The pending bottom-right notice for dependencies updated during this start.
 *
 * The Host keeps the notice in memory for the current activation only. Once a
 * client has shown it and acknowledged the id, later polls and page reloads no
 * longer receive it; the diagnostic record in `status.bundleSync` stays.
 * @param state - activation state.
 * @returns JSON-serializable notice, or `null` when nothing is pending.
 */
export function updateNoticeView(state) {
  const notice = state?.dependencyNotice
  if (notice === undefined || notice === null || notice.acknowledged === true) return null
  return {
    id: notice.id,
    updatedAt: notice.updatedAt,
    items: (notice.items ?? []).map(item => ({
      artifact: item.artifact,
      from: item.from ?? null,
      to: item.to ?? null,
    })),
  }
}

/**
 * Save the fields the page edited.
 * @param state - activation state.
 * @param request - the Node request carrying `{ patch, revision }`.
 * @param response - the Node response, owned to completion.
 */
async function saveConfig(state, request, response) {
  await answerPost(request, response, async body => {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return { status: 400, payload: { ok: false, error: 'body must be a JSON object' } }
    }
    const outcome = await applyConfigPatch(state, body.patch, body.revision)
    if (outcome.status !== 200) {
      return {
        status: outcome.status,
        payload: {
          ok: false,
          error: outcome.error,
          hint: downloadHint(outcome.error, committedOptions(state)) ?? undefined,
        },
      }
    }
    state.log('info', 'settings updated through the plugin page; remounting what they affect')
    return { status: 200, payload: { ok: true } }
  })
}

/**
 * Merge one config patch through DSH's settings service.
 * @param state - activation state.
 * @param patch - fields to merge; must be {@link EDITABLE_FIELDS}.
 * @param revision - revision the page read, for conflict detection.
 * @returns `{ status }` on success, or `{ status, error }`.
 */
export async function applyConfigPatch(state, patch, revision) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return { status: 400, error: 'patch must be a JSON object' }
  }
  for (const key of Object.keys(patch)) {
    if (!EDITABLE_FIELDS.includes(key)) return { status: 400, error: `"${key}" is not editable here` }
  }
  const settings = state.ctx.get?.('settings')
  if (settings === undefined || typeof settings.update !== 'function') {
    return { status: 503, error: 'the settings service is not available in this profile' }
  }
  try {
    await settings.update(state.ns, patch, revision)
    return { status: 200 }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    // A moved revision means another editor touched the same form first. The
    // settings service tags that case with a stable code, so the page reports a
    // conflict without having to read the wording; the text match keeps older
    // runtimes, whose error carried no code, behaving the same way.
    const conflict = cause?.code === 'SETTINGS_CONFLICT' || /revision|changed since|conflict/iu.test(message)
    return { status: conflict ? 409 : 400, error: message }
  }
}

/**
 * Fetch whatever is missing, on demand.
 * @param state - activation state.
 * @param request - the Node request; `POST` only.
 * @param response - the Node response.
 */
async function provisionNow(state, request, response) {
  await answerPost(request, response, async () => {
    const outcome = await state.startProvisioning()
    return { status: outcome.started ? 202 : 200, payload: { ok: true, ...outcome } }
  })
}

/**
 * Check for newer artifacts, or install them.
 *
 * `{ check: true }` only reads the published tags (two small probes) and reports
 * what is outdated; the default starts the update, which stops the running
 * halves before replacing what they run from.
 * @param state - activation state.
 * @param request - the Node request; `POST` only.
 * @param response - the Node response.
 */
async function updateNow(state, request, response) {
  await answerPost(request, response, async body => {
    if (body?.check === true) {
      const check = await state.checkDependencies()
      return { status: 200, payload: { ok: true, ...check } }
    }
    const outcome = await state.updateDependencies()
    return { status: outcome.started ? 202 : 200, payload: { ok: true, ...outcome } }
  })
}

/**
 * Install the newest artifacts from scratch, or delete the local ones.
 *
 * `download` cleans what is on disk and then fetches both artifacts, because the
 * button promises "the newest", not "whatever is missing"; `remove` deletes only
 * the copies the plugin installed, so a user's own `mcpServerPath` or
 * `toolkitRoots` folder is never touched.
 * @param state - activation state.
 * @param request - the Node request; `POST` only.
 * @param response - the Node response.
 */
async function dependenciesNow(state, request, response) {
  await answerPost(request, response, async body => {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return { status: 400, payload: { ok: false, error: 'body must be a JSON object' } }
    }
    if (body.action === 'download') {
      const outcome = await state.downloadDependencies()
      return { status: outcome.started ? 202 : 200, payload: { ok: outcome.started === true, ...outcome } }
    }
    if (body.action === 'remove') {
      const outcome = await state.removeDependencies()
      return { status: outcome.removed ? 200 : 409, payload: { ok: outcome.removed === true, ...outcome } }
    }
    return { status: 400, payload: { ok: false, error: '"action" must be "download" or "remove"' } }
  })
}

/**
 * Stop the download that is running.
 *
 * Separate from the dependency actions because it applies to whichever job is
 * in flight — a first install, a replacement, or "download the newest" — and
 * because a cancel is not an artifact decision: nothing is downloaded, deleted
 * or configured by it.
 * @param state - activation state.
 * @param request - the Node request; `POST` only.
 * @param response - the Node response.
 */
async function cancelNow(state, request, response) {
  await answerPost(request, response, async () => {
    if (typeof state.cancelDependencies !== 'function') {
      return { status: 503, payload: { ok: false, error: 'this Host cannot cancel a download' } }
    }
    const outcome = await state.cancelDependencies()
    // 202: the request was accepted, and the job reports `cancelled` once it has
    // unwound. 409: there was nothing to cancel, which is not an error.
    return {
      status: outcome.cancelled === true ? 202 : 409,
      payload: { ok: outcome.cancelled === true, ...outcome },
    }
  })
}

/**
 * Rebuild the MATLAB MCP connection from the composer's menu.
 *
 * The operation is a connection reset, not an instance action: the MCP server
 * publishes neither a session list nor a per-session stop. A reset that cannot
 * run says why, so the menu can show the Host's own reason instead of a silent
 * no-op.
 * @param state - activation state.
 * @param request - the Node request; `POST` only.
 * @param response - the Node response.
 */
async function resetNow(state, request, response) {
  await answerPost(request, response, async () => {
    if (typeof state.resetConnection !== 'function') {
      return { status: 503, payload: { ok: false, error: 'this Host cannot reset the MATLAB connection' } }
    }
    const outcome = await state.resetConnection()
    if (outcome.reset === true) {
      return { status: 200, payload: { ok: true, ...outcome } }
    }
    return {
      status: 409,
      payload: { ok: false, error: outcome.reason ?? 'the MATLAB connection was not reset', ...outcome },
    }
  })
}

/**
 * Mark the current automatic-update toast as shown.
 *
 * Acknowledgement is keyed by the notice id: a delayed click from a previous
 * page must not dismiss a notice created by a later activation.
 * @param state - activation state.
 * @param request - the Node request carrying `{ id }`.
 * @param response - the Node response.
 */
async function updateNoticeNow(state, request, response) {
  await answerPost(request, response, async body => {
    const notice = state.dependencyNotice
    if (notice === undefined || notice === null) {
      return { status: 200, payload: { ok: true, acknowledged: false } }
    }
    if (typeof body?.id !== 'string' || body.id === '') {
      return { status: 400, payload: { ok: false, error: '"id" must be a non-empty string' } }
    }
    if (body.id !== notice.id) {
      return { status: 409, payload: { ok: false, acknowledged: false, error: 'the automatic-update notice has changed' } }
    }
    notice.acknowledged = true
    return { status: 200, payload: { ok: true, acknowledged: true } }
  })
}

/**
 * Read one conversation's temporary-disable state for the composer menu.
 * @param state - activation state.
 * @param request - the Fetch request carrying `?sessionId=`.
 * @returns a JSON response.
 */
function sessionStateNow(state, request) {
  if (typeof state.readSessionState !== 'function') {
    return jsonResponse({
      ok: false,
      error: 'per-conversation MATLAB toggles are not available in this host',
    }, 503)
  }
  let sessionId = ''
  try {
    sessionId = new URL(request.url).searchParams.get('sessionId') ?? ''
  } catch {
    sessionId = ''
  }
  const outcome = state.readSessionState(sessionId)
  return jsonResponse(outcome.payload, outcome.status)
}

/**
 * Change one conversation's temporary-disable state.
 * @param state - activation state.
 * @param request - the Node request carrying `{ sessionId, disabled }`.
 * @param response - the Node response.
 */
async function sessionToggleNow(state, request, response) {
  await answerPost(request, response, async body => {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return { status: 400, payload: { ok: false, error: 'body must be a JSON object' } }
    }
    if (typeof state.setSessionDisabled !== 'function') {
      return {
        status: 503,
        payload: { ok: false, error: 'per-conversation MATLAB toggles are not available in this host' },
      }
    }
    return state.setSessionDisabled(body.sessionId, body.disabled)
  })
}

/** The descriptor DSH holds for this plugin, when the settings service is mounted. */
function ownDescriptor(state) {
  const settings = state.ctx.get?.('settings')
  if (settings === undefined || typeof settings.describe !== 'function') return undefined
  try {
    return settings.describe({ redactSecrets: true }).find(row => row.ns === state.ns)
  } catch {
    return undefined
  }
}

/**
 * Answer one JSON mutation on the web carrier.
 *
 * The carrier routes only `GET`/`HEAD` to a `resource` and answers every other
 * method with its own 405 before the function is called, so a mutation must
 * register as a `handler`. This wrapper owns that Node exchange: method,
 * same-origin guard, body parsing with a bound, and a JSON answer in every
 * case, including a thrown background failure.
 * @param request - Node request.
 * @param response - Node response, owned to completion.
 * @param run - receives the parsed body; returns `{ status, payload }`.
 */
async function answerPost(request, response, run) {
  if (request.method !== 'POST') return methodNotAllowed(response, 'POST')
  if (!sameOrigin(request)) return writeJson(response, { ok: false, error: 'cross-origin request refused' }, 403)
  const contentType = String(request.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    return writeJson(response, { ok: false, error: 'content-type must be application/json' }, 415)
  }
  let body
  try {
    body = await readNodeJson(request)
  } catch (cause) {
    return writeJson(response, { ok: false, error: messageOf(cause) }, cause.statusCode ?? 400)
  }
  try {
    const outcome = await run(body)
    writeJson(response, outcome.payload, outcome.status)
  } catch (cause) {
    writeJson(response, { ok: false, error: messageOf(cause) }, 500)
  }
}

/**
 * Read one bounded JSON body from a Node request.
 * @param request - Node request stream.
 * @returns the parsed value; an empty body is `{}`.
 */
async function readNodeJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw httpError(413, 'request body is too large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw httpError(400, 'body must be JSON')
  }
}

/** Whether a mutation came from this GUI origin; a missing Origin (curl) is allowed. */
function sameOrigin(request) {
  const origin = request.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  try {
    return new URL(origin).host === request.headers.host
  } catch {
    return false
  }
}

function httpError(statusCode, message) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

function messageOf(cause) {
  return cause instanceof Error ? cause.message : String(cause)
}

function methodNotAllowed(response, allowed) {
  writeJson(response, { ok: false, error: `method not allowed; use ${allowed}` }, 405, { allow: allowed })
}

/**
 * Write one JSON response on a Node response.
 * @param response - Node response.
 * @param payload - JSON-serializable body.
 * @param status - HTTP status.
 * @param headers - extra headers.
 */
function writeJson(response, payload, status = 200, headers = {}) {
  if (response.writableEnded === true) return
  const text = JSON.stringify(payload)
  try {
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
      ...headers,
    })
    response.end(text)
  } catch {
    // The page navigated away mid-answer; there is nothing left to write to.
    response.destroy?.()
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}
