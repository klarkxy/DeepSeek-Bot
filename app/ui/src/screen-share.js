// Screen-share source picker dialog and live preview panel. This module is loaded only
// after the window owns a screen-share controller, so it stays out of the cold bundle.
// The stylesheet lives here as one string, injected through installStyles, so the lazy
// chunk needs no CSS import and there is no second copy of it to drift.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { IslandPanel, IslandPod } from '../../../ds-bot/src/client/ui/island.js'
import { EmptyState, Segmented } from '../../../ds-bot/src/client/ui/controls.js'
import { useLinger } from '../../../ds-bot/src/client/motion.js'
import { useScrollFade } from '../../../ds-bot/src/client/ui/popover.js'
import { MonitorIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { installStyles } from '../../../ds-bot/src/client/style-install.js'
export { captureScreenShareFrame, hasScreenShareFile, isScreenShareFile, screenShareFrameBudget } from './screen-share-frame.js'

// The Dialog carrier sinks for .16s; a closing picker or failure notice lingers as long.
const EXIT_MS = 160

const kindLabel = (kind, count) => {
  const name = kind === 'window' ? t('Windows') : t('Screens')
  return `${name} (${count})`
}

function pickerLists(sources) {
  const screens = []
  const windows = []
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source || typeof source !== 'object') continue
    if (source.kind === 'window') windows.push(source)
    else screens.push(source)
  }
  return { screens, windows }
}

