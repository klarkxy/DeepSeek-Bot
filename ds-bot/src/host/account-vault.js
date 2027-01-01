// Account Vault: unified Account model (password / OAuth / magic_link with generic
// parentAccountId derivation tree), cryptographically random password generator,
// 4-state per-(botId, site) signup approval policy, single multi-action `vault_account`
// tool (0 new systemPrompt sections), host-only blind credential resolution for the
// browser worker, and HTTP channel routes for Settings -> Tools -> Secrets & Accounts.
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { generateTotp, generateTotpForBlindFill, normalizeTotpConfig } from './totp.js'
import { createTrackedMap } from './live-versions.js'
import { output } from './tools.js'
import { MIN_VALUE } from './secrets.js'

export const ACCOUNT_AUTH_METHODS = Object.freeze(['password', 'oauth', 'magic_link'])
export const ACCOUNT_OWNERS = Object.freeze(['agent', 'user'])
export const ACCOUNT_STATUSES = Object.freeze(['pending_signup', 'active', 'disabled'])
export const SIGNUP_CHOICES = Object.freeze(['allow-once', 'always-allow', 'deny-once', 'always-deny'])
export const CREDENTIAL_FIELDS = Object.freeze(['username', 'password', 'totp', 'recovery_code'])

const AUTH_METHOD_SET = new Set(ACCOUNT_AUTH_METHODS)
const OWNER_SET = new Set(ACCOUNT_OWNERS)
const STATUS_SET = new Set(ACCOUNT_STATUSES)
const SIGNUP_CHOICE_SET = new Set(SIGNUP_CHOICES)
const CREDENTIAL_FIELD_SET = new Set(CREDENTIAL_FIELDS)

const MAX_LABEL_LENGTH = 120
const MAX_IDENTIFIER_LENGTH = 300
const MAX_ORIGINS = 16
const MAX_PASSWORD_LENGTH = 1024
const MAX_PASSWORD_HISTORY = 50
const MAX_RECOVERY_CODES = 64
const MAX_RECOVERY_CODE_LENGTH = 128
const DEFAULT_PASSWORD_LENGTH = 20
const MIN_GENERATED_PASSWORD_LENGTH = 8
const MAX_GENERATED_PASSWORD_LENGTH = 128
const USED_SAVE_MS = 5000
const RECOVERY_RESERVATION_TTL_MS = 2 * 60 * 1000

const VAULT_LOCKED_MESSAGE = 'The secrets store is locked. Unlock it in Settings → Secrets, or start DS Bot with DS_BOT_SECRETS_PASSPHRASE_FILE set to a file that holds the passphrase.'

const CHAR_CLASSES = Object.freeze({
  lower: 'abcdefghijklmnopqrstuvwxyz',
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  digits: '0123456789',
  symbols: '!@#$%^&*()-_=+[]{}|;:,.<>?',
})

const CLASS_ALIASES = Object.freeze({
  lower: 'lower',
  lowercase: 'lower',
  upper: 'upper',
  uppercase: 'upper',
  digit: 'digits',
  digits: 'digits',
  number: 'digits',
  numbers: 'digits',
  symbol: 'symbols',
  symbols: 'symbols',
  special: 'symbols',
})

const codedError = (code, message) => Object.assign(new Error(message), { code })

const isLoopbackHost = (hostname) => {
  const host = String(hostname ?? '').toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

const isValidHostName = (hostname) => {
  if (typeof hostname !== 'string' || hostname.length === 0 || hostname.length > 253) return false
  if (hostname.includes('*') || /\s/.test(hostname)) return false
  if (isLoopbackHost(hostname)) return true
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) {
    return hostname.split('.').every(part => Number(part) >= 0 && Number(part) <= 255)
  }
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return /^\[[0-9a-f:]+\]$/i.test(hostname)
  }
  // Domain label validation (allows single-label intranet hostnames and standard FQDNs).
  const labels = hostname.split('.')
  return labels.every(label => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))
}

/**
 * Normalize one origin/domain binding entry for `account.origins`.
 * - Standard HTTPS URLs (default port 443) collapse to lowercase hostname (`github.com`).
 * - Explicit `http://` or non-default ports keep exact origin (`http://127.0.0.1:4321`,
 *   `https://example.com:8443`) so insecure or alternate-port bindings stay explicit.
 * - Bare `hostname` or `hostname:port` entries are validated and lowercased.
 * - Rejects `data:`, `javascript:`, `file:`, `blob:`, `about:`, wildcards, and credentials.
 */
export function normalizeOriginEntry(raw) {
  if (typeof raw !== 'string') throw codedError('bot/invalid', 'Origin must be a non-empty string.')
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 512) {
    throw codedError('bot/invalid', 'Origin must be a non-empty domain or HTTP(S) URL.')
  }
  if (/[\s*]/.test(trimmed) || [...trimmed].some(ch => { const c = ch.charCodeAt(0); return c <= 0x1f || c === 0x7f })) {
    throw codedError('bot/invalid', `Invalid origin "${trimmed}".`)
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let url
    try {
      url = new URL(trimmed)
    } catch {
      throw codedError('bot/invalid', `Invalid origin URL "${trimmed}".`)
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw codedError('bot/invalid', `Unsupported origin protocol "${url.protocol}". Only http: and https: are allowed.`)
    }
    if (url.username !== '' || url.password !== '') {
      throw codedError('bot/invalid', 'Origin URL must not include embedded credentials.')
    }
    const hostname = url.hostname.toLowerCase()
    if (!isValidHostName(hostname)) {
      throw codedError('bot/invalid', `Invalid origin hostname "${hostname}".`)
    }
    if (url.protocol === 'https:' && url.port === '') {
      return hostname
    }
    return `${url.protocol}//${url.host.toLowerCase()}`
  }
  // Reject non-URL schemes such as `data:...`, `javascript:...`, `about:blank`, `mailto:...`.
  if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(trimmed)) {
    throw codedError('bot/invalid', `Unsupported origin "${trimmed}".`)
  }
  let url
  try {
    url = new URL(`https://${trimmed}`)
  } catch {
    throw codedError('bot/invalid', `Invalid origin "${trimmed}".`)
  }
  if (url.username !== '' || url.password !== '') {
    throw codedError('bot/invalid', 'Origin must not include embedded credentials.')
  }
  const hostname = url.hostname.toLowerCase()
  if (!isValidHostName(hostname)) {
    throw codedError('bot/invalid', `Invalid origin hostname "${hostname}".`)
  }
  return url.port ? `${hostname}:${url.port}` : hostname
}

export function normalizeOrigins(raw, { required = true } = {}) {
  let list
  if (Array.isArray(raw)) {
    list = raw
  } else if (typeof raw === 'string') {
    list = raw.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean)
  } else if (raw === undefined || raw === null) {
    list = []
  } else {
    throw codedError('bot/invalid', 'Origins must be a list of domains or URLs.')
  }
  const normalized = []
  const seen = new Set()
  for (const item of list) {
    const entry = normalizeOriginEntry(String(item ?? ''))
    if (!seen.has(entry)) {
      seen.add(entry)
      normalized.push(entry)
    }
  }
  if (required && normalized.length === 0) {
    throw codedError('bot/invalid', 'At least one valid domain or origin is required.')
  }
  if (normalized.length > MAX_ORIGINS) {
    throw codedError('bot/invalid', `An account can bind at most ${MAX_ORIGINS} origins.`)
  }
  return normalized
}

export function siteKeyOfOrigin(originEntry) {
  const normalized = normalizeOriginEntry(originEntry)
  // Keep explicit `http://` distinct so an HTTPS rule for `example.com` never auto-approves `http://example.com`.
  if (normalized.startsWith('http://')) return normalized
  if (normalized.startsWith('https://')) return new URL(normalized).host.toLowerCase()
  return normalized.toLowerCase()
}

function parseCandidateOrigin(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed)) return null
  let url
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username !== '' || url.password !== '') return null
  const hostname = url.hostname.toLowerCase()
  if (!isValidHostName(hostname)) return null
  return {
    protocol: url.protocol,
    hostname,
    port: url.port,
    host: url.host.toLowerCase(),
    origin: url.origin.toLowerCase(),
  }
}

/**
 * Strict Layer-1 origin verification: matches a live browser `pageOrigin` or
 * `frameOrigin` against an account's `origins[]`.
 * - Rejects `data:`, `javascript:`, `file:`, `blob:`, `about:`, `null`, and invalid URLs.
 * - Bare host bindings (`example.com`, `localhost`, `localhost:3000`) ALWAYS require `https:`,
 *   exact hostname match (no implicit wildcard subdomains), and exact port (default port 443
 *   when no port is specified).
 * - Plaintext `http://` (including loopback dev servers) ALWAYS requires an explicit
 *   `http://...` origin binding (`http://localhost`, `http://localhost:3000`, `http://127.0.0.1:4321`).
 */
export function originMatchesAccount(candidateOrigin, accountOrigins) {
  const candidate = parseCandidateOrigin(candidateOrigin)
  if (candidate === null || !Array.isArray(accountOrigins) || accountOrigins.length === 0) return false
  for (const rawBound of accountOrigins) {
    if (typeof rawBound !== 'string' || rawBound === '') continue
    const bound = rawBound.trim().toLowerCase()
    if (bound.startsWith('http://') || bound.startsWith('https://')) {
      const boundParsed = parseCandidateOrigin(bound)
      if (boundParsed !== null && candidate.origin === boundParsed.origin) return true
      continue
    }
    if (candidate.protocol !== 'https:') {
      continue
    }
    const hasExplicitPort = bound.startsWith('[')
      ? /\]:\d+$/.test(bound)
      : /:\d+$/.test(bound)
    if (hasExplicitPort) {
      if (candidate.host === bound) return true
    } else if (candidate.hostname === bound && candidate.port === '') {
      return true
    }
  }
  return false
}

