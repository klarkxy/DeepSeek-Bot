// Account Vault settings panel: manages website/service accounts (grouped into a
// parentAccountId derivative tree), short-timed password reveal, live 30s TOTP preview,
// recovery codes, password history, manual add/edit, and persisted per-(Bot, site)
// account signup rules. Shares the locked/unlocked encryption state with SecretsPage.
//
// Deliberately avoids `react-dom` imports (using inline controls + MaskedInput + Choice)
// so lightweight headless unit bundles of `secret-card.js` stay self-contained.
import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { writeClipboardText } from './clipboard.js'
import { dateLocale, hostText, t } from './i18n.js'
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  EyeIcon,
  GlobeIcon,
  HideIcon,
  LockIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  ShieldIcon,
  TrashIcon,
} from './icons.js'
import { BotAvatar } from './mark.js'
import { SPRING_SHAPE, reducedMotion, spring } from './motion.js'
import { Choice, MiddleEllipsis, StatusAlert } from './ui/controls.js'
import { MaskedInput } from './ui/deep-view-blocks.js'

const PASSWORD_REVEAL_SEC = 15
const ARCHIVE_REVEAL_SEC = 30
const COPY_FEEDBACK_MS = 1600

const AUTH_OPTIONS = [
  ['password', 'Password'],
  ['oauth', 'OAuth / SSO'],
  ['magic_link', 'Magic link'],
]

const AUTH_LABELS = {
  password: 'Password',
  oauth: 'OAuth / SSO',
  magic_link: 'Magic link',
}

