function isMetadataIpv4(a, b, c, d) {
  return (a === 169 && b === 254)
    || (a === 168 && b === 63 && c === 129 && d === 16)
    || (a === 100 && b === 100 && c === 100 && d === 200)
}

function parseIpv4Parts(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return null
  const parts = match.slice(1).map(Number)
  return parts.every(n => n >= 0 && n <= 255) ? parts : null
}

function parseIpv6Bytes(address) {
  if (!address || !address.includes(':')) return null
  const halves = address.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const expandPart = (list) => {
    const out = []
    for (let i = 0; i < list.length; i += 1) {
      const part = list[i]
      if (part === '') return null
      if (part.includes('.')) {
        if (i !== list.length - 1) return null
        const octets = parseIpv4Parts(part)
        if (!octets) return null
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null
        out.push(Number.parseInt(part, 16))
      }
    }
    return out
  }
  const head = expandPart(left)
  const tail = expandPart(right)
  if (!head || !tail) return null
  const missing = 8 - head.length - tail.length
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null
  const words = [...head, ...Array(missing).fill(0), ...tail]
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (words[i] >> 8) & 0xff
    bytes[i * 2 + 1] = words[i] & 0xff
  }
  return bytes
}

function canonicalizeHost(hostname) {
  const bare = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/u, '').replace(/\.$/u, '')
  if (!bare) return ''
  try {
    const parsed = new URL(`http://${bare.includes(':') ? `[${bare}]` : bare}`)
    return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/u, '')
  } catch {
    return bare
  }
}

export function isMetadataHost(hostname) {
  const host = canonicalizeHost(hostname)
  if (!host) return false
  if (host === 'metadata.google.internal' || host === 'metadata.goog') return true
  const v4 = parseIpv4Parts(host)
  if (v4) return isMetadataIpv4(v4[0], v4[1], v4[2], v4[3])
  const v6 = parseIpv6Bytes(host)
  if (!v6) return false
  // fe80::/10 (IPv6 link-local, covers fe80:: through febf::)
  if (v6[0] === 0xfe && (v6[1] & 0xc0) === 0x80) return true
  // fd00:ec2::254 (AWS EC2 IPv6 IMDS)
  if (
    v6[0] === 0xfd && v6[1] === 0x00 && v6[2] === 0x0e && v6[3] === 0xc2
    && v6[4] === 0 && v6[5] === 0 && v6[6] === 0 && v6[7] === 0
    && v6[8] === 0 && v6[9] === 0 && v6[10] === 0 && v6[11] === 0
    && v6[12] === 0 && v6[13] === 0 && v6[14] === 0x02 && v6[15] === 0x54
  ) return true
  // RFC 6052 well-known NAT64 (64:ff9b::/96)
  if (
    v6[0] === 0x00 && v6[1] === 0x64 && v6[2] === 0xff && v6[3] === 0x9b
    && v6[4] === 0x00 && v6[5] === 0x00
    && v6[6] === 0 && v6[7] === 0 && v6[8] === 0 && v6[9] === 0 && v6[10] === 0 && v6[11] === 0
  ) return isMetadataIpv4(v6[12], v6[13], v6[14], v6[15])
  // RFC 8215 local-use NAT64 (64:ff9b:1::/48)
  if (v6[0] === 0x00 && v6[1] === 0x64 && v6[2] === 0xff && v6[3] === 0x9b && v6[4] === 0x00 && v6[5] === 0x01) {
    if (v6[8] === 0) {
      if (isMetadataIpv4(v6[6], v6[7], v6[9], v6[10])) return true
      if (isMetadataIpv4(v6[7], v6[9], v6[10], v6[11])) return true
      if (isMetadataIpv4(v6[9], v6[10], v6[11], v6[12])) return true
    }
    return isMetadataIpv4(v6[12], v6[13], v6[14], v6[15])
  }
  // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), and SIIT IPv4-translated (::ffff:0:0:0/96)
  for (let i = 0; i < 8; i += 1) if (v6[i] !== 0) return false
  const isV4Mapped = v6[8] === 0 && v6[9] === 0 && v6[10] === 0xff && v6[11] === 0xff
  const isV4Compat = v6[8] === 0 && v6[9] === 0 && v6[10] === 0 && v6[11] === 0
  const isV4Translated = v6[8] === 0xff && v6[9] === 0xff && v6[10] === 0 && v6[11] === 0
  return (isV4Mapped || isV4Compat || isV4Translated) && isMetadataIpv4(v6[12], v6[13], v6[14], v6[15])
}

export const blockedAddress = url => URL.canParse(url) && isMetadataHost(new URL(url).hostname)

const SEARCH_URL = 'https://www.bing.com/search?q='

/** Normalize an address-bar entry as a URL, or return null for a refused scheme. */
export function browserAddress(input) {
  const text = String(input ?? '').trim()
  if (text === '') return null
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) return /^https?:\/\//i.test(text) && URL.canParse(text) ? new URL(text).href : null
  if (/^(about|javascript|data|file|blob|chrome|devtools|view-source):/i.test(text)) return null
  const host = text.split(/[/?#]/)[0]
  const local = /^(localhost|127(\.\d+){3}|10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|\[[\da-f:]+\])(:\d+)?$/i.test(host)
  const looksLikeHost = !/\s/.test(text) && (local || /^[^\s.]+(\.[^\s.]+)+(:\d+)?$/.test(host))
  if (looksLikeHost && URL.canParse(`http://${text}`)) return new URL(`${local ? 'http' : 'https'}://${text}`).href
  return `${SEARCH_URL}${encodeURIComponent(text)}`
}
