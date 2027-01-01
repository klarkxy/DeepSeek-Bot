// One release, one ordered deck. Only the face-up card can commit a choice.
import { FOIL } from '../shared/release-foil.js'
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useReleaseArc } from './release-arc.js'
import { THEME_CARD_CSS } from './theme-card.js'
import { ReleasePreview } from './release-previews.js'
import { safeHttpsUrl } from '../shared/release-notes.js'
import { t } from './i18n.js'
import { ArrowUpRightIcon, ChevronLeftIcon, ChevronRightIcon, CheckIcon } from './icons.js'
import { SPRING_SHAPE, SPRING_TAP, spring } from './motion.js'
import { ReleaseFoil } from './release-foil.js'
import { installCompiledStyles } from './compiled-style.js'
import { Segmented, Switch } from './ui/controls.js'

// Allowlisted preference actions that declarative release-notes.json cards may bind to.
// Unknown keys fail closed (rendering the card copy without mutating host state).
export const FEATURE_ACTION_REGISTRY = Object.freeze({
  settingsLayout: {
    kind: 'choice',
    read: ctx => (ctx?.prefs?.settingsExpanded === false ? 'intent' : 'legacy'),
    source: ctx => ctx?.prefs,
    isAvailable: () => true,
    canWrite: (_ctx, actions) => typeof actions?.setPrefs === 'function',
    write: (value, actions) => actions.setPrefs({ settingsExpanded: value === 'legacy' }),
  },
  updateChannel: {
    kind: 'choice',
    read: ctx => (ctx?.updateChannel === 'alpha' ? 'alpha' : 'stable'),
    source: ctx => ctx?.updateChannel,
    isAvailable: (ctx, actions) => (
      (ctx?.updateChannel === 'stable' || ctx?.updateChannel === 'alpha')
      && typeof actions?.setOwnAppUpdateChannel === 'function'
    ),
    canWrite: (ctx, actions) => (
      (ctx?.updateChannel === 'stable' || ctx?.updateChannel === 'alpha')
      && typeof actions?.setOwnAppUpdateChannel === 'function'
    ),
    write: (value, actions) => actions.setOwnAppUpdateChannel(value === 'alpha' ? 'alpha' : 'stable'),
    clearOnSettle: true,
    isWriteAccepted: (result, expected) => result === undefined || (typeof result === 'object' && result !== null && result.channel === expected),
    fallbackPreviewValue: 'alpha',
    fallbackLink: true,
  },
  enterToSend: {
    kind: 'toggle',
    read: ctx => ctx?.prefs?.enterToSend !== false,
    source: ctx => ctx?.prefs,
    isAvailable: () => true,
    canWrite: (_ctx, actions) => typeof actions?.setPrefs === 'function',
    write: (on, actions) => actions.setPrefs({ enterToSend: Boolean(on) }),
  },
  memoryAutoRecall: {
    kind: 'toggle',
    read: ctx => ctx?.prefs?.memoryAutoRecall !== false,
    source: ctx => ctx?.prefs,
    isAvailable: () => true,
    canWrite: (_ctx, actions) => typeof actions?.setPrefs === 'function',
    write: (on, actions) => actions.setPrefs({ memoryAutoRecall: Boolean(on) }),
  },
})

// Ref-counted lazy style installation so desktop cold start pays zero bytes when
// the release-notes dialog is closed, and both desktop and plugin host stay styled.
let styleMountCount = 0
let disposeStyles = null

function useReleaseNotesCardsStyles() {
  useLayoutEffect(() => {
    if (typeof document === 'undefined' || !document.head) return undefined
    if (styleMountCount === 0) {
      disposeStyles = installCompiledStyles(RELEASE_NOTES_CARDS_CSS, 'release-notes-cards')
    }
    styleMountCount += 1
    return () => {
      styleMountCount = Math.max(0, styleMountCount - 1)
      if (styleMountCount === 0 && disposeStyles) {
        disposeStyles()
        disposeStyles = null
      }
    }
  }, [])
}

