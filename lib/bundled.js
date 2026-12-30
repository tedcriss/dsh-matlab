/**
 * Keep the plugin-managed dependencies at least as new as the copies shipped
 * inside the plugin package.
 *
 * The GitHub release and the npm package carry the MCP Server binary for
 * win32-x64 and linux-x64 plus both toolkit catalogs (the catalogs are plain
 * files, so they are shared between those platforms). The files live under
 * `bundle/` in the package; they are not an alternate permanent installation.
 *
 * Every activation compares the ordinary `$DSH_HOME/matlab` copies with the
 * bundle manifest BEFORE the plugin discovers or mounts them:
 *
 * - missing artifacts are installed from the bundle;
 * - an older local artifact is replaced by the bundled one;
 * - an equal or newer local artifact is left untouched, so a download from the
 *   Settings page is never downgraded to the copy that happened to ship with
 *   the plugin.
 *
 * The server is compared by the semver it reports (`--version`). Toolkit tags
 * are compared by their month and optional suffix (`MATK-2026.12.b`); a local
 * copy whose version cannot be determined is treated as needing replacement so
 * a damaged or unknown checkout cannot pin the plugin to an old catalog.
 *
 * The server is replaced by a complete same-directory copy plus one atomic
 * rename. A toolkit directory is staged under a sibling name, the old directory
 * is moved to a backup, and only then is the staged copy moved into place; a
 * failed swap restores the old directory. A single failed artifact does not
 * stop the remaining ones; the result reports it so activation can log a
 * warning while still telling the user about any updates that did succeed.
 *
 * Other platforms and architectures are simply not bundled. `sync` reports
 * that and activation keeps its existing first-run download path.
 *
 * @module dsh-matlab/bundled
 */

import { chmod, copyFile, cp, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { sameDigest, sha256Hex } from './integrity.js'
import { TOOLKIT_KINDS, TOOLKIT_SOURCES, readToolkitRelease, toolkitDirectory } from './provision.js'
import { binaryFileName, readBinaryVersion } from './release.js'
import { runCommand } from './run.js'
import { compareVersions, formatVersion, parseVersion } from './updates.js'

/** The two platforms shipped in the release package, in canonical key form. */
export const BUNDLED_PLATFORMS = Object.freeze(['win32-x64', 'linux-x64'])

/** Shape of the manifest this runtime understands. */
export const BUNDLE_FORMAT = 1

/** A monthly toolkit tag such as `MATK-2026.12.b`. */
const TOOLKIT_TAG = /^([A-Za-z][A-Za-z0-9]*)-(\d{4})\.(\d{1,2})(?:\.([A-Za-z]+|\d+))?$/u

/** Errors that mean "the path is temporarily held", not "the operation is forbidden". */
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

/** Same bounded retry window as lib/fs-replace.js: about two seconds. */
const MOVE_ATTEMPTS = 20
const MOVE_DELAY_MS = 100

/**
 * The key of a supported bundled platform, or `undefined` when that platform is
 * not shipped in the package. Only 64-bit Windows and Linux are supported here;
 * everything else keeps the first-run download path.
 * @param platform - `process.platform` value.
 * @param arch - `process.arch` value.
 * @returns `win32-x64`, `linux-x64`, or `undefined`.
 */
export function bundledPlatformKey(platform, arch) {
  const key = `${String(platform)}-${String(arch)}`
  return BUNDLED_PLATFORMS.includes(key) ? key : undefined
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch (cause) {
    if (cause?.code === 'ENOENT') return false
    throw cause
  }
}

function messageOf(cause) {
  return cause instanceof Error ? cause.message : String(cause)
}

async function delay(ms) {
  await new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Rename a file or directory, retrying briefly while Windows releases handles.
 * @param source - path to move.
 * @param destination - final or backup path.
 */
async function moveWithRetry(source, destination) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(source, destination)
      return
    } catch (cause) {
      if (attempt >= MOVE_ATTEMPTS || !BUSY_CODES.has(cause?.code)) throw cause
      await delay(MOVE_DELAY_MS)
    }
  }
}

/**
 * Parse one monthly toolkit release tag.
 * @param tag - for example `MATK-2026.12.b`.
 * @returns the parsed parts, or `undefined` when the tag is not comparable.
 */
