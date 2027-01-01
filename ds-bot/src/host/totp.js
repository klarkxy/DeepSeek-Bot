// Zero-dependency RFC 6238 TOTP & RFC 4226 HOTP implementation using Node's
// built-in `node:crypto`. Used exclusively in the Host so TOTP seeds never reach
// the LLM or browser workers.
import { createHmac } from 'node:crypto'

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const BASE32_LOOKUP = Object.fromEntries([...BASE32_ALPHABET].map((ch, idx) => [ch, idx]))

export const SUPPORTED_TOTP_ALGORITHMS = Object.freeze(['SHA1', 'SHA256', 'SHA512'])
export const SUPPORTED_TOTP_DIGITS = Object.freeze([6, 8])
export const DEFAULT_TOTP_ALGORITHM = 'SHA1'
export const DEFAULT_TOTP_DIGITS = 6
export const DEFAULT_TOTP_PERIOD = 30
export const DEFAULT_ROLLOVER_THRESHOLD_MS = 2000
const MIN_PERIOD = 1
const MAX_PERIOD = 300

const ALGO_TO_HMAC = {
  SHA1: 'sha1',
  SHA256: 'sha256',
  SHA512: 'sha512',
}

/**
 * Decode an RFC 4648 Base32 string into a Buffer.
 * Tolerates whitespace, hyphens, lowercase letters, and trailing '=' padding.
 * Error messages never include the secret value.
 */
export function decodeBase32(raw) {
  if (typeof raw !== 'string') {
    throw new Error('TOTP secret must be a Base32 string.')
  }
  const stripped = raw.replace(/[\s-]+/g, '').toUpperCase()
  if (stripped.length === 0) {
    throw new Error('TOTP secret cannot be empty.')
  }
  const withoutPad = stripped.replace(/=+$/, '')
  if (withoutPad.length === 0 || withoutPad.includes('=')) {
    throw new Error('TOTP secret contains invalid Base32 padding.')
  }
  let bits = 0
  let value = 0
  const bytes = []
  for (let i = 0; i < withoutPad.length; i += 1) {
    const ch = withoutPad[i]
    const idx = BASE32_LOOKUP[ch]
    if (idx === undefined) {
      throw new Error('TOTP secret contains invalid Base32 characters.')
    }
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((value >>> bits) & 0xff)
    }
  }
  if (bytes.length === 0) {
    throw new Error('TOTP secret is too short to decode.')
  }
  return Buffer.from(bytes)
}

/**
 * Validate and canonicalize a Base32 TOTP secret to uppercase without spaces,
 * hyphens, or trailing padding.
 */
export function normalizeBase32Secret(raw) {
  decodeBase32(raw)
  return raw.replace(/[\s-]+/g, '').toUpperCase().replace(/=+$/, '')
}

export function normalizeTotpAlgorithm(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_TOTP_ALGORITHM
  const normalized = String(raw).trim().toUpperCase().replace(/^HMAC-?/i, '').replace(/-/g, '')
  if (!Object.hasOwn(ALGO_TO_HMAC, normalized)) {
    throw new Error(`Unsupported TOTP algorithm "${String(raw)}". Expected SHA1, SHA256, or SHA512.`)
  }
  return normalized
}

export function normalizeTotpDigits(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_TOTP_DIGITS
  const num = typeof raw === 'number' ? raw : Number.parseInt(String(raw).trim(), 10)
  if (!Number.isInteger(num) || !SUPPORTED_TOTP_DIGITS.includes(num)) {
    throw new Error('TOTP digits must be 6 or 8.')
  }
  return num
}

export function normalizeTotpPeriod(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_TOTP_PERIOD
  const num = typeof raw === 'number' ? raw : Number.parseInt(String(raw).trim(), 10)
  if (!Number.isInteger(num) || num < MIN_PERIOD || num > MAX_PERIOD) {
    throw new Error(`TOTP period must be an integer between ${MIN_PERIOD} and ${MAX_PERIOD} seconds.`)
  }
  return num
}

