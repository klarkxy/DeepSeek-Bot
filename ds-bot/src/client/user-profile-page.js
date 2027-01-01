// Settings → User Profile: namespace-grouped structured KV browser shared across all Bots.
// Supports instant search, tag & namespace filtering, inline add/edit/delete, pinned lock,
// rare always-in-prompt toggle (with 5-entry / 300-char guidance), provenance display,
// and a Change History drawer backed by `journal.jsonl` with 1-click undo (direct-write-with-undo).
import { createElement as h, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { dateLocale, hostText, t } from './i18n.js'
import {
  ClockIcon,
  CloseIcon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  TrashIcon,
} from './icons.js'
import { BotAvatar } from './mark.js'
import { useLinger } from './motion.js'
import {
  Choice,
  EmptyState,
  MiddleEllipsis,
  SearchInput,
  SelectMenu,
  SettingSection,
  StatusAlert,
  Switch,
} from './ui/controls.js'
import { Dialog } from './ui/dialog.js'
import { HoverTip } from './ui/popover.js'

const DRAWER_EXIT_MS = 160
const DEFAULT_ALWAYS_STATS = Object.freeze({ count: 0, chars: 0, maxCount: 5, maxChars: 300 })

const NAMESPACES = [
  { id: 'identity', prefix: 'identity.', label: 'Identity', defaultKind: 'scalar', placeholder: 'timezone' },
  { id: 'work', prefix: 'work.', label: 'Work & environment', defaultKind: 'scalar', placeholder: 'primary_stack' },
  { id: 'prefs', prefix: 'prefs.', label: 'Preferences', defaultKind: 'scalar', placeholder: 'communication.style' },
  { id: 'boundaries', prefix: 'boundaries.', label: 'Boundaries', defaultKind: 'note', placeholder: 'no_secret_commits' },
  { id: 'interests', prefix: 'interests.', label: 'Interests & habits', defaultKind: 'note', placeholder: 'reading' },
  { id: 'context', prefix: 'context.', label: 'Temporary context', defaultKind: 'note', placeholder: 'travel' },
  { id: 'facts', prefix: 'facts.', label: 'Personal facts', defaultKind: 'note', placeholder: 'home.city' },
]

const KIND_OPTIONS = [
  ['scalar', 'Scalar'],
  ['list', 'List'],
  ['note', 'Note'],
]

const KIND_LABELS = {
  scalar: 'Scalar',
  list: 'List',
  note: 'Note',
}

const PROFILE_KEY_MAX_LENGTH = 100
const PROFILE_SEGMENT_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
const PROFILE_FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])
const ALLOWED_NAMESPACE_IDS = new Set(NAMESPACES.map(ns => ns.id))

function isValidProfileKey(raw) {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim().toLowerCase().replace(/\s+/g, '_')
  if (trimmed === '' || trimmed.length > PROFILE_KEY_MAX_LENGTH) return false
  const parts = trimmed.split('.')
  if (parts.length < 2 || parts.length > 4) return false
  if (!ALLOWED_NAMESPACE_IDS.has(parts[0])) return false
  return parts.every(part => PROFILE_SEGMENT_RE.test(part) && !PROFILE_FORBIDDEN_SEGMENTS.has(part))
}

function alwaysLineChars(key, value) {
  const rendered = Array.isArray(value) ? value.join(', ') : String(value ?? '')
  return `- ${String(key ?? '')}: ${rendered}`.length
}

const namespaceOf = (key) => {
  const dot = String(key ?? '').indexOf('.')
  const head = dot > 0 ? String(key).slice(0, dot) : ''
  return NAMESPACES.some(ns => ns.id === head) ? head : 'other'
}

const parseTags = (raw) => [...new Set(
  String(raw ?? '')
    .split(/[,\s]+/)
    .map(tag => tag.trim().toLowerCase())
    .filter(Boolean),
)]

const parseListValue = (raw) => String(raw ?? '')
  .split(/\r?\n/)
  .map(line => line.trim())
  .filter(Boolean)