/**
 * Cryptographically unbiased random password generator using `crypto.randomInt`.
 */
export function generatePassword(policy = {}) {
  const opts = policy && typeof policy === 'object' ? policy : {}
  const length = opts.length === undefined
    ? DEFAULT_PASSWORD_LENGTH
    : (typeof opts.length === 'number' ? Math.trunc(opts.length) : Number.parseInt(String(opts.length), 10))
  if (!Number.isInteger(length) || length < MIN_GENERATED_PASSWORD_LENGTH || length > MAX_GENERATED_PASSWORD_LENGTH) {
    throw codedError('bot/invalid', `Password length must be an integer between ${MIN_GENERATED_PASSWORD_LENGTH} and ${MAX_GENERATED_PASSWORD_LENGTH}.`)
  }
  const allowSymbols = opts.symbols !== false
  let requiredClasses
  if (Array.isArray(opts.requireClasses) && opts.requireClasses.length > 0) {
    const seen = new Set()
    requiredClasses = []
    for (const rawName of opts.requireClasses) {
      const key = CLASS_ALIASES[String(rawName ?? '').trim().toLowerCase()]
      if (key === undefined) {
        throw codedError('bot/invalid', `Unknown password character class "${String(rawName)}". Expected lower, upper, digits, or symbols.`)
      }
      if (key === 'symbols' && opts.symbols === false) {
        throw codedError('bot/invalid', 'Cannot require symbols when symbols is false.')
      }
      if (!seen.has(key)) {
        seen.add(key)
        requiredClasses.push(key)
      }
    }
  } else {
    requiredClasses = allowSymbols
      ? ['lower', 'upper', 'digits', 'symbols']
      : ['lower', 'upper', 'digits']
  }
  if (requiredClasses.length > length) {
    throw codedError('bot/invalid', 'Password length is too short for the requested required classes.')
  }
  const poolClasses = allowSymbols
    ? [...new Set(['lower', 'upper', 'digits', 'symbols', ...requiredClasses])]
    : [...new Set(['lower', 'upper', 'digits', ...requiredClasses])]
  const pool = poolClasses.map(key => CHAR_CLASSES[key]).join('')

  const chars = []
  for (const cls of requiredClasses) {
    const alphabet = CHAR_CLASSES[cls]
    chars.push(alphabet[randomInt(0, alphabet.length)])
  }
  while (chars.length < length) {
    chars.push(pool[randomInt(0, pool.length)])
  }
  // Fisher-Yates shuffle with unbiased crypto.randomInt so required characters do not cluster at the start.
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(0, i + 1)
    const tmp = chars[i]
    chars[i] = chars[j]
    chars[j] = tmp
  }
  return chars.join('')
}

function cleanRecoveryCodes(raw) {
  let items
  if (Array.isArray(raw)) {
    items = raw
  } else if (typeof raw === 'string') {
    items = raw.split(/[\r\n,]+/)
  } else {
    throw codedError('bot/invalid', 'Recovery codes must be a list of strings.')
  }
  const seen = new Set()
  const out = []
  for (const item of items) {
    const text = String(item ?? '').trim()
    if (text === '') continue
    if (text.includes('\0')) throw codedError('bot/invalid', 'Recovery codes cannot contain null bytes.')
    if (text.length < MIN_VALUE) throw codedError('bot/invalid', `Recovery codes must have at least ${MIN_VALUE} characters.`)
    if (text.length > MAX_RECOVERY_CODE_LENGTH) {
      throw codedError('bot/invalid', `Recovery codes can have at most ${MAX_RECOVERY_CODE_LENGTH} characters.`)
    }
    if (!seen.has(text)) {
      seen.add(text)
      out.push(text)
    }
    if (out.length > MAX_RECOVERY_CODES) {
      throw codedError('bot/invalid', `An account can store at most ${MAX_RECOVERY_CODES} recovery codes.`)
    }
  }
  return out
}

function cleanPasswordValue(raw) {
  if (typeof raw !== 'string') throw codedError('bot/invalid', 'Password must be a string.')
  if (raw.includes('\0')) throw codedError('bot/invalid', 'Password cannot contain null bytes.')
  if (raw.trim().length < MIN_VALUE) throw codedError('bot/invalid', `Password must have at least ${MIN_VALUE} characters.`)
  if (raw.length > MAX_PASSWORD_LENGTH) {
    throw codedError('bot/invalid', `Password can have at most ${MAX_PASSWORD_LENGTH} characters.`)
  }
  return raw
}

function cleanLabel(raw, fallback = '') {
  const value = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_LENGTH)
  return value || String(fallback).slice(0, MAX_LABEL_LENGTH)
}

function cleanIdentifier(raw) {
  return String(raw ?? '').trim().slice(0, MAX_IDENTIFIER_LENGTH)
}

function cleanAuthMethod(raw, fallback = 'password') {
  if (raw === undefined || raw === null || raw === '') return fallback
  const value = String(raw).trim().toLowerCase()
  if (!AUTH_METHOD_SET.has(value)) {
    throw codedError('bot/invalid', `authMethod must be one of: ${ACCOUNT_AUTH_METHODS.join(', ')}.`)
  }
  return value
}

function cleanOwner(raw, fallback = 'user') {
  if (raw === undefined || raw === null || raw === '') return fallback
  const value = String(raw).trim().toLowerCase()
  if (!OWNER_SET.has(value)) {
    throw codedError('bot/invalid', `owner must be one of: ${ACCOUNT_OWNERS.join(', ')}.`)
  }
  return value
}

function cleanStatus(raw, fallback = 'active') {
  if (raw === undefined || raw === null || raw === '') return fallback
  const value = String(raw).trim().toLowerCase()
  if (!STATUS_SET.has(value)) {
    throw codedError('bot/invalid', `status must be one of: ${ACCOUNT_STATUSES.join(', ')}.`)
  }
  return value
}

function wouldCreateParentCycle(accountList, accountId, parentAccountId) {
  if (!parentAccountId) return false
  if (accountId && parentAccountId === accountId) return true
  const byId = new Map(accountList.map(acc => [acc.id, acc]))
  const seen = new Set(accountId ? [accountId] : [])
  let cur = parentAccountId
  while (cur) {
    if (seen.has(cur)) return true
    seen.add(cur)
    cur = byId.get(cur)?.parentAccountId ?? null
  }
  return false
}

/**
 * Strip all credential plaintexts from an Account record, returning only
 * metadata safe for Settings UI and non-privileged views.
 */
export function accountPublicView(account, pendingLastUsedAt) {
  const creds = account?.credentials ?? {}
  const lastUsedAt = Math.max(
    Number.isFinite(account?.lastUsedAt) ? account.lastUsedAt : 0,
    Number.isFinite(pendingLastUsedAt) ? pendingLastUsedAt : 0,
  )
  const hasTotp = typeof creds.totp?.secret === 'string' && creds.totp.secret.length > 0
  const recoveryCodesCount = Array.isArray(creds.recoveryCodes) ? creds.recoveryCodes.length : 0
  const passwordHistoryCount = Array.isArray(creds.passwordHistory) ? creds.passwordHistory.length : 0
  return {
    id: account.id,
    label: account.label ?? '',
    origins: Array.isArray(account.origins) ? [...account.origins] : [],
    identifier: account.identifier ?? '',
    authMethod: account.authMethod ?? 'password',
    parentAccountId: account.parentAccountId ?? null,
    owner: account.owner ?? 'user',
    scope: account.scope === 'all' ? 'all' : (Array.isArray(account.scope) ? [...account.scope] : []),
    status: account.status ?? 'active',
    createdBy: account.createdBy ?? null,
    createdAt: Number(account.createdAt) || 0,
    updatedAt: Number(account.updatedAt) || 0,
    ...(lastUsedAt > 0 ? { lastUsedAt } : {}),
    hasPassword: typeof creds.password === 'string' && creds.password.length > 0,
    passwordHistoryCount,
    hasTotp,
    ...(hasTotp ? {
      totpMeta: {
        ...(creds.totp.issuer ? { issuer: creds.totp.issuer } : {}),
        algorithm: creds.totp.algorithm ?? 'SHA1',
        digits: creds.totp.digits ?? 6,
        period: creds.totp.period ?? 30,
      },
    } : {}),
    recoveryCodesCount,
    hasRecoveryCodes: recoveryCodesCount > 0,
  }
}

/** @type {WeakMap<object, any>} */
const controllers = new WeakMap()

