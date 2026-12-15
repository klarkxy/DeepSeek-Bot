import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { hostText, t } from './i18n.js'
import { Choice, SettingSection } from './ui/controls.js'

const TABS = [['overview', 'Overview'], ['settings', 'Settings'], ['review', 'AI Review']]

export function ExtensionDetail({ overview, settings, review, readOnly = false, initialTab = 'overview' }) {
  const [tab, setTab] = useState(initialTab)
  return h('div', { className: 'bt-plg-detail-tabs' },
    h(Choice, { label: t('Extension details'), value: tab, options: TABS, pick: setTab }),
    tab === 'overview' ? overview : tab === 'settings' ? settings :
      h(ExtensionReview, { target: review, readOnly }))
}

export function ExtensionSettings({ entries = [], render, open, fallback = null }) {
  if (entries.length === 0) return fallback ?? h('p', { className: 'bt-plg-note' }, t('This extension does not expose settings here.'))
  return entries.map(entry => h(SettingSection, { key: JSON.stringify([entry.kind, entry.id]), title: entry.label || entry.id },
    entry.destination && open
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => open(entry.destination) }, t('Open settings'))
      : render?.(entry) ?? h('p', { className: 'bt-plg-note' }, t('This setting is not available in this host.'))))
}

function ReviewReport({ report, pending, onDelete }) {
  return h('details', { className: 'bt-plg-review-report' },
    h('summary', null, t(report.verdict), ' · ', new Date(report.at).toLocaleString(),
      report.stale ? ' · ' + t('Out of date') : ''),
    report.model ? h('p', { className: 'bt-plg-note' }, report.model) : null,
    h('ul', null, (report.findings ?? []).map((finding, index) =>
      h('li', { key: index },
        h('strong', null, t(finding.dimension), ': ', t(finding.level)), ' ', t(finding.advice),
        finding.evidence?.length ? h('div', { className: 'bt-plg-note' },
          t('Evidence'), ': ', finding.evidence.map(id => {
            const fact = report.facts?.find(row => row.id === id)
            return fact ? `${id}: ${String(fact.value)}` : id
          }).join('; ')) : null))),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: pending, onClick: () => onDelete(report.id) }, t('Delete report')))
}

export function ExtensionReview({ target, readOnly, request = call }) {
  const [snapshot, setSnapshot] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const flight = useRef(null)
  useEffect(() => () => flight.current?.abort(), [])

  const perform = async (action, params = {}) => {
    if (!target || readOnly || flight.current) return
    const controller = new AbortController()
    flight.current = controller
    setBusy(true)
    setError('')
    try {
      const response = await request('extension-review-' + action, { ...target, ...params }, controller.signal)
      if (controller.signal.aborted) return
      if (action === 'preview') setSnapshot(response)
      if (action === 'run') {
        setSnapshot(previous => previous && ({
          ...previous, history: [response.report, ...(previous.history ?? [])].slice(0, 5),
        }))
      }
      if (action === 'delete') {
        setSnapshot(previous => previous && ({
          ...previous, history: (previous.history ?? []).filter(report => report.id !== params.reportId),
        }))
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        if (action === 'run') setSnapshot(previous => previous && ({ ...previous, fingerprint: null }))
        setError(hostText(err?.message ?? String(err)))
      }
    } finally {
      if (flight.current === controller) flight.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  if (!target || readOnly) return h('p', { className: 'bt-plg-note' }, t('AI review is available only for installed extensions on this computer.'))

  return h(SettingSection, { title: t('AI Review') },
    h('p', { className: 'bt-plg-note' }, t('Reviews use the approval model you configured. They do not start the extension, verify remote behavior, or change permissions.')),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => void perform('preview') },
      snapshot ? t('Refresh preview and history') : t('Preview data and history')),
    error ? h('p', { role: 'alert', className: 'bt-plg-detail-err' }, error) : null,
    busy ? h('p', { role: 'status', className: 'bt-plg-note' }, t('Working…')) : null,
    snapshot ? h('div', { className: 'bt-plg-review-preview' },
      h('p', null, snapshot.model ? t('Review model: {model}', { model: snapshot.model }) : t('Set an approval model to run a review.')),
      h('p', { className: 'bt-plg-note' }, t('Only the data below and fixed review instructions are sent to the model provider. Secrets, raw logs, and chat history are excluded.')),
      h('pre', { className: 'bt-plg-review-payload', tabIndex: 0, 'aria-label': t('Data sent for AI review') },
        typeof snapshot.payload === 'string' ? snapshot.payload : JSON.stringify(snapshot.payload, null, 2)),
      snapshot.system ? h('details', { className: 'bt-plg-review-report' },
        h('summary', null, t('Fixed review instructions')),
        h('pre', { className: 'bt-plg-review-payload' }, snapshot.system)) : null,
      (snapshot.limits ?? []).length > 0 ? h('ul', null, snapshot.limits.map((limit, idx) => h('li', { key: idx }, t(limit)))) : null,
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || !snapshot.model || !snapshot.fingerprint,
        onClick: () => void perform('run', { fingerprint: snapshot.fingerprint }) }, t('Send data and run review')),
      h('h3', null, t('Review history')),
      (snapshot.history ?? []).length > 0
        ? snapshot.history.map(report => h(ReviewReport, { key: report.id, report, pending: busy, onDelete: reportId => void perform('delete', { reportId }) }))
        : h('p', { className: 'bt-plg-note' }, t('No reviews yet.'))) : null)
}