const when = (time) => (Number.isFinite(time)
  ? new Date(time).toLocaleString(dateLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  : '')

const parseOrigins = (raw) => [...new Set(
  String(raw ?? '')
    .split(/[\n,\s]+/)
    .map((item) => {
      const trimmed = item.trim()
      if (!trimmed) return ''
      if (/^https?:\/\//i.test(trimmed)) {
        try {
          const url = new URL(trimmed)
          if (url.protocol === 'https:' && url.port === '') return url.hostname.toLowerCase()
          return `${url.protocol}//${url.host.toLowerCase()}`
        } catch {
          return trimmed.toLowerCase()
        }
      }
      return trimmed.toLowerCase().replace(/[/?#].*$/, '')
    })
    .filter(Boolean),
)]

const parseLines = (raw) => String(raw ?? '')
  .split(/\r?\n/)
  .map(line => line.trim())
  .filter(Boolean)

const formatTotpCode = (code) => {
  const clean = String(code ?? '').trim()
  if (clean.length === 6) return `${clean.slice(0, 3)} ${clean.slice(3)}`
  if (clean.length === 8) return `${clean.slice(0, 4)} ${clean.slice(4)}`
  return clean
}

const accountTitle = (acct) => (typeof acct?.label === 'string' && acct.label.trim() !== ''
  ? acct.label.trim()
  : (acct?.origins?.[0] || acct?.identifier || acct?.id || ''))

// Build a deterministic parent -> children tree while guarding against orphan parent IDs
// and malformed cycles.
function buildAccountTree(accounts, collapsedIds) {
  const list = Array.isArray(accounts) ? accounts : []
  const byId = new Map(list.map(acct => [acct.id, acct]))
  const childrenByParent = new Map()
  const roots = []
  for (const acct of list) {
    const pid = acct.parentAccountId
    if (pid && pid !== acct.id && byId.has(pid)) {
      const group = childrenByParent.get(pid) ?? []
      group.push(acct)
      childrenByParent.set(pid, group)
    } else {
      roots.push(acct)
    }
  }
  const byOrder = (a, b) => accountTitle(a).localeCompare(accountTitle(b))
  roots.sort(byOrder)
  for (const group of childrenByParent.values()) group.sort(byOrder)

  const countDescendants = (id, seen = new Set()) => {
    if (seen.has(id)) return 0
    seen.add(id)
    let total = 0
    for (const child of childrenByParent.get(id) ?? []) {
      total += 1 + countDescendants(child.id, seen)
    }
    return total
  }

  const rows = []
  const visited = new Set()
  const visit = (acct, depth) => {
    if (!acct || visited.has(acct.id)) return
    visited.add(acct.id)
    const kids = (childrenByParent.get(acct.id) ?? []).filter(child => !visited.has(child.id))
    const collapsed = collapsedIds.has(acct.id)
    rows.push({
      account: acct,
      depth,
      hasChildren: kids.length > 0,
      childCount: kids.length,
      descendantCount: countDescendants(acct.id),
      collapsed,
      parent: acct.parentAccountId ? byId.get(acct.parentAccountId) ?? null : null,
    })
    for (const child of kids) {
      if (collapsed) countDescendants(child.id, visited)
      else visit(child, depth + 1)
    }
  }
  for (const root of roots) visit(root, 0)
  // Any disconnected cycle members still surface at depth 0 so no account is hidden.
  for (const acct of list) {
    if (!visited.has(acct.id)) visit(acct, 0)
  }
  return rows
}

function descendantsOf(id, accounts) {
  const blocked = new Set([id])
  let grew = true
  while (grew) {
    grew = false
    for (const acct of accounts ?? []) {
      if (acct?.parentAccountId && blocked.has(acct.parentAccountId) && !blocked.has(acct.id)) {
        blocked.add(acct.id)
        grew = true
      }
    }
  }
  return blocked
}

function ScopePicker({ scope, onChange, roster, idPrefix, disabled = false }) {
  const mode = scope === 'all' ? 'all' : 'some'
  const picked = Array.isArray(scope) ? scope : []
  const toggleBot = (botId) => {
    if (disabled) return
    const next = picked.includes(botId) ? picked.filter(item => item !== botId) : [...picked, botId]
    onChange(next)
  }
  return h('div', { className: 'bt-secret-edit-block' },
    h('div', { className: 'bt-secret-edit-label' }, t('Who may use it')),
    h('div', { className: 'bt-secret-radios', role: 'radiogroup', 'aria-label': t('Who may use it') },
      [['all', t('All Bots')], ['some', t('Chosen Bots')]].map(([id, text]) => h('label', { key: id, className: 'bt-secret-radio' },
        h('input', {
          type: 'radio',
          name: `acct-scope-${idPrefix}`,
          checked: mode === id,
          disabled,
          onChange: () => { if (!disabled) onChange(id === 'all' ? 'all' : picked) },
        }),
        text))),
    mode === 'some'
      ? h('div', { className: 'bt-secret-bots' },
          (roster?.bots ?? []).map(bot => h('button', {
            key: bot.id,
            type: 'button',
            className: 'bt-secret-bot',
            disabled,
            'aria-pressed': picked.includes(bot.id),
            onClick: () => toggleBot(bot.id),
          },
          h(BotAvatar, { bot, size: 20, badge: false, live: false }),
          bot.name,
          picked.includes(bot.id) ? h(CheckIcon) : null)))
      : null)
}

function ParentPicker({ value, onChange, candidates, disabled = false }) {
  return h('div', { className: 'bt-secret-edit-block' },
    h('div', { className: 'bt-secret-edit-label' }, t('Parent account')),
    h('div', { className: 'bt-acct-parents', role: 'group', 'aria-label': t('Parent account') },
      h('button', {
        type: 'button',
        className: 'bt-acct-parent-chip',
        disabled,
        'aria-pressed': !value,
        onClick: () => { if (!disabled) onChange(null) },
      }, t('None (root)')),
      candidates.map(acct => h('button', {
        key: acct.id,
        type: 'button',
        className: 'bt-acct-parent-chip',
        disabled,
        'aria-pressed': value === acct.id,
        title: [accountTitle(acct), acct.identifier].filter(Boolean).join(' · '),
        onClick: () => { if (!disabled) onChange(acct.id) },
      },
      h('span', { className: 'bt-acct-parent-chip-name' }, accountTitle(acct)),
      acct.origins?.[0] ? h('span', { className: 'bt-acct-parent-chip-host' }, acct.origins[0]) : null))))
}

function TotpPreview({ accountId, actions }) {
  const [state, setState] = useState({ loading: true, error: '', code: '', period: 30, remainingSec: 30, issuer: '', fetchedAt: 0 })
  const [remaining, setRemaining] = useState(30)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef(0)
  const alive = useRef(true)
  const fetching = useRef(false)

  const fetchCode = useCallback(async () => {
    if (fetching.current || typeof actions?.vaultRpc !== 'function') return
    fetching.current = true
    try {
      const res = await actions.vaultRpc('account-reveal', { id: accountId, field: 'totp' })
      if (!alive.current) return
      const period = Number(res?.period) > 0 ? Number(res.period) : 30
      const rem = Number.isFinite(res?.remainingSec) ? Math.max(0, Math.ceil(res.remainingSec)) : period
      setState({
        loading: false,
        error: '',
        code: String(res?.code ?? ''),
        period,
        remainingSec: rem,
        issuer: String(res?.issuer ?? ''),
        fetchedAt: Date.now(),
      })
      setRemaining(rem)
    } catch (failure) {
      if (!alive.current) return
      setState(prev => ({ ...prev, loading: false, error: hostText(failure?.message ?? String(failure)) }))
    } finally {
      fetching.current = false
    }
  }, [accountId, actions])

  useEffect(() => {
    alive.current = true
    void fetchCode()
    return () => {
      alive.current = false
      clearTimeout(copyTimer.current)
    }
  }, [fetchCode])

  useEffect(() => {
    if (state.loading || state.error || !state.code) return undefined
    const id = setInterval(() => {
      const elapsed = Math.floor((Date.now() - state.fetchedAt) / 1000)
      const next = state.remainingSec - elapsed
      if (next <= 0) {
        setRemaining(0)
        void fetchCode()
      } else {
        setRemaining(next)
      }
    }, 500)
    return () => clearInterval(id)
  }, [state.loading, state.error, state.code, state.fetchedAt, state.remainingSec, fetchCode])

  const copy = () => {
    if (!state.code) return
    void writeClipboardText(state.code).then((ok) => {
      if (!ok || !alive.current) return
      setCopied(true)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => { if (alive.current) setCopied(false) }, COPY_FEEDBACK_MS)
    })
  }

  const pct = state.period > 0 ? Math.max(0, Math.min(100, Math.round((remaining / state.period) * 100))) : 0
  const low = remaining <= 5
  return h('div', { className: 'bt-acct-totp', 'data-low': low ? '' : undefined },
    h('div', { className: 'bt-acct-totp-head' },
      h('span', { className: 'bt-acct-totp-label' },
        h(ShieldIcon),
        t('2FA code'),
        state.issuer ? h('span', { className: 'bt-acct-totp-issuer' }, state.issuer) : null),
      state.code
        ? h('span', { className: 'bt-acct-totp-sec', 'aria-live': 'off' }, t('{seconds}s', { seconds: remaining }))
        : null),
    state.error
      ? h('div', { className: 'bt-secret-error', role: 'alert' }, state.error)
      : state.loading
        ? h('div', { className: 'bt-set-hint' }, t('Loading…'))
        : h(Fragment, null,
            h('div', { className: 'bt-acct-totp-row' },
              h('code', { className: 'bt-acct-totp-code' }, formatTotpCode(state.code)),
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', onClick: copy },
                copied ? h(CheckIcon) : h(CopyIcon),
                copied ? t('Copied') : t('Copy'))),
            h('div', { className: 'bt-acct-totp-track', 'aria-hidden': true },
              h('span', { className: 'bt-acct-totp-fill', style: { width: `${pct}%` } }))))
}

function AccountEditForm({ account, accounts, roster, actions, run, disabled, onSaved, onCancel }) {
  const [label, setLabel] = useState(account.label ?? '')
  const [originsText, setOriginsText] = useState((account.origins ?? []).join(', '))
  const [identifier, setIdentifier] = useState(account.identifier ?? '')
  const [authMethod, setAuthMethod] = useState(account.authMethod ?? 'password')
  const [parentAccountId, setParentAccountId] = useState(account.parentAccountId ?? null)
  const [scope, setScope] = useState(account.scope ?? 'all')
  const [password, setPassword] = useState('')
  const [showDraftPwd, setShowDraftPwd] = useState(false)
  const [totpInput, setTotpInput] = useState('')
  const [clearTotp, setClearTotp] = useState(false)
  const [recoveryText, setRecoveryText] = useState('')
  const [busy, setBusy] = useState(false)
  const [copiedPwd, setCopiedPwd] = useState(false)
  const [localError, setLocalError] = useState('')

  const blockedParents = useMemo(() => descendantsOf(account.id, accounts), [account.id, accounts])
  const parentCandidates = useMemo(
    () => (accounts ?? []).filter(item => !blockedParents.has(item.id)),
    [accounts, blockedParents],
  )

  const origins = parseOrigins(originsText)
  const ready = origins.length > 0 && identifier.trim() !== '' && !busy && !disabled

  const generatePassword = async () => {
    if (disabled || busy || typeof actions?.vaultRpc !== 'function') return
    setLocalError('')
    try {
      const res = await actions.vaultRpc('account-generate-password', { length: 20, symbols: true })
      if (typeof res?.password === 'string' && res.password !== '') {
        setPassword(res.password)
        setShowDraftPwd(true)
      }
    } catch (failure) {
      setLocalError(hostText(failure?.message ?? String(failure)))
    }
  }

  const copyDraftPwd = () => {
    if (!password) return
    void writeClipboardText(password).then((ok) => {
      if (!ok) return
      setCopiedPwd(true)
      setTimeout(() => setCopiedPwd(false), COPY_FEEDBACK_MS)
    })
  }

  const save = async () => {
    if (!ready || typeof actions?.vaultRpc !== 'function') return
    setBusy(true)
    setLocalError('')
    const patch = {
      id: account.id,
      label: label.trim(),
      origins,
      identifier: identifier.trim(),
      authMethod,
      parentAccountId: parentAccountId || null,
      scope,
    }
    if (authMethod !== 'oauth' && password !== '') patch.password = password
    const trimmedTotp = totpInput.trim()
    if (trimmedTotp !== '') {
      if (trimmedTotp.toLowerCase().startsWith('otpauth://')) patch.totpUri = trimmedTotp
      else patch.totp = { secret: trimmedTotp }
    } else if (clearTotp) {
      patch.clearTotp = true
    }
    const recoveryCodes = parseLines(recoveryText)
    if (recoveryCodes.length > 0) patch.recoveryCodes = recoveryCodes
    try {
      const ok = await run(actions.vaultRpc('account-update', patch, true))
      if (ok) {
        setPassword('')
        setTotpInput('')
        setRecoveryText('')
        onSaved()
      }
    } finally {
      setBusy(false)
    }
  }

  return h('div', { className: 'bt-acct-form' },
    localError ? h(StatusAlert, { error: localError }) : null,
    h('div', { className: 'bt-set-form-row' },
      h('label', { className: 'bt-set-field' },
        h('span', null, t('Label')),
        h('input', {
          className: 'bt-input',
          value: label,
          disabled: disabled || busy,
          placeholder: t('e.g. Research GitHub'),
          autoComplete: 'off',
          onChange: event => setLabel(event.target.value),
        })),
      h('label', { className: 'bt-set-field' },
        h('span', null, t('Account identifier')),
        h('input', {
          className: 'bt-input',
          value: identifier,
          disabled: disabled || busy,
          placeholder: t('Username or email'),
          spellCheck: false,
          autoComplete: 'off',
          onChange: event => setIdentifier(event.target.value),
        }))),
    h('label', { className: 'bt-set-field' },
      h('span', null, t('Origins')),
      h('input', {
        className: 'bt-input bt-acct-mono-input',
        value: originsText,
        disabled: disabled || busy,
        placeholder: 'github.com, gist.github.com',
        spellCheck: false,
        autoComplete: 'off',
        onChange: event => setOriginsText(event.target.value),
      })),
    h('div', { className: 'bt-secret-edit-block' },
      h('div', { className: 'bt-secret-edit-label' }, t('Sign-in method')),
      h(Choice, {
        label: t('Sign-in method'),
        value: authMethod,
        options: AUTH_OPTIONS,
        disabled: disabled || busy,
        pick: setAuthMethod,
      })),
    parentCandidates.length > 0
      ? h(ParentPicker, { value: parentAccountId, onChange: setParentAccountId, candidates: parentCandidates, disabled: disabled || busy })
      : null,
    h(ScopePicker, { scope, onChange: setScope, roster, idPrefix: account.id, disabled: disabled || busy }),
    authMethod !== 'oauth'
      ? h('div', { className: 'bt-secret-edit-block' },
          h('div', { className: 'bt-acct-field-head' },
            h('span', { className: 'bt-secret-edit-label' }, t('Replace password')),
            h('div', { className: 'bt-acct-field-btns' },
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', disabled: disabled || busy, onClick: () => { void generatePassword() } },
                h(RefreshIcon), t('Generate password')),
              password
                ? [
                    h('button', { key: 'vis', type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', onClick: () => setShowDraftPwd(v => !v) },
                      showDraftPwd ? h(HideIcon) : h(EyeIcon), showDraftPwd ? t('Hide') : t('Show')),
                    h('button', { key: 'cp', type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', onClick: copyDraftPwd },
                      copiedPwd ? h(CheckIcon) : h(CopyIcon), copiedPwd ? t('Copied') : t('Copy')),
                  ]
                : null)),
          showDraftPwd
            ? h('input', {
                className: 'bt-input bt-acct-mono-input',
                value: password,
                disabled: disabled || busy,
                'aria-label': t('Replace password'),
                placeholder: t('Leave blank to keep current password'),
                spellCheck: false,
                autoComplete: 'off',
                onChange: event => setPassword(event.target.value),
              })
            : h('label', { className: 'bt-q-field bt-secret-field' },
                h(MaskedInput, {
                  value: password,
                  onChange: setPassword,
                  label: t('Replace password'),
                  placeholder: t('Leave blank to keep current password'),
                  disabled: disabled || busy,
                })))
      : null,
    h('div', { className: 'bt-secret-edit-block' },
      h('div', { className: 'bt-acct-field-head' },
        h('span', { className: 'bt-secret-edit-label' }, t('2FA setup (otpauth:// URI or Base32 secret)')),
        account.hasTotp && !clearTotp
          ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-secret-danger', disabled: disabled || busy, onClick: () => { setClearTotp(true); setTotpInput('') } }, t('Remove 2FA'))
          : clearTotp
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || busy, onClick: () => setClearTotp(false) }, t('Keep 2FA'))
            : null),
      clearTotp
        ? h('span', { className: 'bt-set-hint' }, t('2FA will be removed when you save.'))
        : h('label', { className: 'bt-q-field bt-secret-field' },
            h(MaskedInput, {
              value: totpInput,
              onChange: setTotpInput,
              label: t('2FA setup (otpauth:// URI or Base32 secret)'),
              placeholder: 'otpauth://totp/…',
              disabled: disabled || busy,
            }))),
    h('label', { className: 'bt-set-field' },
      h('span', null, t('Replace recovery codes (optional, one per line)')),
      h('textarea', {
        className: 'bt-q-field-textarea bt-acct-mono-input',
        rows: 2,
        value: recoveryText,
        disabled: disabled || busy,
        placeholder: t('Leave blank to keep existing recovery codes'),
        spellCheck: false,
        autoComplete: 'off',
        onChange: event => setRecoveryText(event.target.value),
      })),
    h('div', { className: 'bt-secret-row-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onCancel }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !ready, onClick: () => { void save() } }, busy ? t('Saving…') : t('Save'))))
}

function AddAccountForm({ accounts, roster, actions, run, disabled, onDone }) {
  const [label, setLabel] = useState('')
  const [originsText, setOriginsText] = useState('')
  const [identifier, setIdentifier] = useState('')
  const [authMethod, setAuthMethod] = useState('password')
  const [parentAccountId, setParentAccountId] = useState(null)
  const [scope, setScope] = useState('all')
  const [password, setPassword] = useState('')
  const [showPwd, setShowPwd] = useState(false)
  const [totpInput, setTotpInput] = useState('')
  const [recoveryText, setRecoveryText] = useState('')
  const [busy, setBusy] = useState(false)
  const [copiedPwd, setCopiedPwd] = useState(false)
  const [localError, setLocalError] = useState('')
  const root = useRef(null)

  useEffect(() => {
    root.current?.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' })
  }, [])

  const origins = parseOrigins(originsText)
  const ready = origins.length > 0 && identifier.trim() !== '' && !busy && !disabled

  const generatePassword = async () => {
    if (disabled || busy || typeof actions?.vaultRpc !== 'function') return
    setLocalError('')
    try {
      const res = await actions.vaultRpc('account-generate-password', { length: 20, symbols: true })
      if (typeof res?.password === 'string' && res.password !== '') {
        setPassword(res.password)
        setShowPwd(true)
      }
    } catch (failure) {
      setLocalError(hostText(failure?.message ?? String(failure)))
    }
  }

  const copyPwd = () => {
    if (!password) return
    void writeClipboardText(password).then((ok) => {
      if (!ok) return
      setCopiedPwd(true)
      setTimeout(() => setCopiedPwd(false), COPY_FEEDBACK_MS)
    })
  }

  const submit = async () => {
    if (!ready || typeof actions?.vaultRpc !== 'function') return
    setBusy(true)
    setLocalError('')
    const payload = {
      label: label.trim() || origins[0],
      origins,
      identifier: identifier.trim(),
      authMethod,
      parentAccountId: parentAccountId || null,
      owner: 'user',
      scope,
    }
    if (authMethod !== 'oauth' && password !== '') payload.password = password
    const trimmedTotp = totpInput.trim()
    if (trimmedTotp !== '') {
      if (trimmedTotp.toLowerCase().startsWith('otpauth://')) payload.totpUri = trimmedTotp
      else payload.totp = { secret: trimmedTotp }
    }
    const recoveryCodes = parseLines(recoveryText)
    if (recoveryCodes.length > 0) payload.recoveryCodes = recoveryCodes
    try {
      const ok = await run(actions.vaultRpc('account-create', payload, true))
      if (ok) {
        setPassword('')
        setTotpInput('')
        setRecoveryText('')
        onDone(true)
      }
    } finally {
      setBusy(false)
    }
  }

  return h('div', { ref: root, className: 'bt-set-row bt-set-paste bt-acct-add' },
    localError ? h(StatusAlert, { error: localError }) : null,
    h('div', { className: 'bt-set-form-row' },
      h('label', { className: 'bt-set-field' },
        h('span', null, t('Label')),
        h('input', {
          className: 'bt-input',
          value: label,
          autoFocus: true,
          disabled: disabled || busy,
          placeholder: t('e.g. Research GitHub'),
          autoComplete: 'off',
          onChange: event => setLabel(event.target.value),
        })),
      h('label', { className: 'bt-set-field' },
        h('span', null, t('Account identifier')),
        h('input', {
          className: 'bt-input',
          value: identifier,
          disabled: disabled || busy,
          placeholder: t('Username or email'),
          spellCheck: false,
          autoComplete: 'off',
          onChange: event => setIdentifier(event.target.value),
        }))),
    h('label', { className: 'bt-set-field' },
      h('span', null, t('Origins')),
      h('input', {
        className: 'bt-input bt-acct-mono-input',
        value: originsText,
        disabled: disabled || busy,
        placeholder: 'example.com, app.example.com',
        spellCheck: false,
        autoComplete: 'off',
        onChange: event => setOriginsText(event.target.value),
      })),
    h('div', { className: 'bt-secret-edit-block' },
      h('div', { className: 'bt-secret-edit-label' }, t('Sign-in method')),
      h(Choice, {
        label: t('Sign-in method'),
        value: authMethod,
        options: AUTH_OPTIONS,
        disabled: disabled || busy,
        pick: setAuthMethod,
      })),
    (accounts ?? []).length > 0
      ? h(ParentPicker, { value: parentAccountId, onChange: setParentAccountId, candidates: accounts, disabled: disabled || busy })
      : null,
    authMethod !== 'oauth'
      ? h('div', { className: 'bt-secret-edit-block' },
          h('div', { className: 'bt-acct-field-head' },
            h('span', { className: 'bt-secret-edit-label' }, t('Password')),
            h('div', { className: 'bt-acct-field-btns' },
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', disabled: disabled || busy, onClick: () => { void generatePassword() } },
                h(RefreshIcon), t('Generate password')),
              password
                ? [
                    h('button', { key: 'vis', type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', onClick: () => setShowPwd(v => !v) },
                      showPwd ? h(HideIcon) : h(EyeIcon), showPwd ? t('Hide') : t('Show')),
                    h('button', { key: 'cp', type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', onClick: copyPwd },
                      copiedPwd ? h(CheckIcon) : h(CopyIcon), copiedPwd ? t('Copied') : t('Copy')),
                  ]
                : null)),
          showPwd
            ? h('input', {
                className: 'bt-input bt-acct-mono-input',
                value: password,
                disabled: disabled || busy,
                'aria-label': t('Password'),
                placeholder: t('Password'),
                spellCheck: false,
                autoComplete: 'off',
                onChange: event => setPassword(event.target.value),
              })
            : h('label', { className: 'bt-q-field bt-secret-field' },
                h(MaskedInput, {
                  value: password,
                  onChange: setPassword,
                  label: t('Password'),
                  placeholder: t('Password'),
                  disabled: disabled || busy,
                })))
      : null,
    h('div', { className: 'bt-secret-edit-block' },
      h('div', { className: 'bt-secret-edit-label' }, t('2FA setup (otpauth:// URI or Base32 secret)')),
      h('label', { className: 'bt-q-field bt-secret-field' },
        h(MaskedInput, {
          value: totpInput,
          onChange: setTotpInput,
          label: t('2FA setup (otpauth:// URI or Base32 secret)'),
          placeholder: 'otpauth://totp/…',
          disabled: disabled || busy,
        }))),
    h('label', { className: 'bt-set-field' },
      h('span', null, t('Recovery codes (optional, one per line)')),
      h('textarea', {
        className: 'bt-q-field-textarea bt-acct-mono-input',
        rows: 2,
        value: recoveryText,
        disabled: disabled || busy,
        placeholder: t('One recovery code per line'),
        spellCheck: false,
        autoComplete: 'off',
        onChange: event => setRecoveryText(event.target.value),
      })),
    h(ScopePicker, { scope, onChange: setScope, roster, idPrefix: 'new', disabled: disabled || busy }),
    h('div', { className: 'bt-secret-row-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => onDone(false) }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !ready, onClick: () => { void submit() } }, busy ? t('Saving…') : t('Save account'))))
}

function AccountRow({
  node,
  accounts,
  roster,
  actions,
  run,
  open,
  onToggleOpen,
  onToggleTree,
  onChanged,
  readOnly = false,
}) {
  const { account, depth, hasChildren, childCount, descendantCount, collapsed, parent } = node
  const [editing, setEditing] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [revealedPwd, setRevealedPwd] = useState(null)
  const [pwdCountdown, setPwdCountdown] = useState(0)
  const [copiedKey, setCopiedKey] = useState('')
  const [recoveryCodes, setRecoveryCodes] = useState(null)
  const [pwdHistory, setPwdHistory] = useState(null)
  const [revealError, setRevealError] = useState('')
  const [revealing, setRevealing] = useState('')
  const [busyStatus, setBusyStatus] = useState(false)
  const copyTimer = useRef(0)
  const archiveTimer = useRef(0)
  const revealEpoch = useRef(0)
  useLayoutEffect(() => () => { revealEpoch.current += 1 }, [open, account.id])

  // Scrub revealed secrets immediately whenever the row collapses or unmounts.
  useEffect(() => {
    if (!open) {
      setRevealing('')
      setEditing(false)
      setConfirmDelete(false)
      setRevealedPwd(null)
      setPwdCountdown(0)
      setRecoveryCodes(null)
      setPwdHistory(null)
      setRevealError('')
    }
  }, [open])

  useEffect(() => () => {
    clearTimeout(copyTimer.current)
    clearTimeout(archiveTimer.current)
  }, [])

  // Timed auto-hide for revealed password.
  useEffect(() => {
    if (revealedPwd === null) return undefined
    const started = Date.now()
    setPwdCountdown(PASSWORD_REVEAL_SEC)
    const id = setInterval(() => {
      const left = PASSWORD_REVEAL_SEC - Math.floor((Date.now() - started) / 1000)
      if (left <= 0) {
        setRevealedPwd(null)
        setPwdCountdown(0)
      } else {
        setPwdCountdown(left)
      }
    }, 500)
    return () => clearInterval(id)
  }, [revealedPwd])

  const markCopied = (key) => {
    setCopiedKey(key)
    clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopiedKey(''), COPY_FEEDBACK_MS)
  }

  const scheduleArchiveHide = () => {
    clearTimeout(archiveTimer.current)
    archiveTimer.current = setTimeout(() => {
      setRecoveryCodes(null)
      setPwdHistory(null)
    }, ARCHIVE_REVEAL_SEC * 1000)
  }

  const revealPassword = async () => {
    if (revealedPwd !== null) {
      setRevealedPwd(null)
      setPwdCountdown(0)
      return
    }
    if (typeof actions?.vaultRpc !== 'function') return
    setRevealing('password')
    setRevealError('')
    const epoch = revealEpoch.current
    try {
      const res = await actions.vaultRpc('account-reveal', { id: account.id, field: 'password' })
      if (epoch !== revealEpoch.current) return
      setRevealedPwd(typeof res?.password === 'string' ? res.password : '')
    } catch (failure) {
      if (epoch === revealEpoch.current) setRevealError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (epoch === revealEpoch.current) setRevealing('')
    }
  }

  const copyPasswordDirect = async () => {
    if (revealedPwd) {
      if (await writeClipboardText(revealedPwd)) markCopied('password')
      return
    }
    if (typeof actions?.vaultRpc !== 'function') return
    setRevealing('copy-password')
    setRevealError('')
    const epoch = revealEpoch.current
    try {
      const res = await actions.vaultRpc('account-reveal', { id: account.id, field: 'password' })
      if (epoch !== revealEpoch.current) return
      if (typeof res?.password === 'string' && res.password !== '') {
        if (await writeClipboardText(res.password)) markCopied('password')
      }
    } catch (failure) {
      if (epoch === revealEpoch.current) setRevealError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (epoch === revealEpoch.current) setRevealing('')
    }
  }

  const toggleRecoveryCodes = async () => {
    if (recoveryCodes !== null) {
      setRecoveryCodes(null)
      return
    }
    if (typeof actions?.vaultRpc !== 'function') return
    setRevealing('recovery')
    setRevealError('')
    const epoch = revealEpoch.current
    try {
      const res = await actions.vaultRpc('account-reveal', { id: account.id, field: 'recoveryCodes' })
      if (epoch !== revealEpoch.current) return
      setRecoveryCodes(Array.isArray(res?.recoveryCodes) ? res.recoveryCodes : [])
      scheduleArchiveHide()
    } catch (failure) {
      if (epoch === revealEpoch.current) setRevealError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (epoch === revealEpoch.current) setRevealing('')
    }
  }

  const toggleHistory = async () => {
    if (pwdHistory !== null) {
      setPwdHistory(null)
      return
    }
    if (typeof actions?.vaultRpc !== 'function') return
    setRevealing('history')
    setRevealError('')
    const epoch = revealEpoch.current
    try {
      const res = await actions.vaultRpc('account-reveal', { id: account.id, field: 'passwordHistory' })
      if (epoch !== revealEpoch.current) return
      setPwdHistory(Array.isArray(res?.passwordHistory) ? res.passwordHistory : [])
      scheduleArchiveHide()
    } catch (failure) {
      if (epoch === revealEpoch.current) setRevealError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (epoch === revealEpoch.current) setRevealing('')
    }
  }

  const setAccountStatus = async (status) => {
    if (readOnly || busyStatus || typeof actions?.vaultRpc !== 'function') return
    setBusyStatus(true)
    try {
      const ok = await run(actions.vaultRpc('account-update', { id: account.id, status }, true))
      if (ok) onChanged()
    } finally {
      setBusyStatus(false)
    }
  }

  const removeAccount = async () => {
    if (readOnly || typeof actions?.vaultRpc !== 'function') return
    const ok = await run(actions.vaultRpc('account-delete', { id: account.id }, true))
    if (ok) onChanged()
  }

  const allowed = account.scope === 'all'
    ? []
    : (Array.isArray(account.scope) ? account.scope.map(id => roster?.byId?.[id]).filter(Boolean) : [])
  const authLabel = t(AUTH_LABELS[account.authMethod] ?? account.authMethod ?? 'Password')
  const ownerLabel = account.owner === 'agent' ? t('Agent') : t('User')
  const origins = Array.isArray(account.origins) ? account.origins : []
  const metaParts = [
    account.identifier,
    parent ? t('Derived from {name}', { name: accountTitle(parent) }) : null,
    account.lastUsedAt ? t('last used {time}', { time: when(account.lastUsedAt) }) : (account.createdAt ? t('added {time}', { time: when(account.createdAt) }) : null),
  ].filter(Boolean)
  const hasPassword = account.hasPassword === true || (account.hasPassword === undefined && account.authMethod !== 'oauth')
  const hasRecovery = account.hasRecoveryCodes === true || (account.recoveryCodesCount ?? 0) > 0
  const hasHistory = account.hasPasswordHistory === true || (account.passwordHistoryCount ?? 0) > 0
  const isDisabled = account.status === 'disabled'
  const isPending = account.status === 'pending_signup'

  return h('div', {
    className: 'bt-acct-item',
    'data-open': open ? '' : undefined,
    'data-disabled': isDisabled ? '' : undefined,
    'data-depth': depth > 0 ? String(Math.min(depth, 4)) : undefined,
  },
  h('div', { className: 'bt-acct-row-head' },
    hasChildren
      ? h('button', {
          type: 'button',
          className: 'bt-acct-tree-btn',
          'aria-expanded': !collapsed,
          'aria-label': collapsed ? t('Expand linked accounts') : t('Collapse linked accounts'),
          title: collapsed ? t('Expand linked accounts') : t('Collapse linked accounts'),
          onClick: onToggleTree,
        }, collapsed ? h(ChevronRightIcon) : h(ChevronDownIcon))
      : null,
    h('button', {
      type: 'button',
      className: 'bt-set-row bt-secret-summary bt-acct-summary',
      'aria-expanded': open,
      onClick: onToggleOpen,
    },
    h('span', { className: 'bt-set-copy' },
      h('span', { className: 'bt-secret-title bt-acct-title' },
        h(GlobeIcon),
        h('span', { className: 'bt-acct-label' }, accountTitle(account)),
        origins.slice(0, 2).map(origin => h('code', { key: origin, className: 'bt-secret-name' }, h(MiddleEllipsis, { text: origin, kind: 'id' }))),
        origins.length > 2 ? h('span', { className: 'bt-tag' }, `+${origins.length - 2}`) : null,
        h('span', { className: 'bt-tag' }, authLabel),
        h('span', { className: 'bt-tag' }, ownerLabel),
        account.hasTotp ? h('span', { className: 'bt-tag bt-acct-tag-totp' }, t('2FA')) : null,
        isPending ? h('span', { className: 'bt-tag', 'data-tone': 'warn' }, t('Pending signup')) : null,
        isDisabled ? h('span', { className: 'bt-tag', 'data-tone': 'error' }, t('Disabled')) : null,
        hasChildren && collapsed ? h('span', { className: 'bt-tag' }, t('{count} linked', { count: descendantCount })) : null),
      h('span', { className: 'bt-set-hint bt-acct-meta' },
        metaParts.length > 0
          ? metaParts.map((part, idx) => h(Fragment, { key: idx },
              idx > 0 ? ' · ' : null,
              idx === 0 && account.identifier ? h(MiddleEllipsis, { text: part, kind: 'id' }) : part))
          : null)),
    h('span', { className: 'bt-set-control' },
      account.scope === 'all'
        ? h('span', { className: 'bt-tag' }, t('All Bots'))
        : allowed.length === 0
          ? h('span', { className: 'bt-tag' }, t('No Bot'))
          : h('span', { className: 'bt-secret-faces', title: allowed.map(bot => bot.name).join(', ') },
              allowed.slice(0, 5).map(bot => h(BotAvatar, { key: bot.id, bot, size: 20, badge: false, live: false })))))),
  open
    ? h('div', { className: 'bt-secret-edit bt-acct-detail' },
        account.hasTotp ? h(TotpPreview, { accountId: account.id, actions }) : null,
        revealError ? h(StatusAlert, { error: revealError }) : null,
        h('div', { className: 'bt-acct-actions-bar' },
          hasPassword
            ? [
                h('button', {
                  key: 'rev',
                  type: 'button',
                  className: 'bt-soft bt-soft-sm bt-with-icon',
                  disabled: revealing !== '',
                  onClick: () => { void revealPassword() },
                },
                revealedPwd !== null ? h(HideIcon) : h(EyeIcon),
                revealedPwd !== null ? t('Hide password') : t('Reveal password')),
                h('button', {
                  key: 'cp',
                  type: 'button',
                  className: 'bt-soft bt-soft-sm bt-with-icon',
                  disabled: revealing !== '',
                  onClick: () => { void copyPasswordDirect() },
                },
                copiedKey === 'password' ? h(CheckIcon) : h(CopyIcon),
                copiedKey === 'password' ? t('Copied') : t('Copy password')),
              ]
            : null,
          hasRecovery
            ? h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                disabled: revealing !== '',
                onClick: () => { void toggleRecoveryCodes() },
              }, recoveryCodes !== null ? t('Hide recovery codes') : t('Recovery codes'))
            : null,
          hasHistory
            ? h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                disabled: revealing !== '',
                onClick: () => { void toggleHistory() },
              }, pwdHistory !== null ? t('Hide password history') : t('Password history'))
            : null,
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm bt-with-icon',
            disabled: readOnly,
            onClick: () => setEditing(prev => !prev),
          }, h(PencilIcon), editing ? t('Close editor') : t('Edit'))),
        revealedPwd !== null
          ? h('div', { className: 'bt-acct-secret-box' },
              h('div', { className: 'bt-acct-secret-head' },
                h('span', { className: 'bt-secret-edit-label' }, t('Password')),
                h('span', { className: 'bt-set-hint bt-acct-countdown' }, t('Hides in {seconds}s', { seconds: pwdCountdown }))),
              h('div', { className: 'bt-acct-secret-line' },
                h('code', { className: 'bt-acct-secret-val' }, revealedPwd || t('No password stored')),
                revealedPwd
                  ? h('button', {
                      type: 'button',
                      className: 'bt-soft bt-soft-sm bt-with-icon',
                      onClick: () => { void writeClipboardText(revealedPwd).then(ok => { if (ok) markCopied('revealed-pwd') }) },
                    }, copiedKey === 'revealed-pwd' ? h(CheckIcon) : h(CopyIcon), copiedKey === 'revealed-pwd' ? t('Copied') : t('Copy'))
                  : null))
          : null,
        recoveryCodes !== null
          ? h('div', { className: 'bt-acct-secret-box' },
              h('div', { className: 'bt-acct-secret-head' },
                h('span', { className: 'bt-secret-edit-label' }, t('Recovery codes')),
                recoveryCodes.length > 0
                  ? h('button', {
                      type: 'button',
                      className: 'bt-soft bt-soft-sm bt-with-icon',
                      onClick: () => { void writeClipboardText(recoveryCodes.join('\n')).then(ok => { if (ok) markCopied('recovery') }) },
                    }, copiedKey === 'recovery' ? h(CheckIcon) : h(CopyIcon), copiedKey === 'recovery' ? t('Copied') : t('Copy all'))
                  : null),
              recoveryCodes.length === 0
                ? h('span', { className: 'bt-set-hint' }, t('No recovery codes saved.'))
                : h('div', { className: 'bt-acct-codes-grid' },
                    recoveryCodes.map((code, idx) => h('code', { key: `${idx}:${code}`, className: 'bt-acct-code-pill' }, code))))
          : null,
        pwdHistory !== null
          ? h('div', { className: 'bt-acct-secret-box' },
              h('div', { className: 'bt-acct-secret-head' },
                h('span', { className: 'bt-secret-edit-label' }, t('Password history'))),
              pwdHistory.length === 0
                ? h('span', { className: 'bt-set-hint' }, t('No previous passwords.'))
                : h('div', { className: 'bt-acct-hist-list' },
                    pwdHistory.map((item, idx) => {
                      const pwd = typeof item === 'string' ? item : String(item?.password ?? '')
                      const retired = typeof item === 'object' ? item?.retiredAt : null
                      const cpKey = `hist:${idx}`
                      return h('div', { key: `${idx}:${retired ?? ''}`, className: 'bt-acct-hist-row' },
                        h('code', { className: 'bt-acct-secret-val' }, pwd),
                        retired ? h('span', { className: 'bt-set-hint' }, when(retired)) : null,
                        h('button', {
                          type: 'button',
                          className: 'bt-soft bt-soft-sm bt-with-icon',
                          onClick: () => { void writeClipboardText(pwd).then(ok => { if (ok) markCopied(cpKey) }) },
                        }, copiedKey === cpKey ? h(CheckIcon) : h(CopyIcon), copiedKey === cpKey ? t('Copied') : t('Copy')))
                    })))
          : null,
        editing && !readOnly
          ? h(AccountEditForm, {
              key: `${account.id}:${account.updatedAt ?? 0}`,
              account,
              accounts,
              roster,
              actions,
              run,
              disabled: readOnly,
              onSaved: () => { setEditing(false); onChanged() },
              onCancel: () => setEditing(false),
            })
          : null,
        h('div', { className: 'bt-secret-row-actions' },
          isPending
            ? h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                disabled: readOnly || busyStatus,
                onClick: () => { void setAccountStatus('active') },
              }, t('Mark active'))
            : null,
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: readOnly || busyStatus,
            onClick: () => { void setAccountStatus(isDisabled ? 'active' : 'disabled') },
          }, isDisabled ? t('Enable') : t('Disable')),
          confirmDelete
            ? [
                h('span', { key: 'q', className: 'bt-set-hint' },
                  childCount > 0
                    ? t('Delete {name}? {count} linked accounts reference it.', { name: accountTitle(account), count: childCount })
                    : t('Delete {name}? Saved credentials will be removed.', { name: accountTitle(account) })),
                h('button', { key: 'no', type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setConfirmDelete(false) }, t('Keep')),
                h('button', { key: 'yes', type: 'button', className: 'bt-soft bt-soft-sm bt-secret-danger', disabled: readOnly, onClick: () => { void removeAccount() } }, t('Delete')),
              ]
            : h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm bt-secret-danger',
                disabled: readOnly,
                onClick: () => { if (!readOnly) setConfirmDelete(true) },
              }, h(TrashIcon), t('Delete'))))
    : null)
}

