import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BUNDLED_PLATFORMS,
  bundledPlatformKey,
  compareToolkitTags,
  syncBundledDependencies,
} from '../lib/bundled.js'
import { sha256Hex } from '../lib/integrity.js'
import { RELEASE_MARKER, TOOLKIT_SOURCES, toolkitDirectory } from '../lib/provision.js'
import { binaryFileName } from '../lib/release.js'

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** Read the fake server's version the way `--version` reports a real one. */
async function fakeServerVersion(path) {
  const text = await readFile(path, 'utf8')
  return /v\d+\.\d+\.\d+/u.exec(text)?.[0]
}

async function writeToolkit(root, kind, tag) {
  const folder = toolkitDirectory(root, kind)
  await mkdir(join(folder, 'skills-catalog', 'core'), { recursive: true })
  await writeFile(join(folder, 'manifest.yaml'), `display-name: ${kind}\n`)
  if (tag !== undefined) {
    await writeFile(join(folder, RELEASE_MARKER), `${JSON.stringify({ kind, tag })}\n`)
  }
  return folder
}

async function makeBundle(root, {
  packageVersion = '1.0.0',
  serverTag = 'v1.0.0',
  toolkitTags = { matlab: 'MATK-2026.12.b', simulink: 'SATK-2026.12.c' },
} = {}) {
  const platforms = {}
  for (const key of BUNDLED_PLATFORMS) {
    const [platform, arch] = key.split('-')
    await mkdir(join(root, key, 'bin'), { recursive: true })
    const file = join('bin', binaryFileName(platform))
    const content = `bundled server ${key} ${serverTag}`
    await writeFile(join(root, key, file), content)
    platforms[key] = {
      platform,
      arch,
      server: {
        asset: `server-${key}`,
        file,
        tag: serverTag,
        bytes: Buffer.byteLength(content),
        verified: true,
        sha256: sha256Hex(Buffer.from(content)),
      },
    }
  }
  for (const kind of ['matlab', 'simulink']) {
    const folder = join(root, 'shared', 'toolkits', TOOLKIT_SOURCES[kind].folder)
    await mkdir(join(folder, 'skills-catalog', 'core'), { recursive: true })
    await writeFile(join(folder, 'manifest.yaml'), `display-name: ${kind}\n`)
    await writeFile(join(folder, 'bundle-only.txt'), `bundle ${kind}\n`)
    await writeFile(join(folder, RELEASE_MARKER), `${JSON.stringify({ kind, tag: toolkitTags[kind] })}\n`)
  }
  const manifest = {
    format: 1,
    packageVersion,
    generatedAt: '2026-12-30T00:00:00.000Z',
    platforms,
    toolkits: {
      matlab: { kind: 'matlab', folder: TOOLKIT_SOURCES.matlab.folder, tag: toolkitTags.matlab },
      simulink: { kind: 'simulink', folder: TOOLKIT_SOURCES.simulink.folder, tag: toolkitTags.simulink },
    },
  }
  await writeFile(join(root, 'manifest.json'), `${JSON.stringify(manifest)}\n`)
}

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-bundle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('only 64-bit Windows and Linux are bundled platforms', () => {
  assert.deepEqual(BUNDLED_PLATFORMS, ['win32-x64', 'linux-x64'])
  assert.equal(bundledPlatformKey('win32', 'x64'), 'win32-x64')
  assert.equal(bundledPlatformKey('linux', 'x64'), 'linux-x64')
  for (const [platform, arch] of [['darwin', 'x64'], ['darwin', 'arm64'], ['linux', 'arm64'], ['win32', 'arm64'], ['freebsd', 'x64']]) {
    assert.equal(bundledPlatformKey(platform, arch), undefined, `${platform}-${arch} must not be bundled`)
  }
})

test('toolkit release tags compare by year, month and suffix within one series', () => {
  assert.equal(compareToolkitTags('MATK-2026.12.b', 'MATK-2026.12.b'), 0)
  assert.equal(compareToolkitTags('MATK-2026.11.b', 'MATK-2026.12.b'), -1)
  assert.equal(compareToolkitTags('MATK-2026.12.c', 'MATK-2026.12.b'), 1)
  assert.equal(compareToolkitTags('MATK-2026.12.b', 'MATK-2027.01.a'), -1)
  assert.equal(compareToolkitTags('SATK-2027.01.a', 'SATK-2026.12.z'), 1)
  assert.equal(compareToolkitTags('MATK-2026.12.z', 'MATK-2026.12.aa'), -1)
  assert.equal(compareToolkitTags('MATK-2026.12.a', 'MATK-2026.12.2'), undefined)
  assert.equal(compareToolkitTags('MATK-2026.12.a', 'SATK-2026.12.a'), undefined)
  assert.equal(compareToolkitTags('unknown-local', 'MATK-2026.12.a'), undefined)
  assert.equal(compareToolkitTags('same-handmade-tag', 'same-handmade-tag'), 0)
})

