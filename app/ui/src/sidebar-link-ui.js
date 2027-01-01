import { readChatLinkOpening } from '../../../ds-bot/src/client/storage.js'
import { noteClientError } from '../../../ds-bot/src/client/diagnostics.js'
import { createChunkLoader } from './retryable-lazy.js'

const load = createChunkLoader(() => import('./sidebar-links.js'), 'sidebar-links')
let pending, links
let attempt = 0
const listeners = new Set()
const failed = error => noteClientError('sidebar-links', error)

function loadSidebarLinks() {
  pending ??= load(attempt++).catch(error => {
    failed(error)
    return load(attempt++)
  }).then(mod => {
    links = mod
    for (const listener of listeners) listener(mod)
    listeners.clear()
    return mod
  }).catch(error => {
    failed(error)
    pending = undefined
    return null
  })
  return pending
}

export function whenSidebarLinksReady(listener) {
  if (links) listener(links)
  else listeners.add(listener)
  loadSidebarLinks()
  return () => listeners.delete(listener)
}

export function sidebarLinkHandlers() {
  loadSidebarLinks()
  return links
}

function pendingMarkdownHref(event) {
  if (!event || event.defaultPrevented || event.button > 0) return null
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return null
  const node = event.target?.nodeType === 1 ? event.target : event.target?.parentElement
  const anchor = node?.closest?.('a')
  const href = anchor?.closest?.('.md_markdown') ? (anchor.getAttribute?.('href') ?? anchor.href) : null
  if (typeof href !== 'string') return null
  const trimmed = href.trim()
  return /^https?:\/\//iu.test(trimmed) ? trimmed : null
}

const cloneClickEvent = event => ({
  button: 0,
  defaultPrevented: false,
  target: event.target,
  preventDefault() { this.defaultPrevented = true },
})

const UI_BLOCK = 'settings,newChat,palette,groupSearch,exchange,groupActivity,voice,memory,releaseNotes,announcements,signIn,pendingOpen'.split(',')
const UI_TRUE = 'inbox,chatCovered,overlayModal,shortcuts,leftDrawer'.split(',')
const blockedByUi = ui => Boolean(ui && (UI_BLOCK.some(k => ui[k]) || UI_TRUE.some(k => ui[k] === true)))

const LOCAL_HOST_RE = /^(?:localhost|.+\.localhost|::1|0\.0\.0\.0|127(?:\.\d{1,3}){3})$/
const LAN_HOST_RE = /^(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})$/
const bareHost = parsed => parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/u, '').toLowerCase()

function deferClick(event, loading, href, ctx, key) {
  event.preventDefault()
  const deferred = cloneClickEvent(event)
  void Promise.resolve(loading).then(mod => {
    if (mod) {
      // If context or preference changed while loading, validate via the canonical URL policy
      // before opening externally rather than silently swallowing the prevented click.
      if (mod[key](deferred, ctx) === false) mod.openSafeExternalLink?.(href, ctx)
    } else {
      // Fail closed if the policy chunk cannot load: never guess safety with a second parser.
      ctx?.actions?.reportError?.(new Error('Could not open that page.'), 'sidebar-link')
    }
  })
}

export function handleChatLinkClick(event, ctx) {
  if (links) return links.onChatLinkClick(event, ctx)
  const loading = loadSidebarLinks()
  const href = pendingMarkdownHref(event)
  if (!href) return false
  if (readChatLinkOpening() !== 'sidebar') return false
  const s = ctx?.snapshots
  const roster = s?.roster?.()
  const shown = s?.shown?.()
  if (s?.surface?.()?.mode !== 'bot' || roster?.browser !== true || typeof globalThis.dsBotApp?.setSidebarLinkContext !== 'function') return false
  if (blockedByUi(s?.ui?.())) return false
  if (shown !== ctx?.sessionId || typeof shown !== 'string' || !roster?.byId?.[shown] || roster?.roomsById?.[shown]) return false
  if (typeof ctx?.actions?.browserOpenUrlResult !== 'function') return false
  try {
    const host = bareHost(new URL(href))
    if (host === 'bots.local' || host === 'bot.mention.invalid') return false
  } catch {
    return false
  }
  deferClick(event, loading, href, ctx, 'onChatLinkClick')
  return true
}

export function handleClassicPreviewClick(event, ctx) {
  if (links) { links.onClassicPreviewClick(event, ctx); return }
  const loading = loadSidebarLinks()
  if (!ctx?.sessionId || typeof ctx?.actions?.browserOpenUrlResult !== 'function') return
  const href = pendingMarkdownHref(event)
  if (!href) return
  try {
    const parsed = new URL(href)
    const host = bareHost(parsed)
    // Let the canonical policy check same-port aliases, including translated IPv6.
    const appPort = parsed.port !== '' && parsed.port === globalThis.location?.port
    if (!appPort && !LOCAL_HOST_RE.test(host) && !(LAN_HOST_RE.test(host) && parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443')) return
  } catch {
    return
  }
  deferClick(event, loading, href, ctx, 'onClassicPreviewClick')
}

loadSidebarLinks()