const formatValue = (value) => {
  if (Array.isArray(value)) return value.join(', ')
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

const isExpired = (until) => {
  if (typeof until !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(until)) return false
  const today = new Date().toISOString().slice(0, 10)
  return until < today
}

const when = (time) => {
  const ts = typeof time === 'number' ? time : Date.parse(String(time ?? ''))
  if (!Number.isFinite(ts)) return ''
  return new Date(ts).toLocaleString(dateLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function actorInfo(updatedBy, roster) {
  if (!updatedBy) return { bot: null, label: '', source: '' }
  if (typeof updatedBy === 'string') {
    if (updatedBy === 'user' || updatedBy === 'panel') return { bot: null, label: t('by you'), source: '' }
    const bot = roster?.byId?.[updatedBy] ?? null
    return { bot, label: t('by {name}', { name: bot?.name ?? updatedBy }), source: '' }
  }
  if (updatedBy.kind === 'user') return { bot: null, label: t('by you'), source: updatedBy.source ?? '' }
  const bot = updatedBy.botId ? roster?.byId?.[updatedBy.botId] ?? null : null
  const name = bot?.name ?? updatedBy.botName ?? updatedBy.botId ?? t('a Bot')
  return { bot, label: t('by {name}', { name }), source: updatedBy.source ?? '' }
}

function recordSummary(record) {
  if (!record || typeof record !== 'object') return formatValue(record)
  return formatValue(record.value)
}

function journalOpLabel(item) {
  const op = String(item?.op ?? item?.action ?? '').toLowerCase()
  if (op === 'undo' || op === 'restore') return { text: t('Undone'), tone: undefined }
  if (op === 'delete' || op === 'remove' || op === 'tidy-retire' || (item?.before && !item?.after)) {
    return { text: t('Removed'), tone: 'error' }
  }
  if (op === 'add' || op === 'create' || (!item?.before && item?.after)) return { text: t('Added'), tone: 'ok' }
  return { text: t('Updated'), tone: undefined }
}

function ProfileEntryEditor({
  initial,
  isNew = false,
  alwaysStats,
  disabled = false,
  onSave,
  onCancel,
}) {
  const [ns, setNs] = useState(() => (isNew ? 'prefs' : namespaceOf(initial?.key)))
  const [suffix, setSuffix] = useState(() => (isNew ? '' : String(initial?.key ?? '')))
  const [kind, setKind] = useState(initial?.kind ?? (isNew ? 'scalar' : 'scalar'))
  const [valueText, setValueText] = useState(() => (Array.isArray(initial?.value) ? initial.value.join('\n') : formatValue(initial?.value)))
  const [tagsText, setTagsText] = useState(() => (Array.isArray(initial?.tags) ? initial.tags.join(', ') : ''))
  const [until, setUntil] = useState(initial?.until ?? '')
  const [pinned, setPinned] = useState(initial?.pinned === true)
  const [always, setAlways] = useState(initial?.always === true)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [localError, setLocalError] = useState('')

  const fullKey = isNew
    ? (suffix.trim().includes('.') && NAMESPACES.some(item => suffix.trim().startsWith(item.prefix))
        ? suffix.trim()
        : `${ns}.${suffix.trim().replace(/^\.+/, '')}`)
    : initial.key

  const parsedValue = kind === 'list' ? parseListValue(valueText) : valueText.trim()
  const hasValue = kind === 'list' ? parsedValue.length > 0 : parsedValue !== ''
  const keyReady = isNew ? isValidProfileKey(fullKey) : true
  const untilTrimmed = until.trim()
  const untilValid = untilTrimmed === '' || /^\d{4}-\d{2}-\d{2}$/.test(untilTrimmed)
  const ready = keyReady && hasValue && untilValid && !busy && !disabled

  const projectedLineChars = alwaysLineChars(fullKey, parsedValue)
  const atAlwaysCap = !initial?.always
    && !always
    && (alwaysStats.count >= alwaysStats.maxCount
      || alwaysStats.chars >= alwaysStats.maxChars
      || alwaysStats.chars + projectedLineChars > alwaysStats.maxChars)

  const pickNamespace = (nextNs) => {
    setNs(nextNs)
    const spec = NAMESPACES.find(item => item.id === nextNs)
    if (spec && isNew && valueText === '') setKind(spec.defaultKind)
  }

  const submit = async () => {
    if (!ready) return
    setBusy(true)
    setLocalError('')
    try {
      const ok = await onSave({
        key: fullKey,
        value: parsedValue,
        kind,
        tags: parseTags(tagsText),
        pinned,
        always,
        until: untilTrimmed === '' ? null : untilTrimmed,
        ...(reason.trim() !== '' ? { reason: reason.trim() } : {}),
      })
      if (!ok) setBusy(false)
    } catch (failure) {
      setLocalError(hostText(failure?.message ?? String(failure)))
      setBusy(false)
    }
  }

  const nsSpec = NAMESPACES.find(item => item.id === ns) ?? NAMESPACES[0]
  return h('div', {
    className: isNew ? 'bt-set-row bt-set-paste bt-up-form' : 'bt-up-inline-edit',
    onKeyDown: (event) => {
      if (event.key === 'Escape' && !event.nativeEvent?.isComposing && event.keyCode !== 229) {
        event.preventDefault()
        event.stopPropagation()
        onCancel()
      }
    },
  },
  localError ? h(StatusAlert, { error: localError }) : null,
  isNew
    ? h('div', { className: 'bt-up-key-row' },
        h('div', { className: 'bt-set-field bt-up-ns-field' },
          h('span', null, t('Namespace')),
          h(SelectMenu, {
            'aria-label': t('Namespace'),
            value: ns,
            disabled: disabled || busy,
            options: NAMESPACES.map(item => ({ value: item.id, label: `${item.prefix} · ${t(item.label)}` })),
            onChange: pickNamespace,
          })),
        h('label', { className: 'bt-set-field bt-up-key-field' },
          h('span', null, t('Key')),
          h('input', {
            className: 'bt-input bt-up-mono',
            value: suffix,
            autoFocus: true,
            disabled: disabled || busy,
            placeholder: nsSpec.placeholder,
            spellCheck: false,
            autoComplete: 'off',
            onChange: event => setSuffix(event.target.value),
          })))
    : null,
  h('div', { className: 'bt-up-kind-row' },
    h('span', { className: 'bt-secret-edit-label' }, t('Value type')),
    h(Choice, {
      label: t('Value type'),
      value: kind,
      options: KIND_OPTIONS,
      disabled: disabled || busy,
      pick: setKind,
    })),
  h('label', { className: 'bt-set-field' },
    h('span', null, kind === 'list' ? t('Values (one per line)') : t('Value')),
    kind === 'scalar'
      ? h('input', {
          className: 'bt-input',
          value: valueText,
          autoFocus: !isNew,
          disabled: disabled || busy,
          placeholder: t('Enter a value'),
          onChange: event => setValueText(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && !event.nativeEvent?.isComposing && event.keyCode !== 229) {
              event.preventDefault()
              void submit()
            }
          },
        })
      : h('textarea', {
          className: 'bt-q-field-textarea',
          rows: 3,
          value: valueText,
          autoFocus: !isNew,
          disabled: disabled || busy,
          placeholder: kind === 'list' ? t('One item per line') : t('Write a short note'),
          onChange: event => setValueText(event.target.value),
        })),
  h('div', { className: 'bt-set-form-row' },
    h('label', { className: 'bt-set-field' },
      h('span', null, t('Tags (comma-separated)')),
      h('input', {
        className: 'bt-input',
        value: tagsText,
        disabled: disabled || busy,
        placeholder: 'communication, tone',
        spellCheck: false,
        autoComplete: 'off',
        onChange: event => setTagsText(event.target.value),
      })),
    h('label', { className: 'bt-set-field' },
      h('span', null, ns === 'context' ? t('Expires on (YYYY-MM-DD, recommended)') : t('Expires on (optional, YYYY-MM-DD)')),
      h('input', {
        className: 'bt-input bt-up-mono',
        value: until,
        disabled: disabled || busy,
        placeholder: '2026-12-31',
        spellCheck: false,
        autoComplete: 'off',
        onChange: event => setUntil(event.target.value),
      }))),
  !untilValid ? h('span', { className: 'bt-set-hint bt-danger' }, t('Use YYYY-MM-DD format.')) : null,
  h('div', { className: 'bt-up-toggles' },
    h('div', { className: 'bt-up-toggle-row' },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-bs-label' }, t('Pin entry')),
        h('span', { className: 'bt-set-hint' }, t('Bots cannot edit or remove pinned entries.'))),
      h(Switch, { on: pinned, label: t('Pin entry'), disabled: disabled || busy, onChange: setPinned })),
    h('div', { className: 'bt-up-toggle-row' },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-bs-label' }, t('Always include in prompt')),
        h('span', { className: 'bt-set-hint' }, t('Keep rare: at most {maxCount} entries and {maxChars} characters total.', { maxCount: alwaysStats.maxCount, maxChars: alwaysStats.maxChars }))),
      h(Switch, { on: always, label: t('Always include in prompt'), disabled: disabled || busy || atAlwaysCap, onChange: setAlways }))),
  h('label', { className: 'bt-set-field' },
    h('span', null, t('Change note (optional)')),
    h('input', {
      className: 'bt-input',
      value: reason,
      disabled: disabled || busy,
      placeholder: t('Recorded in Change history'),
      autoComplete: 'off',
      onChange: event => setReason(event.target.value),
    })),
  h('div', { className: 'bt-secret-row-actions' },
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onCancel }, t('Cancel')),
    h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !ready, onClick: () => { void submit() } }, busy ? t('Saving…') : t('Save'))))
}

