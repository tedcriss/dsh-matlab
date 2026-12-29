#!/usr/bin/env node
/**
 * Real clear-and-redownload check for dsh-matlab.
 *
 * This is deliberately not a unit test: it removes the plugin's installed
 * dependencies under `<DSH_HOME>/matlab`, then downloads the MATLAB MCP
 * Server binary and both Agentic Toolkit releases again over the selected
 * download mode, using the same production code and real network. Run it
 * against an existing installation so the clear step is meaningful:
 *
 *   node scripts/download-live.mjs --mode prefix --prefix https://gh-proxy.com
 *   node scripts/download-live.mjs --mode proxy --proxy http://127.0.0.1:8080
 *   node scripts/download-live.mjs --mode direct
 *
 * Use `--home <dir>` to test a throwaway DSH home; otherwise the script uses
 * `$DSH_HOME` and then `~/.dsh`. Stop DSH first when using the live home, so
 * the running bridge is not reading replaced files.
 *
 * The old `<home>/matlab` is renamed to a sibling backup before anything is
 * deleted. On success the backup is removed; on failure the partial new tree
 * is removed and the original is restored. No unit-test doubles are accepted
 * here: the download uses real fetch/proxy sockets and checks the files that
 * landed on disk.
 */

import { stat, rename, rm, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import { resolveOptions } from '../lib/options.js'
import { directFetch } from '../lib/http.js'
import { createProxyFetch } from '../lib/proxy.js'
import { DOWNLOAD_MODES, resolveDownloadRoute, routeLabel } from '../lib/github.js'
import { downloadMcpServer } from '../lib/release.js'
import { installToolkit, readToolkitRelease, TOOLKIT_KINDS, toolkitDirectory } from '../lib/provision.js'
import { serverVersion } from '../lib/mcp-binary.js'
import { discoverToolkits } from '../lib/toolkit.js'

/** Parse the small CLI this script accepts. */
function parseArgs(argv) {
  const args = { mode: undefined, prefix: undefined, proxy: undefined, home: undefined, timeoutMs: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--mode') args.mode = argv[++index]
    else if (arg === '--prefix') args.prefix = argv[++index]
    else if (arg === '--proxy') args.proxy = argv[++index]
    else if (arg === '--home') args.home = argv[++index]
    else if (arg === '--timeout') args.timeoutMs = Number(argv[++index])
    else if (arg === '--help' || arg === '-h') args.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return args
}

/** Print the accepted syntax and exit. */
function usage() {
  console.log([
    'Usage: node scripts/download-live.mjs --mode <direct|prefix|proxy> [options]',
    '  --prefix <url>    one HTTPS prefix (required for prefix mode)',
    '  --proxy <url>     HTTP(S) or SOCKS5 proxy (required for proxy mode)',
    '  --home <dir>      DSH home; defaults to $DSH_HOME then ~/.dsh',
    '  --timeout <ms>    provision budget; default 600000',
  ].join('\n'))
}

/** Whether a path exists. */
async function exists(path) {
  try {
    await stat(path)
    return true
  } catch (cause) {
    if (cause?.code === 'ENOENT') return false
    throw cause
  }
}

/** Print one line of progress without hiding the download library's route logs. */
function log(entry) {
  console.error(`[download-test ${entry.level}] ${entry.message}`)
}

/** Remove a path if it exists, then optionally move the backup back. */
async function restoreTree(dataRoot, backup, hadExisting) {
  await rm(dataRoot, { recursive: true, force: true })
  if (hadExisting) await rename(backup, dataRoot)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    usage()
    return
  }
  if (!DOWNLOAD_MODES.includes(args.mode)) {
    usage()
    throw new Error(`--mode must be one of ${DOWNLOAD_MODES.join(', ')}`)
  }
  if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
    throw new Error('--timeout must be a positive number of milliseconds')
  }

  const dshHome = resolve(args.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  const dataRoot = join(dshHome, 'matlab')
  if (basename(dataRoot) !== 'matlab') throw new Error(`refusing to clear an unexpected data folder: ${dataRoot}`)
  console.error(`download-test: mode=${args.mode} dshHome=${dshHome}`)
  console.error(`download-test: clearing existing dependencies in ${dataRoot}`)

  const options = resolveOptions({
    downloadMode: args.mode,
    githubProxy: args.prefix,
    proxyUrl: args.proxy,
    provisionTimeoutMs: args.timeoutMs,
  })
  const route = resolveDownloadRoute({
    mode: options.downloadMode,
    githubProxy: options.githubProxy,
    proxy: options.proxy,
  })
  const fetchImpl = route.mode === 'proxy' ? createProxyFetch(options.proxy) : directFetch
  const displayRoute = route.mode === 'proxy' ? route.trafficProxy : routeLabel(route.route)
  console.error(`download-test: resolved ${route.mode} -> ${displayRoute}; routes=${JSON.stringify(route.routes)}`)

  const stamp = new Date().toISOString().replace(/[-:.TZ]/gu, '')
  const backup = `${dataRoot}.live-test-backup-${stamp}`
  const hadExisting = await exists(dataRoot)
  let movedAside = false
  let installedServer
  let toolkits
  let version

  try {
    if (hadExisting) {
      await rename(dataRoot, backup)
      movedAside = true
    }
    await mkdir(dataRoot, { recursive: true })
    console.error(`download-test: ${hadExisting ? 'existing dependencies were moved aside and the folder is now empty' : 'no previous installation existed; starting from an empty folder'}`)

    installedServer = await downloadMcpServer({
      directory: join(dataRoot, 'bin'),
      platform: process.platform,
      arch: process.arch,
      routes: route.routes,
      fetchImpl,
      timeoutMs: options.provisionTimeoutMs,
      log,
    })
    if (!(await exists(installedServer.path))) throw new Error(`downloaded server is missing at ${installedServer.path}`)
    version = await serverVersion(installedServer.path)
    console.error(`download-test: server ${installedServer.tag ?? 'latest'} installed at ${installedServer.path} (verified=${String(installedServer.verified)})`)

    toolkits = []
    for (const kind of TOOLKIT_KINDS) {
      const installed = await installToolkit({
        kind,
        dataRoot,
        routes: route.routes,
        fetchImpl,
        timeoutMs: options.provisionTimeoutMs,
        log,
      })
      const record = await readToolkitRelease(toolkitDirectory(dataRoot, kind))
      if (record?.tag === undefined) throw new Error(`${kind} toolkit has no installed release marker after downloading`)
      toolkits.push({
        kind,
        tag: record.tag,
        slug: record.slug,
        files: installed.files,
        root: installed.root,
      })
      console.error(`download-test: ${kind} toolkit ${record.tag} installed with ${String(installed.files)} files`)
    }

    const discovered = await discoverToolkits({ dataRoots: [dataRoot] })
    if (discovered.length !== 2) throw new Error(`expected 2 toolkit catalogs after download, found ${String(discovered.length)}`)
    if (hadExisting) await rm(backup, { recursive: true, force: true })

    const summary = {
      ok: true,
      testedAt: new Date().toISOString(),
      mode: route.mode,
      displayRoute,
      routes: route.routes,
      trafficProxy: route.trafficProxy,
      clearedExisting: hadExisting,
      dshHome,
      dataRoot,
      server: {
        tag: installedServer.tag ?? null,
        asset: installedServer.asset,
        bytes: installedServer.bytes,
        verified: installedServer.verified,
        version: version ?? null,
        route: installedServer.route,
      },
      toolkits: toolkits.map(entry => ({
        ...entry,
        groups: discovered.find(toolkit => toolkit.kind === entry.kind)?.groups.length ?? 0,
      })),
    }
    console.log(JSON.stringify(summary, null, 2))
  } catch (cause) {
    console.error(`download-test: FAILED: ${cause instanceof Error ? cause.message : String(cause)}`)
    if (movedAside) {
      try {
        await restoreTree(dataRoot, backup, hadExisting)
        console.error('download-test: removed the partial new tree and restored the previous installation')
      } catch (restoreError) {
        console.error(`download-test: could not restore the previous installation: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`)
        console.error(`download-test: backup remains at ${backup}`)
      }
    } else {
      // The original tree was never moved (for example, Windows refused the
      // rename because a process held a file). Do not delete anything: the
      // existing installation is still the original one.
      console.error('download-test: the existing installation was not moved; it is untouched')
    }
    process.exitCode = 1
  }
}

await main()
