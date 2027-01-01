// Pure helpers and self-contained browser DOM evaluation functions for
// Account Vault blind credential fill, 5-layer security defense, blind 2FA/recovery capture,
// and zero-bloat JIT vault hints.
// Kept free of @deepseek-ai/* imports so isolated browser worker child processes can load it directly.

export const CREDENTIAL_FIELDS = new Set(['username', 'password', 'totp', 'recovery_code'])

export const SECRET_MASK_CSS = [
  'input[type="password"],',
  'input[autocomplete~="current-password"],',
  'input[autocomplete~="new-password"],',
  '[data-dsbot-blind-secret="1"],',
  'input[type="text"][name*="pass" i],',
  'input[type="text"][id*="pass" i],',
  'input[type="text"][aria-label*="pass" i],',
  'input[type="text"][placeholder*="pass" i],',
  'input[type="text"][aria-label*="密码"],',
  'input[type="text"][placeholder*="密码"] {',
  '  -webkit-text-security: disc !important;',
  '  color: transparent !important;',
  '  text-shadow: 0 0 12px rgba(0, 0, 0, 0.9) !important;',
  '  filter: blur(10px) !important;',
  '  caret-color: transparent !important;',
  '  background-image: none !important;',
  '}',
].join('\n')

/** Return a canonical http(s) origin or null (rejects data:, blob:, file:, about:, opaque 'null'). */
export function parseHttpOrigin(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.origin || parsed.origin === 'null') return null
    return parsed.origin
  } catch {
    return null
  }
}

export function normalizeCredentialArg(credential) {
  if (!credential || typeof credential !== 'object' || Array.isArray(credential)) {
    throw new Error('credential must be an object with accountId and field.')
  }
  const accountId = typeof credential.accountId === 'string' ? credential.accountId.trim() : ''
  if (!accountId) {
    throw new Error('credential.accountId must be a non-empty string.')
  }
  const field = typeof credential.field === 'string' ? credential.field.trim() : ''
  if (!CREDENTIAL_FIELDS.has(field)) {
    throw new Error(`credential.field must be one of: ${[...CREDENTIAL_FIELDS].join(', ')}.`)
  }
  return { accountId, field }
}

/**
 * Parse browser_exec type()/fill() arguments supporting plain text OR blind credential objects.
 * Guarantees text and credential are mutually exclusive.
 */
export function parseScriptTypeArgs(textOrOptions, submit) {
  if (textOrOptions !== null && typeof textOrOptions === 'object') {
    const hasText = textOrOptions.text !== undefined && textOrOptions.text !== null
    const hasNestedCred = textOrOptions.credential !== undefined && textOrOptions.credential !== null
    const isDirectCred = !hasNestedCred && !hasText
      && (typeof textOrOptions.accountId === 'string' || typeof textOrOptions.field === 'string')
    if (hasText && (hasNestedCred || isDirectCred)) {
      throw new Error('Provide either text or credential, not both.')
    }
    if (hasNestedCred || isDirectCred) {
      const cred = hasNestedCred
        ? textOrOptions.credential
        : { accountId: textOrOptions.accountId, field: textOrOptions.field }
      const sub = typeof submit === 'boolean' ? submit : textOrOptions.submit === true
      return { credential: normalizeCredentialArg(cred), submit: sub }
    }
    if (hasText) {
      const sub = typeof submit === 'boolean' ? submit : textOrOptions.submit === true
      return { text: String(textOrOptions.text), submit: sub }
    }
    throw new Error('Provide either text or credential to fill.')
  }
  return { text: String(textOrOptions ?? ''), submit: submit === true }
}

/** Scrub a single-shot secret string (and its JSON/URL encodings) from output or error text. */
export function scrubSecretText(text, secret) {
  if (typeof text !== 'string' || typeof secret !== 'string' || secret.length < 4) return text
  const variants = new Set([secret])
  const compact = secret.replace(/[\s-]+/g, '')
  if (compact.length >= 6 && compact !== secret) variants.add(compact)
  const trimmed = secret.trim()
  if (trimmed.length >= 4) variants.add(trimmed)
  try {
    const escaped = JSON.stringify(secret).slice(1, -1)
    if (escaped.length >= 4) variants.add(escaped)
  } catch {}
  try {
    const encoded = encodeURIComponent(secret)
    if (encoded.length >= 4) variants.add(encoded)
    // Match RFC 3986 / secrets.js encodeUrlComponent so URL-encoded !'()* forms are also scrubbed.
    const rfc3986 = encoded.replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    if (rfc3986.length >= 4) variants.add(rfc3986)
  } catch {}
  let out = text
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    if (out.includes(variant)) out = out.split(variant).join('[redacted]')
  }
  return out
}

export function scrubSecretError(error, secret) {
  const message = scrubSecretText(String(error?.message ?? error ?? 'Browser credential fill failed.'), secret)
  const clean = new Error(message)
  if (typeof error?.code === 'string') clean.code = error.code
  return clean
}

/**
 * Self-contained browser DOM evaluator returning the element's live document origin/URL.
 * Must NOT close over outer variables.
 */
