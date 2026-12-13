/**
 * The traffic proxy transport, against real local proxies.
 *
 * A proxy is the one part of this plugin that cannot be verified by inspecting
 * a value: the handshakes are wire protocols, and the interesting failures (a
 * body that never arrives, a tunnel that is refused, a redirect that must be
 * re-opened through the proxy) only appear when bytes move. So these tests run
 * an origin HTTP server and a proxy in-process, and fetch through the same
 * `createProxyFetch` the plugin uses.
 *
 * What they cannot cover is the TLS leg — Node offers no way to mint a
 * certificate without an external tool — so the HTTPS-through-a-tunnel path is
 * verified against the real network (see the release notes) and the socket
 * handling it shares with the plain-HTTP path is covered here.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createTcpServer, connect as tcpConnect } from 'node:net'

import { parseProxyUrl, proxyLabel, createProxyFetch } from '../lib/proxy.js'

test('parses the proxy addresses a user can type', () => {
  assert.deepEqual(parseProxyUrl('http://192.168.6.1:38151'), { protocol: 'http:', host: '192.168.6.1', port: 38151 })
  assert.deepEqual(parseProxyUrl(' socks5://127.0.0.1:1080 '), { protocol: 'socks5:', host: '127.0.0.1', port: 1080 })
  assert.deepEqual(parseProxyUrl('socks5h://proxy.example:1080'), { protocol: 'socks5:', host: 'proxy.example', port: 1080 })
  assert.deepEqual(parseProxyUrl('https://proxy.example'), { protocol: 'https:', host: 'proxy.example', port: 443 })
  assert.deepEqual(parseProxyUrl('http://proxy.example'), { protocol: 'http:', host: 'proxy.example', port: 80 })
  assert.deepEqual(
    parseProxyUrl('http://user:secret@proxy.example:3128'),
    { protocol: 'http:', host: 'proxy.example', port: 3128, auth: { username: 'user', password: 'secret' } },
  )
  // WHATWG keeps IPv6 hosts in brackets; a socket wants the bare address.
  assert.deepEqual(parseProxyUrl('http://[::1]:3128'), { protocol: 'http:', host: '::1', port: 3128 })
})

test('refuses an address a tunnel cannot use', () => {
  for (const rejected of [undefined, null, 42, '', '   ', 'proxy.example:8080', 'socks4://h:1',
    'ftp://h:1', 'http://h:1/path', 'http://h:1/?a=1', 'http://h:1#x', 'http:\\\\h:1',
    'http://h:99999']) {
    assert.equal(parseProxyUrl(rejected), undefined, `accepted ${String(rejected)}`)
  }
  // A missing port means the scheme's default, which is what every tool that
  // accepts a proxy URL does; the address stays unambiguous either way.
  assert.deepEqual(parseProxyUrl('socks5://proxy.example'), { protocol: 'socks5:', host: 'proxy.example', port: 1080 })
})

test('never puts proxy credentials in the label', () => {
  assert.equal(proxyLabel(parseProxyUrl('http://user:secret@proxy.example:3128')), 'http://proxy.example:3128')
  assert.equal(proxyLabel(parseProxyUrl('socks5://127.0.0.1:1080')), 'socks5://127.0.0.1:1080')
  assert.equal(proxyLabel(parseProxyUrl('http://[::1]:3128')), 'http://[::1]:3128')
  assert.equal(proxyLabel(undefined), undefined)
})

/** Listen on an ephemeral loopback port. */
function listen(server) {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

/** An origin HTTP server answering the routes the tests fetch. */
async function origin(t) {
  const seen = []
  const server = createServer((request, response) => {
    seen.push(request.url)
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/moved' })
      response.end()
      return
    }
    if (request.url === '/slow') {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.write('first')
      // Never ends on its own: the caller's abort is what stops it.
      return
    }
    if (request.url === '/moved') {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('moved')
      return
    }
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end('hello through the proxy')
  })
  const port = await listen(server)
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { port, seen }
}

/** A minimal HTTP `CONNECT` proxy, recording the tunnels it opened. */
async function connectProxy(t, options = {}) {
  const tunnels = []
  const server = createServer((request, response) => {
    response.writeHead(405, { 'content-type': 'text/plain' })
    response.end('this proxy only tunnels')
  })
  server.on('connect', (request, clientSocket, head) => {
    tunnels.push({
      authority: request.url,
      authorization: request.headers['proxy-authorization'],
    })
    if (options.authorization !== undefined && request.headers['proxy-authorization'] !== options.authorization) {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    if (options.refuse === true) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    const [host, port] = String(request.url).split(':')
    const upstream = tcpConnect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })
  const port = await listen(server)
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { port, tunnels }
}

/** A minimal SOCKS5 proxy (no authentication), recording the targets it dialled. */
async function socks5Proxy(t) {
  const dialled = []
  const server = createTcpServer(socket => {
    let buffer = Buffer.alloc(0)
    let stage = 'greeting'
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        if (stage === 'greeting') {
          if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return
          buffer = buffer.subarray(2 + buffer[1])
          socket.write(Buffer.from([0x05, 0x00]))
          stage = 'request'
          continue
        }
        if (stage !== 'request') return
        if (buffer.length < 5) return
        const length = buffer[4]
        if (buffer.length < 5 + length + 2) return
        // Only domain-name addressing is offered by the client, which is what
        // makes a proxy able to resolve a name the local network cannot.
        assert.equal(buffer[3], 0x03, 'the client must ask for domain-name addressing')
        const host = buffer.subarray(5, 5 + length).toString('utf8')
        const port = buffer.readUInt16BE(5 + length)
        buffer = buffer.subarray(5 + length + 2)
        stage = 'tunnel'
        socket.removeListener('data', onData)
        dialled.push({ host, port })
        const upstream = tcpConnect(port, host, () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
          if (buffer.length > 0) upstream.write(buffer)
          socket.pipe(upstream)
          upstream.pipe(socket)
        })
        upstream.on('error', () => socket.destroy())
        socket.on('error', () => upstream.destroy())
        return
      }
    }
    socket.on('data', onData)
    socket.on('error', () => {})
  })
  const port = await listen(server)
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { port, dialled }
}

