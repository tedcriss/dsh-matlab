import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sha256Hex } from '../lib/integrity.js'
import { ensureMcpServer, updateMcpServer } from '../lib/mcp-binary.js'

/** A payload that clears the size floor and carries the Windows PE magic. */
function executableBytes(size = 1_200_000) {
  const bytes = Buffer.alloc(size, 7)
  bytes[0] = 0x4d
  bytes[1] = 0x5a
  return bytes
}

/** Whether a request names the GitHub release API rather than the asset. */
function isReleaseApi(url) {
  return String(url).includes('api.github.com/repos/matlab/matlab-mcp-server/releases')
}

/** A release answer that lists the current Windows asset with its real digest. */
function releaseAnswer(payload) {
  return new Response(JSON.stringify({
    tag_name: 'v0.18.0',
    assets: [{
      name: 'matlab-mcp-server-windows-x64.exe',
      size: payload.byteLength,
      digest: `sha256:${sha256Hex(payload)}`,
    }],
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

/** A temp data root removed when the test ends. */
async function tempDataRoot(t) {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-mcp-binary-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'bin'), { recursive: true })
  return dir
}

test('updateMcpServer hands the caller\'s beforeReplace to the download', async t => {
  const dataRoot = await tempDataRoot(t)
  const payload = executableBytes()
  const installed = join(dataRoot, 'bin', 'matlab-mcp-server.exe')
  await writeFile(installed, 'old binary')
  let calls = 0
  let oldBytesAtBoundary
  let pendingAtBoundary

  const result = await updateMcpServer({
    dataRoot,
    platform: 'win32',
    arch: 'x64',
    fetchImpl: async url => (isReleaseApi(url) ? releaseAnswer(payload) : new Response(payload, { status: 200 })),
    beforeReplace: async () => {
      calls += 1
      oldBytesAtBoundary = await readFile(installed, 'utf8')
      pendingAtBoundary = (await readFile(`${installed}.download`)).byteLength
    },
    log: () => {},
  })

  // The caller's swap boundary must run after the verified download and before
  // the rename: this is where activate.js stops the mounted MCP connection.
  assert.equal(calls, 1)
  assert.equal(oldBytesAtBoundary, 'old binary')
  assert.equal(pendingAtBoundary, payload.byteLength)
  assert.deepEqual(await readFile(installed), payload)
  assert.equal(result.path, installed)
  assert.equal(result.asset, 'matlab-mcp-server-windows-x64.exe')
})

test('updateMcpServer aborts a transfer with the caller\'s signal', async t => {
  const dataRoot = await tempDataRoot(t)
  const payload = executableBytes()
  const controller = new AbortController()
  controller.abort(new Error('the dependency download was cancelled'))
  let assetRequests = 0

  await assert.rejects(
    () => updateMcpServer({
      dataRoot,
      platform: 'win32',
      arch: 'x64',
      fetchImpl: async url => {
        if (isReleaseApi(url)) return releaseAnswer(payload)
        assetRequests += 1
        return new Response(payload, { status: 200 })
      },
      signal: controller.signal,
      log: () => {},
    }),
    /the dependency download was cancelled/u,
  )
  assert.equal(assetRequests, 0, 'an aborted update must not fetch the binary')
})

test('ensureMcpServer hands beforeReplace and signal to the download', async t => {
  const dataRoot = await tempDataRoot(t)
  const payload = executableBytes()
  let replaced = 0

  await ensureMcpServer({
    dataRoot,
    platform: 'win32',
    arch: 'x64',
    autoProvision: true,
    fetchImpl: async url => (isReleaseApi(url) ? releaseAnswer(payload) : new Response(payload, { status: 200 })),
    beforeReplace: async () => {
      replaced += 1
    },
    log: () => {},
  })
  assert.equal(replaced, 1)

  const otherRoot = await tempDataRoot(t)
  const controller = new AbortController()
  controller.abort(new Error('the dependency download was cancelled'))
  let assetRequests = 0
  await assert.rejects(
    () => ensureMcpServer({
      dataRoot: otherRoot,
      platform: 'win32',
      arch: 'x64',
      autoProvision: true,
      fetchImpl: async url => {
        if (isReleaseApi(url)) return releaseAnswer(payload)
        assetRequests += 1
        return new Response(payload, { status: 200 })
      },
      signal: controller.signal,
      log: () => {},
    }),
    /the dependency download was cancelled/u,
  )
  assert.equal(assetRequests, 0, 'an aborted install must not fetch the binary')
})
