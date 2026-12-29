/**
 * MATLAB MCP Server release artifacts.
 *
 * Asset names come from MathWorks: the current spelling is
 * `matlab-mcp-server-<platform>-<arch>` and releases before 2026-06-18 used
 * `matlab-mcp-core-server-<matlab-arch>`. Both are attempted so a pinned older
 * release still resolves.
 *
 * Every attempt runs over the one route from {@link module:dsh-matlab/github}
 * and is bounded twice — a watchdog that aborts when the connection stops
 * producing bytes, and a budget for the whole download — because this runs
 * inside DSH's startup: a dead route must fail instead of holding the first
 * launch open. There is no fallback to another route.
 *
 * @module dsh-matlab/release
 */

import { chmod, mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { replacePath } from './fs-replace.js'
import { routeLabel, throughProxy } from './github.js'
import { directFetch, linkAbort, throwIfAborted } from './http.js'
import { createSha256, declaredBodyLength, sameDigest } from './integrity.js'
import { MCP_SERVER_SLUG, releaseAssets } from './updates.js'

/** Release download base; `latest` redirects to the newest tag. */
export const RELEASE_BASE = 'https://github.com/matlab/matlab-mcp-server/releases'

/** How long a route may take to answer with headers. */
const HEADERS_TIMEOUT_MS = 20_000

/** How long a route may go without delivering a single byte. */
const STALL_TIMEOUT_MS = 30_000

/** How long the release metadata (the published digests) may take per route. */
const METADATA_TIMEOUT_MS = 8_000

/** A response smaller than this cannot be the server binary. */
const MIN_BINARY_BYTES = 1_000_000

/** Log progress at this granularity, so a slow route is visible while it runs. */
const PROGRESS_STEP_BYTES = 5 * 1024 * 1024

/**
 * A failure in the local install half of a download: the asset arrived and
 * passed every check, but the verified copy could not be put in place.
 *
 * Another asset spelling would be the same program and would meet the same
 * local condition, so the caller reports this instead of trying the remaining
 * candidates — and never turns "the old server is still running" into a second
 * HTTP 404 that hides the real cause.
 */
class InstallFailure extends Error {}

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46])
/** Thin and fat Mach-O magics, little- and big-endian. */
const MACHO_MAGICS = [
  Buffer.from([0xce, 0xfa, 0xed, 0xfe]),
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
  Buffer.from([0xfe, 0xed, 0xfa, 0xce]),
  Buffer.from([0xfe, 0xed, 0xfa, 0xcf]),
  Buffer.from([0xca, 0xfe, 0xba, 0xbe]),
]

/** Binary file name inside a toolkit `bin/` folder. */
export function binaryFileName(platform) {
  return platform === 'win32' ? 'matlab-mcp-server.exe' : 'matlab-mcp-server'
}

/**
 * Candidate release asset names for one platform and architecture, newest spelling first.
 * @param platform - `process.platform` value.
 * @param arch - `process.arch` value.
 * @returns asset names to try in order; empty when MathWorks publishes no binary for the target.
 */
export function assetCandidates(platform, arch) {
  if (platform === 'win32' && arch === 'x64') {
    return ['matlab-mcp-server-windows-x64.exe', 'matlab-mcp-core-server-win64.exe']
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return ['matlab-mcp-server-macos-arm64', 'matlab-mcp-core-server-maca64']
  }
  if (platform === 'darwin' && arch === 'x64') {
    return ['matlab-mcp-server-macos-x64', 'matlab-mcp-core-server-maci64']
  }
  if (platform === 'linux' && arch === 'x64') {
    return ['matlab-mcp-server-linux-x64', 'matlab-mcp-core-server-glnxa64']
  }
  return []
}

/**
 * Build the download URL for one asset.
 * @param asset - release asset name.
 * @param tag - release tag, or `latest`.
 * @returns an absolute URL.
 */
export function assetUrl(asset, tag = 'latest') {
  return `${RELEASE_BASE}/${tag === 'latest' ? 'latest/download' : `download/${tag}`}/${asset}`
}