function ProfileEntryRow({
  entry,
  roster,
  alwaysStats,
  readOnly,
  editing,
  onStartEdit,
  onCancelEdit,
  onSave,
  onQuickToggle,
  onRequestDelete,
}) {
  const [busyField, setBusyField] = useState('')
  const actor = actorInfo(entry.updatedBy, roster)
  const expired = isExpired(entry.until)
  const tags = Array.isArray(entry.tags) ? entry.tags : []
  const atAlwaysCap = !entry.always
    && (alwaysStats.count >= alwaysStats.maxCount
      || alwaysStats.chars >= alwaysStats.maxChars
      || alwaysStats.chars + alwaysLineChars(entry.key, entry.value) > alwaysStats.maxChars)

  const toggle = async (field, nextValue) => {
    if (readOnly || busyField) return
    setBusyField(field)
    try {
      await onQuickToggle(entry, { [field]: nextValue })
    } finally {
      setBusyField('')
    }
  }

  if (editing) {
    return h(ProfileEntryEditor, {
      initial: entry,
      alwaysStats,
      disabled: readOnly,
      onSave,
      onCancel: onCancelEdit,
    })
  }

  return h('div', { className: 'bt-up-row', 'data-pinned': entry.pinned ? '' : undefined, 'data-expired': expired ? '' : undefined },
    h('div', { className: 'bt-up-row-main' },
      h('div', { className: 'bt-up-row-head' },
        h('code', { className: 'bt-secret-name bt-up-key' }, h(MiddleEllipsis, { text: entry.key, kind: 'id' })),
        entry.kind && entry.kind !== 'scalar' ? h('span', { className: 'bt-tag' }, t(KIND_LABELS[entry.kind] ?? entry.kind)) : null,
        entry.pinned ? h('span', { className: 'bt-tag bt-up-tag-pin' }, t('Pinned')) : null,
        entry.always ? h('span', { className: 'bt-tag bt-up-tag-always' }, t('Always on')) : null,
        entry.until
          ? h('span', { className: 'bt-tag', 'data-tone': expired ? 'warn' : undefined },
              expired ? t('ended {day}', { day: entry.until }) : t('until {day}', { day: entry.until }))
          : null),
      Array.isArray(entry.value)
        ? h('div', { className: 'bt-up-list-vals' },
            entry.value.map((item, idx) => h('span', { key: `${idx}:${item}`, className: 'bt-up-val-chip' }, item)))
        : h('div', { className: 'bt-up-val' }, formatValue(entry.value)),
      tags.length > 0
        ? h('div', { className: 'bt-up-tags' },
            tags.map(tag => h('span', { key: tag, className: 'bt-up-tag-chip' }, `#${tag}`)))
        : null,
      h('div', { className: 'bt-up-prov' },
        actor.bot ? h(BotAvatar, { bot: actor.bot, size: 15, badge: false, live: false }) : null,
        actor.label ? h('span', null, actor.label) : null,
        actor.source ? h('span', { className: 'bt-up-prov-sep' }, `· ${actor.source}`) : null,
        entry.updatedAt ? h('span', { className: 'bt-up-prov-sep' }, `· ${when(entry.updatedAt)}`) : null,
        entry.revision > 1 ? h('span', { className: 'bt-up-prov-sep bt-up-rev' }, `· v${entry.revision}`) : null)),
    h('div', { className: 'bt-up-row-actions' },
      h(HoverTip, { label: entry.pinned ? t('Unpin') : t('Pin entry') },
        h('button', {
          type: 'button',
          className: 'bt-up-ico-btn',
          'data-on': entry.pinned ? '' : undefined,
          'aria-pressed': entry.pinned === true,
          'aria-label': entry.pinned ? t('Unpin') : t('Pin entry'),
          disabled: readOnly || busyField !== '',
          onClick: () => { void toggle('pinned', !entry.pinned) },
        }, h(PinIcon))),
      h(HoverTip, {
        label: atAlwaysCap
          ? t('Always-on limit reached ({maxCount} entries / {maxChars} chars)', { maxCount: alwaysStats.maxCount, maxChars: alwaysStats.maxChars })
          : t('Always include in prompt (max {maxCount} entries / {maxChars} chars)', { maxCount: alwaysStats.maxCount, maxChars: alwaysStats.maxChars }),
      },
        h('div', { className: 'bt-up-always-wrap' },
          h(Switch, {
            on: entry.always === true,
            label: t('Always include in prompt'),
            disabled: readOnly || busyField !== '' || atAlwaysCap,
            onChange: next => { void toggle('always', next) },
          }))),
      h(HoverTip, { label: t('Edit') },
        h('button', {
          type: 'button',
          className: 'bt-up-ico-btn',
          'aria-label': t('Edit'),
          disabled: readOnly || busyField !== '',
          onClick: onStartEdit,
        }, h(PencilIcon))),
      h(HoverTip, { label: t('Delete') },
        h('button', {
          type: 'button',
          className: 'bt-up-ico-btn bt-up-ico-danger',
          'aria-label': t('Delete'),
          disabled: readOnly || busyField !== '',
          onClick: onRequestDelete,
        }, h(TrashIcon)))))
}

