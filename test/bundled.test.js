import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BUNDLED_PLATFORMS, bundledPlatformKey, stageBundledDependencies } from '../lib/bundled.js'
import { binaryFileName } from '../lib/release.js'
import { TOOLKIT_SOURCES, toolkitDirectory } from '../lib/provision.js'

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function makeBundle(root, { packageVersion = '1.0.0' } = {}) {
  const platforms = {}
  for (const key of BUNDLED_PLATFORMS) {
    const [platform, arch] = key.split('-')
    await mkdir(join(root, key, 'bin'), { recursive: true })
    const file = join('bin', binaryFileName(platform))
    await writeFile(join(root, key, file), `binary-${key}`)
    platforms[key] = { platform, arch, server: { asset: `server-${key}`, file, tag: 'v1.0.0', bytes: 16, verified: true, sha256: null } }
  }
  for (const kind of ['matlab', 'simulink']) {
    const folder = join(root, 'shared', 'toolkits', TOOLKIT_SOURCES[kind].folder)
    await mkdir(join(folder, 'skills-catalog', 'core'), { recursive: true })
    await writeFile(join(folder, 'manifest.yaml'), `display-name: ${kind}\n`)
    await writeFile(join(folder, '.dsh-matlab-release.json'), `{"tag":"TAG-${kind}"}\n`)
  }
  const manifest = {
    format: 1,
    packageVersion,
    generatedAt: '2026-12-29T00:00:00.000Z',
    platforms,
    toolkits: {
      matlab: { kind: 'matlab', folder: TOOLKIT_SOURCES.matlab.folder, tag: 'TAG-matlab' },
      simulink: { kind: 'simulink', folder: TOOLKIT_SOURCES.simulink.folder, tag: 'TAG-simulink' },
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

test('seeds all three dependencies once, then lets the files behave as ordinary local dependencies', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot)

  const first = await stageBundledDependencies({
    bundleRoot, dataRoot, platform: 'win32', arch: 'x64', version: '1.0.0',
  })
  assert.equal(first.seeded, true)
  assert.deepEqual(first.staged.sort(), ['matlab-toolkit', 'server', 'simulink-toolkit'])
  assert.equal(await readFile(join(dataRoot, 'bin', binaryFileName('win32')), 'utf8'), 'binary-win32-x64')
  assert.equal(await readFile(join(toolkitDirectory(dataRoot, 'matlab'), '.dsh-matlab-release.json'), 'utf8'), '{"tag":"TAG-matlab"}\n')
  assert.equal(await exists(join(toolkitDirectory(dataRoot, 'simulink'), 'manifest.yaml')), true)
  const marker = JSON.parse(await readFile(join(dataRoot, '.matlab-bundle-seed.json'), 'utf8'))
  assert.equal(marker.version, '1.0.0')
  assert.equal(marker.platform, 'win32-x64')

  const again = await stageBundledDependencies({
    bundleRoot, dataRoot, platform: 'win32', arch: 'x64', version: '1.0.0',
  })
  assert.equal(again.seeded, false)
  assert.equal(again.reason, 'already-seeded')

  // A user's "clear local dependencies" must not be undone by the same package
  // version on the next activation. A newer package version may seed again.
  await rm(join(dataRoot, 'bin'), { recursive: true, force: true })
  await rm(join(dataRoot, 'toolkits'), { recursive: true, force: true })
  const cleared = await stageBundledDependencies({
    bundleRoot, dataRoot, platform: 'win32', arch: 'x64', version: '1.0.0',
  })
  assert.equal(cleared.seeded, false)
  assert.equal(await exists(join(dataRoot, 'bin', binaryFileName('win32'))), false)
  assert.equal(await exists(toolkitDirectory(dataRoot, 'matlab')), false)

  const newer = await stageBundledDependencies({
    bundleRoot, dataRoot, platform: 'win32', arch: 'x64', version: '1.1.0',
  })
  assert.equal(newer.seeded, true)
  assert.equal(await exists(join(dataRoot, 'bin', binaryFileName('win32'))), true)
})

test('never overwrites a file already present, so a downloaded update stays newer than the bundle', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot)
  const destination = join(dataRoot, 'bin', binaryFileName('linux'))
  await mkdir(join(dataRoot, 'bin'), { recursive: true })
  await writeFile(destination, 'newer local download')

  const result = await stageBundledDependencies({
    bundleRoot, dataRoot, platform: 'linux', arch: 'x64', version: '2.0.0',
  })
  assert.equal(result.seeded, true)
  assert.ok(result.skipped.includes('server'))
  assert.equal(await readFile(destination, 'utf8'), 'newer local download')
  assert.equal(await exists(toolkitDirectory(dataRoot, 'matlab')), true)
})

test('an unsupported platform has no bundle and is left for first-run download', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot)
  const result = await stageBundledDependencies({
    bundleRoot, dataRoot, platform: 'darwin', arch: 'arm64', version: '1.0.0',
  })
  assert.equal(result.available, false)
  assert.equal(result.reason, 'unsupported-platform')
  assert.equal(result.seeded, false)
  assert.equal(await exists(join(dataRoot, 'bin')), false)
})

test('a missing manifest means no bundle, not a crash', async t => {
  const dir = await temp(t)
  const result = await stageBundledDependencies({
    bundleRoot: join(dir, 'missing-bundle'), dataRoot: join(dir, 'matlab'),
    platform: 'linux', arch: 'x64', version: '1.0.0',
  })
  assert.equal(result.available, false)
  assert.equal(result.reason, 'no-bundle')
})

test('a manifest that promises a missing artifact fails loudly and does not write a seed marker', async t => {
  const dir = await temp(t)
  const bundleRoot = join(dir, 'bundle')
  const dataRoot = join(dir, 'dsh-home', 'matlab')
  await makeBundle(bundleRoot)
  await rm(join(bundleRoot, 'shared', 'toolkits', TOOLKIT_SOURCES.simulink.folder), { recursive: true, force: true })
  await assert.rejects(() => stageBundledDependencies({
    bundleRoot, dataRoot, platform: 'linux', arch: 'x64', version: '1.0.0',
  }), /could not stage bundled dependencies/u)
  assert.equal(await exists(join(dataRoot, '.matlab-bundle-seed.json')), false)
})
