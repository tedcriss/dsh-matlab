/**
 * GitHub download routes: one explicit choice, never a fallback chain.
 *
 * Every GitHub request this plugin makes — a release metadata probe, the
 * server binary, or a toolkit archive — travels one of three routes:
 *
 * - `direct` goes to github.com (or api.github.com) on this machine, with no
 *   acceleration prefix and no proxy;
 * - `prefix` prepends the user's one HTTPS acceleration prefix and then
 *   connects to that prefix directly;
 * - `proxy` ignores prefixes and dials GitHub through the user's proxy.
 *
 * There is no region table, no market state, no environment fallback and no
 * speed ranking. A route that fails is reported; the plugin does not silently
 * try another one. That keeps what the Settings page says identical to what
 * the transfer does, and makes a failure actionable instead of hiding it behind
 * a list of mirrors.
 *
 * @module dsh-matlab/github
 */

import { proxyLabel } from './proxy.js'

/** The three accepted values of the `downloadMode` setting. */
export const DOWNLOAD_MODES = Object.freeze(['direct', 'prefix', 'proxy'])

/**
 * Normalize one HTTPS acceleration prefix.
 *
 * Public prefixes take the complete destination URL in their path, so only a
 * bare origin plus an optional path is meaningful: credentials, a query, a
 * fragment, or a backslash cannot be part of one, and an `http:` prefix would
 * let a middlebox rewrite the binary this plugin is about to execute.
 * @param value - candidate prefix, from configuration.
 * @returns the prefix without a trailing slash, or `null` when unusable.
 */
export function normalizeGithubProxy(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (raw === '' || raw.includes('\\')) return null
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  if (parsed.search !== '' || parsed.hash !== '') return null
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, '')}`
}

/**
 * Read the one prefix from a configuration value.
 *
 * New profiles write one URL. An older profile may still hold a comma- or
 * whitespace-separated list from the release that measured several mirrors;
 * the first usable entry is the one prefix this release uses. Nothing after
 * it is retained or tried — the Settings page shows that single prefix, and a
 * save writes it back as a scalar value.
 * @param value - raw `githubProxy` value.
 * @returns the first normalized prefix, or `null` when none is usable.
 */
export function firstGithubProxy(value) {
  if (typeof value !== 'string') return null
  for (const token of value.split(/[\s,]+/u)) {
    if (token === '') continue
    const normalized = normalizeGithubProxy(token)
    if (normalized !== null) return normalized
  }
  return null
}

/**
 * Wrap a GitHub URL in a prefix route.
 * @param route - prefix, or `null` to leave the URL alone.
 * @param url - absolute URL on a github.com-family host.
 * @returns the routed URL.
 */
export function throughProxy(route, url) {
  return route === null ? url : `${route}/${url}`
}

/**
 * Name a route for logs and the status route.
 * @param route - prefix, or `null` for the direct route.
 * @returns `direct`, or the prefix without its scheme.
 */
export function routeLabel(route) {
  return route === null ? 'direct' : route.replace(/^https:\/\//u, '').replace(/\/$/u, '')
}

/**
 * Resolve the single route a download will use.
 *
 * The caller has already validated the selected mode (in `resolveOptions`).
 * This function is deliberately pure and tiny: it names the route list with
 * exactly one entry, so no lower layer can add a fallback of its own.
 * @param options - mode, optional normalized prefix, and optional parsed proxy.
 * @param options.mode - `direct`, `prefix`, or `proxy`.
 * @param options.githubProxy - the user's prefix for `prefix` mode.
 * @param options.proxy - parsed proxy for `proxy` mode.
 * @returns the route record with a one-entry route list.
 */
export function resolveDownloadRoute(options = {}) {
  const mode = DOWNLOAD_MODES.includes(options.mode) ? options.mode : 'direct'
  if (mode === 'proxy') {
    const trafficProxy = proxyLabel(options.proxy)
    if (trafficProxy === undefined) {
      throw new Error('matlab-agentic: proxy mode needs a parsed proxyUrl')
    }
    return { mode, route: null, routes: [null], prefix: null, trafficProxy }
  }
  if (mode === 'prefix') {
    const prefix = normalizeGithubProxy(options.githubProxy)
    if (prefix === null) {
      throw new Error('matlab-agentic: prefix mode needs a single HTTPS acceleration prefix')
    }
    return { mode, route: prefix, routes: [prefix], prefix, trafficProxy: null }
  }
  return { mode: 'direct', route: null, routes: [null], prefix: null, trafficProxy: null }
}
