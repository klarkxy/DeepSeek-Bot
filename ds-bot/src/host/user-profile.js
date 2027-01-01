// Structured cross-Bot User Profile (KV + metadata envelope + journal + BM25 search).
//
// Stores non-sensitive, durable facts about the human user shared across all Bots:
//   <home>/user-profile/profile.json   current KV map (atomic temp-write + rename)
//   <home>/user-profile/journal.jsonl  append-only before/after log for 1-click undo
//   <home>/user-profile/retired.jsonl  expired or synonym-merged entries from tidy
//
// Governance:
// - Public Bots write directly with full journal snapshots for 1-click undo.
// - Pinned entries (`pinned: true`) hard-block all Agent edits and deletes.
// - Private Bots may read freely, never auto-write during idle review, and must
//   obtain explicit user approval showing exact key/value on explicit set/delete.
// - Every write passes both `looksSecret()` and `rt.containsVaultPlaintext()`.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { appendFile, mkdir, open as openFile, readFile, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { replaceFile, syncDir, writeFileFlushed } from './files.js'
import { cleanDay, looksSecret, searchWordsOf, squash } from './memory-entries.js'
import { output } from './tools.js'

export const ALLOWED_NAMESPACES = Object.freeze([
  'identity',
  'work',
  'prefs',
  'boundaries',
  'interests',
  'context',
  'facts',
])
const ALLOWED_NAMESPACE_SET = new Set(ALLOWED_NAMESPACES)

export const CANONICAL_KEYS = Object.freeze([
  'identity.name',
  'identity.preferred_address',
  'identity.language',
  'identity.timezone',
  'identity.location',
  'work.role',
  'work.os',
  'work.primary_stack',
  'work.tools',
  'prefs.communication.style',
  'prefs.ui.aesthetic',
  'prefs.git.merge_style',
  'prefs.accounts.no_marketing',
  'boundaries.no_secret_commits',
  'boundaries.data_residency',
])

export const ALWAYS_MAX_ENTRIES = 5
export const ALWAYS_MAX_CHARS = 300

const VALID_KINDS = new Set(['scalar', 'list', 'note'])
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])
const SEGMENT_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
const KEY_MAX_LENGTH = 100
const SCALAR_MAX_CHARS = 500
const LIST_MAX_ITEMS = 30
const LIST_ITEM_MAX_CHARS = 120
const TAGS_MAX = 16
const TAG_MAX_CHARS = 40
const REASON_MAX_CHARS = 240
const HISTORY_DEFAULT_LIMIT = 50
const HISTORY_MAX_LIMIT = 200
const REVIEW_PATCHES_MAX = 8

// Deterministic synonym map used by `userProfileTidy()` to converge fragmented
// multi-Bot keys onto the canonical taxonomy without requiring an LLM call.
export const SYNONYM_KEY_MAP = Object.freeze({
  'identity.full_name': 'identity.name',
  'identity.user_name': 'identity.name',
  'identity.display_name': 'identity.name',
  'identity.nickname': 'identity.preferred_address',
  'identity.call_me': 'identity.preferred_address',
  'identity.address_as': 'identity.preferred_address',
  'identity.preferred-address': 'identity.preferred_address',
  'identity.lang': 'identity.language',
  'identity.locale': 'identity.language',
  'identity.preferred_language': 'identity.language',
  'identity.tz': 'identity.timezone',
  'identity.time_zone': 'identity.timezone',
  'identity.city': 'identity.location',
  'identity.living_in': 'identity.location',
  'identity.residence': 'identity.location',
  'identity.home_city': 'identity.location',
  'facts.location.city': 'identity.location',
  'facts.user.city': 'identity.location',
  'facts.identity.city': 'identity.location',
  'facts.identity.location': 'identity.location',
  'facts.identity.timezone': 'identity.timezone',
  'facts.identity.language': 'identity.language',
  'facts.identity.name': 'identity.name',
  'work.job': 'work.role',
  'work.title': 'work.role',
  'work.position': 'work.role',
  'work.occupation': 'work.role',
  'work.operating_system': 'work.os',
  'work.platform': 'work.os',
  'work.system': 'work.os',
  'facts.work.os': 'work.os',
  'work.stack': 'work.primary_stack',
  'work.tech_stack': 'work.primary_stack',
  'work.primary-stack': 'work.primary_stack',
  'work.languages': 'work.primary_stack',
  'work.tooling': 'work.tools',
  'work.editors': 'work.tools',
  'prefs.style': 'prefs.communication.style',
  'prefs.tone': 'prefs.communication.style',
  'prefs.communication_style': 'prefs.communication.style',
  'prefs.communication-style': 'prefs.communication.style',
  'prefs.response_style': 'prefs.communication.style',
  'prefs.ui_style': 'prefs.ui.aesthetic',
  'prefs.ui.style': 'prefs.ui.aesthetic',
  'prefs.aesthetic': 'prefs.ui.aesthetic',
  'prefs.git_merge_style': 'prefs.git.merge_style',
  'prefs.git.merge-style': 'prefs.git.merge_style',
  'prefs.merge_style': 'prefs.git.merge_style',
  'prefs.no_marketing': 'prefs.accounts.no_marketing',
  'prefs.accounts.no-marketing': 'prefs.accounts.no_marketing',
  'boundaries.no-secret-commits': 'boundaries.no_secret_commits',
  'boundaries.data-residency': 'boundaries.data_residency',
})

const K1 = 1.2
const B = 0.75
// Generic words that must not trigger single-term auto-recall by themselves.
const GENERIC_RECALL_TOKENS = new Set([
  'identity', 'work', 'prefs', 'pref', 'boundaries', 'boundary', 'interests', 'interest',
  'context', 'facts', 'fact', 'user', 'profile', 'style', 'note', 'list', 'true', 'false',
  'default', 'prefer', 'prefers', 'preferred', 'setting', 'settings', 'rule', 'rules',
])
// Key segments that inherently name credentials/secrets and must never be written to User Profile.
const SECRET_KEY_SEGMENTS = new Set([
  'totp', 'totp_secret', 'totp_uri', 'otp', 'otp_secret', 'otp_uri',
  '2fa', '2fa_secret', 'mfa_secret', 'recovery_code', 'recovery_codes',
  'backup_code', 'backup_codes', 'api_key', 'apikey', 'access_token',
  'refresh_token', 'auth_token', 'bearer_token', 'private_key',
  'secret_key', 'client_secret', 'passphrase', 'password', 'passwd',
  'pwd', 'pin', 'cvv', 'cvc', 'ssn', 'token', 'ssh_key',
])
const SECRET_KEY_WORDS = new RegExp(`(?:^|_)(?:${[...SECRET_KEY_SEGMENTS].join('|')})(?:_|$)`)
const OTPAUTH_URI_RE = /otpauth:\/\/(?:totp|hotp)\//i
const TOTP_RECOVERY_GIVEN_RE = /(?:\b(?:totp|hotp|2fa|mfa|otp)(?:\s+(?:secret|seed|key|uri))?\b|\b(?:recovery|backup)\s+codes?\b|恢复码|备用码|两步验证(?:密钥|种子))[^\n.。;；,，]{0,30}?(?:is|are|=|:|：|为|是)\s*\S/i

class ProfileError extends HarnessError {}

const invalid = (message, code = 'bot/invalid') => Object.assign(new ProfileError(message, code), { code })

export function normalizeProfileKey(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().toLowerCase().replace(/\s+/g, '_')
  if (trimmed === '' || trimmed.length > KEY_MAX_LENGTH) return undefined
  const parts = trimmed.split('.')
  if (parts.length < 2 || parts.length > 4) return undefined
  if (!ALLOWED_NAMESPACE_SET.has(parts[0])) return undefined
  for (const part of parts) {
    if (!SEGMENT_RE.test(part) || FORBIDDEN_SEGMENTS.has(part)) return undefined
  }
  return parts.join('.')
}

export function canonicalizeSynonymKey(key) {
  const normalized = normalizeProfileKey(key)
  if (normalized === undefined) return undefined
  if (Object.hasOwn(SYNONYM_KEY_MAP, normalized)) return SYNONYM_KEY_MAP[normalized]
  // Normalize hyphenated variants of canonical keys (e.g. `work.primary-stack`).
  const underscored = normalized.replace(/-/g, '_')
  if (CANONICAL_KEYS.includes(underscored)) return underscored
  if (Object.hasOwn(SYNONYM_KEY_MAP, underscored)) return SYNONYM_KEY_MAP[underscored]
  return normalized
}