/**
 * Whether a payload starts like a program this platform can run.
 *
 * A public GitHub prefix that has lost its upstream answers with its own
 * branded page, sometimes larger than the size floor below; installing that as
 * the MATLAB MCP Server would replace "download failed" with "server starts and
 * exits immediately". A Windows executable is always PE, so its `MZ` header is
 * required; on POSIX an ELF/Mach-O binary or a `#!` script is accepted.
 * @param platform - `process.platform` value.
 * @param head - first bytes of the response.
 * @returns true when the payload is plausible for this platform.
 */
export function looksLikeExecutable(platform, head) {
  if (head === undefined || head.byteLength < 2) return false
  const text = head.subarray(0, 64).toString('latin1').trimStart().toLowerCase()
  if (text.startsWith('<!doctype') || text.startsWith('<html') || text.startsWith('<?xml')) return false
  if (text.startsWith('{') || text.startsWith('[')) return false
  if (platform === 'win32') return head[0] === 0x4d && head[1] === 0x5a
  if (head.byteLength < 4) return false
  if (head.subarray(0, 4).equals(ELF_MAGIC)) return true
  if (MACHO_MAGICS.some(magic => head.subarray(0, 4).equals(magic))) return true
  return text.startsWith('#!')
}

/**
 * Download and install the MATLAB MCP Server binary.
 *
 * One attempt per asset, over the one route the user chose. The first asset
 * spelling that yields a plausible binary wins and the winner is reported, so
 * the status route can explain which route the install came through.
 *
 * Asset-spelling fallback only covers failures of the transfer or its
 * verification. Once a complete payload is waiting beside the installed copy,
 * a failure at the swap boundary (the caller's `beforeReplace`, `chmod`, or
 * the rename) is reported immediately: trying the legacy spelling would
 * download the same program again only to encounter the same local condition.
 *
 * The published SHA-256 digest is read before the body and compared while the
 * body streams, so a mirror cannot substitute a different program: a mismatch
 * deletes the partial file and the failure is reported; no other route is
 * tried. When the release
 * metadata cannot be reached at all, the download still proceeds — a profile
 * behind a network that blocks `api.github.com` must not lose its MATLAB tools
 * — but the caller is told the result is unverified.
 *
 * @param options - destination directory, platform seams, routes, and fetch implementation.
 * @param options.directory - folder that receives the binary.
 * @param options.platform - `process.platform` value.
 * @param options.arch - `process.arch` value.
 * @param options.tag - release tag to download; defaults to `latest`.
 * @param options.routes - the single route from `resolveDownloadRoute`; defaults to direct only.
 * @param options.fetchImpl - fetch implementation; defaults to a direct connection.
 * @param options.timeoutMs - budget for the whole download across asset spellings (one route).
 * @param options.signal - aborts the transfer; the partial file is then removed.
 * @param options.beforeReplace - runs once the downloaded binary has been
 *   verified and before it is renamed over the installed copy, so the caller can
 *   stop the process that holds the old file open.
 * @param options.onProgress - called as bytes arrive, so a settings page can show a bar.
 * @param options.log - diagnostic sink receiving `{ level, message }`.
 * @returns the installed path, asset name, byte count, route, tag, digest, and
 *   whether the digest was verified.
 */
