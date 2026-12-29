/**
 * The HTTP client for direct, prefixed, and proxied downloads.
 *
 * Public GitHub prefixes are ordinary HTTPS hosts that receive the destination
 * URL as their path. Node's global `fetch` (undici) works for most of them, but
 * on some networks it stalls before response headers on the very mirrors DSH
 * recommends — observed on `gh-proxy.com` and `ghproxy.imciel.com` while the
 * same URL answered in under a second through `curl` and through Node's own
 * `https` module. DSH 0.4 can also replace the global `fetch` with a transport
 * that applies the launch environment's `HTTP(S)_PROXY`; using it for the
 * plugin's `direct` or `prefix` mode would silently change the selected route.
 *
 * So `directFetch` sends every request through this module's `node:https` /
 * `node:http` transport with no socket opener: there is no environment proxy
 * and no fallback. A prefix changes only the URL passed to that transport. A
 * traffic proxy mode passes an opener instead ({@link module:dsh-matlab/proxy}),
 * which tunnels the same request. `defaultFetch` remains as a compatibility
 * helper for callers that deliberately want the old accelerated-vs-global
 * behaviour; the download path no longer calls it.
 *
 * The wrapper returns an ordinary `Response`, so the download and metadata code
 * keeps one contract: status, headers, `json`/`text`, and a streaming body.
 *
 * @module dsh-matlab/http
 */

import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

/** Redirects followed for one accelerated request, matching fetch's default budget. */
const MAX_REDIRECTS = 5

/** Status codes a fetch follows when `redirect` is `follow`. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * Whether a URL is an accelerated route rather than a destination.
 *
 * `throughProxy` joins a prefix and an absolute URL, so an accelerated URL's
 * path always contains `https://`. A plain GitHub, jsDelivr, or proxy URL does
 * not; those keep the global fetch and any proxy it was configured with.
 * @param url - absolute URL text.
 * @returns true for a URL that carries another URL in its path.
 */
export function isAcceleratedUrl(url) {
  try {
    return new URL(url).pathname.includes('https://')
  } catch {
    return false
  }
}

/**
 * Fetch one URL, choosing the transport by its shape.
 *
 * Accelerated routes use `node:https`; everything else uses the global fetch.
 * @param input - URL text or Request.
 * @param init - fetch options.
 * @returns the response, with `url` naming the final redirect target.
 */
export function defaultFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : input?.url
  if (typeof url === 'string' && isAcceleratedUrl(url)) return fetchViaHttps(url, init)
  return globalThis.fetch(input, init)
}

/**
 * Fetch a URL directly, without a proxy from the process environment.
 *
 * The plugin's `direct` and `prefix` download modes must mean what they say
 * even when DSH was launched with `HTTPS_PROXY` (DSH 0.4.0 installs that proxy
 * on `globalThis.fetch`). This uses the same socket-level HTTP client as an
 * accelerated request, with no socket opener, so only the selected route — the
 * destination itself, or the single prefix plus the destination — is contacted.
 * Proxy mode passes the proxy's own fetch implementation instead of calling
 * this.
 * @param input - URL text or Request.
 * @param init - fetch options (`method`, `headers`, `signal`, `redirect`).
 * @returns the response.
 */
export function directFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : input?.url
  if (typeof url !== 'string' || url === '') throw new TypeError('a direct request needs an absolute URL')
  return fetchWithSockets(url, init, undefined)
}

/**
 * Fetch an accelerated URL through `node:https`.
 *
 * `fetch` semantics implemented here are the ones this plugin uses: `GET` and
 * `HEAD`, redirect following, request headers, an abort signal, and a response
 * whose body is a web stream. Response headers keep their original casing and
 * repeated values are joined the way `Headers` expects.
 * @param url - absolute URL text.
 * @param init - fetch options (`method`, `headers`, `signal`, `redirect`).
 * @returns the response.
 */
export async function fetchViaHttps(url, init = {}) {
  return await fetchWithSockets(url, init, undefined)
}

