#!/usr/bin/env node
/**
 * Publish one release of this plugin.
 *
 * The store installs the plugin from a prebuilt tarball attached to a GitHub
 * Release, not from the repository source. That makes the asset part of the
 * release, not an optional extra: a tag without it points the store at a 404.
 * One release publishes two names for the same bytes —
 * `dsh-plugin-matlab.tgz` for the listed entry and `dsh-matlab.tgz` for the
 * repository-named entry it is moving to — so one command does the whole thing:
 * test, pack, verify the archive's shape, tag, push to both remotes, create the
 * Release, upload both assets, and read both floating URLs back to prove they
 * resolve.
 *
 * The version is bumped by hand, before this runs: a release script that also
 * decides the number hides the one decision a maintainer should make on
 * purpose. The command refuses to release unless `package.json` and the tag
 * agree.
 *
 * Usage:
 *   node scripts/release.mjs            # release the version in package.json
 *   node scripts/release.mjs --dry-run  # test and pack, touch no remote
 *
 * Environment:
 *   PNPM           pnpm executable (defaults to `pnpm` on PATH)
 *   GH             gh executable (defaults to `gh` on PATH)
 *   RELEASE_REMOTES  remotes to push the tag to (defaults to `origin gitee`)
 */

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repository root, resolved from this file so the command works from anywhere. */
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
/** Where the packed `package/` tarball is written. */
const DIST = join(ROOT, 'dist')
/**
 * The asset names one release publishes. Both carry the same bytes: the
 * historical `dsh-plugin-matlab.tgz` keeps the already-listed store entry
 * installable, while `dsh-matlab.tgz` matches the package and repository name
 * the entry is moving to. Neither may carry a version, because
 * `releases/latest/download/<name>` takes the last segment literally.
 */
const ASSETS = ['dsh-plugin-matlab.tgz', 'dsh-matlab.tgz']
/** The asset the currently listed store entry points at. */
const ASSET = ASSETS[0]
/** Files a store install cannot work without. */
const REQUIRED = ['package/package.json', 'package/lib/index.js', 'package/client/client.js', 'package/cordis.patch.yml']
/** A package this close to 60 KB is not this plugin; a bigger one means the trim regressed. */
const MAX_TARBALL_BYTES = 512 * 1024

/** The floating URL a market entry uses; version-free by contract. */
export const TARBALL_URL = 'https://github.com/tedcriss/dsh-matlab/releases/latest/download/dsh-plugin-matlab.tgz'

/** The floating URL of the repository-named asset the entry is moving to. */
export const CANONICAL_TARBALL_URL = 'https://github.com/tedcriss/dsh-matlab/releases/latest/download/dsh-matlab.tgz'

/**
 * Run one command, inheriting stdio so progress and failures are visible.
 * @param {string} command - executable.
 * @param {readonly string[]} args - arguments.
 * @param {string} [cwd] - working directory.
 * @returns the trimmed stdout.
 */
function run(command, args, cwd = ROOT) {
  return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
}

/** Run one command with its stdout streamed to this terminal as well. */
function runLive(command, args, cwd = ROOT) {
  execFileSync(command, args, { cwd, stdio: 'inherit' })
}

/**
 * Run one command and return stdout even when it fails.
 * @returns the trimmed stdout; the caller decides whether the failure matters.
 */
function attempt(command, args, cwd = ROOT) {
  try {
    return run(command, args, cwd)
  } catch {
    return ''
  }
}

/**
 * The pnpm invocation to use.
 *
 * `PNPM` may name an executable on PATH or the `pnpm.cjs` entry of a bundled
 * pnpm (which is how a DSH install ships it, with no global shim); the latter is
 * run through this Node so no PATH setup is required.
 * @returns the command and the arguments that precede `pack`.
 */
function pnpmInvocation() {
  const configured = process.env.PNPM ?? 'pnpm'
  return /\.(?:cjs|mjs)$/iu.test(configured)
    ? { command: process.execPath, prefix: [configured] }
    : { command: configured, prefix: [] }
}

/** Read the version and name of the package being released. */
async function readManifest() {
  const manifest = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  const version = String(manifest.version)
  if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error(`package.json version is not a stable semver: ${version}`)
  return { name: String(manifest.name), version }
}

/** Refuse to release a tree with uncommitted changes: the tag must name exactly what was tested. */
function assertCleanTree() {
  const status = run('git', ['status', '--porcelain'])
  if (status !== '') {
    throw new Error(`the working tree has uncommitted changes; commit them first so the tag names what was tested:\n${status}`)
  }
}

