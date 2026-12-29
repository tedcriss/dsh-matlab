import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DOWNLOAD_MODES,
  firstGithubProxy,
  normalizeGithubProxy,
  resolveDownloadRoute,
  routeLabel,
  throughProxy,
} from '../lib/github.js'

test('normalizes an HTTPS prefix and refuses anything a prefix cannot carry', () => {
  assert.equal(normalizeGithubProxy('https://gh-proxy.com'), 'https://gh-proxy.com')
  assert.equal(normalizeGithubProxy(' https://gh-proxy.com/// '), 'https://gh-proxy.com')
  assert.equal(normalizeGithubProxy('https://mirror.example/github/'), 'https://mirror.example/github')
  // Only a bare origin plus path is meaningful: everything else could smuggle a
  // different destination or downgrade the transport under the binary.
  for (const rejected of [undefined, null, 42, '', '   ', 'gh-proxy.com', 'http://gh-proxy.com',
    'https://user:pw@gh-proxy.com', 'https://gh-proxy.com/?url=x', 'https://gh-proxy.com/#x',
    'https:\\gh-proxy.com', 'ftp://gh-proxy.com']) {
    assert.equal(normalizeGithubProxy(rejected), null, `accepted ${String(rejected)}`)
  }
})

test('reads exactly one prefix, collapsing a legacy list to its first usable entry', () => {
  assert.equal(firstGithubProxy('https://gh-proxy.com'), 'https://gh-proxy.com')
  assert.equal(
    firstGithubProxy('not-a-url, https://gh-proxy.com, https://ghfast.top'),
    'https://gh-proxy.com',
  )
  assert.equal(firstGithubProxy('https://gh-proxy.com\nhttps://ghfast.top'), 'https://gh-proxy.com')
  assert.equal(firstGithubProxy('not-a-url'), null)
  assert.equal(firstGithubProxy(undefined), null)
})

test('joins a prefix the way a GitHub prefix expects', () => {
  const url = 'https://github.com/matlab/matlab-mcp-server/releases/download/v0.16.0/a.exe'
  assert.equal(throughProxy(null, url), url)
  assert.equal(throughProxy('https://gh-proxy.com', url), `https://gh-proxy.com/${url}`)
  assert.equal(routeLabel(null), 'direct')
  assert.equal(routeLabel('https://gh-proxy.com'), 'gh-proxy.com')
})

test('resolves exactly one route for each of the three download modes', () => {
  assert.deepEqual(DOWNLOAD_MODES, ['direct', 'prefix', 'proxy'])
  assert.deepEqual(resolveDownloadRoute({ mode: 'direct' }), {
    mode: 'direct',
    route: null,
    routes: [null],
    prefix: null,
    trafficProxy: null,
  })
  assert.deepEqual(resolveDownloadRoute({ mode: 'prefix', githubProxy: 'https://gh-proxy.com' }), {
    mode: 'prefix',
    route: 'https://gh-proxy.com',
    routes: ['https://gh-proxy.com'],
    prefix: 'https://gh-proxy.com',
    trafficProxy: null,
  })
  const proxy = resolveDownloadRoute({
    mode: 'proxy',
    proxy: { protocol: 'http:', host: '127.0.0.1', port: 38151 },
  })
  assert.equal(proxy.mode, 'proxy')
  assert.equal(proxy.route, null)
  assert.deepEqual(proxy.routes, [null], 'a proxy reaches github.com itself; no prefix joins it')
  assert.equal(proxy.prefix, null)
  assert.equal(proxy.trafficProxy, 'http://127.0.0.1:38151')
})

test('a prefix route has no direct fallback and a proxy keeps credentials out of its label', () => {
  const prefix = resolveDownloadRoute({ mode: 'prefix', githubProxy: 'https://mirror.example/github' })
  assert.deepEqual(prefix.routes, ['https://mirror.example/github'])
  const proxy = resolveDownloadRoute({
    mode: 'proxy',
    proxy: {
      protocol: 'socks5:',
      host: 'proxy.example',
      port: 1080,
      auth: { username: 'user', password: 'secret' },
    },
  })
  assert.equal(proxy.trafficProxy, 'socks5://proxy.example:1080')
  assert.ok(!proxy.trafficProxy.includes('secret'))
})

test('refuses an unusable prefix or missing proxy instead of guessing another route', () => {
  assert.throws(
    () => resolveDownloadRoute({ mode: 'prefix', githubProxy: 'http://gh-proxy.com' }),
    /single HTTPS acceleration prefix/u,
  )
  assert.throws(() => resolveDownloadRoute({ mode: 'prefix' }), /single HTTPS acceleration prefix/u)
  assert.throws(() => resolveDownloadRoute({ mode: 'proxy' }), /parsed proxyUrl/u)
})

test('an unknown mode falls back to direct only when the caller ignored validation', () => {
  assert.equal(resolveDownloadRoute({ mode: 'something-else' }).mode, 'direct')
})