export async function downloadMcpServer(options) {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const fetchImpl = options.fetchImpl ?? directFetch
  const log = options.log ?? (() => {})
  const signal = options.signal
  const candidates = assetCandidates(platform, arch)
  if (candidates.length === 0) {
    throw new Error(`MathWorks publishes no matlab-mcp-server binary for ${platform}-${arch}`)
  }
  const routes = options.routes ?? [null]
  const budgetMs = options.timeoutMs ?? 300_000
  const deadline = Date.now() + budgetMs
  await mkdir(options.directory, { recursive: true })
  const destination = join(options.directory, binaryFileName(platform))
  // A previous process killed mid-download leaves `<binary>.download` behind;
  // it is never a runnable server and would only confuse the next diagnosis.
  await removeLeftoverDownloads(options.directory)

  // Resolve the tag and the digest before the body arrives. A pinned tag makes
  // the two answers describe the same release even if `latest` advances while
  // the download runs.
  const release = await readReleaseDigests(options, fetchImpl, log, deadline)
  const tag = release?.tag ?? options.tag
  const published = release?.assets ?? new Map()
  const listed = candidates.filter(asset => published.has(asset))
  const assets = listed.length > 0 ? listed : candidates
  const attempts = assets.flatMap(asset => routes.map(route => ({
    asset,
    route,
    digest: published.get(asset)?.digest,
    size: published.get(asset)?.size,
  })))
  const failures = []
  for (const [index, attempt] of attempts.entries()) {
    throwIfAborted(signal)
    if (Date.now() >= deadline) {
      failures.push(`budget of ${String(budgetMs)} ms spent with ${String(attempts.length - index)} attempt(s) untried`)
      break
    }
    const url = throughProxy(attempt.route, assetUrl(attempt.asset, tag))
    log({ level: 'info', message: `downloading ${url}` })
    try {
      const installed = await fetchAsset({
        url, destination, platform, deadline, fetchImpl, log, signal,
        beforeReplace: options.beforeReplace,
        digest: attempt.digest,
        size: attempt.size,
        onProgress: options.onProgress,
      })
      const integrity = installed.verified ? `sha256 ${installed.digest}` : 'no published checksum'
      log({ level: 'info', message: `installed ${destination} (${String(installed.bytes)} bytes via ${routeLabel(attempt.route)}; ${integrity})` })
      // An upgrade changes the asset name as well as its bytes. Removing the
      // previous spelling is what keeps "the binary this plugin runs" one file:
      // an old copy left beside it is a second program nobody selects.
      const removed = await removeStaleBinaries(options.directory, binaryFileName(platform))
      if (removed.length > 0) {
        log({ level: 'info', message: `removed the previous binary name(s): ${removed.join(', ')}` })
      }
      return {
        path: destination,
        asset: attempt.asset,
        bytes: installed.bytes,
        route: attempt.route,
        tag,
        digest: installed.digest,
        verified: installed.verified,
      }
    } catch (cause) {
      // A cancel is not a route failure: stop instead of walking the rest of
      // the asset spellings for a transfer nobody is waiting for.
      throwIfAborted(signal)
      const message = cause instanceof Error ? cause.message : String(cause)
      if (cause instanceof InstallFailure) {
        log({ level: 'warn', message: `could not install ${destination} after ${attempt.asset} was verified: ${message}` })
        throw new Error(
          `could not install the MATLAB MCP Server binary for ${platform}-${arch}: ${message}. `
          + installAdvice(platform),
        )
      }
      failures.push(`${attempt.asset} via ${routeLabel(attempt.route)}: ${message}`)
      log({ level: 'warn', message: `${routeLabel(attempt.route)} route failed for ${attempt.asset}: ${message}` })
    }
  }
  throw new Error(
    `could not download the MATLAB MCP Server binary for ${platform}-${arch}: ${failures.join('; ')}. `
    + `Download it manually from ${RELEASE_BASE}/latest and set mcpServerPath, `
    + `or check the selected download mode in Settings → MATLAB.`,
  )
}

/**
 * What a user can do about a binary that downloaded fine but could not replace
 * the installed copy.
 *
 * On Windows the usual reason is another process still executing the old
 * program: another DSH window, or the MATLAB MCP Server of one that has not
 * been closed. Settings → MATLAB's download mode is irrelevant to that, so the
 * hint points at the process instead of suggesting another URL.
 * @param platform - `process.platform` value.
 * @returns one sentence for the reported error.
 */
function installAdvice(platform) {
  const kept = 'No installed copy was replaced.'
  if (platform === 'win32') {
    return `${kept} Close any other DSH window and any leftover matlab-mcp-server.exe process that still uses the file, then try again.`
  }
  return `${kept} Close any process that still uses the file, then try again.`
}

/**
 * Read the published digests for the release an install is about to fetch.
 *
 * A missing answer is not fatal: an unverified install is still better than no
 * MATLAB tools on a network that blocks the API host. The reason is logged so
 * the Settings page and the log explain why nothing was verified.
 * @param options - the caller's platform-independent options.
 * @param fetchImpl - fetch implementation.
 * @param log - diagnostic sink.
 * @param deadline - end of the whole download budget.
 * @returns `{ tag, assets }`, or `undefined` when the metadata could not be read.
 */