function keyBufferOf(secret) {
  if (Buffer.isBuffer(secret)) {
    if (secret.length === 0) throw new Error('TOTP secret cannot be empty.')
    return secret
  }
  if (secret instanceof Uint8Array) {
    if (secret.byteLength === 0) throw new Error('TOTP secret cannot be empty.')
    return Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength)
  }
  return decodeBase32(secret)
}

/**
 * Compute an RFC 4226 HOTP code for a given counter.
 */
export function generateHotp(secret, counter, { algorithm = DEFAULT_TOTP_ALGORITHM, digits = DEFAULT_TOTP_DIGITS } = {}) {
  const algo = normalizeTotpAlgorithm(algorithm)
  const digitCount = normalizeTotpDigits(digits)
  const countBig = typeof counter === 'bigint' ? counter : BigInt(Math.floor(Number(counter)))
  if (countBig < 0n) {
    throw new Error('HOTP counter must be non-negative.')
  }
  const key = keyBufferOf(secret)
  const counterBuf = Buffer.alloc(8)
  counterBuf.writeBigUInt64BE(countBig)
  const digest = createHmac(ALGO_TO_HMAC[algo], key).update(counterBuf).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff)
  const modulo = 10 ** digitCount
  return String(binary % modulo).padStart(digitCount, '0')
}

/**
 * Compute an RFC 6238 TOTP code and remaining window timing.
 * Accepts either a config object `{ secret, algorithm?, digits?, period?, issuer? }`
 * or a raw Base32 string / Buffer secret.
 */
export function generateTotp(configOrSecret, options = {}) {
  const isConfigObj = configOrSecret !== null
    && typeof configOrSecret === 'object'
    && !Buffer.isBuffer(configOrSecret)
    && !(configOrSecret instanceof Uint8Array)
  const secret = isConfigObj ? configOrSecret.secret : configOrSecret
  const algorithm = normalizeTotpAlgorithm(options.algorithm ?? (isConfigObj ? configOrSecret.algorithm : undefined))
  const digits = normalizeTotpDigits(options.digits ?? (isConfigObj ? configOrSecret.digits : undefined))
  const period = normalizeTotpPeriod(options.period ?? (isConfigObj ? configOrSecret.period : undefined))
  const nowMs = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const stepMs = period * 1000
  const counter = Math.floor(nowMs / stepMs)
  const windowStart = counter * stepMs
  const expiresAt = windowStart + stepMs
  const remainingMs = Math.max(0, expiresAt - nowMs)
  const remainingSec = Math.max(1, Math.ceil(remainingMs / 1000))
  const code = generateHotp(secret, counter, { algorithm, digits })
  return {
    code,
    counter,
    period,
    digits,
    algorithm,
    remainingMs,
    remainingSec,
    expiresAt,
  }
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * Generate a TOTP code suitable for browser blind fill: when fewer than
 * `rolloverMs` (default 2000ms) remain in the current window, wait until the
 * next window starts so the code does not expire mid-submission.
 */
export async function generateTotpForBlindFill(
  configOrSecret,
  {
    now = Date.now,
    rolloverMs = DEFAULT_ROLLOVER_THRESHOLD_MS,
    signal,
    sleep = defaultSleep,
    algorithm,
    digits,
    period,
  } = {},
) {
  signal?.throwIfAborted?.()
  const currentNow = typeof now === 'function' ? now() : now
  const initial = generateTotp(configOrSecret, { now: currentNow, algorithm, digits, period })
  if (initial.remainingMs >= rolloverMs) {
    return { ...initial, rolledOver: false }
  }
  const waitMs = Math.max(1, initial.remainingMs + 25)
  await sleep(waitMs, signal)
  signal?.throwIfAborted?.()
  const afterNow = typeof now === 'function' ? now() : initial.expiresAt
  const targetNow = Math.max(afterNow, initial.expiresAt)
  const next = generateTotp(configOrSecret, { now: targetNow, algorithm, digits, period })
  return { ...next, rolledOver: true }
}

/**
 * Parse an `otpauth://totp/...` URI into a normalized TOTP configuration.
 * Never includes the secret in thrown error messages.
 */
export function parseOtpauthUri(rawUri) {
  if (typeof rawUri !== 'string') {
    throw new Error('Expected an otpauth:// URI string.')
  }
  const trimmed = rawUri.trim()
  if (!/^otpauth:\/\//i.test(trimmed)) {
    throw new Error('URI must start with otpauth://.')
  }
  let url
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('Invalid otpauth:// URI format.')
  }
  const type = url.hostname.toLowerCase()
  if (type !== 'totp') {
    throw new Error(`Only otpauth://totp/ URIs are supported (got "${type || 'unknown'}").`)
  }
  const rawSecret = url.searchParams.get('secret')
  if (!rawSecret) {
    throw new Error('The otpauth:// URI is missing a secret parameter.')
  }
  const secret = normalizeBase32Secret(rawSecret)
  const algorithm = normalizeTotpAlgorithm(url.searchParams.get('algorithm') ?? undefined)
  const digits = normalizeTotpDigits(url.searchParams.get('digits') ?? undefined)
  const period = normalizeTotpPeriod(url.searchParams.get('period') ?? undefined)

  let rawLabel = url.pathname.replace(/^\/+/, '')
  try { rawLabel = decodeURIComponent(rawLabel) } catch {}
  let labelIssuer = ''
  let accountName = rawLabel.trim()
  const colonIdx = rawLabel.indexOf(':')
  if (colonIdx !== -1) {
    labelIssuer = rawLabel.slice(0, colonIdx).trim()
    accountName = rawLabel.slice(colonIdx + 1).trim()
  }
  const paramIssuer = (url.searchParams.get('issuer') ?? '').trim()
  const issuer = (paramIssuer || labelIssuer).slice(0, 120)

  return {
    secret,
    ...(issuer ? { issuer } : {}),
    ...(accountName ? { accountName: accountName.slice(0, 200) } : {}),
    algorithm,
    digits,
    period,
  }
}