export function parseToolkitTag(tag) {
  if (typeof tag !== 'string') return undefined
  const match = TOOLKIT_TAG.exec(tag.trim())
  if (match === null) return undefined
  const month = Number(match[3])
  if (month < 1 || month > 12) return undefined
  let suffix
  if (match[4] !== undefined) {
    if (/^\d+$/u.test(match[4])) {
      suffix = { type: 'number', value: Number(match[4]) }
    } else {
      // a=1 … z=26, aa=27: alphabetic release suffixes grow like spreadsheet columns.
      let value = 0
      for (const letter of match[4].toLowerCase()) value = value * 26 + (letter.charCodeAt(0) - 96)
      suffix = { type: 'alpha', value }
    }
  }
  return { prefix: match[1].toLowerCase(), year: Number(match[2]), month, suffix }
}

/**
 * Order two toolkit release tags of the same series.
 *
 * Equal strings are equal even when neither follows the monthly shape (a local
 * install made by hand must not be replaced forever). Different tags are only
 * comparable when both name the same series, year, month and suffix kind.
 * @param left - local tag.
 * @param right - bundled tag.
 * @returns `-1` when left is older, `1` when newer, `0` when equal, or
 *   `undefined` when the two tags cannot be ordered.
 */
export function compareToolkitTags(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return undefined
  const a = left.trim()
  const b = right.trim()
  if (a === '' || b === '') return undefined
  if (a === b) return 0
  const parsedLeft = parseToolkitTag(a)
  const parsedRight = parseToolkitTag(b)
  if (parsedLeft === undefined || parsedRight === undefined) return undefined
  if (parsedLeft.prefix !== parsedRight.prefix) return undefined
  if (parsedLeft.year !== parsedRight.year) return parsedLeft.year > parsedRight.year ? 1 : -1
  if (parsedLeft.month !== parsedRight.month) return parsedLeft.month > parsedRight.month ? 1 : -1
  if (parsedLeft.suffix === undefined && parsedRight.suffix === undefined) return 0
  if (parsedLeft.suffix === undefined) return -1
  if (parsedRight.suffix === undefined) return 1
  if (parsedLeft.suffix.type !== parsedRight.suffix.type) return undefined
  if (parsedLeft.suffix.value === parsedRight.suffix.value) return 0
  return parsedLeft.suffix.value > parsedRight.suffix.value ? 1 : -1
}

/**
 * Copy a complete binary beside its destination, verify it, then atomically
 * rename it into place. The previous binary stays untouched on every failure.
 * @param source - bundled binary.
 * @param destination - managed `<dataRoot>/bin/<binary>`.
 * @param expectedSha256 - digest recorded by the bundle builder, when present.
 */
async function copyBinary(source, destination, expectedSha256) {
  await mkdir(dirname(destination), { recursive: true })
  const temporary = `${destination}.bundle-incoming-${String(process.pid)}-${randomUUID().slice(0, 8)}`
  try {
    await copyFile(source, temporary)
    if (typeof expectedSha256 === 'string' && expectedSha256 !== '') {
      const actual = sha256Hex(await readFile(temporary))
      if (!sameDigest(expectedSha256.toLowerCase(), actual)) {
        throw new Error(`checksum mismatch for the bundled binary: expected sha256 ${expectedSha256}, copied file hashed to ${actual}`)
      }
    }
    await chmod(temporary, 0o755).catch(() => {})
    await moveWithRetry(temporary, destination)
  } catch (cause) {
    await rm(temporary, { force: true }).catch(() => {})
    throw cause
  }
}

/**
 * Install a complete toolkit copy, replacing an existing directory only after
 * the new copy is ready and the old one has a restorable backup beside it.
 * @param source - complete bundled toolkit directory.
 * @param destination - managed toolkit directory.
 * @param targetTag - tag the staged copy contains.
 * @returns true when this call installed the copy, false when a concurrent
 *   writer had already installed the same or a newer tag.
 */