function resolveActionBinding(action) {
  if (!action || action.type === 'navigate') return null
  if (!Object.prototype.hasOwnProperty.call(FEATURE_ACTION_REGISTRY, action.key)) return null
  const binding = FEATURE_ACTION_REGISTRY[action.key]
  if (!binding || binding.kind !== action.type) return null
  return binding
}

function FeatureCardSlide({ version, connectors, card, changelogHref, position, number, total, leaving, prefs, updateChannel, readOnly, actions, onClose }) {
  const active = position === 0
  const action = card.action ?? null
  const binding = resolveActionBinding(action)
  const ctx = { prefs, updateChannel }
  const bindingAvailable = binding
    ? (typeof binding.isAvailable === 'function' ? binding.isAvailable(ctx, actions) : true)
    : false
  const authSource = binding?.source ? binding.source(ctx) : prefs

  const liveValue = (() => {
    if (!action) return undefined
    if (binding && bindingAvailable) return binding.read(ctx)
    if (binding && !bindingAvailable && binding.fallbackPreviewValue !== undefined) return binding.fallbackPreviewValue
    if (action.type === 'choice') return action.defaultValue ?? action.options[0]?.value
    if (action.type === 'toggle') return action.defaultValue ?? false
    return undefined
  })()

  // Optimistic local state keeps controls responsive while persistence runs,
  // and relinquishes control once authoritative state settles or updates.
  const [pending, setPending] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // Clear local override once authoritative state matches or updates after the write settles.
  useEffect(() => {
    if (pending === null) return
    if (!bindingAvailable || pending.value === liveValue || (pending.settled && authSource !== pending.sourceAtCommit)) {
      setPending(null)
    }
  }, [pending, bindingAvailable, liveValue, authSource])

  const displayValue = pending !== null ? pending.value : liveValue
  const canPersist = !readOnly
    && Boolean(binding)
    && bindingAvailable
    && (typeof binding.canWrite === 'function' ? binding.canWrite(ctx, actions) : typeof actions?.setPrefs === 'function')
  const canNavigate = !readOnly && action?.type === 'navigate' && typeof actions?.openSettings === 'function'
  const safeFallbackHref = safeHttpsUrl(changelogHref)
  const showFallbackLink = Boolean(binding && !bindingAvailable && binding.fallbackLink === true && safeFallbackHref)
  const showChoiceControl = action?.type === 'choice' && Boolean(binding) && bindingAvailable
  const showToggleControl = action?.type === 'toggle' && Boolean(binding) && bindingAvailable

  const commitValue = (nextValue) => {
    if (leaving || !active || saving || !canPersist || nextValue === displayValue) return
    const previousPending = pending
    const commitToken = { value: nextValue, settled: false, sourceAtCommit: authSource }
    setError('')
    setPending(commitToken)
    setSaving(true)
    void Promise.resolve()
      .then(() => binding.write(nextValue, actions))
      .then((result) => {
        if (!mountedRef.current) return
        if (typeof binding.isWriteAccepted === 'function' && !binding.isWriteAccepted(result, nextValue)) {
          setPending(previousPending)
          setSaving(false)
          setError(t('Could not save. Try again.'))
          return
        }
        setSaving(false)
        setPending((cur) => {
          if (cur !== commitToken) return cur
          return binding.clearOnSettle ? null : { ...cur, settled: true }
        })
      })
      .catch(() => {
        if (!mountedRef.current) return
        setPending(previousPending)
        setSaving(false)
        setError(t('Could not save. Try again.'))
      })
  }

  const handleNavigate = () => {
    if (leaving || !active || !canNavigate || action?.type !== 'navigate') return
    onClose?.()
    actions.openSettings(action.page, action.targetId)
  }

  const statusText = (() => {
    if (!action || !binding || !bindingAvailable) return ''
    if (action.type === 'choice') {
      const matched = action.options.find(opt => opt.value === displayValue)
      return matched?.statusLabel ?? ''
    }
    if (action.type === 'toggle') {
      return displayValue ? (action.onLabel ?? '') : (action.offLabel ?? '')
    }
    return ''
  })()

  const tabIndex = active ? undefined : -1
  const settings = binding === FEATURE_ACTION_REGISTRY.settingsLayout
  return h('article', {
    className: 'bt-rn-slide',
    'data-card-id': card.id,
    'data-value': displayValue !== undefined ? String(displayValue) : undefined,
    'data-active': active ? 'true' : 'false',
    'aria-hidden': active ? undefined : true,
  },
  h('div', { className: 'bt-rn-card-panel' },
    h('div', { className: 'bt-rn-paper' },
      h('h3', { className: 'bt-rn-card-title' }, card.title),
      card.summary ? h('p', { className: 'bt-rn-card-summary' }, card.summary) : null,
      h('div', { className: 'bt-rn-stage' }, h(ReleasePreview, {
        preview: card.preview, connectors, prefs, actions: settings && canPersist ? actions : null, channel: displayValue,
        disabled: !active || leaving || readOnly || saving,
        setChannel: binding === FEATURE_ACTION_REGISTRY.updateChannel && canPersist ? commitValue : null,
      })),
      h('div', { className: 'bt-rn-actions' },
        settings ? h('button', {
          type: 'button',
          className: 'bt-rn-settings',
          tabIndex,
          disabled: readOnly || saving || typeof actions?.openSettings !== 'function',
          'aria-label': t('Open settings'),
          onClick: () => {
            if (!active || leaving) return
            onClose?.()
            actions.openSettings('overview', null, { reopen: true })
          },
        }, t('Open settings'), h(ArrowUpRightIcon)) : null,
        statusText ? h('span', { className: 'bt-rn-card-status' }, statusText) : null,
        action?.type === 'navigate'
          ? h('button', {
              type: 'button',
              tabIndex,
              className: 'bt-soft bt-soft-sm bt-rn-card-cta',
              disabled: !canNavigate,
              onClick: handleNavigate,
            }, h('span', null, action.label), h(ArrowUpRightIcon))
          : null,
        showFallbackLink
          ? h('a', {
              tabIndex,
              className: 'bt-soft bt-soft-sm bt-rn-card-cta bt-rn-card-cta-link',
              href: safeFallbackHref,
              target: '_blank',
              rel: 'noopener noreferrer',
              onClick: (event) => { if (leaving || !active) event.preventDefault() },
            }, h('span', null, t('View releases')), h(ArrowUpRightIcon))
          : null,
        showChoiceControl
          ? h(Segmented, {
              label: card.title,
              value: displayValue,
              className: 'bt-rn-card-seg',
            }, action.options.map(option => h('button', {
              key: option.value,
              type: 'button',
              tabIndex,
              'aria-pressed': displayValue === option.value,
              disabled: !canPersist || saving,
              onClick: () => commitValue(option.value),
            }, displayValue === option.value ? h(CheckIcon) : null, option.label)))
          : null,
        showToggleControl
          ? h('div', { className: 'bt-rn-card-toggle' },
              h('span', { className: 'bt-rn-card-toggle-label' },
                displayValue ? (action.onLabel || t('Enabled')) : (action.offLabel || t('Disabled'))),
              h(Switch, {
                label: card.title,
                on: Boolean(displayValue),
                disabled: !active || !canPersist || saving,
                onChange: next => commitValue(Boolean(next)),
              }))
          : null),
      error ? h('p', { className: 'bt-rn-card-error', role: 'alert' }, error) : null),
    h(ReleaseFoil, { number, total, version })))
}