function HistoryDrawer({ open, onClose, roster, actions, readOnly, onUndone }) {
  const [shown, leaving] = useLinger(open, DRAWER_EXIT_MS)
  const [rows, setRows] = useState(null)
  const [cursor, setCursor] = useState(null)
  const [paging, setPaging] = useState(false)
  const [undoingId, setUndoingId] = useState('')
  const [error, setError] = useState('')
  const latestRef = useRef(0)
  const aliveRef = useRef(true)

  const load = useCallback(async (nextCursor) => {
    if (typeof actions?.userProfileHistory !== 'function') {
      setRows([])
      return
    }
    const ticket = ++latestRef.current
    try {
      setError('')
      const page = await actions.userProfileHistory({ limit: 50, ...(nextCursor ? { cursor: nextCursor } : {}) })
      if (!aliveRef.current || ticket !== latestRef.current) return
      const list = Array.isArray(page?.entries) ? page.entries : (Array.isArray(page?.rows) ? page.rows : [])
      setRows(prev => (nextCursor ? [...(prev ?? []), ...list] : list))
      setCursor(page?.nextCursor ?? page?.more ?? null)
    } catch (failure) {
      if (!aliveRef.current || ticket !== latestRef.current) return
      setError(hostText(failure?.message ?? String(failure)))
      setRows(prev => prev ?? [])
    }
  }, [actions])

  useEffect(() => {
    aliveRef.current = true
    if (open) {
      setRows(null)
      setCursor(null)
      setError('')
      void load()
    }
    return () => { aliveRef.current = false }
  }, [open, load])

  if (!shown) return null

  const undo = async (item) => {
    const journalId = item?.id ?? item?.journalId
    if (!journalId || readOnly || undoingId || typeof actions?.userProfileUndo !== 'function') return
    setUndoingId(journalId)
    setError('')
    try {
      await actions.userProfileUndo(journalId)
      await load()
      onUndone?.()
    } catch (failure) {
      if (aliveRef.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (aliveRef.current) setUndoingId('')
    }
  }

  const loadMore = async () => {
    if (!cursor || paging) return
    setPaging(true)
    try {
      await load(cursor)
    } finally {
      if (aliveRef.current) setPaging(false)
    }
  }

  return h(Dialog, {
    open: shown,
    leaving,
    variant: 'console',
    layer: 'CONSOLE_CHILD',
    size: 'lg',
    label: t('Change history'),
    onClose,
    className: 'bt-up-drawer',
  },
  h('div', { className: 'bt-mem-head' },
    h('h2', null, t('Change history')),
    h('span', { className: 'bt-mem-head-gap' }),
    h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: onClose }, h(CloseIcon))),
  h('div', { className: 'bt-mem-body bt-up-drawer-body' },
    error ? h(StatusAlert, { error }) : null,
    rows === null
      ? h('div', { className: 'bt-set-hint' }, t('Loading…'))
      : rows.length === 0
        ? h(EmptyState, null, t('No changes yet'))
        : h(Fragment, null,
            h('ul', { className: 'bt-up-hist-list' },
              rows.map((item, idx) => {
                const jid = item.id ?? item.journalId ?? String(idx)
                const op = journalOpLabel(item)
                const actor = actorInfo(item.actor ?? item.by ?? item.updatedBy, roster)
                const beforeText = item.before ? recordSummary(item.before) : ''
                const afterText = item.after ? recordSummary(item.after) : ''
                const alreadyUndone = item.undone === true || item.restored === true || String(item.op ?? '').toLowerCase() === 'undo'
                const metaChanges = []
                if (item.before && item.after && typeof item.before === 'object' && typeof item.after === 'object') {
                  if (Boolean(item.before.pinned) !== Boolean(item.after.pinned)) {
                    metaChanges.push(item.after.pinned ? t('Pinned') : t('Unpinned'))
                  }
                  if (Boolean(item.before.always) !== Boolean(item.after.always)) {
                    metaChanges.push(item.after.always ? t('Always on') : t('On demand'))
                  }
                  if ((item.before.until ?? null) !== (item.after.until ?? null)) {
                    metaChanges.push(item.after.until ? t('until {day}', { day: item.after.until }) : t('Expiry cleared'))
                  }
                }
                return h('li', { key: jid, className: 'bt-up-hist-item' },
                  h('div', { className: 'bt-up-hist-head' },
                    h('span', { className: 'bt-up-hist-title' },
                      h('span', { className: 'bt-tag', 'data-tone': op.tone }, op.text),
                      item.key ? h('code', { className: 'bt-secret-name' }, h(MiddleEllipsis, { text: item.key, kind: 'id' })) : null,
                      metaChanges.map(note => h('span', { key: note, className: 'bt-tag' }, note))),
                    alreadyUndone
                      ? h('span', { className: 'bt-mem-undone' }, t('Undone'))
                      : h('button', {
                          type: 'button',
                          className: 'bt-soft bt-soft-sm',
                          disabled: readOnly || undoingId === jid,
                          onClick: () => { void undo(item) },
                        }, t('Undo'))),
                  beforeText || afterText
                    ? h('div', { className: 'bt-up-diff' },
                        beforeText ? h('div', { className: 'bt-up-diff-line bt-up-diff-del' }, h('span', { className: 'bt-up-diff-sign', 'aria-hidden': true }, '−'), h('span', null, beforeText)) : null,
                        afterText ? h('div', { className: 'bt-up-diff-line bt-up-diff-add' }, h('span', { className: 'bt-up-diff-sign', 'aria-hidden': true }, '+'), h('span', null, afterText)) : null)
                    : null,
                  h('div', { className: 'bt-up-prov' },
                    actor.bot ? h(BotAvatar, { bot: actor.bot, size: 15, badge: false, live: false }) : null,
                    actor.label ? h('span', null, actor.label) : null,
                    item.ts || item.time || item.at ? h('span', { className: 'bt-up-prov-sep' }, `· ${when(item.ts ?? item.time ?? item.at)}`) : null,
                    item.reason ? h('span', { className: 'bt-up-prov-sep' }, `· ${item.reason}`) : null))
              })),
            cursor
              ? h('div', { className: 'bt-up-more' },
                  h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: paging, onClick: () => { void loadMore() } }, t('Load more')))
              : null)))
}

