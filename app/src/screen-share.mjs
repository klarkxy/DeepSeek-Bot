// The screen-share source picker for the team window. A display media request from the page
// becomes a list of choices sent to the page's own dialog; only the source the user picked
// from that list is handed back to Electron. A request is settled exactly once: a pick, a
// cancel, a timeout, a navigation or the window going away all end it with no further effect.
import { randomUUID } from 'node:crypto'

export const SCREEN_SHARE_CHANNELS = {
  pick: 'ds-bot:screen-share-pick',
  prepare: 'ds-bot:screen-share-prepare',
  choose: 'ds-bot:screen-share-choose',
  cancel: 'ds-bot:screen-share-cancel',
  permission: 'ds-bot:screen-share-permission',
}

const THUMBNAIL_SIZE = { width: 320, height: 180 }
// The renderer gives up 5 s earlier than this, so a slow picker never turns into a permission error.
const REQUEST_TIMEOUT_MS = 35_000
const MAX_THUMBNAIL_LENGTH = 1_000_000
const MAX_SOURCES = 64
const PERMISSION_STATES = new Set(['granted', 'denied', 'restricted', 'not-determined', 'unknown'])

const sourceKind = (source) => {
  const id = typeof source?.id === 'string' ? source.id : ''
  return id.startsWith('screen:') ? 'screen' : id.startsWith('window:') ? 'window' : 'unknown'
}

export function createScreenShare({
  session,
  desktopCapturer,
  systemPreferences,
  getWindow,
  getOrigin,
  timeoutMs = REQUEST_TIMEOUT_MS,
  log = console,
}) {
  const pending = new Map()
  let installed = false
  let prepared = null

  const settle = (record, streams) => {
    if (record.settled) return false
    record.settled = true
    clearTimeout(record.timer)
    if (pending.get(record.id) === record) pending.delete(record.id)
    try { record.callback(streams) } catch (error) { log.warn?.('DS Bot: screen-share callback failed:', error) }
    return true
  }

  const cancelAll = () => {
    prepared = null
    for (const record of [...pending.values()]) settle(record, {})
  }

  const prepare = () => {
    cancelAll()
    prepared = randomUUID()
    return prepared
  }

  const sameOrigin = (value) => {
    const wanted = getOrigin()
    if (typeof wanted !== 'string' || wanted === '') return false
    try { return new URL(String(value)).origin === new URL(wanted).origin } catch { return false }
  }

  const trusted = (request) => {
    const win = getWindow()
    if (win === undefined || win === null || win.isDestroyed?.() === true) return false
    const contents = win.webContents
    if (contents === undefined || contents.isDestroyed?.() === true) return false
    if (request?.frame === undefined || request?.frame === null || request.frame !== contents.mainFrame) return false
    if (request.userGesture !== true) return false
    if (request.videoRequested !== true || request.audioRequested === true) return false
    if (!sameOrigin(request.securityOrigin)) return false
    if (!sameOrigin(request.frame.url)) return false
    return true
  }

  const sendPick = (record, sources) => {
    const win = getWindow()
    if (win === undefined || win === null || win.isDestroyed?.() === true || win.webContents?.isDestroyed?.() === true) {
      settle(record, {})
      return
    }
    const list = []
    for (const source of Array.isArray(sources) ? sources : []) {
      if (source === null || source === undefined) continue
      if (list.length >= MAX_SOURCES) break
      const id = randomUUID()
      record.sources.set(id, source)
      let thumbnail = ''
      try {
        if (!source.thumbnail?.isEmpty?.()) thumbnail = source.thumbnail?.toDataURL?.() ?? ''
      } catch { thumbnail = '' }
      if (typeof thumbnail !== 'string' || thumbnail === 'data:image/png;base64,' || thumbnail.length > MAX_THUMBNAIL_LENGTH) thumbnail = ''
      list.push({
        id,
        name: typeof source.name === 'string' ? source.name : '',
        kind: sourceKind(source),
        thumbnail,
      })
    }
    try {
      win.webContents.send(SCREEN_SHARE_CHANNELS.pick, { requestId: record.id, sources: list })
    } catch (error) {
      log.warn?.('DS Bot: the screen-share picker could not be sent:', error)
      settle(record, {})
      return
    }
    // Restart the selection deadline once the picker is sent so slow source enumeration
    // (such as a Linux Wayland portal prompt) does not eat into DS Bot's picker budget.
    clearTimeout(record.timer)
    record.timer = setTimeout(() => { settle(record, {}) }, timeoutMs)
    record.timer.unref?.()
  }

  const onDisplayMediaRequest = (request, callback) => {
    if (typeof callback !== 'function') return
    if (!trusted(request) || prepared === null) {
      try { callback({}) } catch { /* the request is gone already */ }
      return
    }
    const record = { id: prepared, callback, sources: new Map(), settled: false, timer: undefined }
    prepared = null
    pending.set(record.id, record)
    record.timer = setTimeout(() => { settle(record, {}) }, timeoutMs)
    record.timer.unref?.()
    void Promise.resolve()
      .then(() => desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { ...THUMBNAIL_SIZE } }))
      .then((sources) => { if (!record.settled) sendPick(record, sources) })
      .catch((error) => {
        if (record.settled) return
        log.warn?.('DS Bot: the screen sources could not be listed:', error)
        settle(record, {})
      })
  }

  const choose = (requestId, sourceId) => {
    const record = pending.get(typeof requestId === 'string' ? requestId : '')
    if (record === undefined) return false
    const source = record.sources.get(typeof sourceId === 'string' ? sourceId : '')
    if (source === undefined) return false
    return settle(record, { video: source })
  }

  const cancel = (requestId) => {
    if (prepared !== null && prepared === requestId) {
      prepared = null
      return true
    }
    const record = pending.get(typeof requestId === 'string' ? requestId : '')
    if (record === undefined) return false
    return settle(record, {})
  }

  const permission = () => {
    let raw
    try { raw = systemPreferences?.getMediaAccessStatus?.('screen') } catch { raw = undefined }
    return { state: PERMISSION_STATES.has(raw) ? raw : 'unknown' }
  }

  // A main-frame navigation or the window going away leaves no request behind to answer.
  const watch = (win) => {
    const contents = win?.webContents
    if (contents === undefined) return
    const onNavigate = (event, _url, isInPlace, isMainFrame) => {
      if (event?.isSameDocument === true || isInPlace === true) return
      if (event?.isMainFrame === false || isMainFrame === false) return
      cancelAll()
    }
    const onGone = () => cancelAll()
    contents.on('did-start-navigation', onNavigate)
    contents.on('render-process-gone', onGone)
    contents.on('destroyed', onGone)
    win.once('closed', onGone)
  }

  const install = () => {
    if (installed) return
    session.setDisplayMediaRequestHandler(onDisplayMediaRequest)
    installed = true
  }

  const dispose = () => {
    if (!installed) return
    installed = false
    cancelAll()
    try { session.setDisplayMediaRequestHandler((_request, callback) => callback({})) } catch { /* the session is gone */ }
  }

  return { install, dispose, watch, prepare, choose, cancel, permission, cancelAll }
}
