import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sha256Hex } from '../lib/integrity.js'
import { assetCandidates, assetUrl, downloadMcpServer, looksLikeExecutable } from '../lib/release.js'

/**
 * A payload that clears the size floor and this platform's executable check.
 *
 * The bytes after the header are filler: only the header distinguishes a binary
 * from the large HTML page a dead proxy mirror returns with HTTP 200.
 */
function executableBytes(platform, size = 1_200_000) {
  const bytes = Buffer.alloc(size, 7)
  if (platform === 'win32') {
    bytes[0] = 0x4d
    bytes[1] = 0x5a
  } else if (platform === 'linux') {
    Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(bytes)
  } else {
    Buffer.from([0xcf, 0xfa, 0xed, 0xfe]).copy(bytes)
  }
  return bytes
}

/** Whether a request names the GitHub release API rather than a download. */
function isReleaseApi(url) {
  return String(url).includes('api.github.com/repos/matlab/matlab-mcp-server/releases')
}

/** A release API answer listing this platform's assets, with the real digests. */
function releaseBody(platform, payload, { tag = 'v0.16.0', digest, size } = {}) {
  return {
    tag_name: tag,
    assets: assetCandidates(platform, 'x64').map(name => ({
      name,
      size: size ?? payload.byteLength,
      digest: digest ?? `sha256:${sha256Hex(payload)}`,
    })),
  }
}

/** One JSON answer from the release API. */
function apiAnswer(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

/** A temp directory that is removed when the test ends. */
async function tempDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'matlab-download-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('names the current and legacy MathWorks assets per platform', () => {
  assert.deepEqual(assetCandidates('win32', 'x64'), [
    'matlab-mcp-server-windows-x64.exe',
    'matlab-mcp-core-server-win64.exe',
  ])
  assert.deepEqual(assetCandidates('darwin', 'arm64'), [
    'matlab-mcp-server-macos-arm64',
    'matlab-mcp-core-server-maca64',
  ])
  assert.equal(assetCandidates('darwin', 'x64')[0], 'matlab-mcp-server-macos-x64')
  assert.equal(assetCandidates('linux', 'x64')[0], 'matlab-mcp-server-linux-x64')
})

test('publishes no binary where MathWorks publishes none', () => {
  assert.deepEqual(assetCandidates('linux', 'arm64'), [])
})

test('builds latest and pinned download URLs', () => {
  assert.equal(
    assetUrl('matlab-mcp-server-windows-x64.exe'),
    'https://github.com/matlab/matlab-mcp-server/releases/latest/download/matlab-mcp-server-windows-x64.exe',
  )
  assert.equal(
    assetUrl('a', 'v0.16.0'),
    'https://github.com/matlab/matlab-mcp-server/releases/download/v0.16.0/a',
  )
})

test('recognizes a runnable payload and refuses a text answer', () => {
  assert.equal(looksLikeExecutable('win32', executableBytes('win32')), true)
  assert.equal(looksLikeExecutable('linux', executableBytes('linux')), true)
  assert.equal(looksLikeExecutable('darwin', executableBytes('darwin')), true)
  // A script is runnable on POSIX even though it carries no binary magic.
  assert.equal(looksLikeExecutable('linux', Buffer.from('#!/bin/sh\nexec true\n')), true)
  assert.equal(looksLikeExecutable('win32', Buffer.from('<!DOCTYPE html><html>')), false)
  assert.equal(looksLikeExecutable('linux', Buffer.from('<html><body>blocked')), false)
  assert.equal(looksLikeExecutable('linux', Buffer.from('{"error":"rate limited"}')), false)
  assert.equal(looksLikeExecutable('darwin', Buffer.alloc(64, 7)), false)
})

test('pins the tag and verifies the published sha256', async t => {
  const dir = await tempDirectory(t)
  const payload = executableBytes('win32')
  const requested = []
  const installed = await downloadMcpServer({
    directory: dir,
    platform: 'win32',
    arch: 'x64',
    fetchImpl: async url => {
      requested.push(String(url))
      if (isReleaseApi(url)) return apiAnswer(releaseBody('win32', payload))
      return new Response(payload, { status: 200 })
    },
    log: () => {},
  })
  assert.equal(installed.asset, 'matlab-mcp-server-windows-x64.exe')
  assert.equal(installed.tag, 'v0.16.0')
  assert.equal(installed.verified, true)
  assert.equal(installed.digest, sha256Hex(payload))
  // The digest describes one release, so the download is pinned to the tag the
  // metadata came from instead of following `latest` a second time.
  assert.match(requested[1], /releases\/download\/v0\.16\.0\/matlab-mcp-server-windows-x64\.exe/u)
  assert.deepEqual(await readFile(installed.path), payload)
})