export function defaultKindFor(key, value) {
  if (Array.isArray(value)) return 'list'
  const ns = typeof key === 'string' ? key.split('.')[0] : ''
  if (ns === 'boundaries' || ns === 'interests' || ns === 'context' || ns === 'facts') return 'note'
  return 'scalar'
}

export function normalizeProfileValue(rawValue, rawKind, key) {
  const kind = rawKind === undefined || rawKind === null || rawKind === ''
    ? defaultKindFor(key, rawValue)
    : String(rawKind).trim().toLowerCase()
  if (!VALID_KINDS.has(kind)) {
    throw invalid(`Invalid kind "${String(rawKind)}": expected "scalar", "list", or "note".`)
  }
  if (kind === 'list') {
    const itemsRaw = Array.isArray(rawValue)
      ? rawValue
      : typeof rawValue === 'string' && rawValue.trim() !== ''
        ? [rawValue]
        : null
    if (itemsRaw === null) throw invalid('A list profile entry requires a non-empty array of strings.')
    const seen = new Set()
    const items = []
    for (const item of itemsRaw) {
      if (typeof item !== 'string') throw invalid('Every item in a list profile entry must be a string.')
      const cleaned = item.replace(/\s+/g, ' ').trim()
      if (cleaned === '') continue
      if (cleaned.length > LIST_ITEM_MAX_CHARS) {
        throw invalid(`Each list item holds at most ${LIST_ITEM_MAX_CHARS} characters.`)
      }
      const fold = cleaned.toLowerCase()
      if (!seen.has(fold)) {
        seen.add(fold)
        items.push(cleaned)
      }
    }
    if (items.length === 0) throw invalid('A list profile entry must contain at least one non-empty string.')
    if (items.length > LIST_MAX_ITEMS) throw invalid(`A list profile entry holds at most ${LIST_MAX_ITEMS} items.`)
    return { kind, value: items }
  }
  if (Array.isArray(rawValue)) {
    throw invalid(`Entry kind "${kind}" expects a string value, not an array (use kind: "list" for arrays).`)
  }
  if (typeof rawValue !== 'string' && typeof rawValue !== 'number' && typeof rawValue !== 'boolean') {
    throw invalid('Profile entry value must be a non-empty string (or string[] for kind: "list").')
  }
  const text = String(rawValue).replace(/\s+/g, ' ').trim()
  if (text === '') throw invalid('Profile entry value must not be empty.')
  if (text.length > SCALAR_MAX_CHARS) {
    throw invalid(`Profile entry value holds at most ${SCALAR_MAX_CHARS} characters (got ${text.length}).`)
  }
  return { kind, value: text }
}

export function normalizeTags(rawTags) {
  if (rawTags === undefined || rawTags === null) return []
  const list = Array.isArray(rawTags) ? rawTags : typeof rawTags === 'string' ? [rawTags] : null
  if (list === null) throw invalid('tags must be an array of strings.')
  const seen = new Set()
  const out = []
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const cleaned = raw.replace(/\s+/g, ' ').trim().toLowerCase()
    if (cleaned === '' || cleaned.length > TAG_MAX_CHARS) continue
    if (!seen.has(cleaned)) {
      seen.add(cleaned)
      out.push(cleaned)
    }
    if (out.length >= TAGS_MAX) break
  }
  return out
}

export function normalizeUntil(rawUntil, previousUntil = null) {
  if (rawUntil === undefined) return previousUntil
  if (rawUntil === null || String(rawUntil).trim() === '') return null
  const day = cleanDay(rawUntil)
  if (day === undefined) throw invalid('until must be a YYYY-MM-DD date string or empty to clear.')
  return day
}

export function formatProfileValue(value) {
  return Array.isArray(value) ? value.join(', ') : String(value ?? '')
}

export function formatAlwaysLine(entry) {
  return `- ${entry.key}: ${formatProfileValue(entry.value)}`
}

export function isProfileExpired(entry, today) {
  return typeof entry?.until === 'string' && entry.until !== '' && entry.until < today
}

export function computeAlwaysStats(entries, today) {
  const active = entries
    .filter(entry => entry.always === true && !isProfileExpired(entry, today))
    .sort((a, b) => a.key.localeCompare(b.key))
  const lines = active.map(formatAlwaysLine)
  const chars = lines.reduce((sum, line) => sum + line.length, 0)
  return {
    entries: active,
    lines,
    count: active.length,
    chars,
    maxCount: ALWAYS_MAX_ENTRIES,
    maxChars: ALWAYS_MAX_CHARS,
  }
}

function sameEntryState(a, b) {
  if (a === null || b === null || a === undefined || b === undefined) return a === b
  return a.key === b.key
    && a.kind === b.kind
    && a.always === b.always
    && a.pinned === b.pinned
    && (a.until ?? null) === (b.until ?? null)
    && JSON.stringify(a.value) === JSON.stringify(b.value)
    && JSON.stringify(a.tags ?? []) === JSON.stringify(b.tags ?? [])
}

function entrySearchTokens(entry, { includeTopNamespace = true } = {}) {
  const parts = String(entry.key ?? '').split('.')
  const keyText = (includeTopNamespace ? parts : parts.slice(1)).join(' ').replace(/[_-]+/g, ' ')
  const valueText = formatProfileValue(entry.value)
  const tagsText = Array.isArray(entry.tags) ? entry.tags.join(' ') : ''
  return searchWordsOf(`${keyText} ${valueText} ${tagsText}`)
}

// In-memory BM25 over key + value + tags reusing `searchWordsOf()` from memory-entries.js.
export function rankProfileEntries(entries, query, { includeTopNamespace = true } = {}) {
  const asked = searchWordsOf(query)
  if (asked.size === 0 || entries.length === 0) return []
  const docs = entries.map(entry => ({
    entry,
    words: entrySearchTokens(entry, { includeTopNamespace }),
    hits: [],
  }))
  const average = docs.reduce((sum, doc) => sum + doc.words.size, 0) / Math.max(docs.length, 1)
  const seenIn = new Map()
  for (const doc of docs) {
    for (const word of doc.words) {
      if (asked.has(word)) {
        doc.hits.push(word)
        seenIn.set(word, (seenIn.get(word) ?? 0) + 1)
      }
    }
  }
  const idf = word => Math.log(1 + (docs.length - seenIn.get(word) + 0.5) / (seenIn.get(word) + 0.5))
  return docs.flatMap((doc) => {
    if (doc.hits.length === 0) return []
    const norm = K1 * (1 - B + B * doc.words.size / Math.max(average, 1))
    let score = 0
    let bestDf = Infinity
    let hasSpecificHit = false
    for (const word of doc.hits) {
      const df = seenIn.get(word)
      score += idf(word) * (K1 + 1) / (1 + norm)
      if (df < bestDf) bestDf = df
      if (!GENERIC_RECALL_TOKENS.has(word)) hasSpecificHit = true
    }
    return [{
      entry: doc.entry,
      score,
      hits: doc.hits.length,
      covers: doc.hits.length / Math.max(doc.words.size, 1),
      queryCover: doc.hits.length / asked.size,
      bestDf,
      hasSpecificHit,
    }]
  }).sort((a, b) => b.score - a.score || b.hits - a.hits || a.entry.key.localeCompare(b.entry.key))
}

function matchesPrefix(key, rawPrefix) {
  const cleaned = String(rawPrefix ?? '').trim().toLowerCase()
  if (cleaned === '') return true
  if (cleaned.endsWith('.')) return key.startsWith(cleaned)
  return key === cleaned || key.startsWith(`${cleaned}.`)
}

function matchesAllTags(entry, wantedTags) {
  if (wantedTags.length === 0) return true
  const have = new Set((entry.tags ?? []).map(tag => String(tag).toLowerCase()))
  return wantedTags.every(tag => have.has(tag))
}

function mergeBoundedList(primaryItems, secondaryItems) {
  const seen = new Set()
  const merged = []
  for (const raw of [...primaryItems, ...secondaryItems]) {
    if (typeof raw !== 'string') continue
    const cleaned = raw.replace(/\s+/g, ' ').trim()
    if (cleaned === '') continue
    const fold = cleaned.toLowerCase()
    if (seen.has(fold)) continue
    seen.add(fold)
    merged.push(cleaned)
    if (merged.length >= LIST_MAX_ITEMS) break
  }
  return merged
}

