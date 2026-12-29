/**
 * One-time seeding of the dependencies shipped inside the plugin package.
 *
 * The GitHub release and the npm package carry the MCP Server binary for
 * win32-x64 and linux-x64 plus both toolkit catalogs (the catalogs are plain
 * files, so they are shared between those platforms). The files live under
 * `bundle/` in the package; they are not an alternate permanent installation.
 * On the first activation of a package version they are copied into the
 * ordinary `$DSH_HOME/matlab` data folder, after which the normal discovery,
 * update, cancellation and removal paths take over.
 *
 * Seeding is recorded by a small marker so a user who clears the local
 * dependencies does not silently get the old bundled copies back on the next
 * restart. A later package version may seed missing files again; already
 * installed files are never overwritten.
 *
 * Other platforms and architectures are simply not bundled. `stage` reports
 * that and activation keeps its existing first-run download path.
 *
 * @module dsh-matlab/bundled
 */

import { chmod, copyFile, cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { TOOLKIT_KINDS, TOOLKIT_SOURCES, toolkitDirectory } from './provision.js'
import { binaryFileName } from './release.js'

/** The two platforms shipped in the release package, in canonical key form. */
export const BUNDLED_PLATFORMS = Object.freeze(['win32-x64', 'linux-x64'])

/** Marker recording the package version that already offered the bundle. */
const SEED_MARKER = '.matlab-bundle-seed.json'

/** Files whose bundle should be seeded; package.json's version changes on each release. */
export const BUNDLE_FORMAT = 1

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

async function readMarker(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Turn a copied-in-progress child into its final name, treating a concurrent
 * winner as a successful skip rather than deleting its work.
 * @param source - temporary path holding the complete copy.
 * @param destination - final path.
 * @returns true when this call installed it, false when another writer won.
 */
async function installCopy(source, destination) {
  try {
    await rename(source, destination)
    return true
  } catch (cause) {
    await rm(source, { recursive: true, force: true }).catch(() => {})
    if (await exists(destination)) return false
    throw cause
  }
}

async function copyBinary(source, destination) {
  await mkdir(dirname(destination), { recursive: true })
  const temporary = `${destination}.bundle-incoming-${String(process.pid)}`
  await rm(temporary, { force: true }).catch(() => {})
  try {
    await copyFile(source, temporary)
    await chmod(temporary, 0o755).catch(() => {})
    if (await installCopy(temporary, destination)) return true
    return false
  } catch (cause) {
    await rm(temporary, { force: true }).catch(() => {})
    throw cause
  }
}

async function copyDirectory(source, destination) {
  await mkdir(dirname(destination), { recursive: true })
  const temporary = `${destination}.bundle-incoming-${String(process.pid)}`
  await rm(temporary, { recursive: true, force: true }).catch(() => {})
  try {
    await cp(source, temporary, { recursive: true, force: true, preserveTimestamps: true })
    if (await installCopy(temporary, destination)) return true
    return false
  } catch (cause) {
    await rm(temporary, { recursive: true, force: true }).catch(() => {})
    throw cause
  }
}

/**
 * Copy missing bundled dependencies into the plugin data folder once per
 * package version. Existing files are left alone, so a downloaded update is
 * never replaced by an older artifact in a newer package.
 *
 * @param options - data folder, platform facts, package version and bundle root.
 * @param options.dataRoot - the ordinary plugin data folder (`$DSH_HOME/matlab`).
 * @param options.platform - `process.platform`; defaults to this process's.
 * @param options.arch - `process.arch`; defaults to this process's.
 * @param options.version - package version used by the one-time seed marker.
 * @param options.bundleRoot - root containing `manifest.json`; defaults to the package's `bundle/`.
 * @param options.includeServer - whether a missing MCP Server binary should be seeded.
 * @param options.includeToolkits - whether missing toolkit catalogs should be seeded.
 * @returns which artifacts were copied or skipped, and why no bundle was used.
 */
export async function stageBundledDependencies(options = {}) {
  const dataRoot = options.dataRoot
  if (typeof dataRoot !== 'string' || dataRoot === '') {
    throw new Error('matlab-agentic: bundled dependencies need a dataRoot')
  }
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const key = bundledPlatformKey(platform, arch)
  if (key === undefined) {
    return { available: false, key: null, reason: 'unsupported-platform', seeded: false, staged: [], skipped: [] }
  }

  const root = options.bundleRoot ?? fileURLToPath(new URL('../bundle', import.meta.url))
  let manifest
  try {
    manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
  } catch (cause) {
    if (cause?.code === 'ENOENT') {
      return { available: false, key, reason: 'no-bundle', seeded: false, staged: [], skipped: [] }
    }
    throw new Error(`matlab-agentic: could not read the bundled dependency manifest: ${messageOf(cause)}`)
  }
  if (manifest?.format !== BUNDLE_FORMAT) {
    return { available: false, key, reason: 'unsupported-bundle', seeded: false, staged: [], skipped: [] }
  }
  const platformEntry = manifest.platforms?.[key]
  if (platformEntry?.server === undefined) {
    return { available: false, key, reason: 'platform-not-bundled', seeded: false, staged: [], skipped: [] }
  }

  const markerPath = join(dataRoot, SEED_MARKER)
  const version = options.version ?? manifest.packageVersion ?? 'unknown'
  const marker = await readMarker(markerPath)
  if (marker?.version === version && marker?.platform === key) {
    return { available: true, key, reason: 'already-seeded', seeded: false, staged: [], skipped: [] }
  }

  const staged = []
  const skipped = []
  const errors = []
  const includeServer = options.includeServer !== false
  const includeToolkits = options.includeToolkits !== false

  if (includeServer) {
    const relative = platformEntry.server.file ?? join('bin', binaryFileName(platform))
    const source = join(root, key, relative)
    const destination = join(dataRoot, 'bin', binaryFileName(platform))
    try {
      if (await exists(destination)) {
        skipped.push('server')
      } else {
        if (!(await exists(source))) throw new Error(`the bundled binary is missing at ${source}`)
        if (await copyBinary(source, destination)) staged.push('server')
        else skipped.push('server')
      }
    } catch (cause) {
      errors.push(`server: ${messageOf(cause)}`)
    }
  }

  if (includeToolkits) {
    for (const kind of TOOLKIT_KINDS) {
      const bundleEntry = manifest.toolkits?.[kind]
      const destination = toolkitDirectory(dataRoot, kind)
      try {
        if (await exists(destination)) {
          skipped.push(`${kind}-toolkit`)
          continue
        }
        if (bundleEntry === undefined) throw new Error(`no ${kind} toolkit is listed in the bundle manifest`)
        const source = join(root, 'shared', 'toolkits', TOOLKIT_SOURCES[kind].folder)
        if (!(await exists(source))) throw new Error(`the bundled ${kind} toolkit is missing at ${source}`)
        if (await copyDirectory(source, destination)) staged.push(`${kind}-toolkit`)
        else skipped.push(`${kind}-toolkit`)
      } catch (cause) {
        errors.push(`${kind}-toolkit: ${messageOf(cause)}`)
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`matlab-agentic: could not stage bundled dependencies: ${errors.join('; ')}`)
  }

  await mkdir(dataRoot, { recursive: true })
  await writeFile(markerPath, `${JSON.stringify({ version, platform: key, seededAt: new Date().toISOString() }, null, 2)}\n`)
  return { available: true, key, reason: 'seeded', seeded: true, staged, skipped }
}
