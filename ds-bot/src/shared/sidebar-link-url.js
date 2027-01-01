import { isMetadataHost } from './browser-url-policy.js'

const LOOPBACK = new Set(['localhost', '0.0.0.0', '[::1]', '[::]', '[::ffff:7f00:1]', '[::ffff:0:0]'])
const MENTION_HOSTS = new Set(['bots.local', 'bot.mention.invalid'])
const hostName = url => url.hostname.replace(/\.$/u, '').toLowerCase()

export function isAppHost(url, origin) {
  if (!URL.canParse(origin)) return false
  const base = new URL(origin)
  if (url.port !== base.port) return false
  const name = hostName(url).replace(/%[^\]]+(?=\]$)/u, '')
  return name === hostName(base)
    || LOOPBACK.has(name)
    || name.endsWith('.localhost')
    || name.startsWith('127.')
    || /^\[::(?:ffff:(?:0:)?)?(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)\]$/u.test(name)
}

export const credentialFree = url => url.username === '' && url.password === ''

export function isBlockedSidebarAddress(url, origin) {
  return !credentialFree(url) || isAppHost(url, origin) || isMetadataHost(url.hostname)
}

export function sidebarLinkUrl(raw, origin) {
  if (!URL.canParse(origin) || typeof raw !== 'string' || /[\u0000-\u001f\u007f]/u.test(raw)) return null
  const text = raw.trim()
  if (!/^https?:\/\//iu.test(text) || !URL.canParse(text)) return null
  const url = new URL(text)
  return !MENTION_HOSTS.has(hostName(url)) && !isBlockedSidebarAddress(url, origin)
    ? url.href : null
}

function isLoopbackIpv4(host) {
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return false
  return Number(match[1]) <= 255 && Number(match[2]) <= 255 && Number(match[3]) <= 255
}

function isPrivateLanIpv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return false
  const [a, b, c, d] = match.slice(1).map(Number)
  if (a > 255 || b > 255 || c > 255 || d > 255) return false
  if (a === 10) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return false
}

/**
 * Returns true when `rawUrl` looks like a local dev/preview server:
 * - Loopback hosts (`localhost`, `*.localhost`, `127.x.y.z`, `[::1]`, `0.0.0.0`) over http(s)
 * - RFC1918 LAN dev servers with an explicit non-default port (e.g. `192.168.1.5:5173`)
 */
export function isLocalPreviewUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (trimmed === '') return false
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0' || isLoopbackIpv4(host)) return true
  return isPrivateLanIpv4(host) && parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443'
}
