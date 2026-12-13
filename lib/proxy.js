/**
 * A user-specified traffic proxy: HTTP(S) `CONNECT` or SOCKS5.
 *
 * Some networks reach github.com only through a local proxy (a corporate
 * gateway, a router-side mihomo, a tunnel tool). The plugin's acceleration
 * prefixes solve a different problem — mainland China's slow route to the
 * origin — and the two cannot be combined: a proxy is a *transport*, so the
 * destination stays `github.com` and the request is tunnelled to it. That is
 * why selecting a proxy hides the China acceleration settings rather than
 * stacking on top of them ({@link module:dsh-matlab/github} then resolves a
 * single direct route).
 *
 * Both proxy kinds are implemented here rather than imported: the plugin ships
 * no dependencies at runtime, and the two handshakes are a few dozen lines each
 * over `node:net`/`node:tls`. The HTTP request itself is still
 * {@link module:dsh-matlab/http}, which accepts a pre-connected socket — so
 * redirects, aborts, streaming bodies and header handling behave exactly like
 * the direct and accelerated routes.
 *
 * @module dsh-matlab/proxy
 */

import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import { connect as tcpConnect, isIP } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { abortError, fetchWithSockets } from './http.js'

/**
 * Proxy schemes this plugin can speak.
 *
 * `socks:` and `socks5h:` are the two spellings other tools use for the same
 * protocol — `h` means "let the proxy resolve the name", which is exactly what
 * {@link socks5Handshake} sends anyway — so all three are accepted.
 */
export const PROXY_SCHEMES = Object.freeze(['http:', 'https:', 'socks5:'])

/** Spellings of SOCKS5 this plugin treats as one protocol. */
const SOCKS5_SCHEMES = new Set(['socks:', 'socks5:', 'socks5h:'])

/** Port a scheme uses when the address does not name one. */
const DEFAULT_PORTS = Object.freeze({ 'http:': 80, 'https:': 443, 'socks5:': 1080 })

/** A proxy handshake answer is a few hundred bytes; this bounds a chatty one. */
const MAX_HANDSHAKE_BYTES = 64 * 1024

/** SOCKS5 version byte, and the address types this client can read back. */
const SOCKS5_VERSION = 0x05
const SOCKS5_NO_AUTH = 0x00
const SOCKS5_USER_PASS = 0x02
const SOCKS5_IPV4 = 0x01
const SOCKS5_DOMAIN = 0x03
const SOCKS5_IPV6 = 0x04

/**
 * Parse one proxy address.
 *
 * Accepted forms are the ones a user types into a proxy field:
 * `http://host:port`, `https://host:port`, `socks5://host:port`, and the same
 * with `user:password@` in front. A path, query or fragment is refused: none of
 * them can mean anything to a tunnel, and accepting one would silently drop
 * part of what the user wrote.
 * @param value - the configured address.
 * @returns `{ protocol, host, port, auth? }`, or `undefined` when unusable.
 */
export function parseProxyUrl(value) {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (raw === '' || raw.includes('\\')) return undefined
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return undefined
  }
  const protocol = SOCKS5_SCHEMES.has(parsed.protocol) ? 'socks5:' : parsed.protocol
  if (!PROXY_SCHEMES.includes(protocol)) return undefined
  // WHATWG keeps IPv6 hosts in brackets; sockets want the bare address.
  const host = parsed.hostname.replace(/^\[/u, '').replace(/\]$/u, '')
  if (host === '') return undefined
  const port = parsed.port === '' ? DEFAULT_PORTS[protocol] : Number(parsed.port)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  if (parsed.pathname !== '' && parsed.pathname !== '/') return undefined
  if (parsed.search !== '' || parsed.hash !== '') return undefined
  const auth = parsed.username === '' && parsed.password === ''
    ? undefined
    : { username: decode(parsed.username), password: decode(parsed.password) }
  // `auth` is only present when the address carried credentials, so a caller
  // can ask `proxy.auth === undefined` instead of validating an empty pair.
  return auth === undefined ? { protocol, host, port } : { protocol, host, port, auth }
}

