import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { probeMcpServer } from '../lib/probe.js'

/** A child process double that never answers, so only the probe's own stop paths settle it. */
function silentChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { write() {} }
  child.killed = false
  child.kill = () => { child.killed = true }
  return child
}

test('aborting a probe stops its child instead of waiting for the budget', async () => {
  const child = silentChild()
  const controller = new AbortController()
  const pending = probeMcpServer({
    command: 'matlab-mcp-server',
    args: [],
    timeoutMs: 30_000,
    signal: controller.signal,
    spawnImpl: () => child,
  })
  controller.abort()
  const result = await pending
  assert.equal(result.ok, false)
  assert.match(String(result.error), /abort/u)
  assert.equal(child.killed, true)
})

test('a signal aborted before the probe starts answers without spawning', async () => {
  const controller = new AbortController()
  controller.abort()
  let spawns = 0
  const result = await probeMcpServer({
    command: 'matlab-mcp-server',
    args: [],
    timeoutMs: 30_000,
    signal: controller.signal,
    spawnImpl: () => {
      spawns += 1
      return silentChild()
    },
  })
  assert.equal(result.ok, false)
  assert.match(String(result.error), /abort/u)
  assert.equal(spawns, 0, 'an already aborted probe must not start a process')
})