/** The previous tag, or an empty string when this is the first release. */
function previousTag() {
  return attempt('git', ['describe', '--tags', '--abbrev=0', 'HEAD^'])
}

/** Notes for the Release: the commit subjects since the previous tag. */
function releaseNotes(version, previous) {
  const range = previous === '' ? 'HEAD' : `${previous}..HEAD`
  const subjects = attempt('git', ['log', '--no-merges', '--pretty=format:- %s', range])
  return [
    `dsh-matlab ${version}`,
    '',
    'Install (store and CLI):',
    TARBALL_URL,
    CANONICAL_TARBALL_URL,
    '',
    subjects === '' ? '- release' : subjects,
  ].join('\n')
}

/** Run the test suite with the Node that runs this script. */
function test() {
  console.log('running the test suite…')
  runLive(process.execPath, ['--test'])
}

/**
 * Pack the package with pnpm, so `files` behaves exactly as it will when a
 * market installs it.
 * @param name - package name, which prefixes the tarball's file name.
 * @param version - the version being released.
 * @returns the absolute path of the packed tarball.
 */
async function pack(name, version) {
  await rm(DIST, { recursive: true, force: true })
  await mkdir(DIST, { recursive: true })
  const pnpm = pnpmInvocation()
  console.log(`packing ${version} with ${pnpm.command}…`)
  runLive(pnpm.command, [...pnpm.prefix, 'pack', '--pack-destination', DIST])
  const packed = join(DIST, `${name}-${version}.tgz`)
  await stat(packed)
  return packed
}

/**
 * Read the archive's file list and check the shape a store install needs.
 * @param tarball - packed `.tgz`.
 * @returns the file names inside.
 */
async function verifyArchive(tarball) {
  const { gunzipSync } = await import('node:zlib')
  const { listTarEntries } = await import('../lib/archive.js')
  const entries = listTarEntries(gunzipSync(await readFile(tarball)))
  const files = entries.filter(entry => entry.type === 'file').map(entry => entry.path)
  const missing = REQUIRED.filter(path => !files.includes(path))
  if (missing.length > 0) throw new Error(`the tarball is missing ${missing.join(', ')}`)
  // The screenshot belongs to the repository's storefront material; shipping it
  // would put 700 KB into every install for no runtime reason.
  if (files.some(path => path.startsWith('package/assets/'))) {
    throw new Error('the tarball ships package/assets/: the package must stay runtime-only')
  }
  if (files.some(path => path.startsWith('package/test'))) {
    throw new Error('the tarball ships package/test/: the package must stay runtime-only')
  }
  return files
}

/**
 * Publish the packed archive under every version-free asset name.
 *
 * Both names must hold the same bytes: a store entry installs whichever name it
 * points at, and the two channels have to deliver one identical plugin. The pack
 * happens once — a second `npm pack` would differ in tar metadata — so the extra
 * name is a copy.
 * @param packed - the tarball this run tested.
 * @returns every asset path and the shared size.
 */
async function keepAssets(packed) {
  const paths = []
  for (const [index, name] of ASSETS.entries()) {
    const target = join(DIST, name)
    if (index === 0) await rename(packed, target)
    else await copyFile(paths[0], target)
    paths.push(target)
  }
  const size = (await stat(paths[0])).size
  if (size > MAX_TARBALL_BYTES) {
    throw new Error(`${ASSET} is ${String(size)} bytes, above the ${String(MAX_TARBALL_BYTES)}-byte ceiling`)
  }
  return { paths, size }
}

/** Push the commits and the tag to every configured remote. */
function push(tag) {
  const remotes = (process.env.RELEASE_REMOTES ?? 'origin gitee').split(/\s+/u).filter(Boolean)
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch === 'HEAD') throw new Error('detached HEAD: check out the release branch before releasing')
  for (const remote of remotes) {
    console.log(`pushing ${branch} and ${tag} to ${remote}…`)
    runLive('git', ['push', remote, branch])
    runLive('git', ['push', remote, tag])
  }
  return remotes
}

/** Create or refresh the GitHub Release and its tarball assets. */
function publish(tag, notes, assetPaths) {
  const gh = process.env.GH ?? 'gh'
  const exists = attempt(gh, ['release', 'view', tag]) !== ''
  if (!exists) {
    console.log(`creating the ${tag} release…`)
    runLive(gh, ['release', 'create', tag, '--title', tag, '--latest', '--notes', notes])
  }
  for (const assetPath of assetPaths) {
    console.log(`uploading ${assetPath.slice(DIST.length + 1)} to ${tag}…`)
    runLive(gh, ['release', 'upload', tag, assetPath, '--clobber'])
  }
  return exists
}