export function AccountsSection({ roster, actions, run, Section, readOnly = false }) {
  const [data, setData] = useState({ locked: false, accounts: [], signupRules: [] })
  const [loadError, setLoadError] = useState('')
  const [openId, setOpenId] = useState(null)
  const [collapsedIds, setCollapsedIds] = useState(() => new Set())
  const [adding, setAdding] = useState(false)
  const [revokingKey, setRevokingKey] = useState('')
  const latestRef = useRef(0)
  const aliveRef = useRef(true)

  const storeLocked = roster?.secretStore?.locked === true
  const storeMode = roster?.secretStore?.mode ?? 'plaintext'
  const rosterRevision = roster?.revision ?? 0

  const refresh = useCallback(async () => {
    if (typeof actions?.vaultRpc !== 'function') return
    const ticket = ++latestRef.current
    try {
      const res = await actions.vaultRpc('accounts-list', {})
      if (!aliveRef.current || ticket !== latestRef.current) return
      setLoadError('')
      setData({
        locked: res?.locked === true,
        accounts: Array.isArray(res?.accounts) ? res.accounts : [],
        signupRules: Array.isArray(res?.signupRules) ? res.signupRules : [],
      })
    } catch (failure) {
      if (!aliveRef.current || ticket !== latestRef.current) return
      setLoadError(hostText(failure?.message ?? String(failure)))
    }
  }, [actions])

  useEffect(() => {
    aliveRef.current = true
    void refresh()
    return () => { aliveRef.current = false }
  }, [refresh, storeLocked, storeMode, rosterRevision])

  const locked = storeLocked || data.locked
  const accounts = locked ? [] : (data.accounts.length > 0 || typeof actions?.vaultRpc === 'function' ? data.accounts : (roster?.accounts ?? []))
  const signupRules = locked ? [] : (data.signupRules.length > 0 || typeof actions?.vaultRpc === 'function' ? data.signupRules : (roster?.accountSignupRules ?? []))
  const treeRows = useMemo(() => buildAccountTree(accounts, collapsedIds), [accounts, collapsedIds])

  const toggleTree = (id) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const revokeRule = async (rule) => {
    if (readOnly || typeof actions?.vaultRpc !== 'function') return
    const key = rule.id ?? `${rule.botId}:${rule.site}`
    setRevokingKey(key)
    try {
      const payload = rule.id ? { id: rule.id } : { botId: rule.botId, site: rule.site }
      const ok = await run(actions.vaultRpc('signup-rule-delete', payload, true))
      if (ok) void refresh()
    } finally {
      if (aliveRef.current) setRevokingKey('')
    }
  }

  const addBtn = adding || locked
    ? null
    : h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm bt-with-icon',
        disabled: readOnly,
        onClick: () => { if (!readOnly) setAdding(true) },
      }, h(PlusIcon), t('Add an account'))

  return h(Fragment, null,
    h(Section, {
      title: t('Saved accounts · {count}', { count: accounts.length }),
      action: addBtn,
      settingId: 'vault-accounts',
    },
    loadError ? h('div', { className: 'bt-set-row' }, h(StatusAlert, { error: loadError })) : null,
    locked
      ? h('div', { className: 'bt-set-row bt-acct-locked' },
          h('span', { className: 'bt-acct-locked-ico', 'aria-hidden': true }, h(LockIcon)),
          h('span', { className: 'bt-set-hint' }, t('Unlock secrets above to view and manage saved accounts.')))
      : [
          accounts.length === 0 && !adding
            ? h('div', { key: 'empty', className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No accounts yet.')))
            : null,
          treeRows.map(node => h(AccountRow, {
            key: node.account.id,
            node,
            accounts,
            roster,
            actions,
            run,
            readOnly,
            open: openId === node.account.id,
            onToggleOpen: () => setOpenId(prev => (prev === node.account.id ? null : node.account.id)),
            onToggleTree: () => toggleTree(node.account.id),
            onChanged: () => { void refresh() },
          })),
          adding && !readOnly
            ? h(AddAccountForm, {
                key: 'add',
                accounts,
                roster,
                actions,
                run,
                disabled: readOnly,
                onDone: (saved) => { setAdding(false); if (saved) void refresh() },
              })
            : null,
        ]),
    h(Section, {
      title: t('Account signup rules · {count}', { count: signupRules.length }),
      settingId: 'vault-signup-rules',
    },
    locked
      ? h('div', { className: 'bt-set-row' },
          h('span', { className: 'bt-set-hint' }, t('Unlock secrets above to view and manage signup rules.')))
      : signupRules.length === 0
        ? h('div', { className: 'bt-set-row' },
            h('span', { className: 'bt-set-hint' }, t('No signup rules yet.')))
        : signupRules.map((rule) => {
            const bot = roster?.byId?.[rule.botId]
            const key = rule.id ?? `${rule.botId}:${rule.site}`
            const allow = rule.decision === 'allow' || rule.decision === 'always-allow'
            return h('div', { key, className: 'bt-set-row bt-acct-rule-row' },
              h('span', { className: 'bt-acct-rule-who' },
                bot ? h(BotAvatar, { bot, size: 22, badge: false, live: false }) : null,
                h('span', { className: 'bt-acct-rule-bot' }, bot?.name ?? rule.botId)),
              h('span', { className: 'bt-set-copy' },
                h('span', { className: 'bt-acct-rule-site' },
                  h('code', { className: 'bt-secret-name' }, h(MiddleEllipsis, { text: rule.site, kind: 'id' })),
                  h('span', {
                    className: allow ? 'bt-tag bt-acct-rule-allow' : 'bt-tag',
                    'data-tone': allow ? undefined : 'error',
                  }, allow ? t('Auto-allowed') : t('Blocked'))),
                rule.createdAt ? h('span', { className: 'bt-set-hint' }, when(rule.createdAt)) : null),
              h('span', { className: 'bt-set-control' },
                h('button', {
                  type: 'button',
                  className: 'bt-soft bt-soft-sm',
                  disabled: readOnly || revokingKey === key,
                  onClick: () => { void revokeRule(rule) },
                }, t('Revoke'))))
          })))
}

export const ACCOUNTS_SECTION_CSS = `
.bt-acct-item{display:flex;flex-direction:column}
.bt-acct-item[data-disabled] .bt-acct-label{color:var(--bt-ink-2)}
.bt-acct-row-head{position:relative;display:flex;align-items:center;min-width:0}
.bt-acct-item[data-depth="1"]>.bt-acct-row-head{padding-left:20px}
.bt-acct-item[data-depth="2"]>.bt-acct-row-head{padding-left:40px}
.bt-acct-item[data-depth="3"]>.bt-acct-row-head{padding-left:60px}
.bt-acct-item[data-depth="4"]>.bt-acct-row-head{padding-left:80px}
.bt-acct-item[data-depth]>.bt-acct-row-head::before{content:"";position:absolute;top:8px;bottom:8px;width:1px;background:var(--bt-line-2)}
.bt-acct-item[data-depth="1"]>.bt-acct-row-head::before{left:12px}
.bt-acct-item[data-depth="2"]>.bt-acct-row-head::before{left:32px}
.bt-acct-item[data-depth="3"]>.bt-acct-row-head::before{left:52px}
.bt-acct-item[data-depth="4"]>.bt-acct-row-head::before{left:72px}
.bt-acct-tree-btn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;margin-left:8px;padding:0;border:0;border-radius:6px;background:none;color:var(--bt-ink-3);cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-acct-tree-btn:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-acct-tree-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-acct-tree-btn+.bt-acct-summary{padding-left:6px}
.bt-acct-summary{flex:1;min-width:0}
.bt-acct-title{flex-wrap:wrap}
.bt-acct-label{font-weight:500;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}
.bt-acct-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-acct-tag-totp{background:color-mix(in srgb,var(--bt-green) 14%,transparent);color:color-mix(in srgb,var(--bt-green) 76%,var(--bt-ink))}
.bt-acct-locked{gap:10px}
.bt-acct-locked-ico{flex:none;display:inline-flex;color:var(--bt-ink-3)}
.bt-acct-locked-ico svg{width:15px;height:15px}
.bt-acct-detail{gap:12px}
.bt-acct-totp{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;background:var(--bt-card);box-shadow:inset 0 0 0 .5px var(--bt-line-2)}
.bt-acct-totp-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.bt-acct-totp-label{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:16px;font-weight:500;color:var(--bt-ink-2)}
.bt-acct-totp-label svg{width:14px;height:14px;color:var(--bt-green)}
.bt-acct-totp-issuer{color:var(--bt-ink-3);font-weight:400}
.bt-acct-totp-sec{font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--bt-ink-2)}
.bt-acct-totp[data-low] .bt-acct-totp-sec{color:var(--bt-warn);font-weight:500}
.bt-acct-totp-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.bt-acct-totp-code{font-family:var(--bt-mono);font-size:20px;line-height:26px;font-weight:600;letter-spacing:.12em;font-variant-numeric:tabular-nums;color:var(--bt-ink);user-select:all}
.bt-acct-totp-track{height:4px;border-radius:999px;background:var(--bt-hover);overflow:hidden}
.bt-acct-totp-fill{display:block;height:100%;border-radius:999px;background:var(--bt-green);transition:width .4s linear,background-color .16s ease}
.bt-acct-totp[data-low] .bt-acct-totp-fill{background:var(--bt-warn)}
.bt-acct-actions-bar{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.bt-acct-secret-box{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;background:var(--bt-card);box-shadow:inset 0 0 0 .5px var(--bt-line-2)}
.bt-acct-secret-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.bt-acct-countdown{font-variant-numeric:tabular-nums}
.bt-acct-secret-line{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.bt-acct-secret-val{flex:1;min-width:0;font-family:var(--bt-mono);font-size:13px;line-height:18px;color:var(--bt-ink);word-break:break-all;user-select:all}
.bt-acct-codes-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:6px}
.bt-acct-code-pill{padding:4px 8px;border-radius:6px;background:var(--bt-hover);font-family:var(--bt-mono);font-size:12px;line-height:16px;color:var(--bt-ink);user-select:all}
.bt-acct-hist-list{display:flex;flex-direction:column;gap:6px}
.bt-acct-hist-row{display:flex;align-items:center;gap:8px;min-width:0}
.bt-acct-form{display:flex;flex-direction:column;gap:12px;padding-top:10px;border-top:.5px solid var(--bt-line)}
.bt-acct-add{gap:12px}
.bt-acct-mono-input{font-family:var(--bt-mono);font-size:13px}
.bt-acct-field-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px}
.bt-acct-field-btns{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.bt-acct-parents{display:flex;flex-wrap:wrap;gap:6px}
.bt-acct-parent-chip{display:inline-flex;align-items:center;gap:6px;min-height:28px;max-width:100%;padding:0 10px;border-radius:999px;border:.5px solid var(--bt-line);background:var(--bt-card);color:var(--bt-ink-2);font:inherit;font-size:12px;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease,${spring(SPRING_SHAPE, 'scale')}}
.bt-acct-parent-chip:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-acct-parent-chip[aria-pressed=true]{background:var(--bt-active);color:var(--bt-ink);border-color:var(--bt-line-2)}
.bt-acct-parent-chip:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-acct-parent-chip-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:160px}
.bt-acct-parent-chip-host{color:var(--bt-ink-3);font-family:var(--bt-mono);font-size:11px}
.bt-acct-rule-row{gap:12px}
.bt-acct-rule-who{display:inline-flex;align-items:center;gap:8px;flex:0 0 140px;min-width:0}
.bt-acct-rule-bot{font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-acct-rule-site{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.bt-acct-rule-allow{background:color-mix(in srgb,var(--bt-green) 14%,transparent);color:color-mix(in srgb,var(--bt-green) 76%,var(--bt-ink))}
@media (max-width:640px){.bt-acct-rule-row{flex-wrap:wrap}.bt-acct-rule-who{flex:1 1 auto}}
@media (prefers-reduced-motion:reduce){.bt-acct-totp-fill,.bt-acct-parent-chip{transition:none}}
`