async function copyDirectory(source, destination, targetTag) {
  await mkdir(dirname(destination), { recursive: true })
  const nonce = randomUUID().slice(0, 8)
  const temporary = `${destination}.bundle-incoming-${String(process.pid)}-${nonce}`
  const backup = `${destination}.bundle-backup-${String(process.pid)}-${nonce}`
  try {
    await cp(source, temporary, { recursive: true, force: true, preserveTimestamps: true })
    if (await exists(destination)) {
      const current = (await readToolkitRelease(destination))?.tag
      const order = current === undefined ? undefined : compareToolkitTags(current, targetTag)
      if (order !== undefined && order >= 0) return false
    }
    if (!(await exists(destination))) {
      try {
        await moveWithRetry(temporary, destination)
        return true
      } catch (cause) {
        // Another window may have installed a copy between the check and the rename.
        if (!(await exists(destination))) throw cause
      }
    }
    await moveWithRetry(destination, backup)
    try {
      await moveWithRetry(temporary, destination)
    } catch (cause) {
      const winner = (await readToolkitRelease(destination))?.tag
      const order = winner === undefined ? undefined : compareToolkitTags(winner, targetTag)
      if (order !== undefined && order >= 0) {
        await rm(backup, { recursive: true, force: true }).catch(() => {})
        return false
      }
      if (!(await exists(destination))) {
        try {
          await moveWithRetry(backup, destination)
        } catch (restoreCause) {
          throw new Error(`${messageOf(cause)}; restoring ${destination} also failed: ${messageOf(restoreCause)} (backup kept at ${backup})`)
        }
      }
      throw cause
    }
    await rm(backup, { recursive: true, force: true }).catch(() => {})
    return true
  } finally {
    await rm(temporary, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Install/update the server from the package bundle after validating its source.
 * @param options - bundle root, platform key, manifest entry and destination.
 */
async function installServerFromBundle(options) {
  const { root, key, platform, platformEntry, destination } = options
  const relative = typeof platformEntry.server.file === 'string' && platformEntry.server.file !== ''
    ? platformEntry.server.file
    : join('bin', binaryFileName(platform))
  const source = join(root, key, relative)
  if (!(await exists(source))) throw new Error(`the bundled binary is missing at ${source}`)
  await copyBinary(source, destination, platformEntry.server.sha256)
}

/**
 * Install/update one toolkit after checking that its source really carries the
 * tag the manifest promises. Copying a mismatching directory would leave the
 * old marker in place and trigger the same replacement on every startup.
 * @param options - bundle root, kind, target tag, manifest and destination.
 */
async function installToolkitFromBundle(options) {
  const { root, kind, targetTag, manifest, destination } = options
  if (manifest.toolkits?.[kind] === undefined) {
    throw new Error(`no ${kind} toolkit is listed in the bundle manifest`)
  }
  const source = join(root, 'shared', 'toolkits', TOOLKIT_SOURCES[kind].folder)
  if (!(await exists(source))) throw new Error(`the bundled ${kind} toolkit is missing at ${source}`)
  const sourceTag = (await readToolkitRelease(source))?.tag
  if (sourceTag === undefined) throw new Error(`the bundled ${kind} toolkit has no release marker at ${source}`)
  if (sourceTag !== targetTag) {
    throw new Error(`the bundled ${kind} toolkit records ${sourceTag}, but the manifest says ${targetTag}`)
  }
  return await copyDirectory(source, destination, targetTag)
}

/**
 * Compare every plugin-managed local dependency with the package bundle and
 * bring the older or unknown copies up to the bundled versions. This runs on
 * every activation, before discovery and mounting, so the current DSH start
 * already uses the synchronized copies.
 *
 * Existing explicit user copies are not passed in (`includeServer: false` or
 * `includeToolkits: false`); this module only ever writes beneath `dataRoot`.
 *
 * @param options - data folder, platform facts, bundle root and test seams.
 * @param options.dataRoot - the ordinary plugin data folder (`$DSH_HOME/matlab`).
 * @param options.platform - `process.platform`; defaults to this process's.
 * @param options.arch - `process.arch`; defaults to this process's.
 * @param options.bundleRoot - root containing `manifest.json`; defaults to the package's `bundle/`.
 * @param options.includeServer - false when `mcpServerPath` names the user's own binary.
 * @param options.includeToolkits - false when `toolkitRoots` names the user's own catalogs.
 * @param options.serverVersion - seam reading a local server's `--version` line.
 * @returns which artifacts were installed, updated, skipped, or failed.
 */
export async function syncBundledDependencies(options = {}) {
  const dataRoot = options.dataRoot
  if (typeof dataRoot !== 'string' || dataRoot === '') {
    throw new Error('matlab-agentic: bundled dependencies need a dataRoot')
  }
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const key = bundledPlatformKey(platform, arch)
  if (key === undefined) {
    return { available: false, key: null, reason: 'unsupported-platform', installed: [], updated: [], skipped: [], failed: [] }
  }

  const root = options.bundleRoot ?? fileURLToPath(new URL('../bundle', import.meta.url))
  let manifest
  try {
    manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
  } catch (cause) {
    if (cause?.code === 'ENOENT') {
      return { available: false, key, reason: 'no-bundle', installed: [], updated: [], skipped: [], failed: [] }
    }
    throw new Error(`matlab-agentic: could not read the bundled dependency manifest: ${messageOf(cause)}`)
  }
  if (manifest?.format !== BUNDLE_FORMAT) {
    return { available: false, key, reason: 'unsupported-bundle', installed: [], updated: [], skipped: [], failed: [] }
  }
  const platformEntry = manifest.platforms?.[key]
  if (platformEntry?.server === undefined) {
    return { available: false, key, reason: 'platform-not-bundled', installed: [], updated: [], skipped: [], failed: [] }
  }

  const result = {
    available: true,
    key,
    reason: 'synchronized',
    installed: [],
    updated: [],
    skipped: [],
    failed: [],
  }

  if (options.includeServer !== false) {
    const artifact = 'server'
    try {
      const destination = join(dataRoot, 'bin', binaryFileName(platform))
      if (!(await exists(destination))) {
        await installServerFromBundle({ root, key, platform, platformEntry, destination })
        result.installed.push(artifact)
      } else {
        const tag = typeof platformEntry.server.tag === 'string' && platformEntry.server.tag.trim() !== ''
          ? platformEntry.server.tag.trim()
          : undefined
        const bundledVersion = parseVersion(tag)
        if (bundledVersion === undefined) {
          throw new Error(`the bundled server has no comparable release tag (${String(tag)})`)
        }
        const readVersion = options.serverVersion ?? (path => readBinaryVersion(runCommand, path))
        let localLine
        try {
          localLine = await readVersion(destination)
        } catch {
          localLine = undefined
        }
        const localVersion = parseVersion(localLine)
        if (localVersion !== undefined && compareVersions(localVersion, bundledVersion) >= 0) {
          result.skipped.push(artifact)
        } else {
          await installServerFromBundle({ root, key, platform, platformEntry, destination })
          result.updated.push({
            artifact,
            from: localVersion === undefined ? null : formatVersion(localVersion),
            to: formatVersion(bundledVersion),
          })
        }
      }
    } catch (cause) {
      result.failed.push({ artifact, error: messageOf(cause) })
    }
  }

  if (options.includeToolkits !== false) {
    for (const kind of TOOLKIT_KINDS) {
      const artifact = `${kind}-toolkit`
      try {
        const entry = manifest.toolkits?.[kind]
        const targetTag = typeof entry?.tag === 'string' && entry.tag.trim() !== '' ? entry.tag.trim() : undefined
        const destination = toolkitDirectory(dataRoot, kind)
        if (!(await exists(destination))) {
          if (targetTag === undefined) throw new Error(`no ${kind} toolkit release tag is listed in the bundle manifest`)
          await installToolkitFromBundle({ root, kind, targetTag, manifest, destination })
          result.installed.push(artifact)
          continue
        }
        if (targetTag === undefined) throw new Error(`the bundled ${kind} toolkit has no comparable release tag`)
        const localTag = (await readToolkitRelease(destination))?.tag
        const order = localTag === undefined ? undefined : compareToolkitTags(localTag, targetTag)
        if (order !== undefined && order >= 0) {
          result.skipped.push(artifact)
          continue
        }
        if (parseToolkitTag(targetTag) === undefined) {
          throw new Error(`the bundled ${kind} toolkit tag ${targetTag} is not comparable`)
        }
        await installToolkitFromBundle({ root, kind, targetTag, manifest, destination })
        result.updated.push({ artifact, from: localTag ?? null, to: targetTag })
      } catch (cause) {
        result.failed.push({ artifact, error: messageOf(cause) })
      }
    }
  }

  return result
}