test('refuses a payload whose sha256 does not match the release', async t => {
  const dir = await tempDirectory(t)
  const published = executableBytes('win32')
  const served = executableBytes('win32')
  served[512] = 0x42
  await assert.rejects(
    () => downloadMcpServer({
      directory: dir,
      platform: 'win32',
      arch: 'x64',
      fetchImpl: async url => {
        if (isReleaseApi(url)) return apiAnswer(releaseBody('win32', published))
        return new Response(served, { status: 200 })
      },
      log: () => {},
    }),
    /checksum mismatch: the release publishes sha256 [0-9a-f]{64}, the download hashed to [0-9a-f]{64}/u,
  )
  await assert.rejects(() => stat(join(dir, 'matlab-mcp-server.exe')), /ENOENT/u)
  await assert.rejects(() => stat(join(dir, 'matlab-mcp-server.exe.download')), /ENOENT/u)
})

test('refuses a transfer shorter than the release states', async t => {
  const dir = await tempDirectory(t)
  const payload = executableBytes('linux')
  await assert.rejects(
    () => downloadMcpServer({
      directory: dir,
      platform: 'linux',
      arch: 'x64',
      fetchImpl: async url => {
        if (isReleaseApi(url)) {
          return apiAnswer(releaseBody('linux', payload, { size: payload.byteLength + 4096 }))
        }
        return new Response(payload, { status: 200 })
      },
      log: () => {},
    }),
    /incomplete download: the release lists 1204096 bytes, the transfer carried 1200000/u,
  )
})

test('refuses a body shorter than its declared content-length', async t => {
  const dir = await tempDirectory(t)
  const payload = executableBytes('win32')
  await assert.rejects(
    () => downloadMcpServer({
      directory: dir,
      platform: 'win32',
      arch: 'x64',
      // No metadata: the transfer's own declared length is the only check.
      fetchImpl: async url => {
        if (isReleaseApi(url)) return new Response('not found', { status: 404 })
        return new Response(payload.subarray(0, 1_100_000), {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) },
        })
      },
      log: () => {},
    }),
    /incomplete download: 1200000 bytes were declared, 1100000 arrived/u,
  )
})

test('reads release metadata through the selected prefix, including its digest', async t => {
  const dir = await tempDirectory(t)
  const payload = executableBytes('win32')
  const logs = []
  const installed = await downloadMcpServer({
    directory: dir,
    platform: 'win32',
    arch: 'x64',
    routes: ['https://gh-proxy.com'],
    fetchImpl: async url => {
      const text = String(url)
      if (isReleaseApi(text)) {
        // Prefix mode routes the API request through the prefix too.
        if (!text.startsWith('https://gh-proxy.com/')) throw new Error('connect ECONNREFUSED')
        return apiAnswer(releaseBody('win32', payload))
      }
      if (!text.startsWith('https://gh-proxy.com/')) throw new Error('direct request must not be tried')
      return new Response(payload, { status: 200 })
    },
    log: entry => logs.push(entry.message),
  })
  assert.equal(installed.verified, true)
  assert.equal(installed.route, 'https://gh-proxy.com')
  assert.ok(logs.some(message => /came through gh-proxy\.com, not api\.github\.com/u.test(message)))
})

test('installs unverified only when no release metadata can be read', async t => {
  const dir = await tempDirectory(t)
  const payload = executableBytes('linux')
  const logs = []
  const installed = await downloadMcpServer({
    directory: dir,
    platform: 'linux',
    arch: 'x64',
    fetchImpl: async url => {
      if (isReleaseApi(url)) throw new Error('connect ECONNREFUSED')
      return new Response(payload, { status: 200 })
    },
    log: entry => logs.push(entry.message),
  })
  assert.equal(installed.verified, false)
  assert.ok(logs.some(message => /will not be verified/u.test(message)))
})

test('falls back to the legacy asset when the current spelling is 404', async t => {
  const dir = await tempDirectory(t)
  const requested = []
  const fetchImpl = async url => {
    requested.push(String(url))
    if (isReleaseApi(url)) return new Response('not found', { status: 404 })
    if (String(url).includes('matlab-mcp-server-windows')) return new Response('not found', { status: 404 })
    return new Response(executableBytes('win32'), { status: 200 })
  }
  const installed = await downloadMcpServer({
    directory: dir,
    platform: 'win32',
    arch: 'x64',
    fetchImpl,
    log: () => {},
  })
  assert.equal(installed.asset, 'matlab-mcp-core-server-win64.exe')
  assert.equal(installed.path, join(dir, 'matlab-mcp-server.exe'))
  assert.equal(installed.bytes, 1_200_000)
  assert.equal(installed.route, null)
  assert.equal(installed.verified, false)
  // One metadata attempt, then the two asset spellings.
  assert.equal(requested.length, 3)
})