async function readReleaseDigests(options, fetchImpl, log, deadline) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return undefined
  try {
    return await releaseAssets({
      slug: MCP_SERVER_SLUG,
      tag: options.tag,
      routes: options.routes,
      fetchImpl,
      timeoutMs: Math.max(1, Math.min(remaining, METADATA_TIMEOUT_MS)),
      log,
    })
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    log({ level: 'warn', message: `could not read the published checksum, so this install will not be verified: ${message}` })
    return undefined
  }
}

/**
 * Fetch one asset over one route, writing it through a temporary file.
 *
 * The body is hashed while it is written and the published byte count is
 * checked before the temporary file becomes the server, so a truncated or
 * substituted payload is never renamed into place.
 * @param options - resolved URL, destination, platform, deadline, digest, progress, and seams.
 * @returns the installed byte count, its SHA-256, and whether it was verified.
 */
async function fetchAsset(options) {
  const temp = `${options.destination}.download`
  const controller = new AbortController()
  const unlink = linkAbort(options.signal, controller)
  const remaining = () => Math.max(1, options.deadline - Date.now())
  const hash = createSha256()
  let watchdog
  let bytes = 0
  let reportAt = PROGRESS_STEP_BYTES
  let head
  let declared
  /** Restart the abort timer; `reason` is what a stalled route reports. */
  const watch = (afterMs, reason) => {
    clearTimeout(watchdog)
    watchdog = setTimeout(() => controller.abort(new Error(reason)), Math.max(1, afterMs))
  }
  try {
    watch(Math.min(remaining(), HEADERS_TIMEOUT_MS), `no response headers within ${String(HEADERS_TIMEOUT_MS / 1000)} s`)
    const response = await options.fetchImpl(options.url, { redirect: 'follow', signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
    const contentType = (response.headers?.get?.('content-type') ?? '').toLowerCase()
    if (contentType.includes('text/html')) throw new Error('answered with an HTML page instead of a binary')
    // The mirror's own length, when it states one, is the denominator a progress bar needs.
    const totalBytes = declaredBodyLength(response.headers)
    declared = totalBytes
    const handle = await open(temp, 'w')
    try {
      const body = response.body
      if (body !== null && typeof body?.[Symbol.asyncIterator] === 'function') {
        watch(Math.min(remaining(), STALL_TIMEOUT_MS), 'the route stopped sending data')
        for await (const chunk of body) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          // Keep up to the first 64 bytes whatever the transport's chunk size is.
          if (head === undefined || head.byteLength < 64) {
            head = Buffer.concat([head ?? Buffer.alloc(0), buffer.subarray(0, 64)])
          }
          await handle.write(buffer)
          hash.update(buffer)
          bytes += buffer.byteLength
          watch(Math.min(remaining(), STALL_TIMEOUT_MS), `the route stopped sending data after ${String(bytes)} bytes`)
          options.onProgress?.({ bytes, totalBytes })
          if (bytes >= reportAt) {
            reportAt += PROGRESS_STEP_BYTES
            options.log({ level: 'info', message: `${options.url}: ${String(Math.round(bytes / 1_048_576))} MB` })
          }
        }
      } else {
        const buffer = Buffer.from(await response.arrayBuffer())
        head = buffer
        await handle.write(buffer)
        hash.update(buffer)
        bytes = buffer.byteLength
        options.onProgress?.({ bytes, totalBytes })
      }
    } finally {
      await handle.close()
    }
    if (options.size !== undefined && bytes !== options.size) {
      throw new Error(`incomplete download: the release lists ${String(options.size)} bytes, the transfer carried ${String(bytes)}`)
    }
    if (options.size === undefined && declared !== undefined && bytes !== declared) {
      throw new Error(`incomplete download: ${String(declared)} bytes were declared, ${String(bytes)} arrived`)
    }
    const actual = hash.hex()
    if (options.digest !== undefined && !sameDigest(options.digest, actual)) {
      throw new Error(`checksum mismatch: the release publishes sha256 ${options.digest}, the download hashed to ${actual}`)
    }
    if (bytes < MIN_BINARY_BYTES) throw new Error(`only ${String(bytes)} bytes`)
    if (!looksLikeExecutable(options.platform, head)) throw new Error('payload is not a runnable program for this platform')
    // The verified payload is complete; only now is the installed copy touched,
    // and only after the caller has closed whatever was holding it open.
    throwIfAborted(options.signal)
    try {
      await options.beforeReplace?.()
    } catch (cause) {
      // A caller that could not stop its server is an install failure: the
      // downloaded binary is complete, but replacing now would fail (or, worse,
      // succeed while the old process keeps answering). Report it as such.
      throw new InstallFailure(
        `the running MATLAB MCP Server could not be stopped before the swap: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      )
    }
    throwIfAborted(options.signal)
    try {
      await chmod(temp, 0o755)
    } catch (cause) {
      throw new InstallFailure(
        `could not mark the downloaded binary as executable: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      )
    }
    try {
      await replacePath(temp, options.destination)
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause)
      const busy = cause?.code === 'EPERM' || cause?.code === 'EBUSY' || cause?.code === 'EACCES'
      throw new InstallFailure(
        busy
          ? `the existing ${options.destination} is still in use and could not be replaced: ${detail}`
          : `could not replace ${options.destination}: ${detail}`,
        { cause },
      )
    }
    return { bytes, digest: actual, verified: options.digest !== undefined }
  } finally {
    clearTimeout(watchdog)
    unlink()
    // Success renamed the file away; a failure must not leave a partial one.
    await rm(temp, { force: true })
  }
}

