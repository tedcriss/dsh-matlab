import test from 'node:test'
import assert from 'node:assert/strict'

import { defaultFetch, directFetch, isAcceleratedUrl } from '../lib/http.js'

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

test('directFetch never consults the global fetch DSH may have wrapped with an environment proxy', async () => {
  const original = globalThis.fetch
  let called = false
  globalThis.fetch = async () => {
    called = true
    return new Response('proxied', { status: 200 })
  }
  try {
    await assert.rejects(() => directFetch('not a url'))
    assert.throws(() => directFetch(''), /absolute URL/u)
    assert.equal(called, false, 'a direct request must not go through the environment-proxied fetch')
  } finally {
    globalThis.fetch = original
  }
})
