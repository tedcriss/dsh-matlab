#!/usr/bin/env node
/**
 * Publish one release of this plugin.
 *
 * The store installs the plugin from a prebuilt tarball attached to a GitHub
 * Release, not from the repository source. That makes the asset part of the
 * release, not an optional extra: a tag without it points the store at a 404.
 * One release publishes two names for the same bytes —
 * `dsh-plugin-matlab.tgz` for the listed entry and `dsh-matlab.tgz` for the
 * repository-named entry it is moving to — and the same version to npm, which
 * is what DSH's markets read for the card's version and download count. So one
 * command does the whole thing: test, pack, verify the archive's shape, publish
 * to npm, tag, push to both remotes, create the Release, upload both assets,
 * and read both floating URLs back to prove they resolve.
 *
 * The version is bumped by hand, before this runs: a release script that also
 * decides the number hides the one decision a maintainer should make on
 * purpose. The command refuses to release unless `package.json` and the tag
 * agree.
 *
 * Usage:
 *   node scripts/release.mjs            # release the version in package.json
 *   node scripts/release.mjs --dry-run  # test and pack, touch no remote
 *   node scripts/release.mjs --npm-check  # print the npm it would use and that identity, then exit
 *
 * Environment:
 *   PNPM           pnpm executable (defaults to `pnpm` on PATH)
 *   GH             gh executable (defaults to `gh` on PATH)
 *   RELEASE_REMOTES  remotes to push the tag to (defaults to `origin gitee`)
 *   NPM            npm executable (defaults to `npm` on PATH)
 *   SKIP_NPM       `1` publishes GitHub only and leaves npm at its old version
 */

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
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
 * How long one npm publication may take to show up as `latest`.
 *
 * A package name that has never been published comes back first as a
 * `0.0.0-stage` placeholder — the real version attaches a minute or two later
 * (measured: 95 seconds) — so the check polls instead of failing on the first
 * read. Later releases attach immediately and pay one round trip.
 */
const NPM_PUBLISH_POLL_MS = 9_000
const NPM_PUBLISH_POLLS = 20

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

/**
 * The npm invocation to use.
 *
 * On Windows `npm` is `npm.cmd`, which Node refuses to spawn without a shell
 * (CVE-2024-27980), and a shell would re-quote arguments this script means as
 * data. Every portable or official Node ships npm beside itself, so this
 * prefers running npm's own CLI entry through that Node — the same program
 * without a shell — and only falls back to the shell form when the running Node
 * has no npm next to it.
 * @returns the executable, the arguments that precede the npm subcommand, and
 *   whether the fallback needs a shell.
 */
