import test from 'node:test'
import assert from 'node:assert/strict'

import { downloadHint } from '../lib/download-hint.js'

test('a download error gets a Chinese remedy in addition to the raw error', () => {
  assert.equal(downloadHint('', {}), undefined)
  assert.equal(downloadHint(undefined, {}), undefined)
  const hint = downloadHint('budget of 300000 ms spent with 2 attempt(s) untried', {
    downloadMode: 'direct',
    provisionTimeoutMs: 300000,
  })
  assert.match(hint, /^建议：/u)
  assert.match(hint, /直连/u)
  assert.match(hint, /准备预算（ms）/u)
  assert.match(hint, /300000 ms/u)
})

test('the remedy names the selected mode and its single prefix or proxy', () => {
  const prefix = downloadHint('HTTP 502 from gh-proxy.com', {
    downloadMode: 'prefix',
    githubProxy: 'https://gh-proxy.com',
  })
  assert.match(prefix, /前缀加速/u)
  assert.match(prefix, /gh-proxy\.com/u)
  assert.match(prefix, /更换前缀/u)

  const proxy = downloadHint('the proxy refused the tunnel', {
    downloadMode: 'proxy',
    proxy: { protocol: 'socks5:', host: '127.0.0.1', port: 1080 },
  })
  assert.match(proxy, /代理/u)
  assert.match(proxy, /socks5:\/\/127\.0\.0\.1:1080/u)
  assert.match(proxy, /更换代理/u)
  assert.doesNotMatch(proxy, /当前是直连/u)
})

test('configuration errors point at the field that has to change', () => {
  const prefix = downloadHint('matlab-agentic: githubProxy must be set when downloadMode is "prefix"', {
    downloadMode: 'prefix',
  })
  assert.match(prefix, /加速前缀/u)
  assert.match(prefix, /https:\/\//u)
  const proxy = downloadHint('matlab-agentic: proxyUrl must be a http://, https:// or socks5:// address', {
    downloadMode: 'proxy',
  })
  assert.match(proxy, /代理地址/u)
  assert.match(proxy, /socks5:\/\//u)
})

test('integrity, timeout and HTTP failures get the matching advice', () => {
  const checksum = downloadHint('checksum mismatch: the release publishes sha256 abc, the download hashed to def', {
    downloadMode: 'prefix',
    githubProxy: 'https://gh-proxy.com',
  })
  assert.match(checksum, /校验失败/u)
  assert.match(checksum, /重试/u)
  assert.match(checksum, /更换下载方式/u)

  const http = downloadHint('HTTP 429 rate limited', { downloadMode: 'direct' })
  assert.match(http, /错误状态/u)
  assert.match(http, /稍后重试/u)

  const dns = downloadHint('getaddrinfo ENOTFOUND github.com', { downloadMode: 'direct' })
  assert.match(dns, /网络/u)
  assert.match(dns, /代理/u)
})

test('every non-empty error gets some action, even when it matches no category', () => {
  const hint = downloadHint('something unexpected happened', { downloadMode: 'direct' })
  assert.match(hint, /^建议：/u)
  assert.match(hint, /直连/u)
  assert.match(hint, /网络/u)
})