function resolveProfileActions(raw) {
  if (!raw || typeof raw.userProfileRpc !== 'function') return raw
  const rpc = raw.userProfileRpc
  return {
    ...raw,
    userProfileList: raw.userProfileList ?? ((query = {}) => rpc('list', query)),
    userProfileSet: raw.userProfileSet ?? (payload => rpc('set', payload)),
    userProfileDelete: raw.userProfileDelete ?? ((key, reason) => rpc('delete', { key, ...(reason ? { reason } : {}) })),
    userProfileHistory: raw.userProfileHistory ?? ((opts = {}) => rpc('history', opts)),
    userProfileUndo: raw.userProfileUndo ?? (journalId => rpc('undo', { journalId })),
  }
}

export function UserProfilePage({ roster, actions: rawActions, run, Section = SettingSection }) {
  const actions = useMemo(() => resolveProfileActions(rawActions), [rawActions])
  const readOnly = Boolean(roster?.readOnly)
  const [entries, setEntries] = useState([])
  const [allTags, setAllTags] = useState([])
  const [counts, setCounts] = useState({})
  const [alwaysStats, setAlwaysStats] = useState(DEFAULT_ALWAYS_STATS)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [selectedNs, setSelectedNs] = useState('all')
  const [selectedTag, setSelectedTag] = useState('')
  const [adding, setAdding] = useState(false)
  const [editingKey, setEditingKey] = useState(null)
  const [deletingEntry, setDeletingEntry] = useState(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const latestRef = useRef(0)
  const aliveRef = useRef(true)

  const refresh = useCallback(async ({ searchQuery = '', ns = 'all', tag = '' } = {}) => {
    if (typeof actions?.userProfileList !== 'function') {
      setLoading(false)
      return
    }
    const ticket = ++latestRef.current
    try {
      const params = {}
      if (searchQuery.trim() !== '') params.query = searchQuery.trim()
      if (ns !== 'all') params.prefix = `${ns}.`
      if (tag !== '') params.tag = tag
      const res = await actions.userProfileList(params)
      if (!aliveRef.current || ticket !== latestRef.current) return
      const list = Array.isArray(res?.entries) ? res.entries : []
      setError('')
      setEntries(list)
      if (res?.counts && typeof res.counts === 'object' && searchQuery.trim() === '' && ns === 'all' && tag === '') {
        setCounts(res.counts)
      }
      if (searchQuery.trim() === '' && ns === 'all' && tag === '') {
        const tagSet = new Set()
        for (const item of list) {
          for (const itemTag of item?.tags ?? []) if (itemTag) tagSet.add(itemTag)
        }
        setAllTags([...tagSet].sort())
      }
      if (res?.alwaysStats && typeof res.alwaysStats === 'object') {
        setAlwaysStats({
          count: Number(res.alwaysStats.count ?? 0),
          chars: Number(res.alwaysStats.chars ?? 0),
          maxCount: Number(res.alwaysStats.maxCount ?? 5),
          maxChars: Number(res.alwaysStats.maxChars ?? 300),
        })
      }
      setLoading(false)
    } catch (failure) {
      if (!aliveRef.current || ticket !== latestRef.current) return
      setError(hostText(failure?.message ?? String(failure)))
      setLoading(false)
    }
  }, [actions])

  useEffect(() => {
    aliveRef.current = true
    const delay = query.trim() === '' ? 0 : 180
    const timer = setTimeout(() => {
      void refresh({ searchQuery: query, ns: selectedNs, tag: selectedTag })
    }, delay)
    return () => {
      clearTimeout(timer)
      aliveRef.current = false
    }
  }, [query, selectedNs, selectedTag, refresh])

  const reloadCurrent = useCallback(() => {
    void refresh({ searchQuery: '', ns: 'all', tag: '' }).then(() => {
      if (query.trim() !== '' || selectedNs !== 'all' || selectedTag !== '') {
        return refresh({ searchQuery: query, ns: selectedNs, tag: selectedTag })
      }
      return undefined
    })
  }, [refresh, query, selectedNs, selectedTag])

  const saveEntry = async (payload) => {
    if (readOnly || typeof actions?.userProfileSet !== 'function') return false
    const ok = await run(actions.userProfileSet(payload))
    if (ok) {
      setAdding(false)
      setEditingKey(null)
      reloadCurrent()
    }
    return ok
  }

  const quickToggle = async (entry, patch) => {
    if (readOnly || typeof actions?.userProfileSet !== 'function') return
    const ok = await run(actions.userProfileSet({
      key: entry.key,
      value: entry.value,
      kind: entry.kind,
      tags: entry.tags,
      pinned: entry.pinned,
      always: entry.always,
      until: entry.until ?? null,
      ...patch,
    }))
    if (ok) reloadCurrent()
  }

  const confirmDelete = async () => {
    if (!deletingEntry || readOnly || deleteBusy || typeof actions?.userProfileDelete !== 'function') return
    setDeleteBusy(true)
    try {
      const ok = await run(actions.userProfileDelete(deletingEntry.key, t('Deleted in Settings')))
      if (ok) {
        setDeletingEntry(null)
        reloadCurrent()
      }
    } finally {
      setDeleteBusy(false)
    }
  }

  const grouped = useMemo(() => {
    const byNs = new Map()
    for (const entry of entries) {
      const ns = namespaceOf(entry.key)
      const list = byNs.get(ns) ?? []
      list.push(entry)
      byNs.set(ns, list)
    }
    const ordered = []
    for (const spec of NAMESPACES) {
      const list = byNs.get(spec.id)
      if (list && list.length > 0) ordered.push({ id: spec.id, title: `${t(spec.label)} · ${spec.prefix}*`, entries: list })
    }
    const other = byNs.get('other')
    if (other && other.length > 0) ordered.push({ id: 'other', title: t('Other'), entries: other })
    return ordered
  }, [entries])

  const totalCount = useMemo(() => {
    if (Number.isFinite(counts?.total)) return Number(counts.total)
    const sum = Object.entries(counts ?? {}).reduce(
      (acc, [k, n]) => (k === 'total' ? acc : acc + (Number(n) || 0)),
      0,
    )
    return sum > 0 ? sum : entries.length
  }, [counts, entries.length])

  return h('div', { className: 'bt-up-page' },
    error ? h(StatusAlert, { error }) : null,
    h('div', { className: 'bt-up-toolbar' },
      h(SearchInput, {
        value: query,
        onChange: setQuery,
        placeholder: t('Search user profile…'),
        label: t('Search user profile…'),
        className: 'bt-up-search',
      }),
      h('div', { className: 'bt-up-toolbar-actions' },
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm bt-with-icon',
          onClick: () => setHistoryOpen(true),
        }, h(ClockIcon), t('Change history')),
        adding
          ? null
          : h('button', {
              type: 'button',
              className: 'bt-send bt-soft-sm bt-with-icon',
              disabled: readOnly,
              onClick: () => { if (!readOnly) { setEditingKey(null); setAdding(true) } },
            }, h(PlusIcon), t('Add entry')))),
    h('div', { className: 'bt-up-budget', role: 'status' },
      h('span', { className: 'bt-set-hint' },
        t('Always in prompt: {count}/{maxCount} entries · {chars}/{maxChars} characters', alwaysStats))),
    h('div', { className: 'bt-up-filters', role: 'group', 'aria-label': t('Namespaces') },
      h('button', {
        type: 'button',
        className: 'bt-up-pill',
        'aria-pressed': selectedNs === 'all',
        onClick: () => setSelectedNs('all'),
      }, t('All'), totalCount > 0 ? h('span', { className: 'bt-up-pill-count' }, String(totalCount)) : null),
      NAMESPACES.map((spec) => {
        const count = Number(counts[spec.id] ?? counts[spec.prefix] ?? 0)
        return h('button', {
          key: spec.id,
          type: 'button',
          className: 'bt-up-pill',
          'aria-pressed': selectedNs === spec.id,
          onClick: () => setSelectedNs(spec.id),
        }, t(spec.label), count > 0 ? h('span', { className: 'bt-up-pill-count' }, String(count)) : null)
      })),
    allTags.length > 0
      ? h('div', { className: 'bt-up-tag-bar', role: 'group', 'aria-label': t('Filter by tag') },
          h('button', {
            type: 'button',
            className: 'bt-up-tag-btn',
            'aria-pressed': selectedTag === '',
            onClick: () => setSelectedTag(''),
          }, t('All tags')),
          allTags.map(tag => h('button', {
            key: tag,
            type: 'button',
            className: 'bt-up-tag-btn',
            'aria-pressed': selectedTag === tag,
            onClick: () => setSelectedTag(prev => (prev === tag ? '' : tag)),
          }, `#${tag}`)))
      : null,
    adding && !readOnly
      ? h(Section, { title: t('New profile entry') },
          h(ProfileEntryEditor, {
            isNew: true,
            alwaysStats,
            disabled: readOnly,
            onSave: saveEntry,
            onCancel: () => setAdding(false),
          }))
      : null,
    loading
      ? h('div', { className: 'bt-set-hint' }, t('Loading…'))
      : grouped.length === 0
        ? h(EmptyState, { className: 'bt-up-empty' },
            query.trim() !== '' || selectedNs !== 'all' || selectedTag !== ''
              ? t('No profile entries match the current filter.')
              : t('No user profile entries yet. Add facts or preferences so every Bot knows how to work with you.'))
        : grouped.map(group => h(Section, {
            key: group.id,
            title: `${group.title} · ${group.entries.length}`,
          },
          group.entries.map(entry => h(ProfileEntryRow, {
            key: entry.key,
            entry,
            roster,
            alwaysStats,
            readOnly,
            editing: editingKey === entry.key,
            onStartEdit: () => { setAdding(false); setEditingKey(entry.key) },
            onCancelEdit: () => setEditingKey(null),
            onSave: saveEntry,
            onQuickToggle: quickToggle,
            onRequestDelete: () => setDeletingEntry(entry),
          })))),
    h(HistoryDrawer, {
      open: historyOpen,
      onClose: () => setHistoryOpen(false),
      roster,
      actions,
      readOnly,
      onUndone: reloadCurrent,
    }),
    deletingEntry
      ? h(Dialog, {
          open: true,
          variant: 'confirm',
          title: t('Delete {key}?', { key: deletingEntry.key }),
          onClose: () => { if (!deleteBusy) setDeletingEntry(null) },
          footer: h(Fragment, null,
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: deleteBusy, onClick: () => setDeletingEntry(null) }, t('Cancel')),
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-secret-danger', disabled: deleteBusy, onClick: () => { void confirmDelete() } }, t('Delete'))),
        },
        h('div', { className: 'bt-up-confirm-body' },
          h('p', { className: 'bt-up-confirm-text' }, t('You can restore removed entries anytime from Change history.'))))
      : null)
}