/** Percent-decode a credential, keeping the raw text when it cannot be decoded. */
function decode(text) {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/**
 * Name a parsed proxy for logs and the status route.
 *
 * Credentials are never part of the answer: the status route and the log are
 * read by people and by the page, and a password in a proxy URL is a secret
 * even though the plugin is the one holding it.
 * @param proxy - a parsed proxy.
 * @returns the scheme and `host:port`, or `undefined` when there is none.
 */
export function proxyLabel(proxy) {
  if (proxy === undefined || proxy === null) return undefined
  const host = proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host
  return `${proxy.protocol}//${host}:${String(proxy.port)}`
}

/**
 * Build the `fetch` the download code uses when a proxy is configured.
 *
 * The returned function has the same contract as the global one ({@link
 * module:dsh-matlab/http}), so every caller takes it as `fetchImpl` and needs
 * no proxy branch of its own.
 * @param proxy - a parsed proxy from {@link parseProxyUrl}.
 * @returns a fetch implementation that tunnels every request through it.
 */
export function createProxyFetch(proxy) {
  if (proxy === undefined || proxy === null) throw new Error('createProxyFetch needs a parsed proxy address')
  return async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input?.url
    if (typeof url !== 'string' || url === '') throw new TypeError('a proxied request needs an absolute URL')
    return await fetchWithSockets(url, init, async (target, signal) => {
      const socket = await openTunnel(proxy, target, signal)
      return { agent: tunnelAgent(socket, target) }
    })
  }
}

/**
 * Open a socket to one destination through the proxy.
 * @param proxy - parsed proxy.
 * @param target - the destination URL of this hop.
 * @param signal - abort signal, or undefined.
 * @returns a connected socket, already TLS-wrapped when the destination is HTTPS.
 */
async function openTunnel(proxy, target, signal) {
  const host = target.hostname.replace(/^\[/u, '').replace(/\]$/u, '')
  const port = Number(target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : target.port)
  const raw = await connectTo(proxy.host, proxy.port, signal)
  let channel = raw
  try {
    if (proxy.protocol === 'https:') channel = await wrapTls(raw, proxy.host, signal)
    if (proxy.protocol === 'socks5:') await socks5Handshake(channel, proxy, host, port, signal)
    else await connectHandshake(channel, proxy, host, port, signal)
    return target.protocol === 'https:' ? await wrapTls(channel, host, signal) : channel
  } catch (cause) {
    channel.destroy()
    throw cause
  }
}

/**
 * Connect to the proxy itself.
 * @param host - proxy host.
 * @param port - proxy port.
 * @param signal - abort signal, or undefined.
 * @returns the connected TCP socket.
 */
function connectTo(host, port, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(abortError(signal))
      return
    }
    const socket = tcpConnect({ host, port })
    const onAbort = () => {
      socket.destroy(abortError(signal))
      reject(abortError(signal))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.once('error', cause => {
      signal?.removeEventListener('abort', onAbort)
      reject(cause)
    })
    socket.once('connect', () => {
      signal?.removeEventListener('abort', onAbort)
      socket.setNoDelay(true)
      resolve(socket)
    })
  })
}

/**
 * Upgrade a socket to TLS for the next hop.
 *
 * Used twice: for an `https://` proxy, and for an `https://` destination
 * reached through either proxy kind. Certificate verification stays at Node's
 * default — a proxy that cannot produce a valid certificate for github.com is
 * exactly what the checksum verification below the transport is there to catch,
 * but letting it through unverified would be worse.
 * @param socket - the connected socket.
 * @param host - the name to verify.
 * @param signal - abort signal, or undefined.
 * @returns the TLS socket.
 */