test('a fresh data folder installs all bundled dependencies without recording a one-time seed marker', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot)

  const first = await syncBundledDependencies({
    bundleRoot, dataRoot, platform: 'win32', arch: 'x64', serverVersion: fakeServerVersion,
  })
  assert.equal(first.available, true)
  assert.equal(first.reason, 'synchronized')
  assert.deepEqual(first.installed.sort(), ['matlab-toolkit', 'server', 'simulink-toolkit'])
  assert.deepEqual(first.updated, [])
  assert.deepEqual(first.skipped, [])
  assert.deepEqual(first.failed, [])
  assert.equal(await readFile(join(dataRoot, 'bin', binaryFileName('win32')), 'utf8'), 'bundled server win32-x64 v1.0.0')
  const matlabRoot = toolkitDirectory(dataRoot, 'matlab')
  assert.equal(JSON.parse(await readFile(join(matlabRoot, RELEASE_MARKER), 'utf8')).tag, 'MATK-2026.12.b')
  assert.equal(await readFile(join(matlabRoot, 'bundle-only.txt'), 'utf8'), 'bundle matlab\n')
  assert.equal(await exists(join(dataRoot, '.matlab-bundle-seed.json')), false)
})

test('every activation rechecks versions; an equal local copy is skipped and reported as no update', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot)
  const options = { bundleRoot, dataRoot, platform: 'win32', arch: 'x64', serverVersion: fakeServerVersion }
  await syncBundledDependencies(options)

  const again = await syncBundledDependencies(options)
  assert.deepEqual(again.installed, [])
  assert.deepEqual(again.updated, [])
  assert.deepEqual(again.skipped.sort(), ['matlab-toolkit', 'server', 'simulink-toolkit'])
  assert.deepEqual(again.failed, [])
})

test('older local dependencies are replaced from the bundle on activation, even with a legacy seed marker', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot, {
    serverTag: 'v2.0.0',
    toolkitTags: { matlab: 'MATK-2026.12.c', simulink: 'SATK-2027.01.a' },
  })
  await mkdir(join(dataRoot, 'bin'), { recursive: true })
  await writeFile(join(dataRoot, 'bin', binaryFileName('win32')), 'old local server v1.9.0')
  const matlabRoot = await writeToolkit(dataRoot, 'matlab', 'MATK-2026.11.b')
  await writeFile(join(matlabRoot, 'old-only.txt'), 'old\n')
  const simulinkRoot = await writeToolkit(dataRoot, 'simulink', undefined)
  await writeFile(join(simulinkRoot, 'old-only.txt'), 'old\n')
  // A marker written by the previous one-time seeding implementation must not
  // suppress the new per-start comparison.
  await writeFile(join(dataRoot, '.matlab-bundle-seed.json'), JSON.stringify({ version: '1.0.0', platform: 'win32-x64' }))

  const result = await syncBundledDependencies({
    bundleRoot, dataRoot, platform: 'win32', arch: 'x64', serverVersion: fakeServerVersion,
  })
  assert.deepEqual(result.installed, [])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.failed, [])
  assert.deepEqual(result.updated, [
    { artifact: 'server', from: 'v1.9.0', to: 'v2.0.0' },
    { artifact: 'matlab-toolkit', from: 'MATK-2026.11.b', to: 'MATK-2026.12.c' },
    { artifact: 'simulink-toolkit', from: null, to: 'SATK-2027.01.a' },
  ])
  assert.equal(await readFile(join(dataRoot, 'bin', binaryFileName('win32')), 'utf8'), 'bundled server win32-x64 v2.0.0')
  assert.equal(JSON.parse(await readFile(join(matlabRoot, RELEASE_MARKER), 'utf8')).tag, 'MATK-2026.12.c')
  assert.equal(JSON.parse(await readFile(join(simulinkRoot, RELEASE_MARKER), 'utf8')).tag, 'SATK-2027.01.a')
  assert.equal(await exists(join(matlabRoot, 'old-only.txt')), false, 'the replaced catalog must not leave old files behind')
  assert.equal(await exists(join(simulinkRoot, 'old-only.txt')), false)
  assert.equal(await readFile(join(matlabRoot, 'bundle-only.txt'), 'utf8'), 'bundle matlab\n')
})

