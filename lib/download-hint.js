/**
 * A Chinese, actionable remedy printed under a download error.
 *
 * The raw error above it is still the complete technical cause: it names the
 * route, HTTP status, timeout, checksum, or socket error. The hint is a second,
 * separate paragraph so a user can act on it without parsing that text, and so
 * a failing prefix or proxy is never mistaken for a broken MATLAB install.
 *
 * Only the selected mode is named, matching the Settings page: direct says the
 * machine has to reach github.com itself; prefix names the one prefix; proxy
 * names the proxy (without credentials). Timeout and integrity failures get
 * their own remedy because their fixes differ.
 *
 * @module dsh-matlab/download-hint
 */

import { proxyLabel } from './proxy.js'

/**
 * Build the remedy paragraph for one download-related error.
 * @param message - the raw error shown above the hint.
 * @param options - the resolved plugin options currently in force.
 * @param options.downloadMode - `direct`, `prefix`, or `proxy`.
 * @param options.githubProxy - the normalized prefix, when any.
 * @param options.proxy - the parsed proxy, when any.
 * @param options.provisionTimeoutMs - the current download budget.
 * @returns Chinese advice, or `undefined` when there is no error to explain.
 */
export function downloadHint(message, options = {}) {
  const text = typeof message === 'string'
    ? message
    : message === undefined || message === null ? '' : String(message)
  if (text.trim() === '') return undefined

  const advice = []
  const prefix = typeof options.githubProxy === 'string' && options.githubProxy !== ''
    ? options.githubProxy.replace(/^https:\/\//u, '').replace(/\/$/u, '')
    : undefined
  const proxy = proxyLabel(options.proxy)
  const configError = /githubProxy|proxyUrl/u.test(text)

  if (/githubProxy/u.test(text)) {
    advice.push('请检查“加速前缀”：只填一个以 https:// 开头、不带用户名密码或查询参数的前缀（例如 https://gh-proxy.com），保存后重试。')
  }
  if (/proxyUrl/u.test(text)) {
    advice.push('请检查“代理地址”：填写正在运行的 HTTP(S) 或 SOCKS5 代理，例如 http://127.0.0.1:8080 或 socks5://127.0.0.1:1080，保存后重试。')
  }

  if (!configError) {
    if (options.downloadMode === 'proxy') {
      advice.push(`当前使用代理${proxy === undefined ? '' : `（${proxy}）`}下载：请确认代理服务正在运行、地址正确且允许访问 github.com；代理失效时请更换代理，或改用“前缀加速 / 直连”。`)
    } else if (options.downloadMode === 'prefix') {
      advice.push(`当前使用前缀加速${prefix === undefined ? '' : `（${prefix}）`}下载：请确认这个 HTTPS 前缀有效且能访问 GitHub；前缀失效时请更换前缀，或改用“使用代理 / 直连”。`)
    } else {
      advice.push('当前是直连：请确认这台机器可以直接访问 github.com；如果网络受限，请改用“前缀加速”或“使用代理”。')
    }
  }

  if (/budget of|timed out|timeout|no response headers|stopped sending data|ETIMEDOUT|ESOCKETTIMEDOUT/iu.test(text)) {
    const budget = typeof options.provisionTimeoutMs === 'number'
      ? `（当前为 ${String(options.provisionTimeoutMs)} ms）`
      : ''
    advice.push(`连接超时或下载预算不足：可以在“下载”里适当调大“准备预算（ms）”${budget}后重试，并确认网络/代理稳定。`)
  }
  if (/checksum mismatch|incomplete download|HTML page|answered with an HTML|payload is not a gzip|not a gzip archive|archive carried no files|only \d+ bytes/iu.test(text)) {
    advice.push('下载内容校验失败：可能是传输被截断、前缀返回了错误页或缓存了旧文件；请重试，仍失败时请更换下载方式或调大“准备预算（ms）”。')
  }
  if (/HTTP (?:401|403|404|429|5\d\d)/iu.test(text)) {
    advice.push('服务器、前缀或代理返回了错误状态：请稍后重试，并确认当前下载方式可用。')
  }
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|socket hang up|SOCKS/iu.test(text) && !configError) {
    advice.push('连接被拒绝或中断：请检查网络、系统时间与代理服务；如果是代理或前缀失效，请更换后重试。')
  }

  if (advice.length === 0) {
    advice.push('请按上方原始错误检查网络、下载方式和相关设置；仍失败时可以更换下载方式，或适当调大“准备预算（ms）”后重试。')
  }
  return `建议：${advice.join(' ')}`
}