function namespaceCounts(entries) {
  const counts = Object.fromEntries(ALLOWED_NAMESPACES.map(ns => [ns, 0]))
  let total = 0
  for (const entry of entries) {
    const ns = entry.key.split('.')[0]
    if (Object.hasOwn(counts, ns)) counts[ns] += 1
    total += 1
  }
  counts.total = total
  return counts
}

function cloneEntry(entry) {
  if (entry === null || entry === undefined) return null
  return {
    key: entry.key,
    value: Array.isArray(entry.value) ? [...entry.value] : entry.value,
    kind: entry.kind,
    always: entry.always === true,
    tags: Array.isArray(entry.tags) ? [...entry.tags] : [],
    confidence: typeof entry.confidence === 'number' ? entry.confidence : 1.0,
    pinned: entry.pinned === true,
    until: entry.until ?? null,
    updatedAt: entry.updatedAt,
    updatedBy: entry.updatedBy ? { ...entry.updatedBy } : { kind: 'user' },
    revision: entry.revision ?? 1,
  }
}

export function install(rt) {
  const { ctx, config, home } = rt
  const root = join(home, 'user-profile')
  const profilePath = join(root, 'profile.json')
  const journalPath = join(root, 'journal.jsonl')
  const retiredPath = join(root, 'retired.jsonl')
  const dayFormat = new Intl.DateTimeFormat('en-CA', {
    ...(config.timeZone ? { timeZone: config.timeZone } : {}),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const today = () => dayFormat.format(Date.now())

  const leaseAware = () => typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function'
  const assertWriteLease = (lease, context = 'user-profile') => {
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) {
      throw Object.assign(new Error(`User Profile cannot change now: ${readOnly}`), { code: 'bot/read-only' })
    }
    if (leaseAware()) rt.assertTeamWriteLease(lease, context)
  }
  const captureWriteLease = (context = 'user-profile') => {
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) {
      throw Object.assign(new Error(`User Profile cannot change now: ${readOnly}`), { code: 'bot/read-only' })
    }
    if (!leaseAware()) return undefined
    const lease = rt.teamWriteLease()
    rt.assertTeamWriteLease(lease, context)
    return lease
  }

  // Serialized mutation queue so concurrent writes never clobber profile.json or interleave journal rows.
  let writing = Promise.resolve()
  const queued = (job) => {
    const run = writing.then(job)
    writing = run.catch(() => {})
    return run
  }

  let cachedStat = null
  /** @type {Map<string, object>} */
  let cachedEntries = new Map()

  const unreadable = (path, error) => {
    rt.warn?.('ds-bot: unreadable user-profile file %s: %s', path, error?.message ?? error)
    throw Object.assign(
      new Error(`User Profile file ${path} could not be read (${error?.code ?? error?.message}). DS Bot leaves it untouched; fix or move the file.`),
      { code: 'user-profile/unreadable' },
    )
  }

  function parseProfileData(rawText) {
    let parsed
    try {
      parsed = JSON.parse(rawText)
    } catch (error) {
      unreadable(profilePath, error)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      unreadable(profilePath, new Error('root must be a JSON object'))
    }
    const map = new Map()
    journalHeads.set(map, parsed.journalHead ?? null)
    const rawEntries = parsed.entries
    const list = Array.isArray(rawEntries)
      ? rawEntries
      : rawEntries !== null && typeof rawEntries === 'object'
        ? Object.entries(rawEntries).map(([k, v]) => (v && typeof v === 'object' ? { ...v, key: v.key ?? k } : null))
        : rawEntries === undefined
          ? []
          : null
    if (list === null) unreadable(profilePath, new Error('entries must be an object or array'))
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const key = normalizeProfileKey(item.key)
      if (key === undefined) continue
      const kind = VALID_KINDS.has(item.kind) ? item.kind : defaultKindFor(key, item.value)
      const value = kind === 'list'
        ? (Array.isArray(item.value) ? item.value.map(v => String(v)) : [String(item.value ?? '')]).filter(Boolean)
        : String(item.value ?? '')
      if (kind === 'list' ? value.length === 0 : value.trim() === '') continue
      map.set(key, {
        key,
        value,
        kind,
        always: item.always === true,
        tags: Array.isArray(item.tags) ? item.tags.filter(t => typeof t === 'string') : [],
        confidence: typeof item.confidence === 'number' && Number.isFinite(item.confidence)
          ? Math.max(0, Math.min(1, item.confidence))
          : 1.0,
        pinned: item.pinned === true,
        until: cleanDay(item.until) ?? null,
        updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
        updatedBy: item.updatedBy && typeof item.updatedBy === 'object' ? { ...item.updatedBy } : { kind: 'user' },
        revision: Number.isInteger(item.revision) && item.revision >= 1 ? item.revision : 1,
      })
    }
    return map
  }

  async function loadEntriesMap() {
    let s
    try {
      s = await stat(profilePath, { bigint: true })
    } catch (error) {
      if (error?.code === 'ENOENT') {
        cachedStat = null
        cachedEntries = new Map()
        return cachedEntries
      }
      unreadable(profilePath, error)
    }
    const sig = `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
    if (cachedStat === sig) return cachedEntries
    let raw
    try {
      raw = await readFile(profilePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        cachedStat = null
        cachedEntries = new Map()
        return cachedEntries
      }
      unreadable(profilePath, error)
    }
    cachedEntries = parseProfileData(raw)
    cachedStat = sig
    return cachedEntries
  }

  // The atomic profile replacement publishes a chain of flushed journal rows.
  // A crash before replacement leaves an unreachable tail, even during batch tidy.
  const journalHeads = new WeakMap()
  async function saveEntriesMap(entriesMap, lease, journalHead) {
    const activeLease = lease !== undefined ? lease : captureWriteLease('user-profile')
    const fence = () => assertWriteLease(activeLease, 'user-profile')
    fence()
    await mkdir(root, { recursive: true })
    const sorted = Object.create(null)
    for (const key of [...entriesMap.keys()].sort((a, b) => a.localeCompare(b))) {
      sorted[key] = cloneEntry(entriesMap.get(key))
    }
    const payload = `${JSON.stringify({ version: 1, journalHead, entries: sorted }, null, 2)}\n`
    const temp = join(root, `.${basename(profilePath)}.${process.pid}.${randomUUID()}.tmp`)
    try {
      await writeFileFlushed(temp, payload, 'utf8')
      fence()
      await replaceFile(temp, profilePath, fence, { sync: leaseAware() })
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
    cachedStat = null
    await syncDir(root)
  }

  async function commitEntries(map, draft, lease, rows, retired = []) {
    let head = journalHeads.get(map) ?? null
    for (const row of rows) {
      await appendJsonl(journalPath, { ...row, previousId: head }, lease)
      head = row.id
    }
    for (const row of retired) await appendJsonl(retiredPath, { ...row, journalHead: head }, lease)
    await saveEntriesMap(draft, lease, head)
  }

  async function appendJsonl(filePath, row, lease) {
    const activeLease = lease !== undefined ? lease : captureWriteLease('user-profile')
    assertWriteLease(activeLease, 'user-profile')
    await mkdir(dirname(filePath), { recursive: true })
    // Ensure we start on a fresh line even if a previous write left a torn line without trailing newline.
    let prefix = ''
    let fh
    try {
      fh = await openFile(filePath, 'r')
      const { size } = await fh.stat()
      if (size > 0) {
        const lastByte = Buffer.alloc(1)
        const { bytesRead } = await fh.read(lastByte, 0, 1, size - 1)
        if (bytesRead === 1 && lastByte[0] !== 0x0a) prefix = '\n'
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') unreadable(filePath, error)
    } finally {
      await fh?.close().catch(() => {})
    }
    assertWriteLease(activeLease, 'user-profile')
    await appendFile(filePath, `${prefix}${JSON.stringify(row)}\n`, { encoding: 'utf8', flush: true })
    await syncDir(dirname(filePath))
  }

  async function readJsonlRows(filePath) {
    let head = journalHeads.get(await loadEntriesMap()) ?? null
    let raw
    try {
      raw = await readFile(filePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      unreadable(filePath, error)
    }
    const rows = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed !== null && typeof parsed === 'object') rows.push(parsed)
      } catch {
        // Skip half-written torn line.
      }
    }
    // Legacy rows predate the commit chain and were already visible on disk.
    return rows.reverse().filter(row => {
      if (!Object.hasOwn(row, 'previousId')) return true
      if (!head || row.id !== head) return false
      head = row.previousId
      return true
    }).reverse()
  }

  // Anti-secret hard gate: rejects any payload matching `looksSecret()`,
  // `@vault-core`'s `rt.containsVaultPlaintext()`, or `rt.redactSecrets()`.
  async function assertNoSecret({ key, value, tags = [], reason = '' }) {
    await rt.loadSecrets?.()
    if (rt.vaultStorage?.isBlocked()) {
      throw invalid('Repair the vault before writing to User Profile so credentials can be checked.', 'user-profile/secret-refused')
    }
    if (typeof key === 'string' && key !== '') {
      const segments = key.toLowerCase().split('.')
      if (segments.some(seg => {
        const normalized = seg.replace(/-/g, '_')
        // Security preferences can name the manager or policy itself.
        if (segments[0] === 'prefs' && /^(?:password_manager|2fa_policy)$/.test(normalized)) return false
        return SECRET_KEY_WORDS.test(normalized)
      })) {
        throw invalid('Refused: User Profile never stores passwords, API keys, tokens, TOTP secrets, recovery codes, or credentials. Use Account Vault / Secrets instead.', 'user-profile/secret-refused')
      }
    }
    const candidates = []
    if (typeof key === 'string' && key !== '') candidates.push(key)
    const valueText = formatProfileValue(value)
    if (valueText !== '') candidates.push(valueText)
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item !== '') candidates.push(item)
      }
    }
    // Check "<lastKeySegment>: <value>" so keys like `facts.server.password = "hunter2"` trip `looksSecret()`.
    if (typeof key === 'string' && valueText !== '') {
      const leaf = key.split('.').at(-1) ?? key
      candidates.push(`${leaf}: ${valueText}`)
      candidates.push(`${key}: ${valueText}`)
    }
    for (const tag of tags) {
      if (typeof tag === 'string' && tag !== '') candidates.push(tag)
    }
    if (typeof reason === 'string' && reason.trim() !== '') candidates.push(reason)

    for (const text of candidates) {
      if (OTPAUTH_URI_RE.test(text) || TOTP_RECOVERY_GIVEN_RE.test(text) || looksSecret(text)) {
        throw invalid('Refused: User Profile never stores passwords, API keys, tokens, TOTP secrets, recovery codes, or ID/card numbers. Use Account Vault / Secrets instead.', 'user-profile/secret-refused')
      }
      if (rt.containsVaultPlaintext?.(text) === true) {
        throw invalid('Refused: this value matches a credential stored in Account Vault / Secrets and cannot be saved in User Profile.', 'user-profile/secret-refused')
      }
      if (typeof rt.redactSecrets === 'function' && rt.redactSecrets(text) !== text) {
        throw invalid('Refused: this value matches a secret stored in the vault and cannot be saved in User Profile.', 'user-profile/secret-refused')
      }
    }
  }

  function assertAlwaysCap(entriesMap, candidateEntry) {
    if (candidateEntry.always !== true) return
    const nextList = [...entriesMap.values()].filter(entry => entry.key !== candidateEntry.key)
    nextList.push(candidateEntry)
    const stats = computeAlwaysStats(nextList, today())
    if (stats.count > ALWAYS_MAX_ENTRIES) {
      throw invalid(`At most ${ALWAYS_MAX_ENTRIES} User Profile entries may be marked always (currently ${stats.count - 1}).`, 'user-profile/always-limit')
    }
    if (stats.chars > ALWAYS_MAX_CHARS) {
      throw invalid(`Always-loaded User Profile entries are capped at ${ALWAYS_MAX_CHARS} characters total (this change would use ${stats.chars}).`, 'user-profile/always-limit')
    }
  }

  let lastJournalMs = 0
  const nextJournalStamp = () => {
    const at = Math.max(Date.now(), lastJournalMs + 1)
    lastJournalMs = at
    return { at, time: new Date(at).toISOString() }
  }

  async function setEntry({
    key: rawKey,
    value: rawValue,
    kind: rawKind,
    tags: rawTags,
    pinned: rawPinned,
    always: rawAlways,
    until: rawUntil,
    confidence: rawConfidence,
    reason: rawReason,
    actor = { kind: 'user', source: 'settings' },
    allowUserFlags = false,
    createOnly = false,
    expectedRevision,
  }) {
    const key = normalizeProfileKey(rawKey)
    if (key === undefined) {
      throw invalid(`Invalid User Profile key "${String(rawKey ?? '').slice(0, 60)}". Use a hierarchical key under ${ALLOWED_NAMESPACES.join(', ')} (e.g. identity.language, prefs.communication.style, interests.coffee, facts.diet.allergies).`)
    }
    const tagsProvided = rawTags !== undefined
    const tags = tagsProvided ? normalizeTags(rawTags) : undefined
    const reason = typeof rawReason === 'string' ? rawReason.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX_CHARS) : ''
    let preNormalized
    if (rawValue !== undefined || !allowUserFlags) {
      preNormalized = normalizeProfileValue(rawValue, rawKind, key)
      await assertNoSecret({ key, value: preNormalized.value, tags: tags ?? [], reason })
    }

    return queued(async () => {
      const lease = captureWriteLease('user-profile')
      const map = await loadEntriesMap()
      const existing = map.get(key)
      if ((createOnly && existing) || (expectedRevision !== undefined && existing?.revision !== expectedRevision)) {
        throw invalid('This User Profile entry already exists or has changed. Refresh the list before editing.', 'user-profile/conflict')
      }
      if (!allowUserFlags && existing?.pinned === true) {
        throw invalid(`User Profile key "${key}" is pinned by the user and cannot be modified by an Agent.`, 'user-profile/pinned')
      }
      const { kind, value } = preNormalized !== undefined
        ? preNormalized
        : existing !== undefined
          ? normalizeProfileValue(existing.value, rawKind ?? existing.kind, key)
          : normalizeProfileValue(rawValue, rawKind, key)
      if (preNormalized === undefined) {
        await assertNoSecret({ key, value, tags: tags ?? existing?.tags ?? [], reason })
      }
      const until = normalizeUntil(rawUntil, existing?.until ?? null)
      const nextTags = tagsProvided ? tags : (existing?.tags ?? [])
      const nextPinned = allowUserFlags
        ? (rawPinned !== undefined ? rawPinned === true : (existing?.pinned === true))
        : (existing?.pinned === true)
      const nextAlways = allowUserFlags
        ? (rawAlways !== undefined ? rawAlways === true : (existing?.always === true))
        : (existing?.always === true)
      const confidence = typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)
        ? Math.max(0, Math.min(1, rawConfidence))
        : (actor.kind === 'user' ? 1.0 : actor.kind === 'review' ? 0.75 : 0.9)
      const { at, time } = nextJournalStamp()
      const next = {
        key,
        value,
        kind,
        always: nextAlways,
        tags: nextTags,
        confidence,
        pinned: nextPinned,
        until,
        updatedAt: at,
        updatedBy: { ...actor },
        revision: (existing?.revision ?? 0) + 1,
      }
      assertAlwaysCap(map, next)
      const before = existing ? cloneEntry(existing) : null
      const draft = new Map(map)
      draft.set(key, next)
      const journalEntry = {
        id: randomUUID(),
        time,
        at,
        op: before === null ? 'add' : 'update',
        key,
        before,
        after: cloneEntry(next),
        actor: { ...actor },
        reason,
      }
      await commitEntries(map, draft, lease, [journalEntry])
      return { entry: cloneEntry(next), journalEntry }
    })
  }

  async function deleteEntry({
    key: rawKey,
    reason: rawReason,
    actor = { kind: 'user', source: 'settings' },
    allowPinned = false,
    approvedEntry,
  }) {
    const key = normalizeProfileKey(rawKey)
    if (key === undefined) {
      throw invalid(`Invalid User Profile key "${String(rawKey ?? '').slice(0, 60)}".`)
    }
    const reason = typeof rawReason === 'string' ? rawReason.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX_CHARS) : ''
    if (reason !== '') await assertNoSecret({ key: '', value: '', reason })

    return queued(async () => {
      const lease = captureWriteLease('user-profile')
      const map = await loadEntriesMap()
      const existing = map.get(key)
      if (existing === undefined) {
        throw invalid(`User Profile key "${key}" does not exist.`, 'user-profile/not-found')
      }
      if (approvedEntry && !sameEntryState(existing, approvedEntry)) {
        throw invalid('The entry changed while deletion was awaiting approval. Request approval again.', 'user-profile/denied')
      }
      if (!allowPinned && existing.pinned === true) {
        throw invalid(`User Profile key "${key}" is pinned by the user and cannot be deleted by an Agent.`, 'user-profile/pinned')
      }
      const { at, time } = nextJournalStamp()
      const before = cloneEntry(existing)
      const draft = new Map(map)
      draft.delete(key)
      const journalEntry = {
        id: randomUUID(),
        time,
        at,
        op: 'delete',
        key,
        before,
        after: null,
        actor: { ...actor },
        reason,
      }
      await commitEntries(map, draft, lease, [journalEntry])
      return { deleted: true, journalEntry }
    })
  }

  async function listEntries({ prefix, query, tag, tags, includeExpired = true } = {}) {
    const map = await loadEntriesMap()
    const day = today()
    const all = [...map.values()].sort((a, b) => a.key.localeCompare(b.key))
    const activeAll = all.filter(entry => !isProfileExpired(entry, day))
    const counts = namespaceCounts(activeAll)
    const always = computeAlwaysStats(all, day)

    const wantedTags = normalizeTags([
      ...(Array.isArray(tags) ? tags : []),
      ...(typeof tag === 'string' && tag.trim() !== '' ? [tag] : []),
    ])
    let pool = includeExpired ? all : activeAll
    if (typeof prefix === 'string' && prefix.trim() !== '') {
      pool = pool.filter(entry => matchesPrefix(entry.key, prefix))
    }
    if (wantedTags.length > 0) {
      pool = pool.filter(entry => matchesAllTags(entry, wantedTags))
    }
    const q = typeof query === 'string' ? query.trim() : ''
    let entries
    if (q !== '') {
      const ranked = rankProfileEntries(pool, q, { includeTopNamespace: true })
      const hitKeys = new Set(ranked.map(hit => hit.entry.key))
      const needle = squash(q)
      const fallback = pool.filter((entry) => {
        if (hitKeys.has(entry.key)) return false
        const hay = squash(`${entry.key} ${formatProfileValue(entry.value)} ${(entry.tags ?? []).join(' ')}`)
        return needle !== '' && hay.includes(needle)
      })
      entries = [...ranked.map(hit => hit.entry), ...fallback]
    } else {
      entries = pool
    }
    return {
      entries: entries.map(entry => ({
        ...cloneEntry(entry),
        expired: isProfileExpired(entry, day),
      })),
      counts,
      alwaysStats: {
        count: always.count,
        chars: always.chars,
        maxCount: always.maxCount,
        maxChars: always.maxChars,
      },
    }
  }

  async function getByKey(rawKey, { includeExpired = false } = {}) {
    const key = normalizeProfileKey(rawKey)
    if (key === undefined) return null
    const map = await loadEntriesMap()
    const entry = map.get(key)
    if (entry === undefined) return null
    if (!includeExpired && isProfileExpired(entry, today())) return null
    return cloneEntry(entry)
  }

  async function readHistory({ limit = HISTORY_DEFAULT_LIMIT, cursor } = {}) {
    const clampedLimit = Math.max(1, Math.min(HISTORY_MAX_LIMIT, Number.isInteger(limit) ? limit : HISTORY_DEFAULT_LIMIT))
    const rows = await readJsonlRows(journalPath)
    const undoneIds = new Set()
    for (const row of rows) {
      if (typeof row.undoes === 'string' && row.undoes !== '') undoneIds.add(row.undoes)
    }
    const reversed = rows.slice().reverse()
    let start = 0
    if (typeof cursor === 'string' && cursor !== '') {
      const idx = reversed.findIndex(row => row.id === cursor)
      if (idx === -1) return { entries: [], nextCursor: null }
      start = idx + 1
    }
    const slice = reversed.slice(start, start + clampedLimit)
    const hasMore = start + clampedLimit < reversed.length
    return {
      entries: slice.map(row => ({
        ...row,
        undone: undoneIds.has(row.id),
      })),
      nextCursor: hasMore && slice.length > 0 ? slice.at(-1).id : null,
    }
  }

  async function undoJournal(journalId) {
    const id = String(journalId ?? '').trim()
    if (id === '') throw invalid('Provide journalId to undo.')

    return queued(async () => {
      const lease = captureWriteLease('user-profile')
      const rows = await readJsonlRows(journalPath)
      const target = rows.find(row => row.id === id)
      if (target === undefined) {
        throw invalid('That User Profile change was not found in journal.jsonl.', 'user-profile/not-found')
      }
      if (target.op === 'undo') throw invalid('Undo records cannot themselves be undone.')
      if (rows.some(row => row.undoes === id)) {
        throw invalid('That User Profile change has already been undone.', 'user-profile/already-undone')
      }
      const key = normalizeProfileKey(target.key)
      if (key === undefined) throw invalid('That journal entry cannot be undone.')
      const map = await loadEntriesMap()
      const current = map.get(key) ?? null
      const undone = new Set(rows.map(row => row.undoes).filter(Boolean))
      const affected = new Set([key, target.mergedFrom?.key].filter(Boolean))
      if (rows.slice(rows.indexOf(target) + 1).some(row => (affected.has(row.key) || affected.has(row.mergedFrom?.key)) && row.op !== 'undo' && !undone.has(row.id))) {
        throw invalid(`User Profile key "${key}" has changed since that record; undo the newer change first.`, 'user-profile/conflict')
      }
      const expectedAfter = target.after ?? null
      if (expectedAfter === null) {
        if (current !== null) {
          throw invalid(`User Profile key "${key}" has changed since that record; undo the newer change first.`, 'user-profile/conflict')
        }
      } else if (!sameEntryState(current, expectedAfter)) {
        throw invalid(`User Profile key "${key}" has changed since that record; undo the newer change first.`, 'user-profile/conflict')
      }

      const targetBefore = target.before ? cloneEntry(target.before) : null
      if (targetBefore !== null) {
        await assertNoSecret({
          key: targetBefore.key,
          value: targetBefore.value,
          tags: targetBefore.tags ?? [],
        })
      }
      const mergedFrom = target.mergedFrom?.key && target.mergedFrom?.record
        ? { key: normalizeProfileKey(target.mergedFrom.key), record: cloneEntry(target.mergedFrom.record) }
        : null
      if (mergedFrom?.key && mergedFrom.record) {
        await assertNoSecret({
          key: mergedFrom.key,
          value: mergedFrom.record.value,
          tags: mergedFrom.record.tags ?? [],
        })
      }

      const { at, time } = nextJournalStamp()
      const draft = new Map(map)
      let restored = null
      if (targetBefore === null) {
        draft.delete(key)
      } else {
        restored = {
          ...targetBefore,
          updatedAt: at,
          updatedBy: { kind: 'user', source: 'undo' },
          revision: (current?.revision ?? targetBefore.revision ?? 0) + 1,
        }
        assertAlwaysCap(draft, restored)
        draft.set(key, restored)
      }
      if (mergedFrom?.key && mergedFrom.record && !draft.has(mergedFrom.key)) {
        const restoredAlias = {
          ...mergedFrom.record,
          key: mergedFrom.key,
          updatedAt: at,
          updatedBy: { kind: 'user', source: 'undo' },
          revision: (mergedFrom.record.revision ?? 0) + 1,
        }
        assertAlwaysCap(draft, restoredAlias)
        draft.set(mergedFrom.key, restoredAlias)
      }

      const journalEntry = {
        id: randomUUID(),
        time,
        at,
        op: 'undo',
        key,
        before: current ? cloneEntry(current) : null,
        after: restored ? cloneEntry(restored) : null,
        actor: { kind: 'user', source: 'undo' },
        reason: `Undo ${target.op} (${id.slice(0, 8)})`,
        undoes: id,
      }
      await commitEntries(map, draft, lease, [journalEntry])
      return { undone: true, entry: restored ? cloneEntry(restored) : null, journalEntry }
    })
  }

  // Auto-recall hook called by `memory.js` for `MEMORY_RECALL_SOURCE` (0 tokens when no match).
  async function userProfileRecall(query, { maxEntries = 5, maxChars = 800, excludeAlways = false } = {}) {
    const q = typeof query === 'string' ? query.trim() : ''
    if (q === '') return []
    const map = await loadEntriesMap()
    if (map.size === 0) return []
    const day = today()
    const pool = [...map.values()].filter(entry => !isProfileExpired(entry, day) && (!excludeAlways || entry.always !== true))
    if (pool.length === 0) return []
    const ranked = rankProfileEntries(pool, q, { includeTopNamespace: false })
    if (ranked.length === 0) return []

    const picked = []
    let usedChars = 0
    for (const hit of ranked) {
      if (picked.length >= maxEntries) break
      if (!hit.hasSpecificHit) continue
      const qualified = hit.hits >= 2
        ? (hit.covers >= 0.25 || hit.queryCover >= 0.25 || hit.score >= 1.5)
        : (hit.bestDf <= 2 && (hit.covers >= 0.2 || hit.queryCover >= 0.25 || hit.score >= 0.5))
      if (!qualified) continue
      const textLen = hit.entry.key.length + formatProfileValue(hit.entry.value).length + 4
      if (picked.length > 0 && usedChars + textLen > maxChars) continue
      if (textLen > maxChars && picked.length === 0) {
        // Still allow a single concise match if its line alone slightly exceeds a small caller cap,
        // unless caller explicitly passed a tight cap <= 0.
        if (maxChars <= 0) break
      }
      usedChars += textLen
      picked.push({
        key: hit.entry.key,
        value: Array.isArray(hit.entry.value) ? [...hit.entry.value] : hit.entry.value,
        kind: hit.entry.kind,
        tags: [...(hit.entry.tags ?? [])],
        score: Number(hit.score.toFixed(4)),
      })
    }
    return picked
  }

  // Compact block merged into `OWN_MEMORY_SOURCE` snapshot (0 bytes when no `always: true` entries).
  async function userProfileAlwaysBlock() {
    return formatAlwaysBlock(await loadEntriesMap())
  }

  function alwaysBlockSync() {
    try {
      return formatAlwaysBlock(parseProfileData(readFileSync(profilePath, 'utf8')))
    } catch {
      return ''
    }
  }

  function formatAlwaysBlock(map) {
    if (map.size === 0) return ''
    const day = today()
    const active = [...map.values()]
      .filter(entry => entry.always === true && !isProfileExpired(entry, day))
      .sort((a, b) => a.key.localeCompare(b.key))
    if (active.length === 0) return ''
    const kept = []
    let chars = 0
    for (const entry of active) {
      if (kept.length >= ALWAYS_MAX_ENTRIES) break
      const line = formatAlwaysLine(entry)
      if (chars + line.length > ALWAYS_MAX_CHARS) continue
      chars += line.length
      kept.push(line)
    }
    if (kept.length === 0) return ''
    return ['## User profile (always)', ...kept].join('\n')
  }

  // Idle `memory-review.js` hook: applies structured profilePatches for non-private Bots only.
  async function userProfileApplyReviewPatches(botId, patches, { source } = {}) {
    if (!Array.isArray(patches) || patches.length === 0) return { applied: 0, skipped: 0 }
    if (typeof botId !== 'string' || botId === '' || rt.isPrivate?.(botId) === true) {
      return { applied: 0, skipped: patches.length }
    }
    const bot = rt.botOf?.(botId)
    if (bot === undefined || rt.readOnly?.() !== undefined) {
      return { applied: 0, skipped: patches.length }
    }
    const actor = {
      kind: 'review',
      botId: bot.id,
      botName: bot.name,
      ...(typeof source === 'string' && source !== '' ? { source } : {}),
    }
    let applied = 0
    let skipped = 0
    const batch = patches.slice(0, REVIEW_PATCHES_MAX)
    skipped += Math.max(0, patches.length - batch.length)
    for (const patch of batch) {
      if (!patch || typeof patch !== 'object') {
        skipped += 1
        continue
      }
      const op = String(patch.op ?? 'set').trim().toLowerCase()
      const key = canonicalizeSynonymKey(patch.key)
      if (key === undefined) {
        skipped += 1
        continue
      }
      try {
        if (op === 'delete' || op === 'remove') {
          await deleteEntry({ key, reason: patch.reason ?? 'memory review', actor, allowPinned: false })
          applied += 1
          continue
        }
        if (op !== 'set' && op !== 'add' && op !== 'update') {
          skipped += 1
          continue
        }
        const map = await loadEntriesMap()
        const existing = map.get(key)
        if (existing?.pinned === true) {
          skipped += 1
          continue
        }
        const { kind, value } = normalizeProfileValue(patch.value, patch.kind, key)
        const nextTags = patch.tags !== undefined ? normalizeTags(patch.tags) : (existing?.tags ?? [])
        const nextUntil = normalizeUntil(patch.until, existing?.until ?? null)
        // Skip exact no-op patches so review never clutters journal.jsonl.
        if (existing !== undefined
          && existing.kind === kind
          && (existing.until ?? null) === nextUntil
          && JSON.stringify(existing.value) === JSON.stringify(value)
          && JSON.stringify(existing.tags ?? []) === JSON.stringify(nextTags)) {
          skipped += 1
          continue
        }
        await setEntry({
          key,
          value,
          kind,
          tags: patch.tags,
          until: patch.until,
          confidence: typeof patch.confidence === 'number' ? Math.min(0.95, Math.max(0.1, patch.confidence)) : 0.75,
          reason: patch.reason ?? 'memory review',
          actor,
          allowUserFlags: false,
        })
        applied += 1
      } catch (error) {
        const code = error?.code
        if (code === 'bot/read-only' || code === 'ELOCKLOST' || code === 'user-profile/unreadable') {
          throw error
        }
        skipped += 1
        if (code === 'user-profile/secret-refused') {
          rt.warn?.('ds-bot: user-profile review patch for %s skipped (secret gate)', key)
        } else {
          rt.warn?.('ds-bot: user-profile review patch for %s skipped: %s', key, error?.message ?? error)
        }
      }
    }
    return { applied, skipped }
  }

  // Deterministic tidy hook called by `memory-tidy.js`: retires expired `until` entries
  // and merges fragmented synonym keys onto canonical keys, archiving retired records.
  async function userProfileTidy() {
    if (rt.readOnly?.() !== undefined) return { expired: 0, merged: 0 }
    return queued(async () => {
      if (rt.readOnly?.() !== undefined) return { expired: 0, merged: 0 }
      const lease = captureWriteLease('user-profile')
      const map = await loadEntriesMap()
      if (map.size === 0) return { expired: 0, merged: 0 }
      const day = today()
      const draft = new Map(map)
      const retiredRows = []
      const journalRows = []
      let expired = 0
      let merged = 0

      // 1. Retire unpinned expired `until` entries.
      for (const [key, entry] of Array.from(draft.entries())) {
        if (entry.pinned === true) continue
        if (!isProfileExpired(entry, day)) continue
        const { at, time } = nextJournalStamp()
        const snapshot = cloneEntry(entry)
        draft.delete(key)
        retiredRows.push({ id: randomUUID(), time, at, key, why: 'expired', record: snapshot })
        journalRows.push({
          id: randomUUID(),
          time,
          at,
          op: 'tidy-retire',
          key,
          before: snapshot,
          after: null,
          actor: { kind: 'tidy', source: 'memory-tidy' },
          reason: `Expired on ${entry.until}`,
        })
        expired += 1
      }

      // 2. Converge unpinned synonym keys onto canonical keys.
      // Track each canonical entry's original source `updatedAt` so migrating an older
      // alias first never stamps `at` over it and blocks a newer second alias from winning.
      const effectiveUpdatedAt = new Map(
        Array.from(draft.entries(), ([k, entry]) => [k, entry.updatedAt ?? 0]),
      )
      for (const [key, entry] of Array.from(draft.entries())) {
        if (entry.pinned === true) continue
        const canonical = canonicalizeSynonymKey(key)
        if (canonical === undefined || canonical === key) continue
        const { at, time } = nextJournalStamp()
        const aliasSnap = cloneEntry(entry)
        const aliasTime = effectiveUpdatedAt.get(key) ?? aliasSnap.updatedAt ?? 0
        const target = draft.get(canonical)
        draft.delete(key)
        effectiveUpdatedAt.delete(key)
        retiredRows.push({ id: randomUUID(), time, at, key, why: 'merged', into: canonical, record: aliasSnap })
        if (target === undefined) {
          const moved = {
            ...aliasSnap,
            key: canonical,
            updatedAt: at,
            updatedBy: { kind: 'tidy', source: `normalized from ${key}` },
            revision: (aliasSnap.revision ?? 0) + 1,
          }
          if (moved.always === true) {
            try {
              assertAlwaysCap(draft, moved)
            } catch {
              moved.always = false
            }
          }
          draft.set(canonical, moved)
          effectiveUpdatedAt.set(canonical, aliasTime)
          journalRows.push({
            id: randomUUID(),
            time,
            at,
            op: 'tidy-merge',
            key: canonical,
            before: null,
            after: cloneEntry(moved),
            mergedFrom: { key, record: aliasSnap },
            actor: { kind: 'tidy', source: 'memory-tidy' },
            reason: `Normalized synonym key "${key}" to "${canonical}"`,
          })
        } else if (target.pinned === true) {
          journalRows.push({
            id: randomUUID(),
            time,
            at,
            op: 'tidy-retire',
            key,
            before: aliasSnap,
            after: null,
            actor: { kind: 'tidy', source: 'memory-tidy' },
            reason: `Retired synonym key "${key}" in favor of pinned "${canonical}"`,
          })
        } else {
          const targetBefore = cloneEntry(target)
          const targetTime = effectiveUpdatedAt.get(canonical) ?? target.updatedAt ?? 0
          const combinedTags = normalizeTags([...(target.tags ?? []), ...(aliasSnap.tags ?? [])])
          let nextValue = target.value
          let nextKind = target.kind
          let nextEffectiveTime = targetTime
          if (target.kind === 'list' && aliasSnap.kind === 'list') {
            nextValue = normalizeProfileValue(mergeBoundedList(target.value, aliasSnap.value), 'list', canonical).value
            nextEffectiveTime = Math.max(targetTime, aliasTime)
          } else if (aliasTime > targetTime) {
            nextValue = aliasSnap.value
            nextKind = aliasSnap.kind
            nextEffectiveTime = aliasTime
          }
          const combined = {
            ...targetBefore,
            value: nextValue,
            kind: nextKind,
            tags: combinedTags,
            always: targetBefore.always === true || aliasSnap.always === true,
            confidence: Math.max(targetBefore.confidence ?? 0, aliasSnap.confidence ?? 0),
            updatedAt: at,
            updatedBy: { kind: 'tidy', source: `merged ${key}` },
            revision: (targetBefore.revision ?? 0) + 1,
          }
          // Enforce always entry/char cap even if target was already always and grew via merge.
          if (combined.always === true) {
            try {
              assertAlwaysCap(draft, combined)
            } catch {
              combined.always = false
            }
          }
          draft.set(canonical, combined)
          effectiveUpdatedAt.set(canonical, nextEffectiveTime)
          journalRows.push({
            id: randomUUID(),
            time,
            at,
            op: 'tidy-merge',
            key: canonical,
            before: targetBefore,
            after: cloneEntry(combined),
            mergedFrom: { key, record: aliasSnap },
            actor: { kind: 'tidy', source: 'memory-tidy' },
            reason: `Merged synonym key "${key}" into "${canonical}"`,
          })
        }
        merged += 1
      }

      if (expired > 0 || merged > 0) {
        await commitEntries(map, draft, lease, journalRows, retiredRows)
      }
      return { expired, merged }
    })
  }

  const userProfileCanonicalKeys = () => [...CANONICAL_KEYS]

  // ---------------------------------------------------------------------------
  // Private Bot explicit-write approval card (matches `privacy.js`'s `approve()`).
  async function approvePrivateBotWrite(exec, bot, { action, key, value, currentValue, tags, tagsCleared = false, until, reason }) {
    if (exec.signal?.aborted) throw invalid('The approval was cancelled, so User Profile was not changed.', 'user-profile/cancelled')
    const approval = ctx.get?.('approval')
    if (approval === undefined || exec.agent?.session === undefined) {
      throw invalid('A private Bot needs user approval before modifying the global User Profile, and approval is unavailable here.', 'user-profile/denied')
    }
    const tagsEn = Array.isArray(tags) && tags.length > 0
      ? `\nTags: ${tags.join(', ')}`
      : tagsCleared
        ? '\nTags: (clear existing tags)'
        : ''
    const tagsZh = Array.isArray(tags) && tags.length > 0
      ? `\n标签：${tags.join(', ')}`
      : tagsCleared
        ? '\n标签：（清空原有标签）'
        : ''
    const en = action === 'delete'
      ? `Private Bot ${bot.name} wants to delete a global User Profile entry:\n${key} = ${formatProfileValue(currentValue)}${reason ? `\nReason: ${reason}` : ''}`
      : `Private Bot ${bot.name} wants to write to your global User Profile:\n${key} = ${formatProfileValue(value)}${until ? ` (until ${until})` : ''}${tagsEn}${reason ? `\nReason: ${reason}` : ''}`
    const zh = action === 'delete'
      ? `隐私 Bot「${bot.name}」请求删除全局用户画像条目：\n${key} = ${formatProfileValue(currentValue)}${reason ? `\n原因：${reason}` : ''}`
      : `隐私 Bot「${bot.name}」请求写入全局用户画像：\n${key} = ${formatProfileValue(value)}${until ? `（有效期至 ${until}）` : ''}${tagsZh}${reason ? `\n原因：${reason}` : ''}`
    const outcome = await (rt.requestActionApproval ?? (request => approval.request(request)))({
      agent: exec.agent,
      toolName: 'user_profile',
      privacy: true,
      ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason: en,
      displayReason: { en, zh },
      ...(exec.signal ? { signal: exec.signal } : {}),
    }, {
      kind: 'privacy',
      action,
      key,
      ...(action === 'set'
        ? {
            value,
            ...(tags !== undefined ? { tags } : {}),
            ...(tagsCleared ? { tagsCleared: true } : {}),
          }
        : {}),
      arguments: exec.arguments,
    })
    if (outcome === 'allowed-once') return
    throw invalid(
      outcome === 'rejected'
        ? 'The user did not allow this private Bot to modify the global User Profile.'
        : outcome === 'cancelled'
          ? 'The approval was cancelled, so User Profile was not changed.'
          : 'The approval could not be answered, so User Profile was not changed.',
      'user-profile/denied',
    )
  }

  // ---------------------------------------------------------------------------
  // Single independent multi-action tool: `user_profile` (0 new systemPrompt.section).
  const roomIdOf = sessionId => rt.groupOwners?.get(sessionId)?.roomId
    ?? rt.taskOwners?.get(sessionId)?.roomId
    ?? rt.pastOwners?.get(sessionId)?.roomId

  const formatEntryLine = (entry) => {
    const tags = entry.tags?.length ? ` tags:[${entry.tags.join(', ')}]` : ''
    const until = entry.until ? ` until:${entry.until}` : ''
    const flags = [entry.pinned ? 'pinned' : '', entry.always ? 'always' : ''].filter(Boolean).join(',')
    const flagStr = flags ? ` (${flags})` : ''
    return `- ${entry.key} = ${formatProfileValue(entry.value)} [${entry.kind}${flagStr}${tags}${until}]`
  }

  async function sourceLabelFor(sessionId, roomId) {
    if (roomId !== undefined) {
      const room = rt.roomOf?.(roomId)
      return room ? `group "${room.name}" #${room.seq ?? 0}` : 'group'
    }
    const botId = rt.selfOf?.(sessionId)
    const parts = botId ? (rt.partsOfThread?.(botId, sessionId) ?? []) : []
    const at = parts.findIndex(part => part.sessionId === sessionId)
    return `part ${at === -1 ? Math.max(parts.length, 1) : at + 1}`
  }

  rt.teamTools.push(defineTool({
    name: 'user_profile',
    description: 'Read, search, set, or delete cross-Bot User Profile facts (identity.*, work.*, prefs.*, boundaries.*, interests.*, context.*, facts.*). Omit get filters for counts. Never store secrets.',
    parameters: {
      action: { type: 'string', enum: ['get', 'search', 'set', 'delete'], required: true },
      key: { type: 'string', description: 'e.g. identity.language' },
      prefix: { type: 'string', description: 'Prefix for get' },
      query: { type: 'string', description: 'Search query' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Filter/set tags' },
      value: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Value for set' },
      kind: { type: 'string', enum: ['scalar', 'list', 'note'] },
      until: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'YYYY-MM-DD' },
      reason: { type: 'string', description: 'Journal reason' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const sessionId = await rt.vaultStorage?.executionGroup?.(exec) ?? exec.agent?.id
      const botId = rt.selfOf?.(sessionId)
      const bot = botId === undefined ? undefined : rt.botOf?.(botId)
      if (bot === undefined) throw invalid('Only Bots on the team can use user_profile.')
      const roomId = rt.vaultStorage?.groupRoomOf?.(sessionId) ?? roomIdOf(sessionId)
      if (roomId !== undefined) await rt.loadSecrets?.()
      const projectForRoom = (room, text) => room === undefined ? text : (rt.redactGroupVault?.(sessionId, text) ?? text)
      const action = String(args.action ?? '').trim().toLowerCase()

      if (action === 'get') {
        const hasKey = typeof args.key === 'string' && args.key.trim() !== ''
        const hasPrefix = typeof args.prefix === 'string' && args.prefix.trim() !== ''
        const hasTags = Array.isArray(args.tags) && args.tags.length > 0
        if (hasKey) {
          const normalized = normalizeProfileKey(args.key)
          if (normalized === undefined) throw invalid(`Invalid User Profile key "${args.key.slice(0, 60)}".`)
          const entry = await getByKey(normalized, { includeExpired: false })
          if (entry === null) return projectForRoom(roomId, `User Profile has no active entry for "${normalized}".`)
          return projectForRoom(roomId, formatEntryLine(entry))
        }
        if (!hasPrefix && !hasTags) {
          const { counts } = await listEntries({ includeExpired: false })
          if (counts.total === 0) {
            return projectForRoom(roomId, 'User Profile is empty (0 active entries).')
          }
          const lines = ALLOWED_NAMESPACES
            .filter(ns => counts[ns] > 0)
            .map(ns => `- ${ns}.*: ${counts[ns]}`)
          return projectForRoom(roomId, [
            `User Profile directory (${counts.total} active entries):`,
            ...lines,
            'Call user_profile(action: "get", prefix: "prefs.") or user_profile(action: "search", query: "...") to read entries.',
          ].join('\n'))
        }
        const { entries } = await listEntries({ prefix: args.prefix, tags: args.tags, includeExpired: false })
        if (entries.length === 0) {
          return projectForRoom(roomId, 'No active User Profile entries match that filter.')
        }
        return projectForRoom(roomId, entries.map(formatEntryLine).join('\n'))
      }

      if (action === 'search') {
        const query = String(args.query ?? '').trim()
        if (query === '') throw invalid('Provide a non-empty query for action="search".')
        const { entries } = await listEntries({ query, prefix: args.prefix, tags: args.tags, includeExpired: false })
        if (entries.length === 0) {
          return projectForRoom(roomId, `No active User Profile entries match "${query.slice(0, 80)}".`)
        }
        return projectForRoom(roomId, entries.slice(0, 20).map(formatEntryLine).join('\n'))
      }

      if (action === 'set' || action === 'delete') {
        if (rt.inScheduledCheck?.() === true) {
          throw invalid(`Scheduled check scripts are read-only and cannot run user_profile(${action}).`, 'user-profile/denied')
        }
        const readOnly = rt.readOnly?.()
        if (readOnly !== undefined) {
          throw invalid(`User Profile cannot change now: ${readOnly}`, 'bot/read-only')
        }
      }

      if (action === 'set') {
        const key = normalizeProfileKey(args.key)
        if (key === undefined) {
          throw invalid(`Invalid User Profile key "${String(args.key ?? '').slice(0, 60)}". Use canonical namespaces (${ALLOWED_NAMESPACES.join(', ')}).`)
        }
        const { kind, value } = normalizeProfileValue(args.value, args.kind, key)
        const tags = args.tags !== undefined ? normalizeTags(args.tags) : undefined
        const reason = typeof args.reason === 'string' ? args.reason.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX_CHARS) : ''
        // Always check secrets and pinned state BEFORE asking a private Bot's user for approval.
        await assertNoSecret({ key, value, tags: tags ?? [], reason })
        const existing = (await loadEntriesMap()).get(key)
        if (existing?.pinned === true) {
          throw invalid(`User Profile key "${key}" is pinned by the user and cannot be modified by an Agent.`, 'user-profile/pinned')
        }
        const previewUntil = normalizeUntil(args.until, existing?.until ?? null)
        if (rt.isPrivate?.(bot.id) === true) {
          const tagsCleared = args.tags !== undefined
            && Array.isArray(tags)
            && tags.length === 0
            && Array.isArray(existing?.tags)
            && existing.tags.length > 0
          await approvePrivateBotWrite(exec, bot, { action: 'set', key, value, tags, tagsCleared, until: previewUntil, reason })
        }
        const source = await sourceLabelFor(sessionId, roomId)
        const { entry } = await setEntry({
          key,
          value,
          kind,
          tags,
          until: args.until,
          confidence: 0.9,
          reason,
          actor: { kind: 'bot', botId: bot.id, botName: bot.name, source },
          allowUserFlags: false,
        })
        return projectForRoom(roomId, `Saved User Profile entry ${entry.key} = ${formatProfileValue(entry.value)} (revision ${entry.revision}). Recorded in journal.jsonl for 1-click undo.`)
      }

      if (action === 'delete') {
        const key = normalizeProfileKey(args.key)
        if (key === undefined) throw invalid(`Invalid User Profile key "${String(args.key ?? '').slice(0, 60)}".`)
        const reason = typeof args.reason === 'string' ? args.reason.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX_CHARS) : ''
        if (reason !== '') await assertNoSecret({ key: '', value: '', reason })
        const existing = (await loadEntriesMap()).get(key)
        if (existing === undefined) {
          throw invalid(`User Profile key "${key}" does not exist.`, 'user-profile/not-found')
        }
        if (existing.pinned === true) {
          throw invalid(`User Profile key "${key}" is pinned by the user and cannot be deleted by an Agent.`, 'user-profile/pinned')
        }
        if (rt.isPrivate?.(bot.id) === true) {
          await approvePrivateBotWrite(exec, bot, { action: 'delete', key, currentValue: existing.value, reason })
        }
        const source = await sourceLabelFor(sessionId, roomId)
        await deleteEntry({
          key,
          reason,
          actor: { kind: 'bot', botId: bot.id, botName: bot.name, source },
          allowPinned: false,
          approvedEntry: existing,
        })
        return projectForRoom(roomId, `Deleted User Profile entry "${key}". Recorded in journal.jsonl for 1-click undo.`)
      }

      throw invalid(`Unknown user_profile action "${action}": expected "get", "search", "set", or "delete".`)
    },
  }))

  Object.assign(rt, {
    userProfile: {
      list: listEntries,
      getByKey,
      set: (payload) => setEntry({
        ...payload,
        actor: { kind: 'user', source: 'settings' },
        allowUserFlags: true,
      }),
      remove: (payload) => deleteEntry({
        ...payload,
        actor: { kind: 'user', source: 'settings' },
        allowPinned: true,
      }),
      history: readHistory,
      undo: undoJournal,
      alwaysBlockSync,
    },
    userProfileRecall,
    userProfileAlwaysBlock,
    userProfileApplyReviewPatches,
    userProfileTidy,
    userProfileCanonicalKeys,
  })
}