test('equal or newer local dependencies are never downgraded to the bundled copies', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot, {
    serverTag: 'v2.0.0',
    toolkitTags: { matlab: 'MATK-2026.12.b', simulink: 'SATK-2026.12.c' },
  })
  await mkdir(join(dataRoot, 'bin'), { recursive: true })
  await writeFile(join(dataRoot, 'bin', binaryFileName('win32')), 'newer local server v2.1.0')
  const matlabRoot = await writeToolkit(dataRoot, 'matlab', 'MATK-2026.12.c')
  await writeFile(join(matlabRoot, 'local-only.txt'), 'keep matlab\n')
  const simulinkRoot = await writeToolkit(dataRoot, 'simulink', 'SATK-2027.01.a')
  await writeFile(join(simulinkRoot, 'local-only.txt'), 'keep simulink\n')

  const result = await syncBundledDependencies({
    bundleRoot, dataRoot, platform: 'win32', arch: 'x64', serverVersion: fakeServerVersion,
  })
  assert.deepEqual(result.updated, [])
  assert.deepEqual(result.installed, [])
  assert.deepEqual(result.failed, [])
  assert.deepEqual(result.skipped.sort(), ['matlab-toolkit', 'server', 'simulink-toolkit'])
  assert.equal(await readFile(join(dataRoot, 'bin', binaryFileName('win32')), 'utf8'), 'newer local server v2.1.0')
  assert.equal(await readFile(join(matlabRoot, 'local-only.txt'), 'utf8'), 'keep matlab\n')
  assert.equal(await readFile(join(simulinkRoot, 'local-only.txt'), 'utf8'), 'keep simulink\n')
})

test('an existing dependency whose version cannot be determined is repaired from the bundle', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot)
  await mkdir(join(dataRoot, 'bin'), { recursive: true })
  await writeFile(join(dataRoot, 'bin', binaryFileName('win32')), 'damaged server with no version')
  const matlabRoot = await writeToolkit(dataRoot, 'matlab', undefined)
  await writeFile(join(matlabRoot, 'damaged.txt'), 'damaged\n')
  const simulinkRoot = await writeToolkit(dataRoot, 'simulink', 'not-a-monthly-tag')
  await writeFile(join(simulinkRoot, 'damaged.txt'), 'damaged\n')

  const result = await syncBundledDependencies({
    bundleRoot, dataRoot, platform: 'win32', arch: 'x64', serverVersion: fakeServerVersion,
  })
  assert.deepEqual(result.failed, [])
  assert.deepEqual(result.updated, [
    { artifact: 'server', from: null, to: 'v1.0.0' },
    { artifact: 'matlab-toolkit', from: null, to: 'MATK-2026.12.b' },
    { artifact: 'simulink-toolkit', from: 'not-a-monthly-tag', to: 'SATK-2026.12.c' },
  ])
  assert.equal(await readFile(join(dataRoot, 'bin', binaryFileName('win32')), 'utf8'), 'bundled server win32-x64 v1.0.0')
  assert.equal(await exists(join(matlabRoot, 'damaged.txt')), false)
  assert.equal(await exists(join(simulinkRoot, 'damaged.txt')), false)
})

test('a checksum mismatch keeps the old server and still updates the other dependencies', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot, { serverTag: 'v2.0.0' })
  // Replace the bundled payload after the manifest was written, so only the
  // digest check can notice that these are not the bytes that were verified.
  await writeFile(join(bundleRoot, 'win32-x64', 'bin', binaryFileName('win32')), 'tampered server v2.0.0')
  await mkdir(join(dataRoot, 'bin'), { recursive: true })
  const oldBinary = 'old local server v1.0.0'
  await writeFile(join(dataRoot, 'bin', binaryFileName('win32')), oldBinary)
  await writeToolkit(dataRoot, 'matlab', 'MATK-2026.11.a')
  await writeToolkit(dataRoot, 'simulink', 'SATK-2026.11.a')

  const result = await syncBundledDependencies({
    bundleRoot, dataRoot, platform: 'win32', arch: 'x64', serverVersion: fakeServerVersion,
  })
  assert.deepEqual(result.failed.map(entry => entry.artifact), ['server'])
  assert.match(result.failed[0].error, /checksum mismatch/u)
  assert.deepEqual(result.updated.map(entry => entry.artifact), ['matlab-toolkit', 'simulink-toolkit'])
  assert.equal(await readFile(join(dataRoot, 'bin', binaryFileName('win32')), 'utf8'), oldBinary)
  assert.equal(JSON.parse(await readFile(join(toolkitDirectory(dataRoot, 'matlab'), RELEASE_MARKER), 'utf8')).tag, 'MATK-2026.12.b')
})

