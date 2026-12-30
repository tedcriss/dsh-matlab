#!/usr/bin/env node
/**
 * Build the dependency bundle that ships inside a GitHub/npm release archive.
 *
 * The bundle is intentionally limited to 64-bit Windows and Linux:
 *
 *   bundle/manifest.json
 *   bundle/shared/toolkits/<matlab,simulink>-agentic-toolkit/...
 *   bundle/win32-x64/bin/matlab-mcp-server.exe
 *   bundle/linux-x64/bin/matlab-mcp-server
 *
 * Toolkits are plain text catalogs and are shared by both platform entries; the
 * MCP Server binary is the platform-specific artifact. On EVERY activation the
 * runtime compares `$DSH_HOME/matlab` with this bundle: missing copies are
 * installed, older ones are replaced from the bundle, and equal or newer local
 * copies are left untouched. The installed files are still ordinary local
 * dependencies (so clear/download-latest work normally).
 *
 * This script is run by `.github/workflows/release.yml` before `npm pack`, and
 * can also be run by hand from a checkout:
 *
 *   node scripts/bundle-dependencies.mjs --out bundle --mode direct
 *   node scripts/bundle-dependencies.mjs --out bundle --mode prefix --prefix https://gh-proxy.com
 */

import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BUNDLED_PLATFORMS, BUNDLE_FORMAT } from '../lib/bundled.js'
import { resolveOptions } from '../lib/options.js'
import { resolveDownloadRoute, routeLabel } from '../lib/github.js'
import { directFetch } from '../lib/http.js'
import { createProxyFetch } from '../lib/proxy.js'
import { binaryFileName, downloadMcpServer } from '../lib/release.js'
import { installToolkit, readToolkitRelease, TOOLKIT_KINDS, TOOLKIT_SOURCES, toolkitDirectory } from '../lib/provision.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Parse the CLI. */
function parseArgs(argv) {
  const args = {
    out: join(ROOT, 'bundle'),
    mode: 'direct',
    prefix: undefined,
    proxy: undefined,
    timeoutMs: undefined,
    platforms: [...BUNDLED_PLATFORMS],
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--out') args.out = argv[++index]
    else if (arg === '--mode') args.mode = argv[++index]
    else if (arg === '--prefix') args.prefix = argv[++index]
    else if (arg === '--proxy') args.proxy = argv[++index]
    else if (arg === '--timeout') args.timeoutMs = Number(argv[++index])
    else if (arg === '--platforms') args.platforms = String(argv[++index] ?? '').split(',').filter(Boolean)
    else if (arg === '--help' || arg === '-h') args.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return args
}

function usage() {
  console.log([
    'Usage: node scripts/bundle-dependencies.mjs [options]',
    '  --out <dir>       output directory (default: bundle/)',
    '  --mode <mode>     direct | prefix | proxy (default: direct)',
    '  --prefix <url>    one HTTPS prefix when --mode prefix',
    '  --proxy <url>     HTTP(S) or SOCKS5 proxy when --mode proxy',
    '  --timeout <ms>    budget per dependency (default: 600000)',
    `  --platforms <csv> supported keys only: ${BUNDLED_PLATFORMS.join(', ')}`,
  ].join('\n'))
}

function log(entry) {
  console.error(`[bundle-deps ${entry.level}] ${entry.message}`)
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

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    usage()
    return
  }
  if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
    throw new Error('--timeout must be a positive number of milliseconds')
  }
  for (const key of args.platforms) {
    if (!BUNDLED_PLATFORMS.includes(key)) throw new Error(`unsupported bundle platform: ${key}`)
  }
  if (args.platforms.length === 0) throw new Error('--platforms must name at least one supported platform')

  const outDir = resolve(args.out)
  if (outDir === resolve(ROOT) || outDir === resolve(ROOT, '..')) {
    throw new Error(`refusing to replace the repository root as bundle output: ${outDir}`)
  }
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
  console.error(`bundle-deps: mode=${route.mode} route=${displayRoute} out=${outDir}`)

  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })

  const packageJson = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  const manifest = {
    format: BUNDLE_FORMAT,
    packageVersion: packageJson.version,
    generatedAt: new Date().toISOString(),
    platforms: {},
    toolkits: {},
  }

  // Catalogs are platform-independent; install them once under shared/.
  const sharedRoot = join(outDir, 'shared')
  for (const kind of TOOLKIT_KINDS) {
    const source = TOOLKIT_SOURCES[kind]
    const installed = await installToolkit({
      kind,
      dataRoot: sharedRoot,
      routes: route.routes,
      fetchImpl,
      timeoutMs: options.provisionTimeoutMs,
      log,
    })
    const release = await readToolkitRelease(toolkitDirectory(sharedRoot, kind))
    if (release?.tag === undefined) throw new Error(`${kind} toolkit has no installed release marker after download`)
    manifest.toolkits[kind] = {
      kind,
      slug: source.slug,
      folder: source.folder,
      tag: release.tag,
      files: installed.files,
    }
    console.error(`bundle-deps: ${kind} toolkit ${release.tag} (${String(installed.files)} files)`)
  }

  for (const key of args.platforms) {
    const [platform, arch] = key.split('-')
    const installed = await downloadMcpServer({
      directory: join(outDir, key, 'bin'),
      platform,
      arch,
      routes: route.routes,
      fetchImpl,
      timeoutMs: options.provisionTimeoutMs,
      log,
    })
    if (!installed.verified) {
      throw new Error(`refusing to bundle an unverified ${key} MATLAB MCP Server binary: ${installed.path}`)
    }
    if (!(await exists(installed.path))) throw new Error(`bundled server is missing at ${installed.path}`)
    manifest.platforms[key] = {
      platform,
      arch,
      server: {
        asset: installed.asset,
        file: join('bin', binaryFileName(platform)),
        tag: installed.tag ?? null,
        bytes: installed.bytes,
        verified: installed.verified,
        sha256: installed.digest ?? null,
      },
    }
    console.error(`bundle-deps: ${key} server ${installed.tag ?? 'latest'} (${String(installed.bytes)} bytes, verified)`)
  }

  await writeFile(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(JSON.stringify({
    ok: true,
    out: outDir,
    packageVersion: manifest.packageVersion,
    platforms: Object.keys(manifest.platforms),
    toolkits: Object.fromEntries(TOOLKIT_KINDS.map(kind => [kind, manifest.toolkits[kind]?.tag ?? null])),
  }, null, 2))
}

await main()
