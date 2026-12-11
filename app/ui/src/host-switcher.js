import { createElement as h, Fragment, useEffect, useSyncExternalStore } from 'react'
import { call as rawCall } from '../../../ds-bot/src/client/api.js'
import { language, t } from '../../../ds-bot/src/client/i18n.js'
import { PopoverMenu, useAnchoredMenu } from '../../../ds-bot/src/client/ui/popover.js'
import { resolveLocale } from './locale.js'
import { createHostSwitcherController } from './host-switcher-model.js'

export { buildHostSwitcherSnapshot, createHostSwitcherController } from './host-switcher-model.js'

const HOST_SWITCHER_COPY = {
  zh: {
    'Switch host': '切换宿主',
    'Direct link': '直连',
    Relay: '中继',
    Offline: '离线',
    '{n} pending': '{n} 项待处理',
    '{n} running': '{n} 项运行中',
  },
  'zh-TW': {
    'Switch host': '切換宿主',
    'Direct link': '直連',
    Relay: '中繼',
    Offline: '離線',
    '{n} pending': '{n} 項待處理',
    '{n} running': '{n} 項執行中',
  },
  ja: {
    'Switch host': 'ホストを切り替え',
    'Direct link': '直接接続',
    Relay: '中継',
    Offline: 'オフライン',
    '{n} pending': '{n} 件保留中',
    '{n} running': '{n} 件実行中',
  },
  ko: {
    'Switch host': '호스트 전환',
    'Direct link': '직접 연결',
    Relay: '릴레이',
    Offline: '오프라인',
    '{n} pending': '{n}개 대기 중',
    '{n} running': '{n}개 실행 중',
  },
  es: {
    'Switch host': 'Cambiar host',
    'Direct link': 'Directo',
    Relay: 'Relé',
    Offline: 'Sin conexión',
    '{n} pending': '{n} pendientes',
    '{n} running': '{n} en curso',
  },
  fr: {
    'Switch host': 'Changer d’hôte',
    'Direct link': 'Direct',
    Relay: 'Relais',
    Offline: 'Hors ligne',
    '{n} pending': '{n} en attente',
    '{n} running': '{n} en cours',
  },
  de: {
    'Switch host': 'Host wechseln',
    'Direct link': 'Direkt',
    Relay: 'Relay',
    Offline: 'Offline',
    '{n} pending': '{n} ausstehend',
    '{n} running': '{n} aktiv',
  },
}

export function hostCopy(key, params) {
  const loc = resolveLocale(language())
  const raw = HOST_SWITCHER_COPY[loc]?.[key] ?? key
  return params
    ? raw.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m))
    : raw
}

let sharedController = null
let activeSubscribers = 0
let stopShared = null

function getSharedController() {
  if (!sharedController) {
    sharedController = createHostSwitcherController({ callLocal: rawCall })
  }
  return sharedController
}

function subscribeShared(listener) {
  const ctrl = getSharedController()
  activeSubscribers += 1
  if (activeSubscribers === 1) stopShared = ctrl.start()
  const unsub = ctrl.subscribe(listener)
  return () => {
    unsub()
    activeSubscribers = Math.max(0, activeSubscribers - 1)
    if (activeSubscribers === 0 && stopShared) {
      stopShared()
      stopShared = null
    }
  }
}

const getSharedSnapshot = () => getSharedController().getSnapshot()

function transportLabel(transport) {
  if (transport === 'local') return t('Local')
  if (transport === 'direct') return hostCopy('Direct link')
  if (transport === 'relay') return hostCopy('Relay')
  return hostCopy('Offline')
}

