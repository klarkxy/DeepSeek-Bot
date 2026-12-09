import { createElement as h, useState } from 'react'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { Segmented, Switch } from '../../../ds-bot/src/client/ui/controls.js'

const DIRECT_MODES = [
  ['direct', 'Direct IP'],
  ['official', 'Official relay'],
  ['custom-relay', 'Custom relay'],
  ['tailscale', 'Tailscale'],
  ['ssh', 'SSH tunnel'],
]

function directStatusText(phone) {
  if (phone.error) return hostText(phone.error)
  if (!phone.on) return t('Off')
  if (phone.status === 'online') {
    return (phone.phones ?? []).some(entry => entry.connected) ? t('Phone online') : t('Ready')
  }
  if (phone.status === 'offline') return t('Local listener offline. Trying again…')
  return t('Connecting…')
}

export function wrapPhonePageWithDirectMode(BasePhonePage) {
  return function HostAwarePhonePage(props) {
    const { roster, actions, Section, Row } = props
    const phone = roster?.phone
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState(null)

    if (phone?.mode !== 'direct') {
      return h(BasePhonePage, props)
    }

    const readOnly = Boolean(roster?.readOnly)
    const run = (task) => {
      setBusy(true)
      setError(null)
      return Promise.resolve(task)
        .catch((failure) => { setError(failure?.message ?? String(failure)) })
        .finally(() => setBusy(false))
    }

    const listenEndpoint = phone.server
      || (phone.listening ? `ws://${phone.listening.host}:${phone.listening.port}/v1/link` : t('Not configured'))

    return h('div', { className: 'bt-phone' },
      h(Section, { title: t('Connection') },
        h(Row, {
          label: t('Phone access'),
          hint: error || directStatusText(phone),
          className: error || phone.error || phone.status === 'offline' ? 'bt-phone-warn' : '',
        },
        h(Switch, {
          on: Boolean(phone.on),
          label: t('Phone access'),
          disabled: busy || readOnly,
          onChange: (on) => {
            if (readOnly) return
            void run(actions.phoneSet({ on }))
          },
        })),
        h(Row, { label: t('Connection mode'), stack: true, tour: 'phone-server' },
          h(Segmented, { label: t('Connection mode'), value: 'direct' },
            DIRECT_MODES.map(([id, label]) => h('button', {
              key: id,
              type: 'button',
              'aria-pressed': id === 'direct',
              disabled: busy || readOnly,
              onClick: () => {
                if (id === 'direct' || readOnly || busy) return
                void run(actions.phoneSet({ mode: id }))
              },
            }, t(label))))),
        h(Row, {
          label: t('Server'),
          hint: listenEndpoint,
        })))
  }
}