export const USER_PROFILE_CSS = `
.bt-up-page{display:flex;flex-direction:column;gap:14px}
.bt-up-toolbar{display:flex;align-items:center;gap:8px 12px;flex-wrap:wrap}
.bt-up-search{flex:1 1 220px;min-width:180px}
.bt-up-toolbar-actions{flex:none;display:inline-flex;align-items:center;gap:8px;margin-left:auto}
.bt-up-budget{display:flex;align-items:center;gap:8px;padding:0 2px;font-variant-numeric:tabular-nums}
.bt-up-filters,.bt-up-tag-bar{display:flex;flex-wrap:wrap;gap:6px}
.bt-up-pill{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 12px;border:0;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink-2);font:inherit;font-size:12px;font-weight:500;white-space:nowrap;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-up-pill:hover{background:var(--bt-active);color:var(--bt-ink)}
.bt-up-pill[aria-pressed=true]{background:var(--bt-ink);color:var(--bt-main)}
.bt-up-pill:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-up-pill-count{font-variant-numeric:tabular-nums;opacity:.75}
.bt-up-tag-btn{height:24px;padding:0 9px;border:.5px solid var(--bt-line);border-radius:999px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:11px;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease}
.bt-up-tag-btn:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-up-tag-btn[aria-pressed=true]{background:var(--bt-accent-soft);border-color:var(--bt-accent);color:var(--bt-ink)}
.bt-up-tag-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-up-row{display:flex;align-items:flex-start;gap:12px;padding:12px 16px;min-width:0}
.bt-up-row[data-expired]{opacity:.68}
.bt-up-row-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px}
.bt-up-row-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.bt-up-key{font-size:12px}
.bt-up-tag-pin{background:color-mix(in srgb,var(--bt-star) 16%,transparent);color:var(--bt-warn)}
.bt-up-tag-always{background:var(--bt-accent-soft);color:var(--bt-accent)}
.bt-up-val{font-size:13px;line-height:19px;color:var(--bt-ink);white-space:pre-wrap;overflow-wrap:anywhere}
.bt-up-list-vals{display:flex;flex-wrap:wrap;gap:5px}
.bt-up-val-chip{padding:2px 8px;border-radius:6px;background:var(--bt-hover);font-size:12px;line-height:17px;color:var(--bt-ink)}
.bt-up-tags{display:flex;flex-wrap:wrap;gap:4px}
.bt-up-tag-chip{padding:1px 6px;border-radius:4px;background:var(--bt-tag-bg);color:var(--bt-tag-ink);font-size:11px;line-height:16px}
.bt-up-prov{display:flex;align-items:center;flex-wrap:wrap;gap:5px;font-size:11px;line-height:16px;color:var(--bt-ink-3)}
.bt-up-prov-sep{min-width:0;overflow-wrap:anywhere}
.bt-up-rev{font-variant-numeric:tabular-nums}
.bt-up-row-actions{flex:none;display:inline-flex;align-items:center;gap:4px}
.bt-up-always-wrap{display:inline-flex;align-items:center;padding:0 4px}
.bt-up-ico-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:none;color:var(--bt-ink-3);cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-up-ico-btn:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-up-ico-btn[data-on]{color:var(--bt-accent)}
.bt-up-ico-danger:hover:not(:disabled){color:var(--bt-danger);background:color-mix(in srgb,var(--bt-danger) 10%,transparent)}
.bt-up-ico-btn:disabled{opacity:.4;cursor:default}
.bt-up-ico-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-up-ico-btn svg{width:14px;height:14px}
.bt-up-form,.bt-up-inline-edit{display:flex;flex-direction:column;gap:12px}
.bt-up-inline-edit{padding:14px 16px;background:color-mix(in srgb,var(--bt-hover) 45%,transparent)}
.bt-up-key-row{display:grid;grid-template-columns:220px minmax(0,1fr);gap:10px}
.bt-up-kind-row{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.bt-up-mono{font-family:var(--bt-mono);font-size:13px}
.bt-up-toggles{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;background:var(--bt-card);box-shadow:inset 0 0 0 .5px var(--bt-line)}
.bt-up-toggle-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.bt-up-empty{padding:24px 16px}
.bt-up-drawer{display:flex;flex-direction:column;height:min(640px,82vh)}
.bt-up-drawer-body{display:flex;flex-direction:column;gap:12px;padding:14px 16px 20px;overflow-y:auto}
.bt-up-hist-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.bt-up-hist-item{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:12px;background:var(--bt-card);box-shadow:inset 0 0 0 .5px var(--bt-line-2)}
.bt-up-hist-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.bt-up-hist-title{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.bt-up-diff{display:flex;flex-direction:column;gap:3px;border-radius:8px;overflow:hidden;font-family:var(--bt-mono);font-size:12px;line-height:18px}
.bt-up-diff-line{display:flex;align-items:flex-start;gap:6px;padding:4px 8px;white-space:pre-wrap;overflow-wrap:anywhere}
.bt-up-diff-sign{flex:none;font-weight:600;user-select:none}
.bt-up-diff-del{background:color-mix(in srgb,var(--bt-danger) 9%,transparent);color:var(--bt-ink-2)}
.bt-up-diff-del .bt-up-diff-sign{color:var(--bt-danger)}
.bt-up-diff-add{background:color-mix(in srgb,var(--bt-green) 10%,transparent);color:var(--bt-ink)}
.bt-up-diff-add .bt-up-diff-sign{color:var(--bt-green)}
.bt-up-more{display:flex;justify-content:center;padding-top:4px}
.bt-up-confirm-body{padding:12px 16px 4px}
.bt-up-confirm-text{margin:0;font-size:13px;line-height:19px;color:var(--bt-ink-2)}
@media (max-width:640px){.bt-up-key-row{grid-template-columns:1fr}.bt-up-row{flex-direction:column}.bt-up-row-actions{align-self:flex-end}}
`