export function ReleaseNotesCardCarousel({
  cards = [],
  version = '',
  connectors,
  focusRef,
  changelogHref = null,
  leaving = false,
  prefs = null,
  updateChannel = null,
  readOnly = false,
  actions = null,
  onClose = null,
}) {
  useReleaseNotesCardsStyles()
  const count = cards.length
  const { index: safeIndex, ref, move: step } = useReleaseArc(cards, leaving)
  const localRef = useRef(null)
  const carouselRef = focusRef ?? localRef

  // If keyboard or pointer navigation hides the slide that currently holds focus,
  // move focus into the newly active slide (or the carousel container) so Tab order stays intact.
  useLayoutEffect(() => {
    const root = carouselRef.current
    if (!root || typeof document === 'undefined') return
    const dots = root.querySelector('.bt-rn-dots')
    const dot = dots?.querySelector('[aria-current=true]')
    if (dot && dots.scrollWidth > dots.clientWidth) dots.scrollLeft = dot.offsetLeft - (dots.clientWidth - dot.offsetWidth) / 2
    // Move focus before making the previous panel inert. Otherwise Chromium
    // can drop focus onto the body before we know which slide owned it.
    const activeSlide = root.querySelector('.bt-rn-slide[data-active=true]')
    const panel = activeSlide?.querySelector('.bt-rn-card-panel')
    if (panel) panel.inert = false
    const focused = document.activeElement
    if (root.contains(focused) && focused?.closest('.bt-rn-slide[data-active=false]')) {
      const next = activeSlide?.querySelector('.bt-rn-actions button:not(:disabled),.bt-rn-actions a[href]')
      const target = next ?? root
      target.focus({ preventScroll: true })
    }
    for (const hidden of root.querySelectorAll('.bt-rn-slide[data-active=false] .bt-rn-card-panel')) hidden.inert = true
  }, [safeIndex, cards])

  if (count === 0) return null

  const hasMultiple = count > 1
  const canPrev = count > 2 || safeIndex > 0
  const canNext = count > 2 || safeIndex < count - 1

  const handleKeyDown = (event) => {
    if (leaving || !hasMultiple) return
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
    if (!event.currentTarget.contains(event.target) || event.target.closest('[role=listbox],[aria-expanded=true]')) return
    const tag = event.target?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
    if (event.key === 'ArrowLeft' && canPrev) {
      event.preventDefault()
      step(-1)
    } else if (event.key === 'ArrowRight' && canNext) {
      event.preventDefault()
      step(1)
    }
  }

  return h('div', {
    ref: carouselRef,
    tabIndex: -1,
    className: 'bt-rn-carousel-wrap',
    role: 'region',
    'aria-roledescription': hasMultiple ? 'carousel' : undefined,
    'aria-label': t('Feature highlights'),
    onKeyDown: handleKeyDown,
  },
  h('div', {
    className: 'bt-rn-carousel',
    ref,
  },
  h('div', {
    className: 'bt-rn-track',
    'data-multiple': hasMultiple ? '' : undefined,
  }, cards.map((card, idx) => h(FeatureCardSlide, {
    key: card.id,
    version,
    connectors,
    card,
    changelogHref,
    position: idx - safeIndex,
    number: idx + 1,
    total: count,
    leaving,
    prefs,
    updateChannel,
    readOnly,
    actions,
    onClose,
  })))),
  h('span', { className: 'bt-rn-card-status', role: 'status' },
    t('Slide {current} of {total}', { current: safeIndex + 1, total: count }), ' ', cards[safeIndex].title),
  hasMultiple
    ? h('div', { className: 'bt-rn-controls' },
        h('button', {
          type: 'button',
          className: 'bt-rn-nav bt-rn-nav-prev',
          'aria-label': t('Previous feature'),
          disabled: !canPrev,
          onClick: () => step(-1),
        }, h(ChevronLeftIcon)),
        h('div', { className: 'bt-rn-dots', role: 'group', 'aria-label': t('Feature highlights') },
          cards.map((card, idx) => h('button', {
            key: card.id,
            type: 'button',
            className: 'bt-rn-dot-btn',
            'aria-label': t('Slide {current} of {total}', { current: idx + 1, total: count }),
            'aria-current': idx === safeIndex ? 'true' : undefined,
            onClick: () => {
              const d = idx - safeIndex
              step(Math.abs(d) > count / 2 ? d - Math.sign(d) * count : d)
            },
          }, h('span', { className: 'bt-rn-dot-pill', 'aria-hidden': true })))),
        h('button', {
          type: 'button',
          className: 'bt-rn-nav bt-rn-nav-next',
          'aria-label': t('Next feature'),
          disabled: !canNext,
          onClick: () => step(1),
        }, h(ChevronRightIcon)))
    : null)
}