export function install(rt) {
  const { ctx } = rt
  const storage = () => rt.vaultStorage

  /** @type {Map<string, { id: string, botId: string, sessionId: string, roomId?: string, callId?: string, activityTurn?: number, site: string, sites: string[], origins: string[], identifier?: string, label?: string, parentAccountId?: string | null, authMethod: string, at: number, answering?: boolean, resolve: (res: { choice: string }) => void }>} */
  const pendingSignupAsks = createTrackedMap(() => rt.bumpLive?.('vaultSignupAsks'))
  /** @type {Map<string, { id: string, botId: string, accountId: string, code: string, createdAt: number, finalizing?: boolean }>} */
  const pendingRecoveryReservations = new Map()
  /** @type {Map<string, number>} */
  const pendingLastUsed = new Map()
  let lastUsedTimer = null
  let disposed = false

  const pruneExpiredRecoveryReservations = (now = Date.now(), preserveId = null) => {
    for (const [id, reservation] of pendingRecoveryReservations) {
      if (reservation.finalizing === true || id === preserveId) continue
      if (now - reservation.createdAt > RECOVERY_RESERVATION_TTL_MS) {
        pendingRecoveryReservations.delete(id)
      }
    }
  }

  const executionIds = (exec) => {
    const ids = []
    for (const id of [exec?.agent?.session?.header?.id, exec?.agent?.session?.id, exec?.agent?.id]) {
      if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id)
    }
    return ids
  }

  const resolveBotId = (exec) => {
    for (const id of executionIds(exec)) {
      const botId = rt.selfOf?.(id)
      if (botId !== undefined) return botId
    }
    return undefined
  }

  const resolveExecutionContext = (exec) => {
    const ids = executionIds(exec)
    const groupId = ids.find(id => rt.isGroupSession?.(id) === true
      || rt.groupOwners?.has(id) === true
      || rt.roomOwners?.has(id) === true
      || rt.taskOwners?.get(id)?.roomId !== undefined
      || rt.pastOwners?.get(id)?.roomId !== undefined)
    const taskId = ids.find(id => rt.taskOwners?.has(id) === true)
    const liveId = ids.find(id => rt.live?.has(id) === true)
    const ownerId = ids.find(id => rt.selfOf?.(id) !== undefined)
    const sessionId = groupId ?? taskId ?? liveId ?? ownerId ?? ids[0]
    let roomId
    for (const id of ids) {
      const candidate = storage()?.groupRoomOf?.(id) ?? rt.groupOwners?.get(id)?.roomId
        ?? rt.roomOwners?.get(id) ?? rt.workerOwners?.get(id)?.roomId
        ?? rt.taskOwners?.get(id)?.roomId ?? rt.pastOwners?.get(id)?.roomId
      if (typeof candidate === 'string' && candidate !== '') {
        roomId = candidate
        break
      }
    }
    const activityTurn = liveId !== undefined ? rt.live?.get(liveId)?.turn : undefined
    return {
      sessionId,
      inGroup: groupId !== undefined || roomId !== undefined,
      isTask: taskId !== undefined,
      roomId,
      activityTurn,
    }
  }

  const isPrivateBotAccount = (account) => (
    account?.owner === 'agent'
    && typeof account.createdBy === 'string'
    && account.createdBy !== ''
    // A deleted creator can no longer be checked for privacy. Keep its accounts isolated.
    && (rt.botOf?.(account.createdBy) == null || rt.botOf(account.createdBy).private === true)
  )

  const canAccessAccount = (account, botId) => {
    if (!account || typeof botId !== 'string' || botId === '') return false
    if (rt.botOf?.(botId) === undefined) return false
    // Private Bot isolation: agent-created accounts of a Private Bot stay closed to every other Bot.
    if (isPrivateBotAccount(account) && account.createdBy !== botId) return false
    return account.scope === 'all' || (Array.isArray(account.scope) && account.scope.includes(botId))
  }

  const cleanScope = (raw, { existing } = {}) => {
    if (raw === 'all') {
      if (existing && isPrivateBotAccount(existing)) {
        throw codedError('bot/refused', 'Accounts created by a private Bot cannot be shared with other Bots.')
      }
      return 'all'
    }
    if (!Array.isArray(raw)) {
      throw codedError('bot/invalid', 'Choose every Bot ("all") or a list of Bot ids.')
    }
    const cleaned = [...new Set(raw.filter(id => typeof id === 'string' && rt.botOf?.(id) !== undefined))]
    if (existing && isPrivateBotAccount(existing) && cleaned.some(id => id !== existing.createdBy)) {
      throw codedError('bot/refused', 'Accounts created by a private Bot cannot be shared with other Bots.')
    }
    return cleaned
  }

  const assertUnlocked = () => {
    const st = storage()
    if (!st) throw new Error('Account vault storage is unavailable.')
    if (st.isLocked()) throw new Error(VAULT_LOCKED_MESSAGE)
    if (st.isBlocked()) throw new Error('The secrets file is unreadable; fix or move it and reload.')
  }

  // Serialized atomic mutation with safe rollback if secrets.json persistence fails.
  const mutateVault = (fn) => storage().mutate(async () => {
    await storage().load()
    assertUnlocked()
    const prevAccounts = storage().getAccounts()
    const prevRules = storage().getSignupRules()
    const genBefore = storage().getGeneration?.()
    let accountsTouched = false
    let rulesTouched = false
    let nextAccounts = prevAccounts
    let nextRules = prevRules
    const result = await fn({
      accounts: prevAccounts,
      signupRules: prevRules,
      setAccounts(updated) {
        nextAccounts = updated
        accountsTouched = true
      },
      setSignupRules(updated) {
        nextRules = updated
        rulesTouched = true
      },
    })
    if (!accountsTouched && !rulesTouched) return result
    if (accountsTouched) storage().setAccounts(nextAccounts)
    if (rulesTouched) storage().setSignupRules(nextRules)
    try {
      await storage().persist()
    } catch (error) {
      if (genBefore === undefined || storage().getGeneration?.() === genBefore) {
        if (accountsTouched) storage().setAccounts(prevAccounts)
        if (rulesTouched) storage().setSignupRules(prevRules)
      }
      throw error
    }
    rt.secretsChanged?.()
    return result
  })

  const flushLastUsed = () => {
    lastUsedTimer = null
    if (disposed || pendingLastUsed.size === 0) return
    const st = storage()
    if (!st || st.isLocked() || st.isBlocked() || rt.readOnly?.() !== undefined) return
    const batch = new Map(pendingLastUsed)
    pendingLastUsed.clear()
    void mutateVault(({ accounts, setAccounts }) => {
      let changed = false
      const updated = accounts.map(acc => {
        const ts = batch.get(acc.id)
        if (ts === undefined || (acc.lastUsedAt ?? 0) >= ts) return acc
        changed = true
        return { ...acc, lastUsedAt: ts }
      })
      if (changed) setAccounts(updated)
    }).catch(() => {})
  }

  const noteAccountUsed = (accountId) => {
    pendingLastUsed.set(accountId, Date.now())
    if (lastUsedTimer !== null || disposed) return
    lastUsedTimer = setTimeout(flushLastUsed, USED_SAVE_MS)
    lastUsedTimer.unref?.()
  }

  const publicAskOf = (ask) => ({
    id: ask.id,
    botId: ask.botId,
    sessionId: ask.sessionId,
    ...(ask.roomId !== undefined ? { roomId: ask.roomId } : {}),
    ...(ask.callId !== undefined ? { callId: ask.callId } : {}),
    site: ask.site,
    origins: [...ask.origins],
    ...(ask.identifier ? { identifier: ask.identifier } : {}),
    ...(ask.label ? { label: ask.label } : {}),
    ...(ask.parentAccountId ? { parentAccountId: ask.parentAccountId } : {}),
    authMethod: ask.authMethod,
    at: ask.at,
  })

  const vaultSignupAsksView = () => Object.fromEntries(
    [...pendingSignupAsks.values()].map(ask => [ask.id, publicAskOf(ask)]),
  )

  async function answerVaultSignupAsk(askId, choice) {
    const normalizedChoice = String(choice ?? '').trim()
    if (!SIGNUP_CHOICE_SET.has(normalizedChoice)) {
      throw codedError('bot/invalid', `choice must be one of: ${SIGNUP_CHOICES.join(', ')}.`)
    }
    const key = String(askId ?? '')
    const ask = pendingSignupAsks.get(key)
    if (ask === undefined || ask.answering === true) {
      throw codedError('bot/stale', 'This signup approval request is no longer open.')
    }
    ask.answering = true
    if (normalizedChoice === 'always-allow' || normalizedChoice === 'always-deny') {
      const decision = normalizedChoice === 'always-allow' ? 'allow' : 'deny'
      try {
        await mutateVault(({ signupRules, setSignupRules }) => {
          // Check cancellation inside the serialized mutation right before writing so a
          // cancellation before commit aborts with bot/stale without persisting any rule.
          if (pendingSignupAsks.get(key) !== ask) {
            throw codedError('bot/stale', 'This signup approval request is no longer open.')
          }
          const now = Date.now()
          const siteSet = new Set(ask.sites)
          const next = signupRules.filter(rule => !(rule.botId === ask.botId && siteSet.has(rule.site)))
          for (const site of ask.sites) {
            const existing = signupRules.find(rule => rule.botId === ask.botId && rule.site === site)
            next.push({
              id: existing?.id ?? `rule_${randomBytes(6).toString('hex')}`,
              botId: ask.botId,
              site,
              decision,
              createdAt: existing?.createdAt ?? now,
              updatedAt: now,
            })
          }
          setSignupRules(next)
          return next
        })
      } catch (error) {
        if (pendingSignupAsks.get(key) === ask) {
          ask.answering = false
        }
        throw error
      }
    }
    // Once a persistent rule has committed, never throw bot/stale even if cancellation
    // raced during disk persistence; settle the ask if it is still open.
    if (pendingSignupAsks.get(key) === ask) {
      pendingSignupAsks.delete(key)
      rt.inboxChanged?.()
      ask.resolve({ choice: normalizedChoice })
    }
  }

  const cancelPendingAsk = (ask) => {
    if (!pendingSignupAsks.has(ask.id)) return false
    pendingSignupAsks.delete(ask.id)
    rt.inboxChanged?.()
    ask.resolve({ choice: 'cancelled' })
    return true
  }

  /**
   * Evaluate the 4-state signup policy for `(botId, origins)`:
   * - If any site has `always-deny` -> hard-reject immediately without showing a card.
   * - If every site has `always-allow` -> proceed without showing a card.
   * - Otherwise -> display a 4-state approval card and await the user's choice.
   */
  async function authorizeSites({ botId, sessionId, isTask = false, roomId, callId, activityTurn, origins, identifier, label, parentAccountId, authMethod, signal }) {
    const sites = [...new Set(origins.map(siteKeyOfOrigin))]
    const rules = storage().getSignupRules()
    const deniedSites = sites.filter(site => rules.some(rule => rule.botId === botId && rule.site === site && rule.decision === 'deny'))
    if (deniedSites.length > 0) {
      return {
        allowed: false,
        reason: `Account signup on ${deniedSites.join(', ')} is permanently denied by rule. Do not attempt again unless the user removes the rule in Settings → Secrets.`,
      }
    }
    const unapprovedSites = sites.filter(site => !rules.some(rule => rule.botId === botId && rule.site === site && rule.decision === 'allow'))
    if (unapprovedSites.length === 0) {
      return { allowed: true }
    }
    if (isTask || rt.taskOwners?.has(sessionId)) {
      return {
        allowed: false,
        reason: `Background tasks cannot show signup approval cards directly. Report back to your own chat so the user can approve signup on ${unapprovedSites.join(', ')}.`,
      }
    }
    if (signal?.aborted) {
      return { allowed: false, reason: 'Signup approval was cancelled. No account was created.' }
    }
    const id = randomUUID()
    const decision = await new Promise((resolve) => {
      const ask = {
        id,
        botId,
        sessionId,
        ...(roomId !== undefined ? { roomId } : {}),
        ...(callId ? { callId } : {}),
        ...(activityTurn !== undefined ? { activityTurn } : {}),
        site: unapprovedSites.join(', '),
        sites: unapprovedSites,
        origins: [...origins],
        ...(identifier ? { identifier } : {}),
        ...(label ? { label } : {}),
        ...(parentAccountId ? { parentAccountId } : {}),
        authMethod,
        at: Date.now(),
        resolve,
      }
      pendingSignupAsks.set(id, ask)
      const onAbort = () => cancelPendingAsk(ask)
      signal?.addEventListener?.('abort', onAbort, { once: true })
      const origResolve = ask.resolve
      ask.resolve = (res) => {
        signal?.removeEventListener?.('abort', onAbort)
        origResolve(res)
      }
      rt.inboxChanged?.()
      if (roomId !== undefined) rt.yieldRoomTurn?.(sessionId)
    })
    if (decision.choice === 'allow-once' || decision.choice === 'always-allow') {
      return { allowed: true, choice: decision.choice }
    }
    if (decision.choice === 'always-deny') {
      return {
        allowed: false,
        reason: `The user permanently denied account signup on ${unapprovedSites.join(', ')}. Do not attempt again unless the user removes the rule in Settings → Secrets.`,
      }
    }
    if (decision.choice === 'deny-once') {
      return {
        allowed: false,
        reason: `The user denied this account signup request for ${unapprovedSites.join(', ')}. Do not create an account on this site unless the user asks.`,
      }
    }
    return { allowed: false, reason: 'Signup approval was cancelled. No account was created.' }
  }

  // --- Host-only resolution APIs for @browser-blind ---

  async function vaultAccountsForOrigin(botId, origin) {
    if (typeof botId !== 'string' || botId === '' || typeof origin !== 'string' || origin === '') return []
    const st = storage()
    if (!st) return []
    await st.load()
    if (st.isLocked() || st.isBlocked()) return []
    const allAccounts = st.getAccounts()
    const byId = new Map(allAccounts.map(acc => [acc.id, acc]))
    const matched = []
    for (const account of allAccounts) {
      if (account.status === 'disabled') continue
      if (!canAccessAccount(account, botId)) continue
      if (!originMatchesAccount(origin, account.origins)) continue
      const rawParent = account.parentAccountId ? byId.get(account.parentAccountId) : undefined
      const parent = rawParent && rawParent.status !== 'disabled' && canAccessAccount(rawParent, botId)
        ? {
            id: rawParent.id,
            label: rawParent.label ?? '',
            identifier: rawParent.identifier ?? '',
            origins: [...rawParent.origins],
            authMethod: rawParent.authMethod ?? 'password',
          }
        : undefined
      matched.push({
        id: account.id,
        label: account.label ?? '',
        identifier: account.identifier ?? '',
        origins: [...account.origins],
        authMethod: account.authMethod ?? 'password',
        parentAccountId: parent?.id ?? null,
        status: account.status ?? 'active',
        hasPassword: typeof account.credentials?.password === 'string' && account.credentials.password.length > 0,
        hasTotp: typeof account.credentials?.totp?.secret === 'string' && account.credentials.totp.secret.length > 0,
        hasRecoveryCodes: Array.isArray(account.credentials?.recoveryCodes) && account.credentials.recoveryCodes.length > 0,
        ...(parent ? { parent } : {}),
      })
    }
    return matched
  }

  async function vaultResolveCredential({ botId, accountId, field, pageOrigin, frameOrigin, signal } = {}) {
    if (rt.inScheduledCheck?.()) return { ok: false, code: 'forbidden', message: 'Scheduled checks cannot fill vault credentials.' }
    const st = storage()
    if (!st) return { ok: false, code: 'vault_unavailable', message: 'Account vault storage is unavailable.' }
    await st.load()
    if (signal?.aborted) {
      return { ok: false, code: 'aborted', message: 'Credential resolution was cancelled.' }
    }
    if (st.isLocked()) return { ok: false, code: 'vault_locked', message: VAULT_LOCKED_MESSAGE }
    if (st.isBlocked()) return { ok: false, code: 'vault_unavailable', message: 'The secrets vault is unavailable.' }
    if (typeof botId !== 'string' || rt.botOf?.(botId) === undefined) {
      return { ok: false, code: 'forbidden', message: 'Only Bots on the team can resolve vault credentials.' }
    }
    if (!CREDENTIAL_FIELD_SET.has(field)) {
      return { ok: false, code: 'invalid_field', message: `Unsupported credential field "${String(field)}".` }
    }
    const account = st.getAccounts().find(acc => acc.id === accountId)
    if (account === undefined) {
      return { ok: false, code: 'not_found', message: 'Account not found.' }
    }
    if (!canAccessAccount(account, botId)) {
      return { ok: false, code: 'forbidden', message: 'This Bot is not authorized to use this account.' }
    }
    if (account.status === 'disabled') {
      return { ok: false, code: 'account_disabled', message: 'This account is disabled.' }
    }
    // Layer 1 defense: BOTH top-level pageOrigin AND target frameOrigin must strictly match account.origins.
    if (!originMatchesAccount(pageOrigin, account.origins) || !originMatchesAccount(frameOrigin, account.origins)) {
      return {
        ok: false,
        code: 'origin_mismatch',
        message: 'Current page origin or frame origin does not match the domains bound to this account.',
      }
    }
    const creds = account.credentials ?? {}
    let value
    if (field === 'username') {
      if (typeof account.identifier !== 'string' || account.identifier.trim() === '') {
        return { ok: false, code: 'missing_credential', message: 'No username or identifier is saved on this account.' }
      }
      value = account.identifier
    } else if (field === 'password') {
      if (typeof creds.password !== 'string' || creds.password.trim().length < MIN_VALUE) {
        return { ok: false, code: 'missing_credential', message: 'No password is saved on this account.' }
      }
      value = creds.password
    } else if (field === 'totp') {
      if (typeof creds.totp?.secret !== 'string' || creds.totp.secret.length === 0) {
        return { ok: false, code: 'missing_credential', message: 'No TOTP authenticator is configured on this account.' }
      }
      try {
        const computed = await generateTotpForBlindFill(creds.totp, { signal })
        value = computed.code
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted) {
          return { ok: false, code: 'aborted', message: 'TOTP computation was cancelled.' }
        }
        return { ok: false, code: 'totp_error', message: 'Could not compute a TOTP code for this account.' }
      }
      // Re-verify abort, vault lock/block state, account access/status, and origin binding
      // after the rollover sleep so credentials are never returned after revocation or lock.
      if (signal?.aborted) {
        return { ok: false, code: 'aborted', message: 'TOTP computation was cancelled.' }
      }
      if (st.isLocked()) return { ok: false, code: 'vault_locked', message: VAULT_LOCKED_MESSAGE }
      if (st.isBlocked()) return { ok: false, code: 'vault_unavailable', message: 'The secrets vault is unavailable.' }
      const latestAccount = st.getAccounts().find(acc => acc.id === accountId)
      if (latestAccount === undefined) {
        return { ok: false, code: 'not_found', message: 'Account not found.' }
      }
      if (!canAccessAccount(latestAccount, botId)) {
        return { ok: false, code: 'forbidden', message: 'This Bot is not authorized to use this account.' }
      }
      if (latestAccount.status === 'disabled') {
        return { ok: false, code: 'account_disabled', message: 'This account is disabled.' }
      }
      if (!originMatchesAccount(pageOrigin, latestAccount.origins) || !originMatchesAccount(frameOrigin, latestAccount.origins)) {
        return {
          ok: false,
          code: 'origin_mismatch',
          message: 'Current page origin or frame origin does not match the domains bound to this account.',
        }
      }
      if (typeof latestAccount.credentials?.totp?.secret !== 'string' || latestAccount.credentials.totp.secret.length === 0) {
        return { ok: false, code: 'missing_credential', message: 'No TOTP authenticator is configured on this account.' }
      }
    } else if (field === 'recovery_code') {
      if (signal?.aborted) {
        return { ok: false, code: 'aborted', message: 'Credential resolution was cancelled.' }
      }
      // Phase 1 of two-phase recovery code fill: reserve the first non-reserved code in
      // memory without mutating disk yet. The caller commits or rolls back via
      // `rt.vaultFinalizeCredential(botId, reservationId, { committed })` after `locator.fill()`.
      const readOnly = rt.readOnly?.()
      if (readOnly !== undefined) {
        return { ok: false, code: 'vault_read_only', message: readOnly }
      }
      pruneExpiredRecoveryReservations()
      const remaining = Array.isArray(creds.recoveryCodes)
        ? creds.recoveryCodes.filter(code => typeof code === 'string' && code.trim().length >= MIN_VALUE)
        : []
      const used = Array.isArray(creds.usedRecoveryCodes) ? creds.usedRecoveryCodes : []
      if (remaining.length === 0) {
        if (used.length > 0) {
          return {
            ok: false,
            code: 'recovery_codes_exhausted',
            message: 'All recovery codes for this account have already been used. Add fresh recovery codes in Settings → Secrets.',
          }
        }
        return { ok: false, code: 'missing_credential', message: 'No recovery codes are saved on this account.' }
      }
      const reservedForAccount = new Set()
      for (const entry of pendingRecoveryReservations.values()) {
        if (entry.accountId === account.id) reservedForAccount.add(entry.code)
      }
      const chosen = remaining.find(code => !reservedForAccount.has(code))
      if (chosen === undefined) {
        return {
          ok: false,
          code: 'recovery_codes_busy',
          message: 'All remaining recovery codes for this account are reserved by an in-flight fill.',
        }
      }
      const reservationId = `rres_${randomBytes(8).toString('hex')}`
      pendingRecoveryReservations.set(reservationId, {
        id: reservationId,
        botId,
        accountId: account.id,
        code: chosen,
        createdAt: Date.now(),
      })
      return { ok: true, value: chosen, accountId: account.id, field, reservationId }
    }
    noteAccountUsed(account.id)
    return { ok: true, value, accountId: account.id, field }
  }

  /**
   * Phase 2 of two-phase recovery code fill (Host-only; `botId` is bound strictly on
   * the Host side and never accepted from Worker IPC):
   * - `committed === false`: release the in-memory reservation without modifying storage.
   * - `committed === true`: atomically move the reserved code from `credentials.recoveryCodes`
   *   to `credentials.usedRecoveryCodes` via `mutateVault()` so spent codes stay redacted forever.
   */
  async function vaultFinalizeCredential(botId, reservationId, { committed = false } = {}) {
    if (typeof reservationId !== 'string' || reservationId === '') {
      pruneExpiredRecoveryReservations()
      return { ok: false, code: 'not_found', message: 'Recovery code reservation not found.' }
    }
    // Look up the reservation before pruning when committing so a legitimate fill
    // finalization after a long approval/submit wait is never dropped by the TTL sweeper.
    const reservation = pendingRecoveryReservations.get(reservationId)
    pruneExpiredRecoveryReservations(Date.now(), committed === true ? reservationId : null)
    if (reservation === undefined || reservation.finalizing === true) {
      return { ok: false, code: 'not_found', message: 'Recovery code reservation not found or expired.' }
    }
    if (typeof botId !== 'string' || botId !== reservation.botId) {
      return { ok: false, code: 'forbidden', message: 'This Bot is not authorized to finalize this credential reservation.' }
    }
    if (committed !== true) {
      pendingRecoveryReservations.delete(reservationId)
      return { ok: true, committed: false, accountId: reservation.accountId }
    }
    // Keep the entry reserved while `mutateVault()` is queued/flushing so a concurrent
    // `vaultResolveCredential(field: 'recovery_code')` cannot re-issue the committing code.
    reservation.finalizing = true
    try {
      return await mutateVault(({ accounts, setAccounts }) => {
        const idx = accounts.findIndex(acc => acc.id === reservation.accountId)
        if (idx === -1) return { ok: false, code: 'not_found', message: 'Account not found.' }
        const current = accounts[idx]
        const currentCreds = current.credentials ?? {}
        const remaining = Array.isArray(currentCreds.recoveryCodes) ? [...currentCreds.recoveryCodes] : []
        const used = Array.isArray(currentCreds.usedRecoveryCodes) ? [...currentCreds.usedRecoveryCodes] : []
        const codeIdx = remaining.indexOf(reservation.code)
        if (codeIdx !== -1) remaining.splice(codeIdx, 1)
        if (!used.includes(reservation.code)) used.push(reservation.code)
        const now = Date.now()
        const nextAccount = {
          ...current,
          updatedAt: now,
          lastUsedAt: now,
          credentials: {
            ...currentCreds,
            recoveryCodes: remaining,
            usedRecoveryCodes: used,
          },
        }
        const nextAccounts = [...accounts]
        nextAccounts[idx] = nextAccount
        setAccounts(nextAccounts)
        return { ok: true, committed: true, accountId: current.id, remainingCount: remaining.length }
      })
    } catch (error) {
      if (error?.code === 'bot/read-only') {
        return { ok: false, code: 'vault_read_only', message: error.message }
      }
      return { ok: false, code: 'vault_unavailable', message: error?.message ?? 'Could not finalize recovery code.' }
    } finally {
      pendingRecoveryReservations.delete(reservationId)
    }
  }

  // --- Multi-action Bot tool: `vault_account` (0 new systemPrompt sections) ---

  rt.teamTools.push(defineTool({
    name: 'vault_account',
    description: 'Manage blind website account handles (no secrets exposed). Actions: list, prepare (approval + blind password), confirm, update (agent accounts; cannot add origins), capture_totp, capture_recovery. Fill via browser_type credential.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'prepare', 'confirm', 'update', 'capture_totp', 'capture_recovery'],
      },
      accountId: { type: 'string', description: 'Account handle' },
      origins: { type: 'array', items: { type: 'string' }, description: 'Site origins (update cannot add)' },
      identifier: { type: 'string', description: 'Username/email' },
      label: { type: 'string' },
      authMethod: { type: 'string', enum: ACCOUNT_AUTH_METHODS },
      parentAccountId: { type: 'string', description: 'Parent handle' },
      passwordPolicy: {
        type: 'object',
        additionalProperties: false,
        properties: {
          length: { type: 'integer' },
          symbols: { type: 'boolean' },
          requireClasses: { type: 'array', items: { type: 'string' } },
        },
      },
      ref: { type: 'string', description: 'ARIA ref for capture_*' },
    },
    output,
    async execute(args, exec) {
      await rt.load?.()
      const st = storage()
      if (!st) return 'Account vault is unavailable.'
      await st.load()
      if (st.isLocked()) return VAULT_LOCKED_MESSAGE
      if (st.isBlocked()) return 'The secrets vault is currently unreadable.'
      const botId = resolveBotId(exec)
      const bot = botId === undefined ? undefined : rt.botOf?.(botId)
      if (bot === undefined) return 'Only Bots on the team can use vault_account.'

      const action = String(args?.action ?? '').trim()
      const groupSession = await st.executionGroup?.(exec)
      const context = resolveExecutionContext(exec)
      const { isTask, activityTurn } = context
      const sessionId = groupSession ?? context.sessionId
      const inGroup = groupSession !== undefined || context.inGroup
      const roomId = context.roomId ?? st.groupRoomOf?.(sessionId)

      if (action === 'list') {
        let filterOrigins = null
        if (args.origins !== undefined) {
          try {
            filterOrigins = normalizeOrigins(args.origins, { required: false })
          } catch (error) {
            return error.message
          }
        }
        const all = st.getAccounts()
        const visible = all.filter(acc => {
          if (!canAccessAccount(acc, botId)) return false
          if (filterOrigins && filterOrigins.length > 0) {
            return filterOrigins.some(want => {
              const wantSite = siteKeyOfOrigin(want)
              return acc.origins.some(bound => siteKeyOfOrigin(bound) === wantSite || bound === want)
            })
          }
          return true
        })
        if (visible.length === 0) {
          return 'No accessible accounts found in Account Vault. Use vault_account(action: "prepare") to create one, or ask the user to add one in Settings → Secrets.'
        }
        const accessibleParents = new Set(all.filter(acc => acc.status !== 'disabled' && canAccessAccount(acc, botId)).map(acc => acc.id))
        const lines = visible.map(acc => {
          const flags = [
            acc.authMethod ?? 'password',
            acc.status ?? 'active',
            acc.credentials?.password ? 'password' : '',
            acc.credentials?.totp?.secret ? 'totp' : '',
            Array.isArray(acc.credentials?.recoveryCodes) && acc.credentials.recoveryCodes.length > 0 ? 'recovery' : '',
          ].filter(Boolean).join(', ')
          const parentPart = accessibleParents.has(acc.parentAccountId) ? ` · parent=${acc.parentAccountId}` : ''
          if (inGroup) {
            // Keep identifiers and labels out of group transcripts.
            return `- ${acc.id} [${flags}]${parentPart}`
          }
          const originStr = acc.origins.join(', ')
          const idPart = acc.identifier ? ` (${acc.identifier})` : ''
          const labelPart = acc.label ? ` — ${acc.label}` : ''
          return `- ${acc.id}${labelPart}${idPart} @ ${originStr} [${flags}]${parentPart}`
        })
        return ['Accessible accounts (credentials are never shown; use browser_type with credential={accountId, field}):', ...lines].join('\n')
      }

      if (rt.inScheduledCheck?.() === true) {
        return `Scheduled check scripts are read-only and cannot run vault_account(${action}).`
      }
      const readOnly = rt.readOnly?.()
      if (readOnly !== undefined) {
        return `Account vault cannot be modified now. ${readOnly}`
      }

      if (action === 'prepare') {
        if (inGroup && !roomId) return 'Cannot route signup approval until the group session is ready.'
        let origins
        let authMethod
        try {
          origins = normalizeOrigins(args.origins, { required: true })
          authMethod = cleanAuthMethod(args.authMethod, 'password')
        } catch (error) {
          return error.message
        }
        const identifier = cleanIdentifier(args.identifier)
        const label = cleanLabel(args.label, origins[0])
        const parentAccountId = typeof args.parentAccountId === 'string' && args.parentAccountId.trim() !== ''
          ? args.parentAccountId.trim()
          : null

        // Validate parentAccountId and passwordPolicy before prompting the user.
        if (parentAccountId !== null) {
          const parent = st.getAccounts().find(acc => acc.id === parentAccountId)
          if (!parent || !canAccessAccount(parent, botId)) {
            return `Unknown or inaccessible parentAccountId "${parentAccountId}".`
          }
        }
        if (authMethod === 'password' && args.passwordPolicy !== undefined) {
          try {
            generatePassword(args.passwordPolicy)
          } catch (error) {
            return error.message
          }
        }

        const auth = await authorizeSites({
          botId,
          sessionId,
          isTask,
          roomId,
          callId: exec.callId,
          activityTurn,
          origins,
          identifier: inGroup ? '' : identifier,
          label: inGroup ? '' : label,
          parentAccountId,
          authMethod,
          signal: exec.signal,
        })
        if (!auth.allowed) return auth.reason

        let created
        try {
          created = await mutateVault(({ accounts, setAccounts }) => {
            if (parentAccountId !== null) {
              const parent = accounts.find(acc => acc.id === parentAccountId)
              if (!parent || !canAccessAccount(parent, botId)) {
                throw codedError('bot/invalid', `Unknown or inaccessible parentAccountId "${parentAccountId}".`)
              }
            }
            const now = Date.now()
            const password = authMethod === 'password' ? generatePassword(args.passwordPolicy) : undefined
            const account = {
              id: `acct_${randomBytes(6).toString('hex')}`,
              label,
              origins,
              identifier,
              authMethod,
              parentAccountId,
              owner: 'agent',
              scope: [botId],
              status: 'pending_signup',
              createdBy: botId,
              createdAt: now,
              updatedAt: now,
              credentials: password !== undefined
                ? { password, passwordHistory: [] }
                : {},
            }
            setAccounts([...accounts, account])
            return account
          })
        } catch (error) {
          return error?.message ?? 'Could not save the pending account.'
        }

        const hasPassword = Boolean(created.credentials?.password)
        const nextHint = hasPassword
          ? `Use browser_type(ref, credential: { accountId: "${created.id}", field: "password" }) to blind-fill the password, then call vault_account(action: "confirm", accountId: "${created.id}") once registration completes.`
          : `Call vault_account(action: "confirm", accountId: "${created.id}") once setup completes.`
        if (inGroup) {
          return `Prepared pending signup account ${created.id} (status: pending_signup, authMethod: ${created.authMethod}${hasPassword ? ', blind password persisted' : ''}). ${nextHint}`
        }
        return `Prepared pending signup account ${created.id} for ${created.origins.join(', ')}${created.identifier ? ` (${created.identifier})` : ''} (status: pending_signup, authMethod: ${created.authMethod}${hasPassword ? ', blind password generated & persisted' : ''}). ${nextHint}`
      }

      if (action === 'confirm') {
        const accountId = String(args.accountId ?? '').trim()
        if (!accountId) return 'confirm requires accountId.'
        try {
          const updated = await mutateVault(({ accounts, setAccounts }) => {
            const idx = accounts.findIndex(acc => acc.id === accountId)
            if (idx === -1 || !canAccessAccount(accounts[idx], botId)) {
              throw codedError('bot/not-found', `Unknown or inaccessible account "${accountId}".`)
            }
            const current = accounts[idx]
            if (current.status === 'disabled') {
              throw codedError('bot/refused', `Account "${accountId}" is disabled and cannot be confirmed.`)
            }
            const next = {
              ...current,
              status: 'active',
              ...(args.identifier !== undefined && current.owner === 'agent' ? { identifier: cleanIdentifier(args.identifier) } : {}),
              ...(args.label !== undefined && current.owner === 'agent' ? { label: cleanLabel(args.label, current.label) } : {}),
              updatedAt: Date.now(),
            }
            const list = [...accounts]
            list[idx] = next
            setAccounts(list)
            return next
          })
          return `Confirmed account ${updated.id} (status: ${updated.status}).`
        } catch (error) {
          return error?.message ?? 'Could not confirm account.'
        }
      }

      if (action === 'update') {
        const accountId = String(args.accountId ?? '').trim()
        if (!accountId) return 'update requires accountId.'
        const snapshot = st.getAccounts().find(acc => acc.id === accountId)
        if (!snapshot || !canAccessAccount(snapshot, botId)) {
          return `Unknown or inaccessible account "${accountId}".`
        }
        if (snapshot.owner !== 'agent') {
          return 'Only the user can edit user-owned accounts in Settings → Secrets.'
        }
        let nextOrigins
        let nextAuthMethod
        try {
          if (args.origins !== undefined) nextOrigins = normalizeOrigins(args.origins, { required: true })
          if (args.authMethod !== undefined) nextAuthMethod = cleanAuthMethod(args.authMethod)
        } catch (error) {
          return error.message
        }
        // Agents may never expand bound origins on an existing account via update
        // (even with an always-allow signup rule); only the user can add origins in Settings.
        if (nextOrigins !== undefined) {
          const existingSet = new Set(snapshot.origins)
          const addedOrigins = nextOrigins.filter(origin => !existingSet.has(origin))
          if (addedOrigins.length > 0) {
            return `Cannot add new origins (${addedOrigins.join(', ')}) to an existing account via update. Only the user can expand bound origins in Settings → Secrets.`
          }
        }
        try {
          const updated = await mutateVault(({ accounts, setAccounts }) => {
            const idx = accounts.findIndex(acc => acc.id === accountId)
            if (idx === -1 || !canAccessAccount(accounts[idx], botId)) {
              throw codedError('bot/not-found', `Unknown or inaccessible account "${accountId}".`)
            }
            const current = accounts[idx]
            if (current.owner !== 'agent') {
              throw codedError('bot/refused', 'Only the user can edit user-owned accounts in Settings → Secrets.')
            }
            // Re-verify inside the serialized mutation so concurrent origin narrowing
            // can never be undone by an agent update.
            if (nextOrigins !== undefined) {
              const currentOriginSet = new Set(current.origins)
              const addedOrigins = nextOrigins.filter(origin => !currentOriginSet.has(origin))
              if (addedOrigins.length > 0) {
                throw codedError('bot/refused', `Cannot add new origins (${addedOrigins.join(', ')}) to an existing account via update. Only the user can expand bound origins in Settings → Secrets.`)
              }
            }
            let nextParent = current.parentAccountId ?? null
            if (args.parentAccountId !== undefined) {
              const rawParent = typeof args.parentAccountId === 'string' ? args.parentAccountId.trim() : ''
              nextParent = rawParent === '' ? null : rawParent
              if (nextParent !== null) {
                const parentAcc = accounts.find(acc => acc.id === nextParent)
                if (!parentAcc || !canAccessAccount(parentAcc, botId)) {
                  throw codedError('bot/invalid', `Unknown or inaccessible parentAccountId "${nextParent}".`)
                }
                if (wouldCreateParentCycle(accounts, current.id, nextParent)) {
                  throw codedError('bot/invalid', 'parentAccountId would create a circular account chain.')
                }
              }
            }
            const next = {
              ...current,
              ...(nextOrigins !== undefined ? { origins: nextOrigins } : {}),
              ...(args.identifier !== undefined ? { identifier: cleanIdentifier(args.identifier) } : {}),
              ...(args.label !== undefined ? { label: cleanLabel(args.label, current.label) } : {}),
              ...(nextAuthMethod !== undefined ? { authMethod: nextAuthMethod } : {}),
              parentAccountId: nextParent,
              updatedAt: Date.now(),
            }
            const list = [...accounts]
            list[idx] = next
            setAccounts(list)
            return next
          })
          return `Updated account ${updated.id} (status: ${updated.status}).`
        } catch (error) {
          return error?.message ?? 'Could not update account.'
        }
      }

      if (action === 'capture_totp') {
        const accountId = String(args.accountId ?? '').trim()
        if (!accountId) return 'capture_totp requires accountId.'
        const existing = st.getAccounts().find(acc => acc.id === accountId)
        if (!existing || !canAccessAccount(existing, botId)) {
          return `Unknown or inaccessible account "${accountId}".`
        }
        if (existing.status === 'disabled') {
          return `Account "${accountId}" is disabled.`
        }
        if (existing.owner === 'user' && existing.credentials?.totp?.secret) {
          return 'This user-owned account already has TOTP configured. Only the user can replace it in Settings → Secrets.'
        }
        if (typeof rt.browserCaptureTotp !== 'function') {
          return 'Browser 2FA capture is unavailable in this runtime.'
        }
        if (exec.signal?.aborted) {
          return 'TOTP capture was cancelled.'
        }
        let captured
        try {
          const ref = typeof args.ref === 'string' && args.ref.trim() !== '' ? args.ref.trim() : undefined
          const captureOpts = { ...(ref !== undefined ? { ref } : {}), ...(exec.signal ? { signal: exec.signal } : {}) }
          captured = await rt.browserCaptureTotp(botId, captureOpts)
        } catch (error) {
          return `Could not capture TOTP from browser: ${error?.message ?? 'capture failed'}`
        }
        if (exec.signal?.aborted) {
          return 'TOTP capture was cancelled.'
        }
        if (!captured || captured.ok !== true) {
          return captured?.message || 'Could not find a TOTP QR code or setup key on the current page.'
        }
        if (typeof captured.pageOrigin !== 'string' || !originMatchesAccount(captured.pageOrigin, existing.origins)) {
          return 'Current browser page origin does not match the origins bound to this account; refusing to bind TOTP.'
        }
        if (typeof captured.frameOrigin !== 'string' || !originMatchesAccount(captured.frameOrigin, existing.origins)) {
          return 'Current browser frame origin does not match the origins bound to this account; refusing to bind TOTP.'
        }
        let totp
        try {
          totp = normalizeTotpConfig(captured)
        } catch (error) {
          return `Captured TOTP data was invalid: ${error.message}`
        }
        try {
          await mutateVault(({ accounts, setAccounts }) => {
            const idx = accounts.findIndex(acc => acc.id === accountId)
            if (idx === -1 || !canAccessAccount(accounts[idx], botId)) {
              throw codedError('bot/not-found', `Unknown or inaccessible account "${accountId}".`)
            }
            const current = accounts[idx]
            if (current.status === 'disabled') {
              throw codedError('bot/refused', `Account "${accountId}" is disabled.`)
            }
            if (current.owner === 'user' && current.credentials?.totp?.secret) {
              throw codedError('bot/refused', 'This user-owned account already has TOTP configured. Only the user can replace it in Settings → Secrets.')
            }
            if (typeof captured.pageOrigin !== 'string' || !originMatchesAccount(captured.pageOrigin, current.origins)) {
              throw codedError('bot/refused', 'Current browser page origin does not match the origins bound to this account; refusing to bind TOTP.')
            }
            if (typeof captured.frameOrigin !== 'string' || !originMatchesAccount(captured.frameOrigin, current.origins)) {
              throw codedError('bot/refused', 'Current browser frame origin does not match the origins bound to this account; refusing to bind TOTP.')
            }
            const next = {
              ...current,
              updatedAt: Date.now(),
              credentials: {
                ...current.credentials,
                totp,
              },
            }
            const list = [...accounts]
            list[idx] = next
            setAccounts(list)
          })
        } catch (error) {
          return error?.message ?? 'Could not save captured TOTP configuration.'
        }
        // Never return the raw Base32 seed or otpauth:// URI to the LLM; also omit issuer in groups.
        const issuerPart = inGroup ? '' : `issuer: ${totp.issuer || 'unspecified'}, `
        return `Saved TOTP authenticator for ${accountId} (${issuerPart}algorithm: ${totp.algorithm}, digits: ${totp.digits}, period: ${totp.period}s, source: ${captured.source ?? 'browser'}). Use browser_type(ref, credential: { accountId: "${accountId}", field: "totp" }) to blind-fill the live code.`
      }

      if (action === 'capture_recovery') {
        const accountId = String(args.accountId ?? '').trim()
        if (!accountId) return 'capture_recovery requires accountId.'
        const existing = st.getAccounts().find(acc => acc.id === accountId)
        if (!existing || !canAccessAccount(existing, botId)) {
          return `Unknown or inaccessible account "${accountId}".`
        }
        if (existing.status === 'disabled') {
          return `Account "${accountId}" is disabled.`
        }
        if (existing.owner === 'user' && Array.isArray(existing.credentials?.recoveryCodes) && existing.credentials.recoveryCodes.length > 0) {
          return 'This user-owned account already has recovery codes stored. Only the user can replace them in Settings → Secrets.'
        }
        if (typeof rt.browserCaptureRecovery !== 'function') {
          return 'Browser recovery code capture is unavailable in this runtime.'
        }
        if (exec.signal?.aborted) {
          return 'Recovery code capture was cancelled.'
        }
        let captured
        try {
          const ref = typeof args.ref === 'string' && args.ref.trim() !== '' ? args.ref.trim() : undefined
          const captureOpts = { ...(ref !== undefined ? { ref } : {}), ...(exec.signal ? { signal: exec.signal } : {}) }
          captured = await rt.browserCaptureRecovery(botId, captureOpts)
        } catch (error) {
          return `Could not capture recovery codes from browser: ${error?.message ?? 'capture failed'}`
        }
        if (exec.signal?.aborted) {
          return 'Recovery code capture was cancelled.'
        }
        if (!captured || captured.ok !== true || !Array.isArray(captured.codes)) {
          return captured?.message || 'Could not find recovery codes on the current page.'
        }
        if (typeof captured.pageOrigin !== 'string' || !originMatchesAccount(captured.pageOrigin, existing.origins)) {
          return 'Current browser page origin does not match the origins bound to this account; refusing to save recovery codes.'
        }
        if (typeof captured.frameOrigin !== 'string' || !originMatchesAccount(captured.frameOrigin, existing.origins)) {
          return 'Current browser frame origin does not match the origins bound to this account; refusing to save recovery codes.'
        }
        let codes
        try {
          codes = cleanRecoveryCodes(captured.codes)
        } catch (error) {
          return error.message
        }
        if (codes.length === 0) {
          return 'No valid recovery codes were extracted from the page.'
        }
        try {
          await mutateVault(({ accounts, setAccounts }) => {
            const idx = accounts.findIndex(acc => acc.id === accountId)
            if (idx === -1 || !canAccessAccount(accounts[idx], botId)) {
              throw codedError('bot/not-found', `Unknown or inaccessible account "${accountId}".`)
            }
            const current = accounts[idx]
            if (current.status === 'disabled') {
              throw codedError('bot/refused', `Account "${accountId}" is disabled.`)
            }
            if (current.owner === 'user' && Array.isArray(current.credentials?.recoveryCodes) && current.credentials.recoveryCodes.length > 0) {
              throw codedError('bot/refused', 'This user-owned account already has recovery codes stored. Only the user can replace them in Settings → Secrets.')
            }
            if (typeof captured.pageOrigin !== 'string' || !originMatchesAccount(captured.pageOrigin, current.origins)) {
              throw codedError('bot/refused', 'Current browser page origin does not match the origins bound to this account; refusing to save recovery codes.')
            }
            if (typeof captured.frameOrigin !== 'string' || !originMatchesAccount(captured.frameOrigin, current.origins)) {
              throw codedError('bot/refused', 'Current browser frame origin does not match the origins bound to this account; refusing to save recovery codes.')
            }
            const next = {
              ...current,
              updatedAt: Date.now(),
              credentials: {
                ...current.credentials,
                recoveryCodes: codes,
              },
            }
            const list = [...accounts]
            list[idx] = next
            setAccounts(list)
          })
        } catch (error) {
          return error?.message ?? 'Could not save captured recovery codes.'
        }
        // Never return recovery code values to the LLM.
        return `Saved ${codes.length} recovery code(s) for ${accountId} in encrypted storage.`
      }

      return `Unsupported vault_account action "${action}".`
    },
  }))

  // --- Approval source & Inbox source integration ---

  const offApprovalSource = rt.registerApprovalSource?.({
    waitsForApproval: (sessionId) => [...pendingSignupAsks.values()].some(ask => ask.sessionId === sessionId),
    cancelApprovals: (sessionId, turnOrOptions) => {
      const turn = Number.isInteger(turnOrOptions) ? turnOrOptions : undefined
      const scopedIds = turnOrOptions?.approvalIds instanceof Set ? turnOrOptions.approvalIds : undefined
      if (scopedIds !== undefined && scopedIds.size === 0) return false
      let cancelled = false
      for (const ask of Array.from(pendingSignupAsks.values())) {
        if (scopedIds !== undefined && !scopedIds.has(ask.id)) continue
        if (ask.sessionId === sessionId && (turn === undefined || ask.activityTurn === turn)) {
          if (cancelPendingAsk(ask)) cancelled = true
        }
      }
      return cancelled
    },
  })

  const offInboxSource = rt.addInboxSource?.(() => [...pendingSignupAsks.values()].map(ask => ({
    kind: 'vault-signup',
    group: 'decide',
    ref: ask.id,
    at: ask.at,
    botId: ask.botId,
    ...(ask.roomId !== undefined ? { roomId: ask.roomId } : {}),
    sessionId: ask.sessionId,
    text: ask.site,
  })))

  const offBotDelete = typeof rt.onBotDelete === 'function'
    ? rt.onBotDelete((botId) => {
      for (const ask of Array.from(pendingSignupAsks.values())) {
        if (ask.botId === botId) cancelPendingAsk(ask)
      }
      for (const [reservationId, reservation] of pendingRecoveryReservations) {
        if (reservation.botId === botId && reservation.finalizing !== true) {
          pendingRecoveryReservations.delete(reservationId)
        }
      }
    })
    : undefined

  ctx.effect?.(() => () => {
    disposed = true
    if (lastUsedTimer !== null) {
      clearTimeout(lastUsedTimer)
      lastUsedTimer = null
    }
    pendingLastUsed.clear()
    pendingRecoveryReservations.clear()
    offApprovalSource?.()
    offInboxSource?.()
    offBotDelete?.()
    for (const ask of Array.from(pendingSignupAsks.values())) {
      cancelPendingAsk(ask)
    }
  }, 'ds-bot: account vault')

  // --- Controller for registered HTTP channel routes ---

  const controller = {
    async listAccounts() {
      const st = storage()
      await st.load()
      if (st.isLocked()) {
        return { locked: true, accounts: [], signupRules: [] }
      }
      return {
        locked: false,
        accounts: st.getAccounts().map(acc => accountPublicView(acc, pendingLastUsed.get(acc.id))),
        signupRules: st.getSignupRules(),
      }
    },

    async createAccount(body) {
      const origins = normalizeOrigins(body.origins, { required: true })
      const authMethod = cleanAuthMethod(body.authMethod, 'password')
      const owner = cleanOwner(body.owner, 'user')
      const identifier = cleanIdentifier(body.identifier)
      const label = cleanLabel(body.label, origins[0])
      const rawParent = typeof body.parentAccountId === 'string' ? body.parentAccountId.trim() : ''
      const parentAccountId = rawParent === '' ? null : rawParent
      const status = cleanStatus(body.status, 'active')
      const scope = body.scope === undefined ? 'all' : cleanScope(body.scope)

      let password
      if (body.generatePassword === true || (body.generatePassword && typeof body.generatePassword === 'object')) {
        password = generatePassword(body.generatePassword === true ? {} : body.generatePassword)
      } else if (typeof body.password === 'string' && body.password !== '') {
        password = cleanPasswordValue(body.password)
      }

      let totp
      if (typeof body.totpUri === 'string' && body.totpUri.trim() !== '') {
        totp = normalizeTotpConfig(body.totpUri)
      } else if (body.totp !== undefined && body.totp !== null && body.totp !== '') {
        totp = normalizeTotpConfig(body.totp)
      }

      let recoveryCodes
      if (body.recoveryCodes !== undefined && body.recoveryCodes !== null && body.recoveryCodes !== '') {
        const cleaned = cleanRecoveryCodes(body.recoveryCodes)
        if (cleaned.length > 0) recoveryCodes = cleaned
      }

      const created = await mutateVault(({ accounts, setAccounts }) => {
        if (parentAccountId !== null && !accounts.some(acc => acc.id === parentAccountId)) {
          throw codedError('bot/invalid', `Parent account "${parentAccountId}" does not exist.`)
        }
        const now = Date.now()
        const credentials = {}
        if (password !== undefined) {
          credentials.password = password
          credentials.passwordHistory = []
        }
        if (totp !== undefined) credentials.totp = totp
        if (recoveryCodes !== undefined) credentials.recoveryCodes = recoveryCodes
        const account = {
          id: `acct_${randomBytes(6).toString('hex')}`,
          label,
          origins,
          identifier,
          authMethod,
          parentAccountId,
          owner,
          scope,
          status,
          createdBy: owner === 'user' ? null : (typeof body.createdBy === 'string' ? body.createdBy : null),
          createdAt: now,
          updatedAt: now,
          credentials,
        }
        setAccounts([...accounts, account])
        return account
      })
      return { account: accountPublicView(created) }
    },

    async updateAccount(body) {
      const id = String(body.id ?? '').trim()
      if (!id) throw codedError('bot/invalid', 'Account id is required.')

      const updated = await mutateVault(({ accounts, setAccounts }) => {
        const idx = accounts.findIndex(acc => acc.id === id)
        if (idx === -1) throw codedError('bot/not-found', `Account "${id}" not found.`)
        const current = accounts[idx]
        const now = Date.now()
        const next = {
          ...current,
          credentials: { ...current.credentials },
          updatedAt: now,
        }

        if (body.label !== undefined) next.label = cleanLabel(body.label, current.label)
        if (body.origins !== undefined) next.origins = normalizeOrigins(body.origins, { required: true })
        if (body.identifier !== undefined) next.identifier = cleanIdentifier(body.identifier)
        if (body.authMethod !== undefined) next.authMethod = cleanAuthMethod(body.authMethod)
        if (body.status !== undefined) next.status = cleanStatus(body.status)
        if (body.scope !== undefined) next.scope = cleanScope(body.scope, { existing: current })
        if (body.parentAccountId !== undefined) {
          const rawParent = typeof body.parentAccountId === 'string' ? body.parentAccountId.trim() : ''
          const nextParent = rawParent === '' ? null : rawParent
          if (nextParent !== null) {
            if (!accounts.some(acc => acc.id === nextParent)) {
              throw codedError('bot/invalid', `Parent account "${nextParent}" does not exist.`)
            }
            if (wouldCreateParentCycle(accounts, current.id, nextParent)) {
              throw codedError('bot/invalid', 'parentAccountId would create a circular account chain.')
            }
          }
          next.parentAccountId = nextParent
        }

        let newPassword
        if (body.generatePassword === true || (body.generatePassword && typeof body.generatePassword === 'object')) {
          newPassword = generatePassword(body.generatePassword === true ? {} : body.generatePassword)
        } else if (typeof body.password === 'string' && body.password !== '') {
          newPassword = cleanPasswordValue(body.password)
        }
        if (newPassword !== undefined) {
          const prevPassword = current.credentials?.password
          const history = Array.isArray(current.credentials?.passwordHistory)
            ? [...current.credentials.passwordHistory]
            : []
          if (typeof prevPassword === 'string' && prevPassword.length > 0 && prevPassword !== newPassword) {
            history.unshift({ password: prevPassword, retiredAt: now })
            if (history.length > MAX_PASSWORD_HISTORY) history.length = MAX_PASSWORD_HISTORY
          }
          next.credentials.password = newPassword
          next.credentials.passwordHistory = history
        }

        if (body.clearTotp === true) {
          delete next.credentials.totp
        } else if (typeof body.totpUri === 'string' && body.totpUri.trim() !== '') {
          next.credentials.totp = normalizeTotpConfig(body.totpUri)
        } else if (body.totp !== undefined && body.totp !== null && body.totp !== '') {
          next.credentials.totp = normalizeTotpConfig(body.totp)
        }

        if (body.recoveryCodes !== undefined && body.recoveryCodes !== null) {
          const cleaned = cleanRecoveryCodes(body.recoveryCodes)
          if (cleaned.length === 0) delete next.credentials.recoveryCodes
          else next.credentials.recoveryCodes = cleaned
        }

        const list = [...accounts]
        list[idx] = next
        setAccounts(list)
        return next
      })

      return { account: accountPublicView(updated, pendingLastUsed.get(updated.id)) }
    },

    async deleteAccount(body) {
      const id = String(body.id ?? '').trim()
      if (!id) throw codedError('bot/invalid', 'Account id is required.')
      await mutateVault(({ accounts, setAccounts }) => {
        if (!accounts.some(acc => acc.id === id)) {
          throw codedError('bot/not-found', `Account "${id}" not found.`)
        }
        const now = Date.now()
        const remaining = accounts
          .filter(acc => acc.id !== id)
          .map(acc => (acc.parentAccountId === id ? { ...acc, parentAccountId: null, updatedAt: now } : acc))
        setAccounts(remaining)
      })
      pendingLastUsed.delete(id)
      for (const [reservationId, reservation] of pendingRecoveryReservations) {
        if (reservation.accountId === id) pendingRecoveryReservations.delete(reservationId)
      }
      return { deleted: true }
    },

    async revealAccountField(body) {
      const id = String(body.id ?? '').trim()
      const field = String(body.field ?? '').trim()
      if (!id) throw codedError('bot/invalid', 'Account id is required.')
      const st = storage()
      await st.load()
      assertUnlocked()
      const account = st.getAccounts().find(acc => acc.id === id)
      if (!account) throw codedError('bot/not-found', `Account "${id}" not found.`)
      const creds = account.credentials ?? {}
      if (field === 'password') {
        return { password: typeof creds.password === 'string' ? creds.password : null }
      }
      if (field === 'passwordHistory') {
        const list = Array.isArray(creds.passwordHistory)
          ? creds.passwordHistory.map(item => ({ password: item.password, retiredAt: item.retiredAt }))
          : []
        return { passwordHistory: list }
      }
      if (field === 'recoveryCodes') {
        const codes = Array.isArray(creds.recoveryCodes) ? [...creds.recoveryCodes] : []
        const usedRecoveryCodes = Array.isArray(creds.usedRecoveryCodes) ? [...creds.usedRecoveryCodes] : []
        return { recoveryCodes: codes, usedRecoveryCodes }
      }
      if (field === 'totp') {
        if (typeof creds.totp?.secret !== 'string' || creds.totp.secret.length === 0) {
          throw codedError('bot/not-found', 'No TOTP authenticator is configured on this account.')
        }
        const live = generateTotp(creds.totp)
        return {
          code: live.code,
          remainingSec: live.remainingSec,
          period: live.period,
          digits: live.digits,
          issuer: creds.totp.issuer ?? '',
        }
      }
      throw codedError('bot/invalid', 'field must be password, passwordHistory, recoveryCodes, or totp.')
    },

    async deleteSignupRule(body) {
      const ruleId = typeof body.id === 'string' ? body.id.trim() : ''
      const botId = typeof body.botId === 'string' ? body.botId.trim() : ''
      const site = typeof body.site === 'string' && body.site.trim() !== ''
        ? siteKeyOfOrigin(body.site)
        : ''
      if (!ruleId && (!botId || !site)) {
        throw codedError('bot/invalid', 'Provide a rule id or both botId and site.')
      }
      const signupRules = await mutateVault(({ signupRules: current, setSignupRules }) => {
        const next = current.filter(rule => {
          if (ruleId) return rule.id !== ruleId
          return !(rule.botId === botId && rule.site === site)
        })
        if (next.length === current.length) {
          throw codedError('bot/not-found', 'Signup rule not found.')
        }
        setSignupRules(next)
        return next
      })
      return { deleted: true, signupRules }
    },
  }

  controllers.set(rt, controller)

  Object.assign(rt, {
    vaultAccountsForOrigin,
    vaultResolveCredential,
    vaultFinalizeCredential,
    vaultSignupAsksView,
    answerVaultSignupAsk,
  })
}