test('streams the body to disk byte for byte', async t => {
  const dir = await tempDirectory(t)
  const payload = executableBytes('linux')
  const installed = await downloadMcpServer({
    directory: dir,
    platform: 'linux',
    arch: 'x64',
    fetchImpl: async url => {
      if (isReleaseApi(url)) return apiAnswer(releaseBody('linux', payload))
      return new Response(payload, { status: 200 })
    },
    log: () => {},
  })
  assert.deepEqual(await readFile(installed.path), payload)
})

test('uses only the configured prefix and has no direct route to fall back to', async t => {
  const dir = await tempDirectory(t)
  const hosts = []
  const fetchImpl = async url => {
    const text = String(url)
    // Metadata cannot be read here; the download itself still proves which host
    // the one selected prefix asks.
    if (isReleaseApi(text)) throw new Error('no metadata')
    hosts.push(new URL(text).host)
    return new Response(executableBytes('win32'), { status: 200 })
  }
  const installed = await downloadMcpServer({
    directory: dir,
    platform: 'win32',
    arch: 'x64',
    routes: ['https://gh-proxy.com'],
    fetchImpl,
    log: () => {},
  })
  // The prefix receives the whole destination URL, which is what a GitHub
  // prefix expects; only this one host is contacted, never a direct fallback.
  assert.deepEqual([...new Set(hosts)], ['gh-proxy.com'])
  assert.equal(installed.route, 'https://gh-proxy.com')
})

test('a failed prefix reports its error instead of measuring or trying another route', async t => {
  const dir = await tempDirectory(t)
  const requested = []
  const fetchImpl = async (url, init) => {
    const text = String(url)
    if (isReleaseApi(text)) throw new Error('no metadata')
    requested.push(text)
    if (text.startsWith('https://gh-proxy.com/')) return new Response('bad gateway', { status: 502 })
    return new Response(executableBytes('win32'), { status: 200 })
  }
  await assert.rejects(() => downloadMcpServer({
    directory: dir,
    platform: 'win32',
    arch: 'x64',
    routes: ['https://gh-proxy.com'],
    fetchImpl,
    log: () => {},
  }), /HTTP 502/u)
  assert.ok(requested.length > 0)
  assert.ok(requested.every(url => url.startsWith('https://gh-proxy.com/')), 'no direct request may be made')
})

test('refuses a truncated body instead of installing it as the server', async t => {
  const dir = await tempDirectory(t)
  const fetchImpl = async () => new Response('<html>rate limited</html>', { status: 200 })
  await assert.rejects(
    () => downloadMcpServer({ directory: dir, platform: 'win32', arch: 'x64', fetchImpl, log: () => {} }),
    /could not download the MATLAB MCP Server binary/u,
  )
})