test('a toolkit whose bundled marker disagrees with the manifest keeps the old local catalog', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot)
  const sourceMarker = join(bundleRoot, 'shared', 'toolkits', TOOLKIT_SOURCES.simulink.folder, RELEASE_MARKER)
  await writeFile(sourceMarker, `${JSON.stringify({ kind: 'simulink', tag: 'SATK-2099.01.a' })}\n`)
  await writeToolkit(dataRoot, 'matlab', 'MATK-2026.11.a')
  const oldSimulink = await writeToolkit(dataRoot, 'simulink', 'SATK-2026.11.a')
  await writeFile(join(oldSimulink, 'old-only.txt'), 'keep me\n')

  const result = await syncBundledDependencies({
    bundleRoot, dataRoot, platform: 'win32', arch: 'x64', serverVersion: fakeServerVersion,
  })
  assert.deepEqual(result.failed.map(entry => entry.artifact), ['simulink-toolkit'])
  assert.match(result.failed[0].error, /records SATK-2099\.01\.a, but the manifest says SATK-2026\.12\.c/u)
  assert.deepEqual(result.updated.map(entry => entry.artifact), ['matlab-toolkit'])
  assert.deepEqual(result.installed, ['server'])
  assert.equal(JSON.parse(await readFile(join(oldSimulink, RELEASE_MARKER), 'utf8')).tag, 'SATK-2026.11.a')
  assert.equal(await readFile(join(oldSimulink, 'old-only.txt'), 'utf8'), 'keep me\n')
})

test('a missing bundled artifact is reported without stopping the other copies, and leaves no staging directories', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot)
  await rm(join(bundleRoot, 'shared', 'toolkits', TOOLKIT_SOURCES.simulink.folder), { recursive: true, force: true })

  const result = await syncBundledDependencies({
    bundleRoot, dataRoot, platform: 'linux', arch: 'x64', serverVersion: fakeServerVersion,
  })
  assert.deepEqual(result.installed.sort(), ['matlab-toolkit', 'server'])
  assert.deepEqual(result.failed.map(entry => entry.artifact), ['simulink-toolkit'])
  assert.match(result.failed[0].error, /missing/u)
  assert.equal(await exists(toolkitDirectory(dataRoot, 'simulink')), false)
  const binEntries = await readdir(join(dataRoot, 'bin'))
  assert.deepEqual(binEntries, [binaryFileName('linux')])
  const toolkitParent = await readdir(join(dataRoot, 'toolkits'))
  assert.equal(toolkitParent.some(name => name.includes('.bundle-incoming-') || name.includes('.bundle-backup-')), false)
})

test('explicit user dependencies are excluded from synchronization', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot)

  const result = await syncBundledDependencies({
    bundleRoot, dataRoot, platform: 'linux', arch: 'x64', includeServer: false, includeToolkits: false,
    serverVersion: fakeServerVersion,
  })
  assert.equal(result.available, true)
  assert.deepEqual(result.installed, [])
  assert.deepEqual(result.updated, [])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.failed, [])
  assert.equal(await exists(join(dataRoot, 'bin')), false)
  assert.equal(await exists(join(dataRoot, 'toolkits')), false)
})

test('an unsupported platform, missing manifest or unknown bundle format is a no-op', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  await makeBundle(bundleRoot)
  const unsupported = await syncBundledDependencies({
    bundleRoot, dataRoot: join(dir, 'matlab'), platform: 'darwin', arch: 'arm64',
  })
  assert.equal(unsupported.available, false)
  assert.equal(unsupported.reason, 'unsupported-platform')
  assert.equal(await exists(join(dir, 'matlab')), false)

  const missing = await syncBundledDependencies({
    bundleRoot: join(dir, 'missing-bundle'), dataRoot: join(dir, 'matlab'),
    platform: 'linux', arch: 'x64',
  })
  assert.equal(missing.available, false)
  assert.equal(missing.reason, 'no-bundle')

  await writeFile(join(bundleRoot, 'manifest.json'), `{"format":99}\n`)
  const future = await syncBundledDependencies({
    bundleRoot, dataRoot: join(dir, 'matlab'), platform: 'linux', arch: 'x64',
  })
  assert.equal(future.available, false)
  assert.equal(future.reason, 'unsupported-bundle')
})