export const RELEASE_NOTES_CARDS_CSS = THEME_CARD_CSS + `
.bt-rn-carousel-wrap{--rn-white:${FOIL.sun};--rn-stub:clamp(44px,13vw,58px);outline:none;min-width:0;overflow:hidden;margin:0 -20px;padding:6px 0 0;flex:none}
.bt-rn-carousel{width:80%;position:relative;margin:auto;touch-action:pan-y pinch-zoom;user-select:none;cursor:grab}
.bt-rn-carousel:has(.bt-rn-track:not([data-multiple])){width:calc(100% - 40px);cursor:default}
.bt-rn-track{display:grid;isolation:isolate}
.bt-rn-slide{grid-area:1/1;display:grid;min-width:0;filter:brightness(var(--rn-light,1)) drop-shadow(0 3px 5px rgba(0,0,0,.11))}
.bt-rn-slide[data-active=false]{cursor:pointer}
.bt-rn-slide[data-active=false]>*{pointer-events:none}
.bt-rn-carousel[data-dragging] .bt-rn-slide{cursor:grabbing}
.bt-rn-card-panel{
 --x:0;--y:0;
 --rn-gold:linear-gradient(var(--rn-axis),${FOIL.gold.join(',')},${FOIL.gold.join(',')});
 --rn-axis:calc(125deg + var(--y)*23deg);
 --rn-turn:calc(55deg + var(--x)*93deg + var(--y)*54deg);
 --rn-beam:calc(54% + var(--x)*38% + var(--y)*10%);
 --rn-shine:calc(49% + var(--x)*21% + var(--y)*25%);
 display:grid;grid-template-columns:minmax(0,1fr) var(--rn-stub);min-width:0;overflow:hidden;position:relative;
 color:var(--bt-ink);background:var(--bt-main);border-radius:12px;box-shadow:inset 0 0 0 1px var(--bt-line);
 mask:radial-gradient(circle 7px at calc(100% - var(--rn-stub)) 0,transparent 96%,#000) intersect,radial-gradient(circle 7px at calc(100% - var(--rn-stub)) 100%,transparent 96%,#000);
 transition:${spring(SPRING_TAP,'transform')}
}
.bt-rn-carousel:not([data-dragging]) .bt-rn-slide[data-active=true] .bt-rn-card-panel{
 --x:var(--rn-x,0);--y:var(--rn-y,0);transform:perspective(1450px) rotateX(calc(2.5deg * var(--y))) rotateY(calc(-3deg * var(--x)))
}
.bt-rn-paper{position:relative;min-width:0;display:flex;flex-direction:column;padding:14px 16px;isolation:isolate;box-shadow:inset 0 0 0 1px var(--bt-line);border-radius:12px 0 0 12px;
 background:linear-gradient(120deg,color-mix(in srgb,var(--bt-accent) 5%,var(--bt-main)),var(--bt-main) 48%,color-mix(in srgb,var(--bt-accent) 2%,var(--bt-main)))}
.bt-rn-paper::before,.bt-rn-paper::after{content:"";position:absolute;inset:0;pointer-events:none;
 background:linear-gradient(var(--rn-axis),transparent calc(var(--rn-beam) - 26%),color-mix(in srgb,var(--bt-accent) 14%,transparent) calc(var(--rn-beam) - 10%),var(--rn-white) var(--rn-beam),color-mix(in srgb,${FOIL.gold[2]} 20%,transparent) calc(var(--rn-beam) + 8%),transparent calc(var(--rn-beam) + 20%))}
.bt-rn-paper::before{z-index:-1;opacity:.65}
body[data-ds-dark-theme] .bt-rn-paper::before{opacity:.13}
.bt-rn-paper::after{opacity:.075}
.bt-rn-actions,.bt-rn-row,.bt-rn-catalog{display:flex;align-items:center;gap:6px}
.bt-rn-card-title{margin:0 0 4px;font-size:18px;line-height:23px;letter-spacing:-.02em;font-weight:600;overflow-wrap:anywhere}
.bt-rn-card-summary{margin:0;line-height:18px;font-size:12px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-rn-stage{flex:1;display:grid;align-items:center;justify-items:center;min-width:0;min-height:58px;margin:9px 0;position:relative;border-radius:8px;background:color-mix(in srgb,var(--bt-sidebar) 94%,var(--bt-accent))}
.bt-rn-stage::after{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;background:var(--rn-gold);padding:1px;mask:linear-gradient(currentColor 0 0) content-box exclude,linear-gradient(currentColor 0 0);opacity:.68}
.bt-rn-surface{width:100%;min-width:0;box-sizing:border-box;padding:8px;font-size:12px}
.bt-rn-surface .bt-look-themes{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:5px;max-height:98px;overflow:auto;padding:1px}
.bt-rn-surface .bt-look-theme{min-width:0;opacity:1;border-radius:6px}
.bt-rn-surface .bt-look-swatch{height:25px}
.bt-rn-surface .bt-look-swatch span:last-child::before{height:5px;top:5px;left:4px}
.bt-rn-surface .bt-look-swatch span:last-child::after{height:5px;bottom:5px;right:4px}
.bt-rn-surface .bt-look-tname{display:block;font-size:8.5px;letter-spacing:-.02em;padding:1px;line-height:14px;text-align:center;width:100%;box-sizing:border-box;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-rn-catalog{width:90%;justify-content:space-around;--bt-mark-ink:var(--bt-ink)}
.bt-rn-catalog>span{display:grid;place-items:center;width:32px;height:32px;background:var(--bt-card);border:1px solid var(--bt-line);border-radius:8px;color:var(--bt-ink)}
.bt-rn-catalog svg{width:20px;height:20px}
.bt-rn-row{justify-content:space-between;flex-wrap:wrap}
.bt-rn-actions{flex-wrap:wrap;justify-content:space-between}
.bt-rn-settings{order:1;border:0;background:none;font:inherit;color:var(--bt-ink);font-size:12px;display:flex;align-items:center;gap:2px;padding:4px 0;cursor:pointer}
.bt-rn-settings svg{width:16px}
.bt-rn-card-seg.bt-seg{max-width:100%;border-radius:12px;padding:3px}
.bt-rn-actions .bt-rn-card-seg button{padding:4px 8px;font-size:12px;white-space:normal;overflow-wrap:anywhere;min-height:26px}
.bt-rn-actions .bt-rn-card-seg button[aria-pressed=true],.bt-rn-actions .bt-rn-card-cta{border-radius:8px;background:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-rn-card-status{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
.bt-rn-card-seg button svg{width:14px;height:14px;display:inline;vertical-align:-2px;margin-inline-end:4px}
.bt-rn-card-toggle{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 10px;border-radius:8px;background:var(--bt-sidebar)}
.bt-rn-card-toggle-label{font-size:13px;line-height:18px}
.bt-rn-card-cta.bt-soft{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;text-decoration:none;font-size:13px}
.bt-rn-card-cta svg{width:15px;height:15px}
.bt-rn-card-error{margin:6px 0 0;font-size:12px;line-height:16px;color:var(--bt-danger)}
.bt-rn-stub{display:flex;position:relative;flex-direction:column;align-items:center;justify-content:space-between;padding:13px 0;color:var(--bt-accent-ink);font:9px var(--bt-mono,monospace);letter-spacing:.12em;isolation:isolate;
 background:linear-gradient(var(--rn-axis),transparent calc(var(--rn-shine) - 31%),rgba(0,0,0,.19) calc(var(--rn-shine) - 19%),transparent calc(var(--rn-shine) - 14%),color-mix(in srgb,${FOIL.spectrum[3]} 31%,transparent) calc(var(--rn-shine) - 9%),color-mix(in srgb,${FOIL.spectrum[0]} 46%,transparent) calc(var(--rn-shine) - 4%),color-mix(in srgb,var(--rn-white) 79%,transparent) var(--rn-shine),color-mix(in srgb,${FOIL.spectrum[1]} 50%,transparent) calc(var(--rn-shine) + 4%),transparent calc(var(--rn-shine) + 11%),rgba(0,0,0,.24) calc(var(--rn-shine) + 22%),transparent calc(var(--rn-shine) + 44%)),var(--bt-accent)}
.bt-rn-stub::before{content:"";position:absolute;left:0;top:16px;bottom:16px;border-left:1px dashed;opacity:.48}
.bt-rn-stub::after{content:"";position:absolute;inset:0;z-index:-1;background:repeating-linear-gradient(121deg,transparent 0 1px,currentColor 1.5px,transparent 2px 3px);opacity:.08}
.bt-rn-number,.bt-rn-serial{display:flex;flex-direction:column;align-items:center;gap:4px;text-shadow:0 1px 2px rgba(0,0,0,.3)}
.bt-rn-number b{font:300 27px/.99 "Helvetica Neue",sans-serif;letter-spacing:-.07em}
.bt-rn-seal{display:grid;place-items:center;position:relative;width:62%;max-width:86px;aspect-ratio:1;border-radius:50%;background:repeating-conic-gradient(from var(--rn-turn),${FOIL.gold.join(',')},${FOIL.gold[0]} 90deg);box-shadow:0 1px 2px rgba(0,0,0,.3)}
.bt-rn-seal>svg{position:absolute;inset:0;color:var(--bt-ink);opacity:.66}
.bt-rn-seal .bt-mark{--bt-ink-deepseek:${FOIL.glint};background:var(--bt-accent);border-radius:50%}
.bt-rn-seal::after{content:"";position:absolute;inset:0;border-radius:50%;mix-blend-mode:screen;background:linear-gradient(var(--rn-turn),transparent 20%,var(--rn-white) 47%,transparent 59%);opacity:.65}
.bt-rn-serial{font-size:7px;letter-spacing:0}
.bt-rn-serial svg{height:38px;width:28px}
.bt-rn-controls{display:flex;align-items:center;justify-content:center;gap:8px;margin:7px auto 0;max-width:80%}
.bt-rn-nav,.bt-rn-dot-btn{display:inline-grid;place-items:center;cursor:pointer;width:28px;height:28px;flex:none;padding:0;border-radius:50%;border:none;background:none;color:var(--bt-ink-2);transition:${spring(SPRING_TAP,'transform')}}
.bt-rn-nav svg{width:16px}
.bt-rn-nav:hover{background:var(--bt-hover)}
.bt-rn-nav:disabled{opacity:.3;cursor:default}
.bt-rn-dots{position:relative;display:flex;overflow-x:auto;scrollbar-width:thin;min-width:0}
.bt-rn-dot-btn{width:22px;border-radius:0}
.bt-rn-dot-pill{width:5px;height:5px;border-radius:999px;background:currentColor;opacity:.28;transition:${spring(SPRING_SHAPE,'width')}}
.bt-rn-dot-btn[aria-current=true] .bt-rn-dot-pill{opacity:1;background:var(--bt-accent);width:16px}
.bt-rn-carousel-wrap :is(button,a):focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
@media(max-width:480px){
 .bt-rn-carousel{width:86%}
 .bt-rn-paper{padding:12px}
 .bt-rn-actions .bt-rn-card-seg button{padding-inline:5px}
 .bt-rn-settings{font-size:0}
 .bt-rn-surface .bt-look-tname{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
 .bt-rn-surface .bt-look-swatch{height:34px}
}
body:is([data-bt-effects=off],[data-bt-effects=reduced]) :is(.bt-rn-card-panel,.bt-rn-nav,.bt-rn-dot-pill){transition:none}
@media(prefers-reduced-motion:reduce){
 .bt-rn-card-panel,.bt-rn-nav,.bt-rn-dot-pill{transition:none}
}
`