function HostNodeIcon() {
  return h('svg', {
    width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
  h('rect', { x: 2.25, y: 2.5, width: 11.5, height: 4.5, rx: 1.25 }),
  h('rect', { x: 2.25, y: 9, width: 11.5, height: 4.5, rx: 1.25 }),
  h('circle', { cx: 4.75, cy: 4.75, r: 0.75, fill: 'currentColor', stroke: 'none' }),
  h('circle', { cx: 4.75, cy: 11.25, r: 0.75, fill: 'currentColor', stroke: 'none' }))
}

function ChevronGlyph() {
  return h('svg', {
    width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  }, h('path', { d: 'M4.5 2.75 8 6l-3.5 3.25' }))
}

export function HostSwitcherRow({ wide = true, controller = null }) {
  const ctrl = controller ?? getSharedController()
  const snap = useSyncExternalStore(
    controller ? ctrl.subscribe : subscribeShared,
    controller ? ctrl.getSnapshot : getSharedSnapshot,
    controller ? ctrl.getSnapshot : getSharedSnapshot,
  )
  const menu = useAnchoredMenu(264, 'left')

  useEffect(() => {
    if (menu.isOpen) void ctrl.refresh().catch(() => {})
  }, [menu.isOpen, ctrl])

  if (snap.mode !== 'root' || snap.hosts.length === 0) return null
  const active = snap.activeHost ?? snap.hosts[0]
  const hasOtherPending = snap.otherPendingCount > 0
  const toggleMenu = () => {
    if (menu.isOpen) menu.close()
    else menu.open()
  }

  const trigger = wide
    ? h('button', {
        ref: menu.button,
        type: 'button',
        className: 'bt-row dsb-host-switcher',
        'aria-haspopup': 'menu',
        'aria-expanded': menu.isOpen,
        'aria-label': `${hostCopy('Switch host')}: ${active.hostName}`,
        onClick: toggleMenu,
      },
      h('span', { className: 'dsb-host-dot', 'data-status': active.transport, 'aria-hidden': true }),
      h('span', { className: 'bt-row-title dsb-host-switcher-name' }, active.hostName),
      h('span', { className: 'dsb-host-tag', 'data-status': active.transport }, transportLabel(active.transport)),
      hasOtherPending
        ? h('span', {
            className: 'dsb-host-badge dsb-host-badge-pending',
            title: hostCopy('{n} pending', { n: snap.otherPendingCount }),
          }, String(snap.otherPendingCount))
        : null,
      h('span', { className: 'dsb-host-chevron', 'data-open': menu.isOpen ? '' : undefined, 'aria-hidden': true }, h(ChevronGlyph)))
    : h('button', {
        ref: menu.button,
        type: 'button',
        className: 'bt-round dsb-host-switcher-rail',
        'aria-haspopup': 'menu',
        'aria-expanded': menu.isOpen,
        'aria-label': `${hostCopy('Switch host')}: ${active.hostName}`,
        title: `${active.hostName} (${transportLabel(active.transport)})`,
        onClick: toggleMenu,
      },
      h(HostNodeIcon),
      hasOtherPending ? h('span', { className: 'dsb-host-rail-dot', 'aria-hidden': true }) : null)

  return h(Fragment, null,
    trigger,
    h(PopoverMenu, {
      menuRef: menu.menu,
      place: menu.shownPlace,
      leaving: menu.leaving,
      label: hostCopy('Switch host'),
      className: 'dsb-host-menu',
    },
    snap.hosts.map((host) => {
      const isCurrent = host.hostPath === snap.activeHostPath
      const disabled = !host.online && !isCurrent
      return h('button', {
        key: host.hostPath,
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': isCurrent,
        disabled,
        className: 'bt-menu-item dsb-host-menu-item',
        'data-active': isCurrent ? '' : undefined,
        'data-offline': !host.online ? '' : undefined,
        style: host.depth > 1 ? { paddingLeft: `${12 + (host.depth - 1) * 12}px` } : undefined,
        onClick: () => {
          if (disabled) return
          try { ctrl.selectHost(host.hostPath) } finally { menu.close() }
        },
      },
      h('span', { className: 'dsb-host-item-main' },
        h('span', { className: 'dsb-host-dot', 'data-status': host.transport, 'aria-hidden': true }),
        h('span', { className: 'dsb-host-item-name' }, host.hostName),
        h('span', { className: 'dsb-host-tag', 'data-status': host.transport }, transportLabel(host.transport))),
      (host.pendingCount > 0 || host.runningCount > 0)
        ? h('span', { className: 'dsb-host-item-meta' },
            host.pendingCount > 0
              ? h('span', { className: 'dsb-host-badge dsb-host-badge-pending' }, hostCopy('{n} pending', { n: host.pendingCount }))
              : null,
            host.runningCount > 0
              ? h('span', { className: 'dsb-host-badge dsb-host-badge-running' }, hostCopy('{n} running', { n: host.runningCount }))
              : null)
        : null)
    })))
}