test('fetches through an HTTP CONNECT proxy', async t => {
  const { port: originPort, seen } = await origin(t)
  const proxy = await connectProxy(t)
  const fetchImpl = createProxyFetch(parseProxyUrl(`http://127.0.0.1:${proxy.port}`))

  const response = await fetchImpl(`http://127.0.0.1:${originPort}/file`, { headers: { accept: 'text/plain' } })
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'hello through the proxy')
  assert.deepEqual(seen, ['/file'])
  // The destination is the origin, not the proxy: a tunnel carries the request
  // exactly as the direct route would have sent it.
  assert.deepEqual(proxy.tunnels.map(tunnel => tunnel.authority), [`127.0.0.1:${String(originPort)}`])
})

test('follows a redirect through a fresh tunnel', async t => {
  const { port: originPort, seen } = await origin(t)
  const proxy = await connectProxy(t)
  const fetchImpl = createProxyFetch(parseProxyUrl(`http://127.0.0.1:${proxy.port}`))

  const response = await fetchImpl(`http://127.0.0.1:${originPort}/redirect`)
  assert.equal(response.status, 200)
  assert.equal(response.url, `http://127.0.0.1:${String(originPort)}/moved`)
  assert.equal(await response.text(), 'moved')
  assert.deepEqual(seen, ['/redirect', '/moved'])
  assert.equal(proxy.tunnels.length, 2, 'a redirect opens its own tunnel, it does not reuse the first')
})

test('sends the credentials the proxy asked for, and nothing when it did not', async t => {
  const { port: originPort } = await origin(t)
  const token = `Basic ${Buffer.from('user:secret').toString('base64')}`
  const proxy = await connectProxy(t, { authorization: token })

  const anonymous = createProxyFetch(parseProxyUrl(`http://127.0.0.1:${proxy.port}`))
  await assert.rejects(() => anonymous(`http://127.0.0.1:${originPort}/file`), /refused the tunnel/u)

  const authenticated = createProxyFetch(parseProxyUrl(`http://user:secret@127.0.0.1:${proxy.port}`))
  const response = await authenticated(`http://127.0.0.1:${originPort}/file`)
  assert.equal(await response.text(), 'hello through the proxy')
  assert.equal(proxy.tunnels.at(-1).authorization, token)
})

test('fetches through a SOCKS5 proxy with domain-name addressing', async t => {
  const { port: originPort } = await origin(t)
  const proxy = await socks5Proxy(t)
  const fetchImpl = createProxyFetch(parseProxyUrl(`socks5://127.0.0.1:${proxy.port}`))

  const response = await fetchImpl(`http://127.0.0.1:${originPort}/file`)
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'hello through the proxy')
  assert.deepEqual(proxy.dialled, [{ host: '127.0.0.1', port: originPort }])
})

test('reports a proxy that refuses the tunnel', async t => {
  const { port: originPort } = await origin(t)
  const proxy = await connectProxy(t, { refuse: true })
  const fetchImpl = createProxyFetch(parseProxyUrl(`http://127.0.0.1:${proxy.port}`))

  await assert.rejects(
    () => fetchImpl(`http://127.0.0.1:${originPort}/file`),
    /the proxy refused the tunnel to 127\.0\.0\.1:\d+ \(HTTP 403\)/u,
  )
})

test('an abort stops a body that is still arriving', async t => {
  const { port: originPort } = await origin(t)
  const proxy = await connectProxy(t)
  const fetchImpl = createProxyFetch(parseProxyUrl(`http://127.0.0.1:${proxy.port}`))
  const controller = new AbortController()

  const response = await fetchImpl(`http://127.0.0.1:${originPort}/slow`, { signal: controller.signal })
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  const first = await reader.read()
  assert.equal(Buffer.from(first.value).toString(), 'first')
  controller.abort(new Error('the dependency download was cancelled'))
  await assert.rejects(() => reader.read(), /the dependency download was cancelled/u)
})

test('an abort stops a proxy that never answers the tunnel', async t => {
  // A listener that accepts and then says nothing: the handshake hangs, and the
  // caller's signal is the only thing that can end it.
  // `resume()` keeps the accepted socket reading, so its close is observable to
  // `server.close()` after the client gives up.
  const silent = createTcpServer(socket => socket.resume())
  const port = await listen(silent)
  t.after(() => new Promise(resolve => {
    silent.close(resolve)
    silent.closeAllConnections?.()
  }))
  const controller = new AbortController()
  const fetchImpl = createProxyFetch(parseProxyUrl(`http://127.0.0.1:${port}`))

  const started = Date.now()
  const pending = fetchImpl('http://example.invalid/file', { signal: controller.signal })
  setTimeout(() => controller.abort(new Error('timed out')), 20)
  await assert.rejects(() => pending, /timed out/u)
  assert.ok(Date.now() - started < 2_000, 'the signal ends the handshake promptly')
})