export function inspectElementFrameOrigin(el) {
  const docView = el?.ownerDocument?.defaultView
  return {
    docOrigin: typeof docView?.origin === 'string' ? docView.origin : '',
    docUrl: typeof docView?.location?.href === 'string' ? docView.location.href : '',
  }
}

/**
 * Self-contained browser DOM evaluator for Layer 1 (docOrigin) & Layer 2 (DOM semantic check).
 * Must NOT close over outer variables.
 */
export function inspectCredentialTarget(el, { field }) {
  if (!el || el.nodeType !== 1) {
    return { ok: false, code: 'invalid-target', reason: 'Target is not a DOM element.' }
  }
  const tag = String(el.tagName || '').toLowerCase()
  const isContentEditable = Boolean(el.isContentEditable)
    || (el.getAttribute('contenteditable') !== null && el.getAttribute('contenteditable') !== 'false')
  const rawType = String(el.getAttribute('type') ?? '').trim().toLowerCase()
  const domType = typeof el.type === 'string' ? el.type.trim().toLowerCase() : ''
  const effectiveType = domType || rawType || 'text'
  const acTokens = String(el.getAttribute('autocomplete') ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  const docView = el.ownerDocument?.defaultView
  const docOrigin = typeof docView?.origin === 'string' ? docView.origin : ''
  const docUrl = typeof docView?.location?.href === 'string' ? docView.location.href : ''

  if (field === 'password') {
    if (tag !== 'input' || isContentEditable) {
      return {
        ok: false,
        code: 'invalid-target',
        reason: 'Refused to fill password into a non-input element (textarea, contenteditable, or custom widget). Use a native password input or call browser_handoff.',
        docOrigin,
        docUrl,
      }
    }
    const isPasswordType = effectiveType === 'password'
    const hasPasswordAutocomplete = acTokens.includes('current-password') || acTokens.includes('new-password')
    if (!isPasswordType && !(effectiveType === 'text' && hasPasswordAutocomplete)) {
      return {
        ok: false,
        code: 'invalid-target',
        reason: `Refused to fill password into <input type="${effectiveType}"> without password semantics. Use a password input or call browser_handoff.`,
        docOrigin,
        docUrl,
      }
    }
  } else {
    if (tag !== 'input' || isContentEditable) {
      return {
        ok: false,
        code: 'invalid-target',
        reason: `Refused to fill "${field}" into a non-input element.`,
        docOrigin,
        docUrl,
      }
    }
    const nonFillable = new Set(['button', 'submit', 'reset', 'image', 'file', 'hidden', 'checkbox', 'radio', 'range', 'color'])
    if (nonFillable.has(effectiveType)) {
      return {
        ok: false,
        code: 'invalid-target',
        reason: `Refused to fill "${field}" into <input type="${effectiveType}">.`,
        docOrigin,
        docUrl,
      }
    }
    if (field === 'recovery_code' || field === 'totp') {
      const attrsText = [
        el.getAttribute('autocomplete') ?? '',
        el.getAttribute('name') ?? '',
        el.getAttribute('id') ?? '',
        el.getAttribute('placeholder') ?? '',
        el.getAttribute('aria-label') ?? '',
        el.getAttribute('title') ?? '',
        el.getAttribute('data-testid') ?? '',
      ].join(' ')
      let labelText = ''
      if (el.labels) {
        try { labelText += ' ' + Array.from(el.labels).map(n => n?.innerText || n?.textContent || '').join(' ') } catch {}
      }
      const closestLabel = el.closest?.('label')
      if (closestLabel) labelText += ' ' + (closestLabel.innerText || closestLabel.textContent || '')
      const labelledBy = String(el.getAttribute('aria-labelledby') ?? '').trim()
      const root = el.getRootNode?.() ?? el.ownerDocument
      if (labelledBy && root?.getElementById) {
        for (const lid of labelledBy.split(/\s+/)) {
          const refNode = root.getElementById(lid)
          if (refNode) labelText += ' ' + (refNode.innerText || refNode.textContent || '')
        }
      }
      let formCtx
      for (let node = el; node && !formCtx; node = node.getRootNode?.()?.host) {
        formCtx = node.closest?.('form, fieldset, [role="dialog"]')
      }
      let formText = ''
      if (formCtx?.querySelectorAll) {
        formText = Array.from(formCtx.querySelectorAll('legend, h1, h2, h3, h4'))
          .slice(0, 6)
          .map(n => n?.innerText || n?.textContent || '')
          .join(' ')
          .slice(0, 300)
      }
      // Reject non-auth fields (search, email, comment, promo/coupon, zip, phone, address, etc.)
      // even when they sit inside a form or dialog whose heading mentions "verify" or "code".
      const nonAuthAttrRe = /(?:^|[^a-z])(?:search|query|email|e-mail|mail|url|website|homepage|comment|comments|message|msg|note|notes|promo|coupon|voucher|discount|referral|invite|gift|zip|postal|postcode|phone|tel|mobile|address|street|city|bio|feedback|support|subject|title|username|user.?name|card|cvv|cvc|ssn|dob|birth)(?:[^a-z]|$)|搜索|邮箱|邮件|网址|评论|留言|备注|简介|优惠码|折扣码|兑换码|邀请码|邮编|电话|手机|地址|卡号/i
      const nonAuthLabelRe = /(?:^|[^a-z])(?:search|query|email\s+address|website|url|comment|comments|message|note|notes|promo|coupon|voucher|discount|referral|invite\s+code|gift\s+code|zip|postal|postcode|street\s+address|billing\s+address|shipping\s+address|card\s+number|cvv|cvc|ssn|date\s+of\s+birth)(?:[^a-z]|$)|搜索|邮箱地址|网址|评论|留言|备注|优惠码|折扣码|兑换码|邀请码|邮编|收货地址|卡号/i
      const nonAuthFormRe = /(?:^|[^a-z])(?:promo|coupon|voucher|discount|referral|gift\s+code|comment|feedback|newsletter|shipping|billing)(?:[^a-z]|$)|优惠码|折扣码|兑换码|邀请码|评论|留言/i

      if (field === 'recovery_code') {
        const nonAuthTypes = new Set(['search', 'url', 'email', 'tel'])
        if (nonAuthTypes.has(effectiveType)) {
          return {
            ok: false,
            code: 'invalid-target',
            reason: `Refused to fill recovery_code into <input type="${effectiveType}">. Use a recovery/2FA code input or call browser_handoff.`,
            docOrigin,
            docUrl,
          }
        }
        const explicitRecoveryRe = /(?:recovery|backup|scratch|emergency|2fa|mfa|totp|otp|one.?time|passcode|security.?code|auth(?:enticat\w*)?.?code|verif(?:y|ication).?code|恢复码|备用码|备用|验证码|动态码|安全码|两步|双因素)/i
        const hasExplicitRecovery = acTokens.includes('one-time-code')
          || explicitRecoveryRe.test(attrsText)
          || explicitRecoveryRe.test(labelText)
        const hasGenericCode = /\bcode\b/i.test(`${attrsText} ${labelText}`)
          && explicitRecoveryRe.test(formText) && !nonAuthFormRe.test(formText)
        const isNonAuthInput = nonAuthAttrRe.test(attrsText)
          || (!hasExplicitRecovery && nonAuthLabelRe.test(labelText))
        const hasRecoverySemantics = !isNonAuthInput && (hasExplicitRecovery || hasGenericCode)
        if (!hasRecoverySemantics) {
          return {
            ok: false,
            code: 'invalid-target',
            reason: 'Refused to fill recovery_code into an input without recovery/backup/2FA code semantics. Use a recovery code field or call browser_handoff.',
            docOrigin,
            docUrl,
          }
        }
      } else {
        const allowedOtpTypes = new Set(['text', 'number', 'tel', 'password'])
        if (!allowedOtpTypes.has(effectiveType)) {
          return {
            ok: false,
            code: 'invalid-target',
            reason: `Refused to fill totp into <input type="${effectiveType}">. Use a 2FA/OTP code input or call browser_handoff.`,
            docOrigin,
            docUrl,
          }
        }
        const explicitOtpRe = /(?:one.?time|totp|2fa|mfa|otp|authenticator|passcode|security.?code|auth(?:enticat\w*)?.?code|verif(?:y|ication).?code|two.?factor|multi.?factor|动态码|验证码|验证器|安全码|两步|双因素|一次性)/i
        const genericOtpRe = /\b(?:code|token)\b/i
        const rawMaxLen = el.getAttribute('maxlength') ?? el.maxLength
        const maxLen = rawMaxLen !== null && rawMaxLen !== undefined && rawMaxLen !== '' ? Number(rawMaxLen) : -1
        const inputMode = String(el.getAttribute('inputmode') ?? '').trim().toLowerCase()
        const pattern = String(el.getAttribute('pattern') ?? '')
        const isNumericHint = effectiveType === 'number'
          || effectiveType === 'tel'
          || inputMode === 'numeric'
          || inputMode === 'decimal'
          || /\[0-9\]|\\d/.test(pattern)
        const nonOtpShortRe = /zip|postal|postcode|phone|mobile|card|cvv|cvc|cc-|expir|year|birth|dob|ssn|邮编|电话|手机|卡号|有效期/i
        const hasShortNumericOtp = maxLen >= 6 && maxLen <= 8 && isNumericHint
          && !`${attrsText} ${labelText}`.trim() && !nonOtpShortRe.test(formText) && !nonAuthFormRe.test(formText)
        const hasExplicitOtp = acTokens.includes('one-time-code')
          || explicitOtpRe.test(attrsText)
          || explicitOtpRe.test(labelText)
        const hasGenericOtp = (genericOtpRe.test(attrsText) || genericOtpRe.test(labelText))
          && explicitOtpRe.test(formText) && !nonAuthFormRe.test(formText)
        const isNonAuthInput = nonAuthAttrRe.test(attrsText)
          || (!hasExplicitOtp && nonAuthLabelRe.test(labelText))
        const hasOtpSemantics = !isNonAuthInput && (
          hasExplicitOtp
          || hasGenericOtp
          || hasShortNumericOtp
        )
        if (!hasOtpSemantics) {
          return {
            ok: false,
            code: 'invalid-target',
            reason: 'Refused to fill totp into an input without 2FA/OTP code semantics. Use a 2FA/OTP input or call browser_handoff.',
            docOrigin,
            docUrl,
          }
        }
      }
    }
  }
  return {
    ok: true,
    tag,
    effectiveType,
    docOrigin,
    docUrl,
  }
}

/** Parse and validate an otpauth://totp/... URI. */
export function parseOtpauthTotpUri(rawUri) {
  if (typeof rawUri !== 'string') return null
  const uri = rawUri.trim()
  if (!/^otpauth:\/\/totp\//i.test(uri)) return null
  let parsed
  try {
    parsed = new URL(uri)
  } catch {
    return null
  }
  if (parsed.protocol.toLowerCase() !== 'otpauth:' || parsed.hostname.toLowerCase() !== 'totp') return null
  const secret = (parsed.searchParams.get('secret') ?? '').replace(/[\s-]+/g, '').toUpperCase()
  if (!/^[A-Z2-7]{8,128}=*$/.test(secret)) return null

  const rawLabel = parsed.pathname.replace(/^\/+/, '')
  let label = rawLabel
  try { label = decodeURIComponent(rawLabel) } catch { /* keep raw label on malformed percent-encoding */ }
  let issuer = (parsed.searchParams.get('issuer') ?? '').trim()
  if (!issuer && label.includes(':')) {
    issuer = label.split(':')[0].trim()
  }
  const rawAlgo = (parsed.searchParams.get('algorithm') ?? 'SHA1').trim().toUpperCase()
  const algorithm = rawAlgo === 'SHA256' || rawAlgo === 'SHA512' ? rawAlgo : 'SHA1'
  const rawDigits = Number(parsed.searchParams.get('digits'))
  const digits = rawDigits === 8 ? 8 : 6
  const rawPeriod = Number(parsed.searchParams.get('period'))
  const period = Number.isInteger(rawPeriod) && rawPeriod >= 1 && rawPeriod <= 300 ? rawPeriod : 30

  return {
    otpauthUri: uri,
    secret,
    ...(issuer ? { issuer } : {}),
    algorithm,
    digits,
    period,
  }
}

const OTPAUTH_URI_RE = /otpauth:\/\/totp\/[^\s"'<>]+/i
const BASE32_GROUPED_RE = /(?<![A-Za-z0-9])([A-Za-z2-7]{4}(?:[\s-]+[A-Za-z2-7]{4}){3,15}(?:[\s-]+[A-Za-z2-7=]{2,4})?)(?![A-Za-z0-9])/g
const BASE32_CONTINUOUS_RE = /(?<![A-Za-z0-9/_-])([A-Za-z2-7]{16,128}=*)(?![A-Za-z0-9/_-])/g

/**
 * Extract a TOTP otpauth:// URI or Base32 setup key from text.
 * Returns `{ kind: 'uri', parsed }` or `{ kind: 'text', secret }` or null.
 */
export function extractTotpFromText(rawText, { requireContext = false } = {}) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null
  const uriMatch = OTPAUTH_URI_RE.exec(rawText)
  if (uriMatch) {
    const parsed = parseOtpauthTotpUri(uriMatch[0])
    if (parsed) return { kind: 'uri', parsed }
  }
  if (requireContext && !/setup[ _-]?key|authenticator|totp|2fa|otp[ _-]?secret|验证器|设置密钥/i.test(rawText)) return null
  // Check grouped 4-char Base32 setup keys first (e.g. "JBSW Y3DP EHPK 3PXP").
  // Require both Base32 letters and digits (2-7), or uppercase Base32 with explicit '=' padding,
  // so ordinary ALL-CAPS phrases like "CODE BREAK TEST UNIT" are never captured as 2FA seeds.
  for (const match of rawText.matchAll(BASE32_GROUPED_RE)) {
    const raw = match[1]
    const clean = raw.replace(/[\s-]+/g, '').toUpperCase()
    if (!/^[A-Z2-7]{16,128}=*$/.test(clean)) continue
    const hasDigit = /[2-7]/.test(clean)
    const hasLetter = /[A-Z]/.test(clean)
    const hasPadding = clean.endsWith('=')
    const isUpper = raw === raw.toUpperCase()
    if ((hasDigit && hasLetter) || (hasPadding && isUpper)) {
      return { kind: 'text', secret: clean }
    }
  }
  // Check continuous Base32 setup keys (e.g. "JBSWY3DPEHPK3PXP").
  for (const match of rawText.matchAll(BASE32_CONTINUOUS_RE)) {
    const raw = match[1]
    const clean = raw.toUpperCase()
    if (!/^[A-Z2-7]{16,128}=*$/.test(clean)) continue
    const hasDigit = /[2-7]/.test(clean)
    const hasLetter = /[A-Z]/.test(clean)
    const hasPadding = clean.endsWith('=')
    const isUpper = raw === raw.toUpperCase()
    if ((hasDigit && hasLetter) || (hasPadding && isUpper)) {
      return { kind: 'text', secret: clean }
    }
  }
  return null
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const HYPHEN_CODE_RE = /^[A-Za-z0-9]{3,8}(?:-[A-Za-z0-9]{3,8}){1,5}$/
const SPACE_GROUPED_CODE_RE = /^[A-Za-z0-9]{4}(?: [A-Za-z0-9]{4}){1,3}$/
const BARE_CODE_RE = /^(?=.*\d)[A-Za-z0-9]{6,24}$/
const PROSE_HYPHEN_BLACKLIST = new Set([
  'two-factor', 'one-time', 'sign-in', 'log-in', 'sign-up', 'log-out',
  'setup-key', 'backup-code', 'backup-codes', 'recovery-code', 'recovery-codes',
  'multi-factor', 'single-use', 'cross-origin', 'read-only',
])

function isLikelyRecoveryCode(token) {
  const value = token.trim()
  if (!value || value.length < 6 || value.length > 40) return false
  if (ISO_DATE_RE.test(value)) return false
  if (PROSE_HYPHEN_BLACKLIST.has(value.toLowerCase()) || /^(?:2fa|mfa|otp|totp|one-time|verification|security|authenticator)-codes?$/i.test(value)) return false
  if (HYPHEN_CODE_RE.test(value)) {
    const parts = value.split('-')
    const hasDigit = /\d/.test(value)
    const isUpper = value === value.toUpperCase()
    const uniformLong = parts.every(p => p.length === parts[0].length && p.length >= 4)
    return hasDigit || isUpper || parts.length >= 3 || uniformLong
  }
  if (SPACE_GROUPED_CODE_RE.test(value)) {
    return /\d/.test(value) || value === value.toUpperCase()
  }
  if (BARE_CODE_RE.test(value)) {
    return true
  }
  return false
}

export function extractRecoveryCodesFromText(rawText, { minCount = 1, maxCount = 50, labelled = false } = {}) {
  if (typeof rawText !== 'string' || !rawText.trim()) return []
  const seen = new Set()
  const codes = []
  const add = candidate => {
    const clean = candidate.trim()
    if (!clean || seen.has(clean)) return
    if (isLikelyRecoveryCode(clean)) {
      seen.add(clean)
      codes.push(clean)
    }
  }
  const lines = rawText.split(/\r?\n/u)
  for (const rawLine of lines) {
    const line = rawLine
      .replace(/^\s*(?:\d+[.)]\s+|[-*•·]\s+)/u, '')
      .trim()
    if (!line) continue
    if (isLikelyRecoveryCode(line)) {
      add(line)
      if (codes.length >= maxCount) break
      continue
    }
    // Split multi-column lines (tabs, commas, semicolons, or 2+ spaces).
    const parts = line.split(/(?:\t|,|;|\s{2,})/u).map(p => p.trim()).filter(Boolean)
    if (parts.length > 1) {
      for (const part of parts) {
        add(part.replace(/^\d+[.)]\s+/u, ''))
        if (codes.length >= maxCount) break
      }
      if (codes.length >= maxCount) break
      continue
    }
    // Single-space separated hyphenated or digit-bearing codes (e.g. "ab12-cd34 ef56-gh78").
    const words = line.split(/\s+/u)
    if (words.length >= 2 && words.every(w => HYPHEN_CODE_RE.test(w) || BARE_CODE_RE.test(w))) {
      for (const word of words) {
        add(word)
        if (codes.length >= maxCount) break
      }
    }
    if (codes.length >= maxCount) break
  }
  // A bare order number or date on an unrelated element is not evidence of
  // a backup code. Numeric lists need consistent, grouped formatting or a label.
  const hasLabel = labelled || /recovery|backup|scratch|emergency|恢复码|备用码|应急码/i.test(rawText)
  const plausible = codes.filter(code => {
    if (/^(?:19|20)\d\d[- ]?(?:0[1-9]|1[012])(?:0[1-9]|[12]\d|3[01])$/.test(code)) return false
    if (/^\d+$/.test(code)) return hasLabel && code.length >= 8
    if (/^\d{4}[- ]\d{4}$/.test(code)) return hasLabel || codes.length >= 2
    return hasLabel || !BARE_CODE_RE.test(code) || codes.length >= 2
  })
  return plausible.length >= minCount ? plausible : []
}

function oneLine(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim()
}

/**
 * Format the compact 1-line JIT vault hint appended to browser_snapshot ONLY when
 * saved accounts match the current page origin OR the page has password/2FA inputs.
 * Returns empty string on ordinary pages (0 extra tokens).
 */
export function formatVaultHint({ origin, accounts = [], hasPasswordField = false, hasOtpField = false, isGroup = false }) {
  const list = Array.isArray(accounts) ? accounts : []
  if (list.length === 0 && !hasPasswordField && !hasOtpField) return ''
  let host = ''
  try { host = new URL(origin).hostname } catch { host = oneLine(origin) }

  if (list.length > 0) {
    const shown = list.slice(0, 5).map(acct => {
      const id = oneLine(acct.id)
      const parts = [oneLine(acct.authMethod || 'password')]
      if (acct.parentAccountId) {
        const parentOrigin = !isGroup && Array.isArray(acct.parent?.origins) && acct.parent.origins[0]
          ? `(${oneLine(acct.parent.origins[0])})`
          : ''
        parts.push(`parent=${oneLine(acct.parentAccountId)}${parentOrigin}`)
      }
      const creds = []
      if (acct.hasPassword) creds.push('password')
      if (acct.hasTotp) creds.push('totp')
      if (acct.hasRecoveryCodes) creds.push('recovery')
      if (creds.length > 0) parts.push(`has=${creds.join('+')}`)
      if (acct.status === 'pending_signup') parts.push('pending')
      return `${id}[${parts.join(', ')}]`
    })
    if (list.length > 5) shown.push(`+${list.length - 5} more`)
    const guidance = hasOtpField && list.every(a => !a.hasTotp)
      ? 'use browser_type(ref, credential={accountId, field}) or vault_account(capture_totp)'
      : 'use browser_type(ref, credential={accountId, field})'
    return `[Vault: ${shown.join('; ')} — ${guidance}]`
  }

  if (hasOtpField && !hasPasswordField) {
    return `[Vault: 2FA field on ${host} — use browser_type(ref, credential={accountId, field:"totp"}) or vault_account(capture_totp)]`
  }
  return `[Vault: no saved account for ${host} — use vault_account(prepare) for signup, vault_account(list), or browser_handoff("login")]`
}

/**
 * Self-contained browser DOM evaluator for targeted TOTP capture on a ref.
 * Must NOT close over outer variables.
 */
export async function inspectTotpElement(el) {
  if (!el || el.nodeType !== 1) return null
  const uriRe = /otpauth:\/\/totp\/[^\s"'<>]+/i
  const uris = []
  const texts = []
  const addUri = raw => {
    if (typeof raw !== 'string' || !raw) return
    const direct = uriRe.exec(raw)
    if (direct) { uris.push(direct[0]); return }
    try {
      const decoded = decodeURIComponent(raw)
      const decMatch = uriRe.exec(decoded)
      if (decMatch) uris.push(decMatch[0])
    } catch {}
  }
  const inspectAttrs = node => {
    if (!node || node.nodeType !== 1) return
    for (const attr of Array.from(node.attributes ?? [])) {
      addUri(attr.value)
    }
    if (typeof node.value === 'string' && node.value.trim()) {
      addUri(node.value)
      texts.push(node.value.trim())
    }
  }
  inspectAttrs(el)
  for (const child of el.querySelectorAll?.('a, img, canvas, svg, code, pre, input, kbd, samp, [data-secret], [data-otpauth]') ?? []) {
    inspectAttrs(child)
  }
  const rawText = (el.innerText || el.textContent || '').trim()
  if (rawText) {
    addUri(rawText)
    texts.push(rawText)
  }

  // Try BarcodeDetector and inline canvas/image data extraction.
  const visual = el.matches?.('canvas, img, svg, table')
    ? el
    : el.querySelector?.('canvas, img, svg, table') ?? null
  let barcodeText = null
  let imageDataUrl = null
  if (visual) {
    const vTag = String(visual.tagName || '').toLowerCase()
    const w = vTag === 'img' ? visual.naturalWidth : visual.width
    const h = vTag === 'img' ? visual.naturalHeight : visual.height
    if (typeof window.BarcodeDetector === 'function' && (vTag === 'canvas' || vTag === 'img')
      && w > 0 && h > 0 && w <= 4096 && h <= 4096 && w * h <= 4_000_000) {
      try {
        const detector = new window.BarcodeDetector({ formats: ['qr_code'] })
        const results = await detector.detect(visual)
        const hit = results?.find(r => typeof r?.rawValue === 'string' && r.rawValue.trim())
        if (hit) barcodeText = hit.rawValue.trim()
      } catch {}
    }
    if (!barcodeText && vTag === 'canvas') {
      if (visual.width > 0 && visual.height > 0 && visual.width <= 4096 && visual.height <= 4096 && visual.width * visual.height <= 4_000_000) {
        try {
          const url = visual.toDataURL('image/png')
          if (url.length <= 5_600_000) imageDataUrl = url
        } catch {}
      }
    } else if (!barcodeText && vTag === 'img') {
      const src = String(visual.getAttribute('src') || visual.currentSrc || '').trim()
      if (/^data:image\/(?:png|jpeg|jpg);base64,/i.test(src)) {
        if (src.length <= 5_600_000) imageDataUrl = src
      } else if (visual.complete && visual.naturalWidth > 0 && visual.naturalHeight > 0
        && visual.naturalWidth <= 4096 && visual.naturalHeight <= 4096
        && visual.naturalWidth * visual.naturalHeight <= 4_000_000) {
        try {
          const c = document.createElement('canvas')
          c.width = visual.naturalWidth
          c.height = visual.naturalHeight
          const ctx2d = c.getContext('2d')
          if (ctx2d) {
            ctx2d.fillStyle = '#ffffff'
            ctx2d.fillRect(0, 0, c.width, c.height)
            ctx2d.drawImage(visual, 0, 0)
            const url = c.toDataURL('image/png')
            if (url.length <= 5_600_000) imageDataUrl = url
          }
        } catch {}
      }
    }
  }
  const rect = (visual ?? el).getBoundingClientRect?.()
  const isVisualCandidate = Boolean(visual) || Boolean(
    rect && rect.width >= 60 && rect.height >= 60 && rect.width / rect.height >= 0.7 && rect.width / rect.height <= 1.4,
  )
  return { uris, texts, barcodeText, imageDataUrl, isVisualCandidate }
}

/**
 * Self-contained browser DOM evaluator to auto-scan the current page for TOTP material.
 * Marks top visual QR candidates with temporary `data-dsbot-qr-idx` for screenshot fallback.
 * Must NOT close over outer variables.
 */
export async function scanPageForTotp() {
  const uriRe = /otpauth:\/\/totp\/[^\s"'<>]+/gi
  const uris = []
  const addUrisFrom = raw => {
    if (typeof raw !== 'string' || !raw) return
    for (const m of raw.matchAll(uriRe)) uris.push(m[0])
    if (raw.includes('%3A%2F%2F') || raw.includes('%3a%2f%2f')) {
      try {
        const dec = decodeURIComponent(raw)
        for (const m of dec.matchAll(uriRe)) uris.push(m[0])
      } catch {}
    }
  }

  // 1. Direct otpauth:// links and attributes
  for (const el of document.querySelectorAll('a[href], [data-otpauth], [data-uri], [data-qr], img[src]')) {
    for (const attr of Array.from(el.attributes ?? [])) addUrisFrom(attr.value)
  }
  addUrisFrom(document.body?.innerText ?? '')

  // 2. Visual QR candidates (ranked by relevance + square geometry)
  const hintRe = /qr|totp|2fa|mfa|otp|auth|authenticator|verify|two.?factor|二步|双因素|验证器|动态码/i
  const scored = []
  for (const el of document.querySelectorAll('canvas, img, svg, table, [role="img"]')) {
    const rect = el.getBoundingClientRect?.()
    if (!rect || rect.width < 60 || rect.height < 60 || rect.width > 900 || rect.height > 900) continue
    const ratio = rect.width / rect.height
    if (ratio < 0.7 || ratio > 1.4) continue
    const tag = String(el.tagName || '').toLowerCase()
    if (tag === 'table' && el.querySelectorAll('td, th').length < 100) continue
    const identity = [
      el.id,
      typeof el.className === 'string' ? el.className : '',
      el.getAttribute('alt') || '',
      el.getAttribute('aria-label') || '',
      el.getAttribute('title') || '',
      el.getAttribute('data-testid') || '',
      tag === 'img' ? (el.getAttribute('src') || '').slice(0, 120) : '',
    ].join(' ')
    let score = 1
    if (hintRe.test(identity)) score += 10
    if (Math.abs(ratio - 1) <= 0.08) score += 3
    if (tag === 'canvas' || tag === 'svg') score += 2
    const parentText = (el.parentElement?.innerText || '').slice(0, 200)
    if (hintRe.test(parentText)) score += 4
    scored.push({ el, score, tag })
  }
  scored.sort((a, b) => b.score - a.score)
  const topVisual = scored.slice(0, 6)
  const qrCandidates = []

  let detector = null
  if (typeof window.BarcodeDetector === 'function') {
    try { detector = new window.BarcodeDetector({ formats: ['qr_code'] }) } catch {}
  }

  for (let i = 0; i < topVisual.length; i += 1) {
    const { el, tag } = topVisual[i]
    el.setAttribute('data-dsbot-qr-idx', String(i))
    let barcodeText = null
    let imageDataUrl = null
    const w = tag === 'img' ? el.naturalWidth : el.width
    const h = tag === 'img' ? el.naturalHeight : el.height
    if (detector && (tag === 'canvas' || tag === 'img')
      && w > 0 && h > 0 && w <= 4096 && h <= 4096 && w * h <= 4_000_000) {
      try {
        const res = await detector.detect(el)
        const hit = res?.find(r => typeof r?.rawValue === 'string' && r.rawValue.trim())
        if (hit) barcodeText = hit.rawValue.trim()
      } catch {}
    }
    if (!barcodeText && tag === 'canvas') {
      if (el.width > 0 && el.height > 0 && el.width <= 4096 && el.height <= 4096 && el.width * el.height <= 4_000_000) {
        try {
          const url = el.toDataURL('image/png')
          if (url.length <= 5_600_000) imageDataUrl = url
        } catch {}
      }
    } else if (!barcodeText && tag === 'img') {
      const src = String(el.getAttribute('src') || el.currentSrc || '').trim()
      if (/^data:image\/(?:png|jpeg|jpg);base64,/i.test(src)) {
        if (src.length <= 5_600_000) imageDataUrl = src
      } else if (el.complete && el.naturalWidth > 0 && el.naturalHeight > 0
        && el.naturalWidth <= 4096 && el.naturalHeight <= 4096
        && el.naturalWidth * el.naturalHeight <= 4_000_000) {
        try {
          const c = document.createElement('canvas')
          c.width = el.naturalWidth
          c.height = el.naturalHeight
          const ctx2d = c.getContext('2d')
          if (ctx2d) {
            ctx2d.fillStyle = '#ffffff'
            ctx2d.fillRect(0, 0, c.width, c.height)
            ctx2d.drawImage(el, 0, 0)
            const url = c.toDataURL('image/png')
            if (url.length <= 5_600_000) imageDataUrl = url
          }
        } catch {}
      }
    }
    qrCandidates.push({ index: i, barcodeText, imageDataUrl })
  }

  // 3. Base32 setup key text candidates
  const secretTexts = []
  const seenText = new Set()
  const pushText = (val, explicit = false) => {
    const clean = String(val ?? '').trim()
    if (!clean || clean.length < 16 || clean.length > 500 || seenText.has(clean)) return
    seenText.add(clean)
    secretTexts.push({ text: clean, explicit })
  }
  const explicitSelector = '[data-secret], [data-totp-secret], [class*="secret" i], [id*="secret" i], [data-testid*="secret" i], [class*="setup-key" i], [id*="setup-key" i]'
  for (const el of document.querySelectorAll(explicitSelector)) {
    pushText(el.getAttribute('data-secret') || el.getAttribute('data-totp-secret') || el.value || el.innerText || el.textContent, true)
  }
  for (const el of document.querySelectorAll('code, pre, kbd, samp, input[readonly], input[type="text"]')) {
    const val = el.value || el.innerText || el.textContent || ''
    const near = [el.getAttribute('aria-label'), el.previousElementSibling?.innerText?.slice(0, 120), el.parentElement?.innerText?.slice(0, 200)].join(' ')
    pushText(val, hintRe.test(near) || /setup[ _-]?key|secret[ _-]?key|设置密钥/i.test(near))
  }

  return { uris, qrCandidates, secretTexts }
}

/**
 * Self-contained browser DOM evaluator for targeted recovery code capture on a ref.
 * Must NOT close over outer variables.
 */
export function inspectRecoveryElement(el) {
  if (!el || el.nodeType !== 1) return ''
  const tag = String(el.tagName || '').toLowerCase()
  const hint = [el.id, el.getAttribute?.('aria-label'), el.previousElementSibling?.innerText?.slice(0, 160)].join(' ')
  const labelled = /recovery|backup|scratch|emergency|恢复码|备用码|应急码/i.test(hint)
  if ((tag === 'textarea' || tag === 'input') && typeof el.value === 'string' && el.value.trim()) {
    return { text: el.value, labelled }
  }
  const items = Array.from(el.querySelectorAll?.('li, code, pre, td') ?? [])
    .map(n => (n.innerText || n.textContent || '').trim())
    .filter(Boolean)
  const text = items.length > 0 ? items.join('\n') : (el.innerText || el.textContent || '').trim()
  return { text, labelled }
}

/**
 * Self-contained browser DOM evaluator to auto-scan the current page for recovery/backup codes.
 * Must NOT close over outer variables.
 */
export function scanPageForRecovery() {
  const hintRe = /recovery|backup|scratch|emergency|恢复码|备用码|备用验证码|应急码/i
  const blocks = []
  const seen = new Set()
  const addBlock = (text, priority) => {
    const clean = String(text ?? '').trim()
    if (!clean || clean.length > 10_000 || seen.has(clean)) return
    seen.add(clean)
    blocks.push({ text: clean, priority })
  }

  const readNode = node => {
    const tag = String(node.tagName || '').toLowerCase()
    if ((tag === 'textarea' || tag === 'input') && typeof node.value === 'string' && node.value.trim()) {
      return node.value
    }
    const items = Array.from(node.querySelectorAll?.('li, code, pre, td') ?? [])
      .map(n => (n.innerText || n.textContent || '').trim())
      .filter(Boolean)
    return items.length > 0 ? items.join('\n') : (node.innerText || node.textContent || '').trim()
  }

  const explicitSelector = '[class*="recovery" i], [id*="recovery" i], [data-testid*="recovery" i], [class*="backup" i], [id*="backup" i], [data-testid*="backup" i]'
  for (const el of document.querySelectorAll(explicitSelector)) {
    addBlock(readNode(el), 3)
  }
  for (const el of document.querySelectorAll('pre, code, textarea, ul, ol, table')) {
    const near = [
      el.getAttribute('aria-label') || '',
      el.previousElementSibling?.innerText || '',
      el.parentElement?.innerText?.slice(0, 240) || '',
    ].join(' ')
    const priority = hintRe.test(near) ? 2 : 1
    addBlock(readNode(el), priority)
  }
  blocks.sort((a, b) => b.priority - a.priority)
  return blocks
}