/**
 * Normalize either an `otpauth://` URI string, a bare Base32 secret string,
 * or a TOTP config object `{ secret?, otpauthUri?, issuer?, algorithm?, digits?, period? }`.
 */
export function normalizeTotpConfig(input) {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (/^otpauth:\/\//i.test(trimmed)) {
      const parsed = parseOtpauthUri(trimmed)
      return {
        secret: parsed.secret,
        ...(parsed.issuer ? { issuer: parsed.issuer } : {}),
        algorithm: parsed.algorithm,
        digits: parsed.digits,
        period: parsed.period,
      }
    }
    return {
      secret: normalizeBase32Secret(trimmed),
      algorithm: DEFAULT_TOTP_ALGORITHM,
      digits: DEFAULT_TOTP_DIGITS,
      period: DEFAULT_TOTP_PERIOD,
    }
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid TOTP configuration.')
  }
  const base = typeof input.otpauthUri === 'string' && input.otpauthUri.trim() !== ''
    ? parseOtpauthUri(input.otpauthUri)
    : {}
  const rawSecret = typeof input.secret === 'string' && input.secret.trim() !== ''
    ? input.secret
    : base.secret
  if (!rawSecret) {
    throw new Error('TOTP configuration requires a secret or otpauth:// URI.')
  }
  const secret = normalizeBase32Secret(rawSecret)
  const issuer = String(input.issuer ?? base.issuer ?? '').trim().slice(0, 120)
  const algorithm = normalizeTotpAlgorithm(input.algorithm ?? base.algorithm)
  const digits = normalizeTotpDigits(input.digits ?? base.digits)
  const period = normalizeTotpPeriod(input.period ?? base.period)
  return {
    secret,
    ...(issuer ? { issuer } : {}),
    algorithm,
    digits,
    period,
  }
}