/**
 * Fetch one URL, opening the connection through a caller-supplied opener.
 *
 * The opener is what makes a proxy possible without teaching the request code
 * about proxies: it receives the *destination* URL of each hop and answers the
 * connection (an `https.Agent`/`http.Agent` wrapping an already-connected
 * socket), or `undefined` to connect directly. A redirect therefore gets a
 * fresh tunnel, which is what a proxy requires.
 * @param url - absolute URL text.
 * @param init - fetch options (`method`, `headers`, `signal`, `redirect`).
 * @param openSocket - `(url, signal) => Promise<{ agent } | undefined>`.
 * @returns the response.
 */
export async function fetchWithSockets(url, init = {}, openSocket) {
  const signal = init.signal
  const redirectMode = init.redirect ?? 'follow'
  let method = (init.method ?? 'GET').toUpperCase()
  let current = new URL(url)
  const headers = headerObject(init.headers)
  // Some public prefixes (observed on ghproxy.imciel.com) answer 403 to a
  // request without a User-Agent, while node:https sends none by default.
  // Every accelerated fetch is a plugin download, so one stable identity is
  // both honest and enough for them to serve the body.
  if (!hasHeader(headers, 'user-agent')) headers['user-agent'] = 'dsh-matlab'

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (signal?.aborted === true) throw abortError(signal)
    const connection = openSocket === undefined ? undefined : await openSocket(current, signal)
    const { response, location } = await requestOnce(current, method, headers, signal, connection)
    if (!REDIRECT_STATUSES.has(response.status) || redirectMode === 'manual') {
      defineUrl(response, current.href)
      return response
    }
    if (location === undefined) {
      defineUrl(response, current.href)
      return response
    }
    if (redirectMode === 'error') {
      await response.body?.cancel?.()
      throw new TypeError(`fetch failed: redirect not allowed for ${current.href}`)
    }
    if (response.status === 303) method = 'GET'
    current = new URL(location, current)
  }
  throw new TypeError(`fetch failed: too many redirects for ${url}`)
}

/**
 * One HTTPS exchange, with the response body still streaming.
 * @param url - destination URL.
 * @param method - HTTP method.
 * @param headers - request headers.
 * @param signal - abort signal, or undefined.
 * @param connection - agent wrapping an already-open socket, or undefined to
 *   let Node connect and negotiate TLS itself.
 * @returns the built response and its redirect location, when present.
 */
function requestOnce(url, method, headers, signal, connection) {
  return new Promise((resolve, reject) => {
    let request
    let responseStream
    /** Abort must reach both the request (before headers) and the body (after). */
    const onAbort = () => {
      const error = abortError(signal)
      request?.destroy(error)
      responseStream?.destroy(error)
      reject(error)
    }
    if (signal?.aborted === true) {
      reject(abortError(signal))
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    // The abort listener below destroys the request explicitly. Passing the
    // signal to `https.request` as well makes an `AbortSignal.timeout` — the
    // shape the metadata probes use — stall before the request is sent on the
    // Electron runtime; the explicit listener has no such interaction.
    const requestFn = url.protocol === 'http:' ? httpRequest : httpsRequest
    const options = connection === undefined ? { method, headers } : { method, headers, agent: connection.agent }
    request = requestFn(url, options, response => {
      responseStream = response
      const status = response.statusCode ?? 0
      const location = Array.isArray(response.headers.location)
        ? response.headers.location[0]
        : response.headers.location
      const responseHeaders = new Headers()
      for (const [name, value] of Object.entries(response.headers)) {
        if (value !== undefined) {
          responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : String(value))
        }
      }
      const body = method === 'HEAD' || status === 204 || status === 304
        ? null
        : REDIRECT_STATUSES.has(status)
          ? null
          : bodyStream(response, signal)
      let built
      try {
        built = new Response(body, {
          status,
          statusText: response.statusMessage ?? '',
          headers: responseHeaders,
        })
      } catch (cause) {
        response.destroy()
        reject(cause)
        return
      }
      resolve({ response: built, location })
      // A redirect body is never read; release the socket without buffering it.
      if (REDIRECT_STATUSES.has(status)) response.resume()
      response.on('end', () => signal?.removeEventListener('abort', onAbort))
      response.on('close', () => signal?.removeEventListener('abort', onAbort))
    })
    request.on('error', error => {
      signal?.removeEventListener('abort', onAbort)
      reject(signal?.aborted === true ? abortError(signal) : error)
    })
    if (signal?.aborted === true) request.destroy(abortError(signal))
    request.end()
  })
}