export function ScreenSharePickerDialog({ controller, snapshot, roster = null, chatId = null }) {
  const pick = snapshot?.pick ?? null
  const error = snapshot?.error ?? null
  const confirming = snapshot?.confirming === true
  const [kind, setKind] = useState('screen')
  const [selectedId, setSelectedId] = useState('')
  const listRef = useRef(null)
  const firstRef = useRef(null)
  const lastRequest = useRef(null)
  // What the dialog last had to show, kept for the exit animation after the controller
  // has already dropped `pick` or `error`.
  const held = useRef(null)
  const mode = confirming ? 'confirm' : pick !== null ? 'pick' : snapshot?.loadingSources ? 'loading' : error !== null ? 'error' : null
  if (mode !== null) held.current = { mode, pick, error, permission: snapshot?.permission, macOS: snapshot?.macOS }
  const [shown, leaving] = useLinger(mode, EXIT_MS)
  const view = shown === null ? null : held.current
  const active = view?.mode === 'pick' ? view.pick : null
  useScrollFade(listRef, { active: active !== null, syncKey: active?.requestId ?? null })
  const bot = roster?.byId?.[chatId]
  const room = roster?.roomsById?.[chatId]
  const isRoom = Boolean(room)
  const shareName = bot?.name ?? room?.name ?? ''
  const modelRef = bot?.model ?? bot?.appliedModel
  const modelEntry = (roster?.models ?? []).find(item => item?.ref === modelRef)
  const modelWarning = !isRoom && modelEntry && Array.isArray(modelEntry.input) && !modelEntry.input.includes('image')
    ? t('The current model does not accept images. Choose an image-capable model or pause screen sharing.')
    : ''

  const { screens, windows } = pickerLists(active?.sources)
  useEffect(() => {
    const requestId = active?.requestId ?? null
    // Only a new request resets the picker; a closing one keeps its tab while it fades.
    if (requestId === null || requestId === lastRequest.current) return
    lastRequest.current = requestId
    setSelectedId('')
    if (screens.length === 0 && windows.length > 0) setKind('window')
    else setKind('screen')
  }, [active?.requestId])

  if (view === null) return null
  const macPermissionBlocked = view.macOS && (view.permission === 'denied' || view.permission === 'restricted')

  if (view.mode === 'loading') {
    return h(Dialog, {
      open: true,
      leaving,
      portal: true,
      focusTrap: true,
      size: 'sm',
      label: t('Screen sharing'),
      title: t('Choose what to share'),
      onClose: () => controller.cancelPick(),
      footer: h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => controller.cancelPick() }, t('Cancel')),
    }, h('div', { className: 'dsb-screen-share-dialog-body', role: 'status' }, t('Loading…')))
  }

  const disclosure = [
    h('p', { key: 'privacy', className: 'dsb-screen-share-privacy' },
      t('This screen is shared with {name}. Each time you send a message, the current frame is attached as an image.', { name: shareName || t('this chat') })),
    isRoom ? h('p', { key: 'room', className: 'dsb-screen-share-note' }, t('In group chats, the screenshot is attached as a group message image.')) : null,
    modelWarning ? h('p', { key: 'model', className: 'dsb-screen-share-warning', role: 'status' }, modelWarning) : null,
  ]

  if (view.mode === 'confirm') {
    return h(Dialog, {
      open: true,
      leaving,
      portal: true,
      focusTrap: true,
      size: 'sm',
      label: t('Screen sharing'),
      title: t('Share screen'),
      onClose: () => controller.cancelPick(),
      footer: [
        h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => controller.cancelPick() }, t('Cancel')),
        h('button', { key: 'continue', type: 'button', className: 'bt-send bt-soft-sm', onClick: () => controller.confirmBrowserPick() }, t('Continue')),
      ],
    }, h('div', { className: 'dsb-screen-share-dialog-body' }, disclosure))
  }

  if (view.mode === 'error') {
    const browserPermission = view.error === 'browser-permission'
    const systemGuide = view.error === 'permission' && macPermissionBlocked
    const denied = systemGuide || (browserPermission && view.permission === 'denied')
    return h(Dialog, {
      open: true,
      leaving,
      portal: true,
      focusTrap: true,
      size: 'sm',
      label: t('Screen sharing'),
      title: denied ? t('Screen recording permission is blocked') : t('Screen sharing failed. Try again.'),
      onClose: () => controller.clearError(),
      footer: [
        h('button', { key: 'close', type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => controller.clearError() }, t('Close')),
        h('button', { key: 'retry', type: 'button', className: 'bt-send bt-soft-sm', disabled: snapshot?.nativeRequestPending, onClick: () => controller.begin() }, t('Try again')),
      ],
    },
    h('div', { className: 'dsb-screen-share-dialog-body' },
      browserPermission
        ? h('p', { className: 'dsb-screen-share-privacy' }, t('If screen sharing is blocked, check your browser site permissions.'))
        : systemGuide
        ? h('p', { className: 'dsb-screen-share-privacy' }, t('Allow screen recording for DS Bot in System Settings → Privacy & Security → Screen & System Audio Recording, then try again.'))
        : null))
  }

  const list = kind === 'window' ? windows : screens
  const selected = selectedId !== '' && list.some(source => source?.id === selectedId)
  const switchKind = (nextKind) => {
    setKind(nextKind)
    const nextList = nextKind === 'window' ? windows : screens
    if (!nextList.some(source => source?.id === selectedId)) setSelectedId('')
  }
  const choose = () => {
    if (active !== null && selected) void controller.choose(active.requestId, selectedId)
  }

  return h(Dialog, {
    open: true,
    leaving,
    portal: true,
    focusTrap: true,
    size: 'lg',
    label: t('Choose what to share'),
    title: t('Choose what to share'),
    initialFocusRef: firstRef,
    onClose: () => { controller.cancelPick() },
    footer: [
      h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => controller.cancelPick() }, t('Cancel')),
      h('button', { key: 'share', type: 'button', className: 'bt-send bt-soft-sm', disabled: !selected, onClick: choose }, t('Share')),
    ],
  },
  h('div', { className: 'dsb-screen-share-dialog-body' },
    disclosure,
    macPermissionBlocked
      ? h('div', { className: 'dsb-screen-share-warning', role: 'alert' },
        t('Screen recording permission is blocked'), ' ',
        t('Allow screen recording for DS Bot in System Settings → Privacy & Security → Screen & System Audio Recording, then try again.'))
      : null,
    h(Segmented, { label: t('Source type'), value: kind, className: 'dsb-screen-share-seg' },
      h('button', { type: 'button', 'aria-pressed': kind === 'screen', onClick: () => switchKind('screen') }, kindLabel('screen', screens.length)),
      h('button', { type: 'button', 'aria-pressed': kind === 'window', onClick: () => switchKind('window') }, kindLabel('window', windows.length))),
    h('div', { className: 'dsb-screen-share-sources', ref: listRef, role: 'group', 'aria-label': t('Choose what to share') },
      list.length === 0
        ? h(EmptyState, { className: 'dsb-screen-share-empty' }, t('No sources found'))
        : list.map((source, index) => {
          const name = source.name || t('Untitled')
          return h('button', {
            key: source.id,
            ref: index === 0 ? firstRef : null,
            type: 'button',
            className: 'dsb-screen-share-source',
            'aria-pressed': source.id === selectedId,
            title: name,
            onClick: () => setSelectedId(source.id),
            onDoubleClick: () => {
              setSelectedId(source.id)
              if (active !== null) void controller.choose(active.requestId, source.id)
            },
          },
          source.thumbnail
            ? h('img', { className: 'dsb-screen-share-thumb', src: source.thumbnail, alt: '' })
            : h('span', { className: 'dsb-screen-share-thumb dsb-screen-share-thumb-blank', 'aria-hidden': true }, h(MonitorIcon)),
          h('span', { className: 'dsb-screen-share-source-name' }, name))
        }))))
}