function npmInvocation() {
  const configured = process.env.NPM ?? ''
  if (/\.(?:cjs|mjs|js)$/iu.test(configured)) return { command: process.execPath, prefix: [configured] }
  if (configured !== '') return { command: configured, prefix: [] }
  const nodeDirectory = dirname(process.execPath)
  const candidates = process.platform === 'win32'
    ? [join(nodeDirectory, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    : [join(nodeDirectory, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')]
  const cli = candidates.find(candidate => existsSync(candidate))
  if (cli !== undefined) return { command: process.execPath, prefix: [cli] }
  return {
    command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
    prefix: [],
    shell: process.platform === 'win32',
  }
}

/**
 * Run one npm subcommand.
 * @param npm - {@link npmInvocation} result.
 * @param args - arguments after the subcommand.
 * @param live - stream stdout to this terminal (a publish) instead of capturing it.
 * @returns the trimmed stdout when captured.
 */
function runNpm(npm, args, live = false) {
  const options = { cwd: ROOT, encoding: 'utf8', stdio: live ? 'inherit' : ['ignore', 'pipe', 'inherit'] }
  if (npm.shell === true) options.shell = true
  const output = execFileSync(npm.command, [...npm.prefix, ...args], options)
  return live ? '' : String(output ?? '').trim()
}

/** Run one npm subcommand, treating a failure as an unknown answer. */
function tryNpm(npm, args) {
  try {
    return runNpm(npm, args)
  } catch {
    return ''
  }
}

/**
 * Publish the same version to npm.
 *
 * DSH's markets read this package: the Desktop community market only offers an
 * install when npm `latest` resolves to a bundle-declaring package, and the
 * listed catalog takes the card's version and 30-day download count from it. A
 * release that skipped this step would leave both surfaces describing the
 * previous version, which is why it runs before the tag exists and fails loudly
 * instead of quietly drifting.
 *
 * `SKIP_NPM=1` is the explicit opt-out (a machine without credentials, or a
 * tarball-only hotfix); it prints what stays unsynced.
 * @param name - package name.
 * @param version - the version being released.
 */
async function publishToNpm(name, version) {
  if (process.env.SKIP_NPM === '1') {
    console.log(`SKIP_NPM=1: ${name}@${version} is NOT on npm, so the markets keep the previous version`)
    return
  }
  const npm = npmInvocation()
  console.log(`publishing ${name}@${version} to npm…`)
  runNpm(npm, ['publish', '--access', 'public'], true)
  await confirmNpmLatest(npm, name, version)
}

/**
 * Wait until the registry reports this version as `latest`.
 * @param npm - npm executable.
 * @param name - package name.
 * @param version - the version that was just published.
 */
async function confirmNpmLatest(npm, name, version) {
  for (let round = 1; round <= NPM_PUBLISH_POLLS; round += 1) {
    const latest = tryNpm(npm, ['view', name, 'dist-tags.latest'])
    if (latest === version) {
      console.log(`npm: ${name}@${version} is latest`)
      return
    }
    console.log(`  ${String(round)}/${String(NPM_PUBLISH_POLLS)}: npm reports latest=${latest === '' ? 'unknown' : latest}`)
    await new Promise(resolve => setTimeout(resolve, NPM_PUBLISH_POLL_MS))
  }
  throw new Error(
    `npm never reported ${name}@${version} as latest; `
    + 'the publication may still be attaching — check `npm view ' + name + ' dist-tags.latest` before retrying the release',
  )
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
  // The read-back is the only step here that depends on the network, so it
  // retries: a connect timeout must not report a correct upload as a failure.
  let uploaded
  for (let attempt = 1; ; attempt += 1) {
    try {
      uploaded = await remoteDigest(pinned, pinned)
      break
    } catch (cause) {
      if (attempt >= 3) throw cause
      console.log(`  read-back attempt ${String(attempt)} failed (${cause instanceof Error ? cause.message : String(cause)}); retrying`)
      await new Promise(resolve => setTimeout(resolve, 5_000))
    }
  }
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

  // A preflight for the one step that needs credentials: prints the npm this
  // run would use, the account behind it, and what `latest` currently says.
  if (process.argv.includes('--npm-check')) {
    const npm = npmInvocation()
    console.log(`npm: ${npm.command} ${npm.prefix.join(' ')}`.trim())
    console.log(`account: ${tryNpm(npm, ['whoami']) || 'not signed in'}`)
    console.log(`${name} latest: ${tryNpm(npm, ['view', name, 'dist-tags.latest']) || 'unknown'}`)
    console.log(`package.json: ${version}`)
    return
  }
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

  // Before the tag: npm is what both markets read, and a failure here leaves
  // nothing published on GitHub that would have to be withdrawn.
  await publishToNpm(name, version)

  const previous = previousTag()
  const notes = releaseNotes(version, previous)
  run('git', ['tag', '-a', tag, '-m', `dsh-matlab ${version}`])
  push(tag)
  publish(tag, notes, asset.paths)
  await verifyPublished(tag, asset.paths)
  console.log(
    `released ${tag}. npm has ${name}@${version}; both install URLs resolve:\n`
    + `  ${TARBALL_URL}\n  ${CANONICAL_TARBALL_URL}\n`
    + `  https://www.npmjs.com/package/${name}`,
  )
}

await main()