export function userProfileRoutes(rt) {
  const assertLocal = (remote) => {
    if (remote === true) {
      throw invalid('User Profile is managed on the computer.', 'bot/refused')
    }
  }
  return {
    'user-profile-list': {
      readOnly: true,
      handler: async ({ body, remote }) => {
        assertLocal(remote)
        await rt.load()
        return await rt.userProfile.list({
          prefix: body?.prefix,
          query: body?.query,
          tag: body?.tag,
          tags: body?.tags,
          includeExpired: true,
        })
      },
    },
    'user-profile-set': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        assertLocal(remote)
        await rt.load()
        return await rt.userProfile.set({
          createOnly: body?.createOnly === true,
          expectedRevision: body?.expectedRevision,
          key: body?.key,
          value: body?.value,
          kind: body?.kind,
          tags: body?.tags,
          pinned: body?.pinned,
          always: body?.always,
          until: body?.until,
          reason: body?.reason,
        })
      },
    },
    'user-profile-delete': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        assertLocal(remote)
        await rt.load()
        return await rt.userProfile.remove({
          key: body?.key,
          reason: body?.reason,
        })
      },
    },
    'user-profile-history': {
      readOnly: true,
      handler: async ({ body, remote }) => {
        assertLocal(remote)
        await rt.load()
        return await rt.userProfile.history({
          limit: body?.limit,
          cursor: body?.cursor,
        })
      },
    },
    'user-profile-undo': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        assertLocal(remote)
        await rt.load()
        return await rt.userProfile.undo(body?.journalId)
      },
    },
  }
}