/**
 * Remove `<binary>.download` leftovers from an interrupted run.
 *
 * Scoped to this plugin's own temp names: another process's partially written
 * file is not this call's to delete, and pnpm may be writing elsewhere in the
 * same folder.
 * @param directory - folder that holds the server binary.
 */
async function removeLeftoverDownloads(directory) {
  for (const name of await listFiles(directory)) {
    if (!name.endsWith('.download')) continue
    if (!/^matlab-mcp-(?:core-)?server[-A-Za-z0-9._]*?\.download$/u.test(name)) continue
    await rm(join(directory, name), { force: true }).catch(() => {})
  }
}

/**
 * Remove previous spellings of the server binary, keeping the installed one.
 *
 * MathWorks renamed the asset from `matlab-mcp-core-server-<arch>` to
 * `matlab-mcp-server-<platform>-<arch>`, and a plugin data folder that has been
 * through both names holds two executables. Only the name the plugin resolves
 * is run, so the other one is dead weight left over from a different version —
 * exactly the kind of file an update is allowed to overwrite or remove.
 * @param directory - folder that holds the server binary.
 * @param keep - file name of the binary just installed.
 * @returns the names that were removed.
 */
async function removeStaleBinaries(directory, keep) {
  const removed = []
  for (const name of await listFiles(directory)) {
    if (name === keep) continue
    if (!/^matlab-mcp-(?:core-)?server[-A-Za-z0-9._]*?(?:\.exe)?$/u.test(name)) continue
    try {
      await rm(join(directory, name), { force: true })
      removed.push(name)
    } catch {
      // A file Windows still has open is left for the next start to clear.
    }
  }
  return removed
}

/** List the plain file names in a folder, tolerating an absent one. */
async function listFiles(directory) {
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    return entries.filter(entry => entry.isFile()).map(entry => entry.name)
  } catch {
    return []
  }
}

/**
 * Read the version a server binary reports.
 * @param run - command runner.
 * @param path - binary path.
 * @returns the version line, or `undefined` when the binary cannot run.
 */
export async function readBinaryVersion(run, path) {
  const result = await run(path, ['--version'], { allowFailure: true, timeoutMs: 20_000 })
  if (result.code !== 0) return undefined
  const line = result.stdout.split(/\r?\n/u).map(entry => entry.trim()).find(entry => entry.length > 0)
  return line
}

/**
 * Whether a path exists and looks like an executable file.
 * @param path - candidate path.
 * @returns true when the file is present.
 */
export async function isFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
