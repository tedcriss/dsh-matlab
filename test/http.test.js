import test from 'node:test'
import assert from 'node:assert/strict'

import { defaultFetch, isAcceleratedUrl } from '../lib/http.js'

test('recognizes an accelerated URL by the destination in its path', () => {
  assert.equal(isAcceleratedUrl('https://gh-proxy.com/https://github.com/owner/repo'), true)
  assert.equal(isAcceleratedUrl('https://mirror.example/github/https://api.github.com/repos/a/b'), true)
  assert.equal(isAcceleratedUrl('https://gh-proxy.com/github.com/owner/repo'), false)
  assert.equal(isAcceleratedUrl('https://api.github.com/repos/owner/repo'), false)
  assert.equal(isAcceleratedUrl('not a url'), false)
})

test('leaves a plain URL to the host global fetch', async () => {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push([String(url), init?.method])
    return new Response('ok', { status: 200 })
  }
  try {
    const response = await defaultFetch('https://data.jsdelivr.com/v1/packages/gh/owner/repo')
    assert.equal(response.status, 200)
    assert.deepEqual(calls, [['https://data.jsdelivr.com/v1/packages/gh/owner/repo', undefined]])
  } finally {
    globalThis.fetch = original
  }
})
