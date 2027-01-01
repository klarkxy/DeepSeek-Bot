// Sidebar link routing for the standalone desktop app: the native link menu's owner
// context and the chat transcript's plain-left-click default.
// Loaded on demand from sidebar-link-ui.js so this module stays out of the eager bundle.
import { isBlockedSidebarAddress, isLocalPreviewUrl, sidebarLinkUrl } from 'ds-bot/sidebar-link-url'
import { desktopChatLinkOpeningAvailable, readChatLinkOpening } from '../../../ds-bot/src/client/storage.js'

export { sidebarLinkUrl }

/** Overlays that cover or hide the conversation, so no chat link is on screen. */
export function sidebarLinksBlockedByUi(ui) {
  if (!ui) return false
  return Boolean(
    ui.settings || ui.newChat || ui.inbox === true || ui.chatCovered === true || ui.overlayModal === true
    || ui.palette || ui.groupSearch || ui.exchange || ui.groupActivity || ui.voice
    || ui.memory || ui.shortcuts === true || ui.releaseNotes || ui.announcements || ui.signIn
    || ui.pendingOpen || ui.leftDrawer === true,
  )
}

/** The Bot whose chat is on screen and may own sidebar links, else null. */
export function resolveSidebarLinkBotId({ surface, roster, ui, shown, bridge, actions }) {
  if (surface?.mode !== 'bot' || !desktopChatLinkOpeningAvailable(roster, bridge)) return null
  if (typeof actions?.browserOpenUrlResult !== 'function') return null
  if (typeof shown !== 'string' || shown === '') return null
  if (roster.roomsById?.[shown]) return null
  if (sidebarLinksBlockedByUi(ui)) return null
  const bot = roster.byId?.[shown]
  return bot && typeof bot.id === 'string' && bot.id !== '' ? bot.id : null
}

function clickedMarkdownHref(event) {
  if (!event || event.defaultPrevented || event.button > 0) return null
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return null
  const node = event.target?.nodeType === 1 ? event.target : event.target?.parentElement
  const anchor = node?.closest?.('a')
  return anchor?.closest?.('.md_markdown') ? (anchor.getAttribute?.('href') ?? anchor.href) : null
}

async function openSidebarLink(actions, botId, url, allowFallback) {
  try {
    const result = await actions.browserOpenUrlResult(botId, url, allowFallback)
    if (result?.ok) return
    if (allowFallback && result?.fallback === true && actions.openExternalUrl) {
      await actions.openExternalUrl(url)
    } else {
      actions.reportError?.(new Error(result?.error || 'Could not open that page.'), 'sidebar-link')
    }
  } catch (error) {
    actions.reportError?.(error, 'sidebar-link')
  }
}

/** Open an already-prevented click externally when sidebar context changed while the chunk loaded. */
export function openSafeExternalLink(href, { actions, origin = globalThis.location?.origin } = {}) {
  const url = sidebarLinkUrl(href, origin)
  if (url) {
    void actions?.openExternalUrl?.(url)
    return true
  }
  if (typeof href === 'string' && /^https?:\/\//iu.test(href.trim()) && URL.canParse(href) && isBlockedSidebarAddress(new URL(href), origin)) {
    actions?.reportError?.(new Error('This address is not allowed.'), 'sidebar-link')
    return true
  }
  return false
}

/** Route a plain unmodified left click on a chat Markdown/inline-code link. */
export function interceptChatLinkClick(event, { botId, actions, origin, preference = readChatLinkOpening() } = {}) {
  if (preference !== 'sidebar' || !botId || typeof actions?.browserOpenUrlResult !== 'function') return false
  const href = clickedMarkdownHref(event)
  const url = sidebarLinkUrl(href, origin)
  if (!url) return rejectBlockedClick(event, href, origin, actions)
  event.preventDefault()
  openSidebarLink(actions, botId, url, true)
  return true
}

function rejectBlockedClick(event, href, origin, actions) {
  if (!/^https?:\/\//iu.test(href?.trim()) || !URL.canParse(href) || !isBlockedSidebarAddress(new URL(href), origin)) return false
  event.preventDefault()
  actions.reportError?.(new Error('This address is not allowed.'), 'sidebar-link')
  return true
}

export function onClassicPreviewClick(event, { sessionId, actions } = {}) {
  if (!sessionId || typeof actions?.browserOpenUrlResult !== 'function') return false
  const href = clickedMarkdownHref(event)
  const origin = globalThis.location?.origin
  const url = sidebarLinkUrl(href, origin)
  if (!url) return rejectBlockedClick(event, href, origin, actions)
  if (!isLocalPreviewUrl(url)) return false
  event.preventDefault()
  openSidebarLink(actions, sessionId, url, false)
  return true
}

function linkContext(snapshots, actions, bridge = globalThis.dsBotApp) {
  return {
    surface: snapshots?.surface?.(),
    roster: snapshots?.roster?.(),
    ui: snapshots?.ui?.(),
    shown: snapshots?.shown?.(),
    bridge,
    actions,
  }
}

/**
 * Keep the native link menu pointed at the Bot on screen.
 * `team.linkSources` are the roster, ui, shown session and surface stores.
 */
export function watchSidebarLinks(team, actions) {
  let current
  const read = () => resolveSidebarLinkBotId(linkContext(team?.snapshots, actions))
  const publish = () => {
    const bridge = globalThis.dsBotApp
    if (typeof bridge?.setSidebarLinkContext !== 'function') return
    const botId = read()
    if (current === botId) return
    current = botId
    bridge.setSidebarLinkContext(botId)
  }
  const sources = team?.linkSources
  const stops = []
  for (const source of [sources?.roster, sources?.ui, sources?.shown, sources?.surface]) {
    if (typeof source?.subscribe === 'function') stops.push(source.subscribe(publish))
  }
  publish()
  const off = bindSidebarLinkBridge({
    bridge: globalThis.dsBotApp,
    getContext: read,
    getOrigin: () => globalThis.location?.origin,
    actions,
  })
  return () => {
    for (const stop of stops) stop()
    off()
    current = undefined
    try { globalThis.dsBotApp?.setSidebarLinkContext?.(null) } catch { /* ignore */ }
  }
}

/** Plain left click inside one transcript. */
export function onChatLinkClick(event, { snapshots, sessionId, actions } = {}) {
  const shownId = snapshots?.shown?.()
  const botId = shownId === sessionId
    ? resolveSidebarLinkBotId(linkContext(snapshots, actions))
    : null
  return interceptChatLinkClick(event, { botId, actions, origin: globalThis.location?.origin })
}

/** Listen for the native link menu's sidebar request; returns the unsubscribe function. */
export function bindSidebarLinkBridge({ bridge, getContext, getOrigin, actions }) {
  const off = bridge?.onOpenSidebarLink?.((payload) => {
    const { botId, url } = payload ?? {}
    if (typeof botId !== 'string' || botId === '' || typeof url !== 'string') return
    if (getContext?.() !== botId) return
    const safe = sidebarLinkUrl(url, getOrigin?.())
    if (!safe) return
    openSidebarLink(actions, botId, safe, true)
  })
  return typeof off === 'function' ? off : () => {}
}