function wrapTls(socket, host, signal) {
  return new Promise((resolve, reject) => {
    const options = { socket }
    // A TLS `servername` must be a name, never a bare address.
    if (isIP(host) === 0) options.servername = host
    const secure = tlsConnect(options)
    const onAbort = () => {
      secure.destroy(abortError(signal))
      reject(abortError(signal))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    secure.once('error', cause => {
      signal?.removeEventListener('abort', onAbort)
      socket.destroy()
      reject(cause)
    })
    secure.once('secureConnect', () => {
      signal?.removeEventListener('abort', onAbort)
      resolve(secure)
    })
  })
}

/**
 * Wrap a connected socket in the agent shape an `http(s).request` accepts.
 *
 * `createConnection` returning the already-open socket is the documented way to
 * hand a request a pre-connected stream; the agent is per-request and never
 * pools, because a tunnel belongs to exactly one destination.
 * @param socket - connected (and, for HTTPS, TLS-wrapped) socket.
 * @param target - the destination URL of this hop.
 * @returns the agent.
 */
function tunnelAgent(socket, target) {
  const secure = target.protocol === 'https:'
  const agent = secure
    ? new HttpsAgent({ keepAlive: false, maxSockets: 1 })
    : new HttpAgent({ keepAlive: false, maxSockets: 1 })
  agent.createConnection = () => socket
  return agent
}

/**
 * Send `CONNECT host:port` and require the proxy to accept it.
 * @param socket - the socket to the proxy.
 * @param proxy - parsed proxy (for `Proxy-Authorization`).
 * @param host - destination host.
 * @param port - destination port.
 * @param signal - abort signal, or undefined.
 */
async function connectHandshake(socket, proxy, host, port, signal) {
  const authority = `${host.includes(':') ? `[${host}]` : host}:${String(port)}`
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`, 'Proxy-Connection: keep-alive']
  if (proxy.auth !== undefined) {
    const token = Buffer.from(`${proxy.auth.username}:${proxy.auth.password}`).toString('base64')
    lines.push(`Proxy-Authorization: Basic ${token}`)
  }
  lines.push('', '')
  const reader = socketReader(socket, signal)
  try {
    socket.write(lines.join('\r\n'))
    const head = (await reader.readUntil('\r\n\r\n', MAX_HANDSHAKE_BYTES)).toString('latin1')
    const status = /^HTTP\/1\.[01] (\d{3})/u.exec(head)
    if (status === null) throw new Error('the proxy did not answer with an HTTP response')
    if (Number(status[1]) !== 200) {
      throw new Error(`the proxy refused the tunnel to ${authority} (HTTP ${status[1]})`)
    }
  } finally {
    reader.release()
  }
}

/**
 * Run the SOCKS5 handshake, including username/password auth when offered.
 *
 * The destination is sent as a domain name (address type `0x03`) rather than as
 * a resolved address: the proxy then resolves it, which is what makes a proxy
 * useful on a network whose local DNS is the thing being worked around.
 * @param socket - the socket to the proxy.
 * @param proxy - parsed proxy (for credentials).
 * @param host - destination host or address.
 * @param port - destination port.
 * @param signal - abort signal, or undefined.
 */
async function socks5Handshake(socket, proxy, host, port, signal) {
  const reader = socketReader(socket, signal)
  try {
    socket.write(Buffer.from(proxy.auth === undefined
      ? [SOCKS5_VERSION, 1, SOCKS5_NO_AUTH]
      : [SOCKS5_VERSION, 2, SOCKS5_NO_AUTH, SOCKS5_USER_PASS]))
    const [version, method] = await reader.read(2)
    if (version !== SOCKS5_VERSION) throw new Error('the SOCKS5 proxy answered with an unknown version')
    if (method === SOCKS5_USER_PASS) {
      if (proxy.auth === undefined) throw new Error('the SOCKS5 proxy requires a username and password')
      const user = Buffer.from(proxy.auth.username)
      const password = Buffer.from(proxy.auth.password)
      socket.write(Buffer.concat([
        Buffer.from([1, user.length]), user, Buffer.from([password.length]), password,
      ]))
      const [, accepted] = await reader.read(2)
      if (accepted !== SOCKS5_NO_AUTH) throw new Error('the SOCKS5 proxy rejected the username or password')
    } else if (method !== SOCKS5_NO_AUTH) {
      throw new Error('the SOCKS5 proxy requires an authentication method this plugin does not offer')
    }
    const name = Buffer.from(host)
    if (name.length === 0 || name.length > 255) throw new Error(`cannot ask a SOCKS5 proxy for "${host}"`)
    socket.write(Buffer.concat([
      Buffer.from([SOCKS5_VERSION, 1, 0x00, SOCKS5_DOMAIN, name.length]),
      name,
      Buffer.from([(port >> 8) & 0xff, port & 0xff]),
    ]))
    const [replyVersion, reply, , addressType] = await reader.read(4)
    if (replyVersion !== SOCKS5_VERSION) throw new Error('the SOCKS5 proxy answered with an unknown version')
    if (reply !== 0x00) throw new Error(`the SOCKS5 proxy refused the connection (code ${String(reply)})`)
    // The bound address is never used, but it has to be consumed.
    if (addressType === SOCKS5_IPV4) await reader.read(4 + 2)
    else if (addressType === SOCKS5_IPV6) await reader.read(16 + 2)
    else if (addressType === SOCKS5_DOMAIN) {
      const [length] = await reader.read(1)
      await reader.read(length + 2)
    } else throw new Error('the SOCKS5 proxy answered with an unknown address type')
  } finally {
    reader.release()
  }
}

/**
 * A buffered reader for a proxy handshake.
 *
 * The handshake replies arrive as a byte stream whose lengths are either fixed
 * or carried in the reply itself, so the reader exposes exactly those two
 * shapes. `release()` detaches it and hands the socket over untouched: the
 * connection code never sees the bytes the handshake consumed.
 * @param socket - the socket being read.
 * @param signal - abort signal, or undefined.
 * @returns `read`, `readUntil`, and `release`.
 */
function socketReader(socket, signal) {
  let buffered = Buffer.alloc(0)
  let pending
  let failure
  const settle = () => {
    const notify = pending
    pending = undefined
    notify?.()
  }
  const onData = chunk => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk])
    settle()
  }
  const onFailure = cause => {
    failure ??= cause
    settle()
  }
  const onError = cause => onFailure(cause)
  const onClose = () => onFailure(new Error('the proxy closed the connection during the handshake'))
  const onAbort = () => {
    onFailure(abortError(signal))
    socket.destroy()
  }
  socket.on('data', onData)
  socket.on('error', onError)
  socket.on('close', onClose)
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted === true) onAbort()

  const wait = async () => {
    if (failure !== undefined) throw failure
    await new Promise(resolve => {
      pending = resolve
    })
    if (failure !== undefined) throw failure
  }

  return {
    async read(count) {
      while (buffered.length < count) await wait()
      const out = buffered.subarray(0, count)
      buffered = buffered.subarray(count)
      return out
    },
    async readUntil(marker, limit) {
      for (;;) {
        const index = buffered.indexOf(marker)
        if (index >= 0) {
          const out = buffered.subarray(0, index + marker.length)
          buffered = buffered.subarray(index + marker.length)
          return out
        }
        if (buffered.length > limit) throw new Error('the proxy answer is too large')
        await wait()
      }
    },
    /**
     * Detach from the socket.
     *
     * Bytes past the handshake are dropped, and that is correct: a proxy
     * answers the handshake and then waits for the request, so nothing can
     * follow it. Reading them into a buffer here would be the only way to lose
     * application data, and there is none to lose.
     */
    release() {
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      signal?.removeEventListener('abort', onAbort)
      // The HTTP client installs its own 'data' listener; make sure the socket
      // is flowing again after the handshake read.
      socket.resume()
    },
  }
}