/**
 * Turn an `IncomingMessage` into a web stream.
 *
 * The wrapper owns backpressure (pause when the consumer's queue is full) and
 * forwards an abort to the socket as well as to the reader, which is what makes
 * a stalled body observable to the caller's own watchdog instead of a promise
 * that never settles.
 * @param response - the incoming response.
 * @param signal - request abort signal, or undefined.
 * @returns the response body as a web stream.
 */
function bodyStream(response, signal) {
  let closed = false
  const finish = controller => {
    if (closed) return
    closed = true
    controller.close()
  }
  const fail = (controller, error) => {
    if (closed) return
    closed = true
    controller.error(error)
  }
  return new ReadableStream({
    start(controller) {
      const onData = chunk => {
        try {
          controller.enqueue(chunk)
          if ((controller.desiredSize ?? 0) <= 0) response.pause()
        } catch (cause) {
          fail(controller, cause)
          response.destroy(cause)
        }
      }
      const onAbort = () => {
        const error = abortError(signal)
        response.destroy(error)
        fail(controller, error)
      }
      response.on('data', onData)
      response.on('end', () => finish(controller))
      response.on('error', error => fail(controller, error))
      response.on('close', () => {
        signal?.removeEventListener('abort', onAbort)
        if (!closed) fail(controller, new Error('the response body closed before it ended'))
      })
      if (signal?.aborted === true) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    },
    pull() {
      response.resume()
    },
    cancel(reason) {
      response.destroy(reason instanceof Error ? reason : undefined)
    },
  })
}

/** Copy fetch's header input into the plain object `https.request` accepts. */
function headerObject(headers) {
  if (headers === undefined || headers === null) return {}
  const result = {}
  if (typeof headers.forEach === 'function' && !Array.isArray(headers)) {
    headers.forEach((value, name) => { result[name] = String(value) })
    return result
  }
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) result[name] = Array.isArray(value) ? value.join(', ') : String(value)
  }
  return result
}

/** Whether a plain header object already carries `name`, case-insensitively. */
function hasHeader(headers, name) {
  const wanted = name.toLowerCase()
  return Object.keys(headers).some(key => key.toLowerCase() === wanted)
}

/** The `Response` URL is a getter; an own property names the final target. */
function defineUrl(response, url) {
  try {
    Object.defineProperty(response, 'url', { value: url, configurable: true })
  } catch {
    // A host whose Response forbids the override still has its status and body.
  }
}

/** Build the same error shape fetch's abort produces. */
export function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  return new DOMException('The operation was aborted.', 'AbortError')
}

/**
 * Forward one signal's abort into an owned controller.
 *
 * A download owns a controller for its own watchdogs, while the user's cancel
 * arrives on a different signal; linking them is what lets either one stop the
 * transfer without the download code knowing where the request came from.
 * @param external - the caller's signal, or undefined when it has none.
 * @param controller - the download's own controller.
 * @returns a disposer that unlinks the two.
 */
export function linkAbort(external, controller) {
  if (external === undefined || external === null) return () => {}
  if (external.aborted === true) {
    controller.abort(external.reason ?? abortError(external))
    return () => {}
  }
  const onAbort = () => controller.abort(external.reason ?? abortError(external))
  external.addEventListener('abort', onAbort, { once: true })
  return () => external.removeEventListener('abort', onAbort)
}

/**
 * Refuse to continue when the caller has cancelled.
 *
 * A cancel can arrive between a finished download and the swap it was about to
 * perform; checking right before the irreversible step is what keeps "cancelled"
 * from quietly turning into "replaced".
 * @param signal - the caller's signal, or undefined.
 */
export function throwIfAborted(signal) {
  if (signal?.aborted === true) throw abortError(signal)
}