/** The SHA-256 of a local file. */
async function fileDigest(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

/**
 * Read one URL and return its SHA-256 and length.
 *
 * The query string is a cache buster, not part of the GitHub contract: the
 * floating `latest/download` URL is served through a CDN that keeps answering
 * with the PREVIOUS release's bytes for a while after a new one is published,
 * and a verification that reads that cached copy would "confirm" the wrong
 * file. The parameter is ignored by GitHub's asset route.
 */
async function remoteDigest(url, attemptLabel) {
  const separator = url.includes('?') ? '&' : '?'
  const response = await fetch(`${url}${separator}cb=${Date.now().toString(36)}`, { redirect: 'follow' })
  if (!response.ok) throw new Error(`${attemptLabel} answered HTTP ${String(response.status)}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  return { bytes: bytes.byteLength, digest: createHash('sha256').update(bytes).digest('hex') }
}

/**
 * Prove one published asset reads back as the archive this run tested.
 *
 * Two reads, both compared with the local archive: the pinned URL proves the
 * upload, and the floating URL proves the entry's `releases/latest/download/...`
 * target. The floating read is retried because `latest` and the CDN trail a new
 * Release by minutes; a mismatch is reported as what it is — a URL still serving
 * the previous release — instead of a successful release with the wrong bytes.
 * @param tag - release tag.
 * @param name - asset name as the store spells it.
 * @param local - digest and size of the archive that was uploaded.
 */
async function verifyAsset(tag, name, local) {
  const pinned = `https://github.com/tedcriss/dsh-matlab/releases/download/${tag}/${name}`
  console.log(`reading back ${pinned}…`)
  const uploaded = await remoteDigest(pinned, pinned)
  if (uploaded.digest !== local.digest) {
    throw new Error(`${name} hashes to ${uploaded.digest}, the local archive to ${local.digest}`)
  }
  console.log(`${name}: uploaded ${String(uploaded.bytes)} bytes (sha256 ${uploaded.digest})`)

  const floating = `https://github.com/tedcriss/dsh-matlab/releases/latest/download/${name}`
  console.log(`waiting for ${floating} to serve that archive…`)
  let last = uploaded
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      last = await remoteDigest(floating, floating)
    } catch (cause) {
      console.log(`  attempt ${String(attempt + 1)}: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
    if (last.digest === local.digest) {
      console.log(`${name}: floating URL serves ${String(last.bytes)} bytes (sha256 ${last.digest})`)
      return
    }
    await new Promise(resolve => setTimeout(resolve, 3_000))
  }
  throw new Error(
    `${floating} still serves ${String(last.bytes)} bytes (sha256 ${last.digest}); `
    + `the release asset itself is correct, so retry the read once GitHub's CDN catches up`,
  )
}

/**
 * Prove every published asset resolves the way its install channel installs it.
 * @param tag - release tag.
 * @param assetPaths - local archives that were uploaded, in {@link ASSETS} order.
 */
async function verifyPublished(tag, assetPaths) {
  const local = { digest: await fileDigest(assetPaths[0]), bytes: (await stat(assetPaths[0])).size }
  for (const [index, name] of ASSETS.entries()) {
    const digest = await fileDigest(assetPaths[index])
    if (digest !== local.digest) throw new Error(`${name} was packed from different bytes than ${ASSET}`)
    await verifyAsset(tag, name, local)
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  const { name, version } = await readManifest()
  const tag = `v${version}`
  const existing = attempt('git', ['rev-parse', '--verify', '--quiet', tag])
  if (existing !== '') throw new Error(`${tag} already exists; bump package.json before releasing`)
  // A dry run is a packaging check, not a release: allow it on a dirty tree so
  // the archive can be inspected before the commit exists.
  if (!dryRun) assertCleanTree()

  test()
  const packed = await pack(name, version)
  const files = await verifyArchive(packed)
  console.log(`archive: ${String(files.length)} file(s)`)
  const asset = await keepAssets(packed)
  console.log(`assets: ${ASSETS.join(', ')} (${String(Math.round(asset.size / 1024))} KB each)`)

  if (dryRun) {
    console.log('dry run: no tag, no push, no release')
    return
  }

  const previous = previousTag()
  const notes = releaseNotes(version, previous)
  run('git', ['tag', '-a', tag, '-m', `dsh-matlab ${version}`])
  push(tag)
  publish(tag, notes, asset.paths)
  await verifyPublished(tag, asset.paths)
  console.log(`released ${tag}. Both install URLs resolve:\n  ${TARBALL_URL}\n  ${CANONICAL_TARBALL_URL}`)
}

await main()