export function accountVaultRoutes(rt) {
  const getController = () => {
    const ctrl = controllers.get(rt)
    if (!ctrl) throw new Error('Account vault is not installed on this runtime.')
    return ctrl
  }
  const assertLocal = (remote, message = 'Account Vault is managed locally on your computer.') => {
    if (remote === true) throw codedError('bot/refused', message)
  }
  return {
    'vault-accounts-list': {
      readOnly: true,
      handler: async ({ remote }) => {
        assertLocal(remote)
        return getController().listAccounts()
      },
    },
    'vault-account-create': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        assertLocal(remote)
        return getController().createAccount(body ?? {})
      },
    },
    'vault-account-update': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        assertLocal(remote)
        return getController().updateAccount(body ?? {})
      },
    },
    'vault-account-delete': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        assertLocal(remote)
        return getController().deleteAccount(body ?? {})
      },
    },
    'vault-account-reveal': {
      readOnly: true,
      handler: async ({ body, remote }) => {
        assertLocal(remote, 'Account credentials can only be revealed locally on your computer.')
        return getController().revealAccountField(body ?? {})
      },
    },
    'vault-account-generate-password': {
      readOnly: true,
      handler: async ({ body, remote }) => {
        assertLocal(remote)
        return { password: generatePassword(body ?? {}) }
      },
    },
    'vault-signup-answer': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        const choice = String(body?.choice ?? '').trim()
        if (remote === true && (choice === 'always-allow' || choice === 'always-deny')) {
          throw codedError('bot/refused', 'Persistent signup rules must be set locally on your computer.')
        }
        await rt.answerVaultSignupAsk(body?.id, choice)
        return { ok: true }
      },
    },
    'vault-signup-rule-delete': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        assertLocal(remote)
        return getController().deleteSignupRule(body ?? {})
      },
    },
  }
}
