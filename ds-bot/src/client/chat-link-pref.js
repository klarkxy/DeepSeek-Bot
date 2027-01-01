// Device preference for a plain left click on a chat link in the standalone desktop app.
// Not a STORAGE key: that object is in the eager core chunk, and this preference has no legacy name.
export const CHAT_LINK_OPENING = 'ds-bot:chat-link-opening'

export function desktopChatLinkOpeningAvailable(roster, bridge = globalThis.dsBotApp) {
  return roster?.browser === true && typeof bridge?.setSidebarLinkContext === 'function'
}

const NO_STORAGE = {}
let fallbackStorage = null
let fallbackValue = null

function resolveStorage(storage) {
  if (storage !== undefined) return storage ?? NO_STORAGE
  try {
    return globalThis.localStorage ?? NO_STORAGE
  } catch {
    return NO_STORAGE
  }
}

export function readChatLinkOpening(storage) {
  const store = resolveStorage(storage)
  if (store === fallbackStorage && fallbackValue !== null) return fallbackValue
  try {
    return store?.getItem?.(CHAT_LINK_OPENING) === 'system' ? 'system' : 'sidebar'
  } catch {
    return 'sidebar'
  }
}

const listeners = new Set()

/** Follow preference writes from another mounted settings page or window. */
export function subscribeChatLinkOpening(listener) {
  if (typeof listener !== 'function') return () => {}
  listeners.add(listener)
  const onStorage = event => {
    if (event?.key === null || event?.key === undefined || event.key === CHAT_LINK_OPENING) {
      fallbackStorage = null
      fallbackValue = null
      listener()
    }
  }
  const win = globalThis.window
  win?.addEventListener?.('storage', onStorage)
  return () => {
    listeners.delete(listener)
    win?.removeEventListener?.('storage', onStorage)
  }
}

export function writeChatLinkOpening(value, storage) {
  const next = value === 'system' ? 'system' : 'sidebar'
  const store = resolveStorage(storage)
  try {
    if (typeof store?.setItem !== 'function') throw new Error('storage unavailable')
    store.setItem(CHAT_LINK_OPENING, next)
    if (store === fallbackStorage) {
      fallbackStorage = null
      fallbackValue = null
    }
  } catch {
    // Storage unavailable (quota/privacy): keep an in-memory value scoped to this storage
    // instance so the settings switch and click interceptor stay in sync during the session.
    fallbackStorage = store
    fallbackValue = next
  }
  for (const listener of [...listeners]) {
    try { listener() } catch { /* listener failure must not block saving */ }
  }
  return next
}