// The island pod for a chat that holds a stream: one compact row, and the live preview
// when it is open. Composed here so its dot, copy and source name stay out of the cold
// bundle; `HeaderPill` only decides when the pod exists and which pod is expanded.
export function ScreenSharePod({ controller, snapshot, open = false, onClick = null }) {
  const paused = snapshot?.phase === 'paused'
  return h(IslandPod, {
    dotTone: paused ? 'paused' : 'live',
    icon: h(MonitorIcon),
    label: paused ? t('Share paused') : t('Screen sharing'),
    meta: snapshot?.sourceName || null,
    barClassName: 'dsb-screen-share-bar',
    open,
    onClick,
    panel: open ? h(ScreenSharePanel, { controller, snapshot }) : null,
  })
}

export function ScreenSharePanel({ controller, snapshot }) {
  const videoRef = useRef(null)
  useEffect(() => {
    const node = videoRef.current
    if (!node) return undefined
    node.srcObject = controller.getStream?.() ?? null
    try { void Promise.resolve(node.play?.()).catch(() => {}) } catch { /* the element is gone */ }
    return () => { try { node.srcObject = null } catch { /* the element is gone */ } }
    // Pausing keeps the same stream; rebinding on phase would blank the last frame.
  }, [controller, snapshot?.generation])
  const paused = snapshot?.phase === 'paused'
  const sourceName = snapshot?.sourceName || t('Shared screen')
  return h(IslandPanel, {
    label: t('Screen sharing'),
    className: 'dsb-screen-share-panel',
    footer: h('button', { type: 'button', className: 'bt-soft bt-soft-sm dsb-screen-share-stop', onClick: () => controller.stop() }, t('Stop screen sharing')),
  },
  h('div', { className: 'dsb-screen-share-preview-wrap', 'data-paused': paused || undefined },
    h('video', {
      ref: videoRef,
      className: 'dsb-screen-share-preview',
      muted: true,
      playsInline: true,
      autoPlay: true,
      'aria-label': t('Screen share preview'),
    }),
    paused ? h('span', { className: 'dsb-screen-share-paused-tag' }, t('Share paused')) : null),
  h('div', { className: 'dsb-screen-share-panel-meta' },
    h('span', { className: 'dsb-screen-share-panel-name', title: sourceName }, sourceName),
    h('span', { className: 'dsb-screen-share-panel-state' }, paused ? t('Screen sharing paused') : t('Screen sharing'))),
  h('div', { className: 'dsb-screen-share-panel-actions' },
    h('button', { type: 'button', className: paused ? 'bt-send bt-soft-sm' : 'bt-soft bt-soft-sm', onClick: () => { if (paused) controller.resume(); else controller.pause() } },
      paused ? t('Resume screen sharing') : t('Pause screen sharing')),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: Boolean(snapshot?.nativeRequestPending), onClick: () => { controller.begin() } }, t('Switch source'))))
}