test('refuses a proxy error page even when it is larger than the size floor', async t => {
  const dir = await tempDirectory(t)
  const page = Buffer.from(`<!DOCTYPE html><html><body>${'x'.repeat(1_200_000)}</body></html>`)
  await assert.rejects(
    () => downloadMcpServer({
      directory: dir,
      platform: 'win32',
      arch: 'x64',
      fetchImpl: async () => new Response(page, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
      log: () => {},
    }),
    /answered with an HTML page instead of a binary/u,
  )
  // The same trap without a lying content-type is caught by the payload itself.
  await assert.rejects(
    () => downloadMcpServer({
      directory: dir,
      platform: 'win32',
      arch: 'x64',
      fetchImpl: async () => new Response(page, { status: 200 }),
      log: () => {},
    }),
    /payload is not a runnable program/u,
  )
})

test('reports every attempted asset and route when all of them fail', async t => {
  const dir = await tempDirectory(t)
  const fetchImpl = async () => {
    throw new Error('connect ECONNREFUSED')
  }
  await assert.rejects(
    () => downloadMcpServer({ directory: dir, platform: 'linux', arch: 'x64', fetchImpl, log: () => {} }),
    /matlab-mcp-server-linux-x64 via direct: connect ECONNREFUSED; matlab-mcp-core-server-glnxa64 via direct: connect ECONNREFUSED/u,
  )
})

test('gives up when the budget is spent instead of walking every route', async t => {
  const dir = await tempDirectory(t)
  let contacted = 0
  await assert.rejects(
    () => downloadMcpServer({
      directory: dir,
      platform: 'linux',
      arch: 'x64',
      routes: ['https://gh-proxy.com'],
      timeoutMs: 0,
      fetchImpl: async () => {
        contacted += 1
        return new Response(executableBytes('linux'), { status: 200 })
      },
      log: () => {},
    }),
    /budget of 0 ms spent with 2 attempt\(s\) untried/u,
  )
  assert.equal(contacted, 0)
})

test('replaces the installed binary only after the new one is verified', async t => {
  const dir = await tempDirectory(t)
  const payload = executableBytes('win32')
  const installed = join(dir, 'matlab-mcp-server.exe')
  await writeFile(installed, 'old binary')
  const seen = {}

  await downloadMcpServer({
    directory: dir,
    platform: 'win32',
    arch: 'x64',
    fetchImpl: async url => {
      if (isReleaseApi(url)) return apiAnswer(releaseBody('win32', payload))
      return new Response(payload, { status: 200 })
    },
    beforeReplace: async () => {
      // The whole point of downloading first: the old program is still there
      // and complete while the new one waits beside it.
      seen.installed = await readFile(installed, 'utf8')
      seen.pending = (await readFile(`${installed}.download`)).byteLength
    },
    log: () => {},
  })

  assert.equal(seen.installed, 'old binary')
  assert.equal(seen.pending, payload.byteLength)
  assert.deepEqual(await readFile(installed), payload)
  await assert.rejects(() => stat(`${installed}.download`), /ENOENT/u)
})

test('a cancelled download deletes the partial binary and keeps the installed one', async t => {
  const dir = await tempDirectory(t)
  const payload = executableBytes('win32')
  const installed = join(dir, 'matlab-mcp-server.exe')
  await writeFile(installed, 'old binary')
  const controller = new AbortController()
  let reachedDownload
  const downloading = new Promise(resolve => {
    reachedDownload = resolve
  })

  const pending = downloadMcpServer({
    directory: dir,
    platform: 'win32',
    arch: 'x64',
    signal: controller.signal,
    fetchImpl: async url => {
      if (isReleaseApi(url)) return new Response('not found', { status: 404 })
      // One chunk, then the body waits: the state a user interrupts.
      const body = new ReadableStream({
        start(stream) {
          stream.enqueue(payload.subarray(0, 2_048))
          reachedDownload()
          if (controller.signal.aborted) stream.error(controller.signal.reason)
          controller.signal.addEventListener('abort', () => stream.error(controller.signal.reason), { once: true })
        },
      })
      return new Response(body, { status: 200 })
    },
    log: () => {},
  })
  await downloading
  controller.abort(new Error('the dependency download was cancelled'))

  await assert.rejects(() => pending, /the dependency download was cancelled/u)
  assert.equal(await readFile(installed, 'utf8'), 'old binary', 'the installed binary must survive a cancel')
  await assert.rejects(() => stat(`${installed}.download`), /ENOENT/u)
})

test('a swap the caller refuses keeps the installed binary', async t => {
  const dir = await tempDirectory(t)
  const payload = executableBytes('win32')
  const installed = join(dir, 'matlab-mcp-server.exe')
  await writeFile(installed, 'old binary')
  const assets = []

  await assert.rejects(
    () => downloadMcpServer({
      directory: dir,
      platform: 'win32',
      arch: 'x64',
      fetchImpl: async url => {
        if (isReleaseApi(url)) return apiAnswer(releaseBody('win32', payload))
        assets.push(String(url))
        return new Response(payload, { status: 200 })
      },
      beforeReplace: async () => {
        throw new Error('the running server did not close')
      },
      log: () => {},
    }),
    (cause) => {
      assert.match(cause.message, /could not install the MATLAB MCP Server binary for win32-x64/u)
      assert.match(cause.message, /the running server did not close/u)
      assert.match(cause.message, /No installed copy was replaced/u)
      assert.doesNotMatch(cause.message, /Download it manually|download mode/u)
      return true
    },
  )
  // The payload was already complete and verified; a second asset spelling is
  // the same program facing the same local condition, not another chance.
  assert.equal(assets.length, 1)
  assert.equal(await readFile(installed, 'utf8'), 'old binary')
  await assert.rejects(() => stat(`${installed}.download`), /ENOENT/u)
})