export const SCREEN_SHARE_CSS = `
.dsb-screen-share-dialog-body{display:flex;flex-direction:column;gap:12px;padding:12px 16px 16px;min-height:0;overflow:auto}
.dsb-screen-share-privacy{margin:0;font-size:13px;line-height:19px;color:var(--bt-ink-2);text-wrap:pretty}
.dsb-screen-share-note{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-3);text-wrap:pretty}
.dsb-screen-share-warning{margin:0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--bt-warn) 12%,transparent);color:var(--bt-warn);font-size:12px;line-height:17px;text-wrap:pretty}
.dsb-screen-share-seg{max-width:100%}
.dsb-screen-share-sources{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(168px,100%),1fr));gap:8px;max-height:min(340px,46vh);overflow:auto;overscroll-behavior:contain;padding:4px}
.dsb-screen-share-sources[data-fade=top]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 18px);mask-image:linear-gradient(to bottom,transparent,#000 18px)}
.dsb-screen-share-sources[data-fade=bottom]{-webkit-mask-image:linear-gradient(to top,transparent,#000 18px);mask-image:linear-gradient(to top,transparent,#000 18px)}
.dsb-screen-share-sources[data-fade=both]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 18px,#000 calc(100% - 18px),transparent);mask-image:linear-gradient(to bottom,transparent,#000 18px,#000 calc(100% - 18px),transparent)}
.dsb-screen-share-source{display:flex;flex-direction:column;align-items:stretch;gap:6px;min-width:0;padding:6px;border:.5px solid transparent;border-radius:10px;background:none;color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer;transition:background-color .12s ease,border-color .12s ease}
.dsb-screen-share-source:hover{background:var(--bt-hover)}
.dsb-screen-share-source[aria-pressed=true]{border-color:var(--bt-accent);background:color-mix(in srgb,var(--bt-accent) 10%,transparent)}
.dsb-screen-share-source:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.dsb-screen-share-thumb{display:block;width:100%;aspect-ratio:16/10;object-fit:cover;border-radius:8px;background:var(--bt-hover)}
.dsb-screen-share-thumb-blank{display:grid;place-items:center;color:var(--bt-ink-3)}
.dsb-screen-share-thumb-blank svg{width:20px;height:20px}
.dsb-screen-share-source-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:18px}
.dsb-screen-share-empty{grid-column:1/-1;padding:16px 8px}
.dsb-screen-share-preview-wrap{position:relative;border-radius:10px;overflow:hidden;background:var(--bt-main);box-shadow:inset 0 0 0 .5px var(--bt-line-2)}
.dsb-screen-share-preview{display:block;width:100%;aspect-ratio:16/10;object-fit:contain;background:var(--bt-main);transition:opacity .16s ease}
.dsb-screen-share-preview-wrap[data-paused] .dsb-screen-share-preview{opacity:.4}
.dsb-screen-share-paused-tag{position:absolute;left:8px;bottom:8px;padding:2px 8px;border-radius:999px;background:var(--bt-main);box-shadow:inset 0 0 0 .5px var(--bt-line-2);color:var(--bt-ink-2);font-size:11px;line-height:16px;font-weight:500}
.dsb-screen-share-panel-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.dsb-screen-share-panel-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--bt-ink)}
.dsb-screen-share-panel-state{flex:none;color:var(--bt-ink-3)}
.dsb-screen-share-panel-actions{display:flex;flex-wrap:wrap;gap:6px}
.dsb-screen-share-panel .dsb-screen-share-stop{margin-left:auto;color:var(--bt-danger)}
/* This pod's own dot tones: a steady red pulse while a frame goes out with every message,
   a still amber dot while the share is paused. */
.dsb-screen-share-bar .bt-island-pod-dot[data-tone=live]{position:relative;background:var(--bt-danger)}
.dsb-screen-share-bar .bt-island-pod-dot[data-tone=paused]{background:var(--bt-warn)}
.dsb-screen-share-bar .bt-island-pod-meta{min-width:0;max-width:46%;overflow:hidden;text-overflow:ellipsis}
@keyframes dsb-screen-share-pulse{0%{opacity:.5;scale:1}70%,100%{opacity:0;scale:2.4}}
@media (prefers-reduced-motion:no-preference){body:not([data-bt-effects=reduced]):not([data-bt-effects=off]) .dsb-screen-share-bar .bt-island-pod-dot[data-tone=live]::after{content:"";position:absolute;inset:0;border-radius:50%;corner-shape:round;background:var(--bt-danger);animation:dsb-screen-share-pulse 1.8s ease-out infinite}}
`
installStyles(SCREEN_SHARE_CSS, 'screen-share')
