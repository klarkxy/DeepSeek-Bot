import { createElement as h, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { chatOfSession } from '../../../ds-bot/src/client/draft-keep.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { lruSet } from '../../../ds-bot/src/shared/lru.js'
import { DELIVERY_PHASE, deliveryPhaseOf } from '../../../ds-bot/src/client/rpc-error.js'
import { newSendRequestId, updateSendRequest } from '../../../ds-bot/src/client/send-request.js'
import { currentPart } from '../../../ds-bot/src/client/text.js'
import { botTintStyle } from '../../../ds-bot/src/client/themes.js'
import { Transcript, adaptRoomItem, adaptRoomItems, mergeIncrementalItems, mergeLatestPage } from './chat-transcript.js'
import { EMPTY_OBJ, EMPTY_LIST, EMPTY_WORK, EMPTY_SESSIONS, CONNECTED_STATE, NO_OBJ_HOOK } from './empty-hooks.js'
import { ChatTail } from './chat-tail.js'
import { userMessageSummary } from './session-chat.js'
import {
  ComposerArea,
  bytesToBase64,
  clearFailedSends as clearFailedSendsBase,
  extractDroppedFiles,
  pruneFailedSends as pruneFailedSendsBase,
  stageAttachmentItems,
  withdrawQueuedText,
} from './composer-area.js'
import { formatClassicFileMention } from './composer-menus.js'
import { reconcileFailedSends, revokeUrl } from './failed-send-bar.js'
import { sentPreviews } from './image-cache.js'
import { ChatErrorBoundary } from './error-boundary.js'
import { queueRowText } from './queue-dock.js'
import { createClassicSessionData } from './classic-session-data.js'
import { ClassicPromptTrace, ClassicSessionBar, ClassicStatsFooter, useClassicTab } from './classic-session-ui.js'
import { consumeActiveWorkspaceDrag, matchesWorkspaceDragDrop, peekActiveWorkspaceDrag } from './workspace-drag.js'
import { TextSelectionOverlay } from './text-selection-overlay.js'
export { TextSelectionOverlay }

const EMPTY_MAP = new Map()
// What the chat's parts read, and what each reads where the host gives no such hook.
const HOOK_FALLBACKS = [
  ['useCards', EMPTY_OBJ],
  ['useHeldCards', EMPTY_OBJ],
  ['useComputer', EMPTY_OBJ],
  ['useBrowserHolds', EMPTY_OBJ],
  ['useBrowserTabs', EMPTY_OBJ],
  ['useBrowserPages', EMPTY_OBJ],
  ['useWork', EMPTY_WORK],
  ['useUserQuestions', EMPTY_LIST],
  ['useConnection', CONNECTED_STATE],
  ['useUi', EMPTY_OBJ],
  ['useSessionStatus', EMPTY_MAP],
  ['useSessions', EMPTY_SESSIONS],
  ['useSessionQueues', EMPTY_OBJ],
]
const MAX_CONFIRMED_SENDS = 256
const MAX_PENDING_PER_CHAT = 32
const hasRequestId = id => typeof id === 'string' && id !== ''
const requestIdOf = item => [item?.requestId, item?.source?.rpcId].find(hasRequestId)?.trim() ?? ''
const matchesRequest = (entry, id) => entry.requestId === id || entry.request.requestId === id

// Per-feed optimistic pending bubble store so switching chats (unmounting/remounting `Chat`)
// preserves in-flight or awaiting-confirmation messages instead of silently dropping them.
const feedPendingStores = new WeakMap()

function createPendingStore() {
  return {
    entriesByKey: new Map(),
    confirmedByKey: new Map(),
    listenersByKey: new Map(),
    viewersByKey: new Map(),
  }
}

const fallbackPendingStore = createPendingStore()

function getPendingStore(feed) {
  if (feed && typeof feed === 'object') {
    let store = feedPendingStores.get(feed)
    if (!store) {
      store = createPendingStore()
      feedPendingStores.set(feed, store)
    }
    return store
  }
  return fallbackPendingStore
}

function notifyPendingKey(store, key) {
  const listeners = store.listenersByKey.get(key)
  if (!listeners || listeners.size === 0) return
  for (const listener of Array.from(listeners)) listener()
}

function getPendingList(store, key) {
  if (!key) return EMPTY_LIST
  return store.entriesByKey.get(key) ?? EMPTY_LIST
}

function isPendingConfirmed(store, key, requestId) {
  if (!key || !hasRequestId(requestId)) return false
  return store.confirmedByKey.get(key)?.has(requestId) === true
}

function markPendingConfirmed(store, key, requestId) {
  if (!key || !hasRequestId(requestId)) return
  let map = store.confirmedByKey.get(key)
  if (!map) {
    map = new Map()
    store.confirmedByKey.set(key, map)
  }
  lruSet(map, requestId, true, MAX_CONFIRMED_SENDS)
}

function addPendingEntry(store, key, entry) {
  if (!key) return
  const list = store.entriesByKey.get(key) ?? EMPTY_LIST
  if (
    isPendingConfirmed(store, key, entry.request.requestId)
    || isPendingConfirmed(store, key, entry.requestId)
    || list.some(item => matchesRequest(item, entry.request.requestId))
  ) {
    dropEntry(entry)
    return
  }
  const over = Math.max(0, list.length - MAX_PENDING_PER_CHAT + 1)
  list.slice(0, over).forEach(dropEntry)
  setPendingList(store, key, [...list.slice(over), entry])
}

function removePendingEntry(store, key, entry) {
  if (!key) return
  const list = store.entriesByKey.get(key)
  if (!list || list.length === 0) return
  const next = list.filter(item => item !== entry)
  if (next.length === list.length) return
  dropEntry(entry)
  setPendingList(store, key, next)
}

function dropEntry(entry) {
  entry.removed = true
  revokeEntryUrls(entry)
}

function setPendingList(store, key, list) {
  if (list.length === 0) store.entriesByKey.delete(key)
  else store.entriesByKey.set(key, list)
  notifyPendingKey(store, key)
}

// Entries are updated in place; a new list reference is what tells the views.
function touchPending(store, key) {
  const list = store.entriesByKey.get(key)
  if (!list) return
  setPendingList(store, key, list.slice())
}

// The host's inbox knows this message, but it is not in the conversation yet, and a part
// switch may still hand it back to the queue. A message already shown as sent keeps its
// place until its committed row lands; only one waiting in the Queue Dock moves on.
function holdPendingUser(store, key, item, requestId) {
  const entry = (store.entriesByKey.get(key) ?? EMPTY_LIST).find(each => matchesRequest(each, requestId))
  if (entry) {
    if (entry.queued && item.claimed !== true) return false
    if (entry.queued || !entry.seen) {
      entry.queued = false
      entry.seen = true
      touchPending(store, key)
    }
    return true
  }
  if (item.claimed === true && !isPendingConfirmed(store, key, requestId)) {
    addPendingEntry(store, key, {
      request: { requestId },
      requestId,
      adopted: true,
      text: item.text,
      attachments: item.attachments,
      settled: true,
      seen: true,
      time: Number.isFinite(item.time) ? item.time : Date.now(),
      targetId: item.sessionId,
    })
  }
  return true
}

function clearPendingForUsers(store, key, freshUsers, initial) {
  if (!key || !Array.isArray(freshUsers) || freshUsers.length === 0) return
  for (const item of freshUsers) {
    if (!item) continue
    const itemRequestId = requestIdOf(item)
    if (item.fromQueue !== true && hasRequestId(itemRequestId)) {
      markPendingConfirmed(store, key, itemRequestId)
    }
  }
  const held = freshUsers.filter(item => item?.fromQueue === true && requestIdOf(item) !== '' && holdPendingUser(store, key, item, requestIdOf(item)))
  const list = store.entriesByKey.get(key)
  if (!list || list.length === 0) return
  const next = list.slice()
  const removed = []
  for (const item of freshUsers) {
    if (item?.pendingAlreadyCleared === true || held.includes(item)) continue
    const itemRequestId = requestIdOf(item)
    const itemImages = item.images ?? item.imageRefs?.length ?? 0
    const itemFiles = item.fileCount ?? item.fileRefs?.length ?? (Array.isArray(item.files) ? item.files.length : 0)
    const at = hasRequestId(itemRequestId)
      ? next.findIndex(entry => matchesRequest(entry, itemRequestId))
      : next.findIndex(entry => entry.text === item.text
        && entry.imageCount === itemImages
        && entry.fileCount === itemFiles
        && (!initial || !Number.isFinite(item.time) || item.time >= entry.time - 2000))
    if (at >= 0) removed.push(...next.splice(at, 1))
  }
  if (removed.length === 0) return
  removed.forEach(dropEntry)
  setPendingList(store, key, next)
}

function resetPendingStore(store) {
  const keys = Array.from(store.entriesByKey.keys())
  for (const list of store.entriesByKey.values()) list.forEach(dropEntry)
  store.entriesByKey.clear()
  store.confirmedByKey.clear()
  for (const key of keys) notifyPendingKey(store, key)
}

function prunePendingStore(store, chatIds) {
  for (const key of chatIds ?? []) {
    store.entriesByKey.get(key)?.forEach(dropEntry)
    store.entriesByKey.delete(key)
    store.confirmedByKey.delete(key)
    notifyPendingKey(store, key)
  }
}

export function clearPendingSends(feed) {
  resetPendingStore(getPendingStore(feed))
}

function clearFailedSends() {
  resetPendingStore(fallbackPendingStore)
  return clearFailedSendsBase()
}

function pruneFailedSends(chatIds) {
  prunePendingStore(fallbackPendingStore, chatIds)
  return pruneFailedSendsBase(chatIds)
}

function isPendingKeyViewed(store, key) {
  if (!key) return false
  return (store.viewersByKey.get(key) ?? 0) > 0
}

function pruneSettledPending(store, key) {
  if (!key) return
  const list = store.entriesByKey.get(key)
  if (!list || list.length === 0) return
  const kept = list.filter(entry => entry.settled !== true)
  if (kept.length === list.length) return
  list.filter(entry => entry.settled === true).forEach(dropEntry)
  setPendingList(store, key, kept)
}

// How long a sent message may sit in the queue, with nothing about to read it, before it is
// shown there instead; and how long one the host no longer knows of stays on screen.
const PARKED_MS = 1500
const ORPHANED_MS = 30_000

// Lets go of sent messages that will not reach the conversation by themselves: one parked in
// the queue (work paused, or another turn got there first) belongs to the Queue Dock, and one
// withdrawn from another window is gone.
function releaseParked(running, { store, key, pending, queuedRows, sessionId, visibleIds }) {
  const timers = []
  for (const entry of pending) {
    if (entry.queued || !entry.settled) continue
    const row = queuedRows.find(each => matchesRequest(entry, each?.source?.rpcId))
    const switched = entry.targetId !== sessionId
    // Taken back before the running turn read it: that turn will not bring it.
    const takenBack = !row && entry.steer && entry.seen && !switched
    // Read next: the chat is moving to a new part, or that part is still opening.
    const onItsWay = row ? row.moving === true || (running && switched)
      : (running && !takenBack) || visibleIds?.has(entry.request.requestId)
    if (!onItsWay) timers.push(setTimeout(() => removePendingEntry(store, key, entry), row || takenBack ? PARKED_MS : ORPHANED_MS))
  }
  return () => { for (const timer of timers) clearTimeout(timer) }
}

function usePendingEntries(store, key) {
  useEffect(() => {
    if (!key) return undefined
    store.viewersByKey.set(key, (store.viewersByKey.get(key) ?? 0) + 1)
    return () => {
      const next = (store.viewersByKey.get(key) ?? 1) - 1
      if (next <= 0) {
        store.viewersByKey.delete(key)
        // Once no view is showing this chat, drop already-settled entries (revoking their
        // blob URLs) while preserving still-in-flight sends across chat switches.
        pruneSettledPending(store, key)
      } else {
        store.viewersByKey.set(key, next)
      }
    }
  }, [store, key])
  const subscribe = useCallback((listener) => {
    if (!key) return () => {}
    let set = store.listenersByKey.get(key)
    if (!set) {
      set = new Set()
      store.listenersByKey.set(key, set)
    }
    set.add(listener)
    return () => {
      set.delete(listener)
      if (set.size === 0) store.listenersByKey.delete(key)
    }
  }, [store, key])
  const getSnapshot = useCallback(() => getPendingList(store, key), [store, key])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export {
  ComposerArea,
  Transcript,
  adaptRoomItem,
  adaptRoomItems,
  bytesToBase64,
  clearFailedSends,
  mergeIncrementalItems,
  mergeLatestPage,
  pruneFailedSends,
}

const WORKSPACE_FILE_MIME = 'application/x-dsb-workspace-file'

function dragTypesOf(dataTransfer) {
  const types = dataTransfer?.types
  if (!types) return []
  return typeof types.includes === 'function' ? types : Array.from(types)
}

function hasWorkspaceFileDrag(dataTransfer) {
  return dragTypesOf(dataTransfer).includes(WORKSPACE_FILE_MIME) || peekActiveWorkspaceDrag() !== null
}

function hasFileDrag(dataTransfer) {
  const types = dragTypesOf(dataTransfer)
  return types.includes('Files') || types.includes(WORKSPACE_FILE_MIME) || peekActiveWorkspaceDrag() !== null
}

function parseWorkspaceFilePayload(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return null
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      if (typeof parsed?.path === 'string' && parsed.path.trim() !== '') {
        return { path: parsed.path.trim(), kind: parsed.kind === 'directory' || parsed.kind === 'dir' ? 'directory' : 'file' }
      }
    } catch { /* fall through to plain string */ }
  }
  const isDir = text.endsWith('/') && text !== '/'
  return { path: text, kind: isDir ? 'directory' : 'file' }
}


function revokeEntryUrls(entry) {
  if (entry?.settled !== true || entry.revoked === true) return
  entry.revoked = true
  // The stored copy may still be loading behind the preview.
  if (entry.previewUrls?.length) {
    setTimeout(() => {
      forgetPreviews(entry)
      entry.previewUrls.forEach(revokeUrl)
    }, ORPHANED_MS)
  }
}

function forgetPreviews({ previewUrls }) {
  for (const [key, { url }] of sentPreviews) if (previewUrls?.includes(url)) sentPreviews.delete(key)
}

// One conversation in the main view, split into `Transcript` (subscribes to the live
// streaming session log) and `ComposerArea` (composer, docks, and queue, isolated from
// streaming frames so streaming tokens never re-render the input or docks).
export function Chat({ sessionId, team, registry, classic = false, sessionControls, onSessionControlsChange, onViewingSubagentChange, onSubagentCatalogChange, openSubagentRef, screenShare, screenShareState, conversationCovered }) {
  const { actions, hooks, chat: feed } = team
  const bot = hooks.useRoster(value => value.byId[sessionId])
  const room = hooks.useRoster(value => value.roomsById[sessionId])
  const isRoom = room !== undefined
  // Always follow the Bot's current segment (parts may roll over mid-conversation).
  const activeSessionId = isRoom ? sessionId : (bot ? currentPart(bot) : sessionId)
  const agentId = hooks.useRoster(value => (!isRoom && !bot ? (value.agentOf?.[activeSessionId] ?? value.agentOf?.[sessionId]) : undefined))
  const readOnly = hooks.useRoster(value => Boolean(value.readOnly))
  const isAgent = agentId !== undefined
  const isClassic = Boolean(classic || isAgent)
  const classicSessionId = isAgent ? activeSessionId : null
  const classicData = useMemo(() => classicSessionId ? createClassicSessionData(classicSessionId) : null, [classicSessionId])
  const classicTabs = useClassicTab()
  const traceActive = Boolean(classicData && classicTabs.tab === 'trace')
  const name = bot?.name ?? room?.name ?? (isAgent ? 'DSH Agent' : '')

  const [dragging, setDragging] = useState(false)
  const [draggingWorkspaceFile, setDraggingWorkspaceFile] = useState(false)
  const [subagentStack, setSubagentStack] = useState([])
  const [dmWriting, setDmWriting] = useState(false)
  const [retryableFailure, setRetryableFailure] = useState(null)
  const [hiddenQueueRev, setHiddenQueueRev] = useState(0)
  const [activePendingIds, setActivePendingIds] = useState(null)
  const dragDepth = useRef(0)
  const addFilesRef = useRef(undefined)
  const withdrawRef = useRef(undefined)
  const insertQuoteRef = useRef(undefined)
  const insertTextRef = useRef(undefined)
  const runningRef = useRef(false)
  const transcriptRef = useRef(null)
  const isRoomRef = useRef(isRoom)
  isRoomRef.current = isRoom
  const chatRef = useRef(null)
  const [composerRootEl, setComposerRootEl] = useState(null)
  const scroller = useRef(null)
  const seenQueuedIdsRef = useRef(new Set())
  const committedIdsRef = useRef(new Map())
  const queuedRowsRef = useRef(EMPTY_LIST)

  const viewingSubagent = !isRoom && subagentStack.length > 0 ? subagentStack.at(-1) : null
  const subagentContinuable = Boolean(viewingSubagent && viewingSubagent.mode === 'continuable')
  const subagentReadOnly = Boolean(viewingSubagent && !subagentContinuable)
  useEffect(() => {
    onViewingSubagentChange?.(Boolean(viewingSubagent))
    return () => { onViewingSubagentChange?.(false) }
  }, [Boolean(viewingSubagent), onViewingSubagentChange])
  const viewedSessionId = viewingSubagent ? viewingSubagent.sessionId : activeSessionId
  const composerSessionId = subagentContinuable ? viewedSessionId : activeSessionId
  const activeChatId = hooks.useRoster(r => chatOfSession(r, composerSessionId)?.id ?? null)
  const activeChatKey = activeChatId ?? composerSessionId
  const activeChatKeyRef = useRef(activeChatKey)
  activeChatKeyRef.current = activeChatKey
  const pendingStore = getPendingStore(feed)
  const pending = usePendingEntries(pendingStore, activeChatKey)

  useEffect(() => {
    setSubagentStack([])
    setDmWriting(false)
    setRetryableFailure(null)
    seenQueuedIdsRef.current = new Set()
  }, [activeSessionId])

  const onWritingChange = useCallback((next) => {
    const flag = Boolean(next)
    setDmWriting(prev => (prev === flag ? prev : flag))
  }, [])

  const clearPendingUsers = useCallback((freshUsers, initial) => {
    const key = activeChatKeyRef.current
    const durableUsers = (freshUsers ?? []).filter(item => item && item.fromQueue !== true && item.durable === true)
    if (key && durableUsers.length > 0) reconcileFailedSends(key, durableUsers)
    clearPendingForUsers(pendingStore, key, freshUsers, initial)
  }, [pendingStore])

  const onSessionUser = useCallback((text, time, initial, summary) => {
    if (summary?.committed === true) {
      const fresh = [summary.id, summary.requestId].filter(id => hasRequestId(id) && !committedIdsRef.current.has(id))
      for (const id of fresh) lruSet(committedIdsRef.current, id, true, MAX_CONFIRMED_SENDS)
      if (queuedRowsRef.current.some(row => fresh.includes(row?.id) || fresh.includes(row?.source?.rpcId))) {
        setHiddenQueueRev(rev => rev + 1)
      }
    }
    const { files = 0, ...rest } = summary ?? {}
    clearPendingUsers([{
      ...rest,
      text,
      time,
      images: rest.images ?? 0,
      fileCount: files,
      fromQueue: summary !== undefined && summary.committed !== true,
    }], initial)
  }, [clearPendingUsers])

  const subagentAncestors = useMemo(() => {
    if (!viewingSubagent || subagentStack.length <= 1 || !activeSessionId) return undefined
    return [
      { sessionId: activeSessionId },
      ...subagentStack.slice(0, -1).map(item => ({ sessionId: item.sessionId, ...(item.mode ? { mode: item.mode } : {}) })),
    ]
  }, [viewingSubagent, subagentStack, activeSessionId])
  const openSubagent = useCallback((entry) => {
    if (!entry?.sessionId || !entry?.parentSessionId) return
    transcriptRef.current?.resetFollow?.({ preserveCache: true })
    setSubagentStack(prev => (prev.at(-1)?.sessionId === entry.sessionId ? prev : [...prev, entry]))
  }, [])
  useEffect(() => {
    if (!openSubagentRef) return undefined
    openSubagentRef.current = openSubagent
    return () => {
      if (openSubagentRef.current === openSubagent) openSubagentRef.current = null
    }
  }, [openSubagentRef, openSubagent])
  const prevComposerSessionRef = useRef(composerSessionId)
  // Before the transcript's effects, which record what the new session has already committed.
  useLayoutEffect(() => {
    if (prevComposerSessionRef.current === composerSessionId) return
    prevComposerSessionRef.current = composerSessionId
    committedIdsRef.current = new Map()
    setHiddenQueueRev(rev => rev + 1)
  }, [composerSessionId])
  useEffect(() => {
    if (viewedSessionId === activeSessionId) return
    setDmWriting(false)
    seenQueuedIdsRef.current = new Set()
  }, [viewedSessionId, activeSessionId])
  const popSubagent = useCallback(() => {
    transcriptRef.current?.resetFollow?.({ preserveCache: true })
    setSubagentStack(prev => prev.slice(0, -1))
  }, [])
  const selectSubagentDepth = useCallback((depth) => {
    transcriptRef.current?.resetFollow?.({ preserveCache: true })
    setSubagentStack(prev => prev.slice(0, Math.max(0, depth)))
  }, [])
  const selectClassicSubagent = useCallback((path) => {
    transcriptRef.current?.resetFollow?.({ preserveCache: true })
    setSubagentStack(path)
  }, [])

  useEffect(() => {
    const root = composerRootEl
    const chatEl = chatRef.current
    if (!root || !chatEl) return undefined
    let lastPx = 0
    const applyPx = (raw) => {
      const hPx = Math.round(raw)
      if (hPx > 0 && hPx !== lastPx) {
        lastPx = hPx
        const next = `${hPx}px`
        if (chatEl.style.getPropertyValue('--bt-composer-h') !== next) {
          chatEl.style.setProperty('--bt-composer-h', next)
        }
      }
    }
    applyPx(root.getBoundingClientRect?.().height ?? root.offsetHeight ?? 0)
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver((entries) => {
        const entry = entries?.[0]
        const boxH = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height
        applyPx(boxH ?? root.getBoundingClientRect?.().height ?? root.offsetHeight ?? 0)
      })
      observer.observe(root)
      return () => observer.disconnect()
    }
    return undefined
  }, [composerRootEl])

  // Shown at once: the message can arrive on the follow/feed before the request returns.
  const send = useCallback(async (text, items = [], options = {}) => {
    transcriptRef.current?.followBottom?.()
    const explicitRequestId = typeof options?.requestId === 'string' && options.requestId.trim() !== ''
      ? options.requestId.trim()
      : undefined
    const generatedFresh = options?.request === undefined && explicitRequestId === undefined
    const freshFirstAttempt = options?.fresh === true || generatedFresh
    const request = options.request ?? { requestId: explicitRequestId ?? newSendRequestId() }
    const sendMode = options?.mode === 'steer' ? 'steer' : (options?.mode === 'queue' ? 'queue' : undefined)
    // Images first, as the host stores them.
    const pendingAttachments = [...items].sort((a, b) => Boolean(b.isImage) - Boolean(a.isImage)).map(item => (item.isImage
      ? { type: 'image', attachment: { name: item.name, previewUrl: item.previewUrl } }
      : { type: 'file', attachment: { name: item.name, bytes: item.size } }))
    const imageCount = items.filter(item => item.isImage).length
    const fileCount = items.length - imageCount
    const entry = {
      request,
      requestId: request.requestId,
      queued: runningRef.current && !isRoomRef.current && sendMode !== 'steer',
      steer: runningRef.current && !isRoomRef.current && sendMode === 'steer',
      kind: 'user',
      text,
      attachments: pendingAttachments,
      imageCount,
      fileCount,
      previewUrls: items.map(item => item.previewUrl).filter(Boolean),
      settled: false,
      removed: false,
      revoked: false,
      time: Date.now(),
      targetId: composerSessionId,
    }
    const targetId = composerSessionId
    const targetKey = activeChatKeyRef.current ?? targetId
    const confirmed = () => isPendingConfirmed(pendingStore, targetKey, request.requestId)
      || isPendingConfirmed(pendingStore, targetKey, entry.requestId)
    addPendingEntry(pendingStore, targetKey, entry)
    const pendingPlacement = entry.queued ? 'queued'
      : (entry.steer ? 'steering' : 'transcript')
    const cancelSent = confirmed() ? undefined
      : actions.noteSent(targetId, { requestId: entry.requestId, text: entry.text, time: entry.time, placement: pendingPlacement })
    let staged
    const dispatchSend = async (forceReupload, isFirstAttempt) => {
      if (staged === undefined || forceReupload) {
        staged = await stageAttachmentItems(items, actions, {
          forceReupload,
          pendingUploads: options?.pendingUploads,
          limits: options?.limits,
          sessionId: targetId,
        })
      }
      const isFresh = isFirstAttempt && (freshFirstAttempt || request.fresh === true) && !request.attempted && !forceReupload
      request.attempted = true
      const sendOpts = {
        requestId: request.requestId,
        ...(isFresh ? { fresh: true } : {}),
        ...(staged.images.length > 0 ? { images: staged.images } : {}),
        ...(staged.files.length > 0 ? { files: staged.files } : {}),
        ...(sendMode === 'steer' ? { mode: 'steer' } : {}),
      }
      await actions.send(targetId, text, sendOpts)
    }
    try {
      try {
        await dispatchSend(false, true)
      } catch (firstError) {
        if (deliveryPhaseOf(firstError) === DELIVERY_PHASE.DELIVERED_UNKNOWN) {
          request.phase = DELIVERY_PHASE.DELIVERED_UNKNOWN
        }
        if (updateSendRequest(request, firstError) || (firstError?.code === 'bot/stale' && staged?.hadPreStaged)) {
          touchPending(pendingStore, targetKey)
          await dispatchSend(firstError.code === 'bot/stale', false)
        } else {
          throw firstError
        }
      }
      // Ownership of previewUrls transfers here: if pending already cleared (e.g. fast SSE or
      // rollover before React committed a re-render), revoke immediately via `entry.removed`.
      entry.settled = true
      if (entry.removed) revokeEntryUrls(entry)
      if (confirmed() || !isPendingKeyViewed(pendingStore, targetKey)) {
        if (typeof cancelSent === 'function') cancelSent()
        removePendingEntry(pendingStore, targetKey, entry)
      } else {
        touchPending(pendingStore, targetKey)
      }
    } catch (error) {
      if (deliveryPhaseOf(error) === DELIVERY_PHASE.DELIVERED_UNKNOWN) {
        request.phase = DELIVERY_PHASE.DELIVERED_UNKNOWN
      }
      updateSendRequest(request, error)
      if (typeof cancelSent === 'function') cancelSent()
      removePendingEntry(pendingStore, targetKey, entry)
      forgetPreviews(entry)
      throw error
    }
  }, [composerSessionId, actions, pendingStore])

  const roomId = room?.id
  const botId = bot?.id
  const onStop = useMemo(() => {
    if (readOnly) return undefined
    if (subagentContinuable && viewedSessionId) {
      if (typeof actions.stopSubagent === 'function') {
        return () => actions.stopSubagent(viewedSessionId, viewingSubagent.parentSessionId)
      }
      if (agentId && typeof actions.stopAgent === 'function') {
        return () => actions.stopAgent(agentId, viewedSessionId)
      }
      return undefined
    }
    if (isRoom) {
      return typeof actions.stopRoomWork === 'function' && roomId ? () => actions.stopRoomWork(roomId) : undefined
    }
    if (botId && typeof actions.stopChat === 'function') return () => actions.stopChat(botId)
    if (agentId && typeof actions.stopAgent === 'function') return () => actions.stopAgent(agentId, activeSessionId)
    return undefined
  }, [readOnly, subagentContinuable, viewedSessionId, viewingSubagent?.parentSessionId, isRoom, roomId, botId, agentId, activeSessionId, actions])

  // Only lock the composer while waiting for an initial model assignment (no model set yet).
  // Once a Bot has a model (even if kickoff was held after a blocking failure), keep input editable.
  const waitingForModel = !subagentContinuable && bot?.waiting === true && !bot?.model
  const locked = waitingForModel || readOnly
  const useSessionQueues = hooks.useSessionQueues ?? NO_OBJ_HOOK

  // Once a message sent to the queue lands in the live Queue Dock, drop its optimistic row so
  // it is never shown twice; one already shown in the transcript stays there and its queue row
  // is hidden instead (see `holdPendingUser`). Track seen queue item IDs
  // so an already-queued identical message never clears a second in-flight send early.
  const queuedRows = useSessionQueues(map => map?.[composerSessionId] ?? EMPTY_LIST)
  queuedRowsRef.current = queuedRows
  const watchParked = useCallback(running => releaseParked(running, {
    store: pendingStore, key: activeChatKey, pending, queuedRows, sessionId: composerSessionId, visibleIds: activePendingIds,
  }), [pendingStore, activeChatKey, pending, queuedRows, composerSessionId, activePendingIds])
  const hiddenQueueIds = useMemo(() => {
    const shown = id => hasRequestId(id) && (committedIdsRef.current.has(id) || activePendingIds?.has(id)
      || pending.some(entry => !entry.queued && matchesRequest(entry, id)))
    const ids = queuedRows.flatMap(row => [row?.id, row?.source?.rpcId].filter(shown))
    return ids.length > 0 ? new Set(ids) : null
  }, [queuedRows, hiddenQueueRev, activePendingIds, pending])
  useEffect(() => {
    const seen = seenQueuedIdsRef.current
    const freshRows = queuedRows.filter(row => !hasRequestId(row?.id) || !seen.has(row.id))
    for (const row of freshRows) if (hasRequestId(row?.id)) seen.add(row.id)
    if (freshRows.length === 0) return
    const queuedUsers = freshRows.map((row) => {
      const { files, ...summary } = userMessageSummary(row)
      return { ...summary, text: queueRowText(row.content), fileCount: files, fromQueue: true }
    })
    clearPendingUsers(queuedUsers, false)
  }, [queuedRows, clearPendingUsers])

  const onDragEnter = (event) => {
    if (locked || !hasFileDrag(event.dataTransfer)) return
    event.preventDefault()
    dragDepth.current += 1
    setDragging(true)
    setDraggingWorkspaceFile(hasWorkspaceFileDrag(event.dataTransfer))
  }
  const onDragOver = (event) => {
    if (locked || !hasFileDrag(event.dataTransfer)) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }
  const onDragLeave = (event) => {
    if (dragDepth.current === 0) return
    event.preventDefault()
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) {
      setDragging(false)
      setDraggingWorkspaceFile(false)
    }
  }
  const onDrop = (event) => {
    dragDepth.current = 0
    setDragging(false)
    setDraggingWorkspaceFile(false)
    if (locked) return
    const wsRaw = typeof event.dataTransfer?.getData === 'function'
      ? event.dataTransfer.getData(WORKSPACE_FILE_MIME)
      : ''
    const internalWsDrag = consumeActiveWorkspaceDrag()
    const insertWsPayload = (wsPayload) => {
      const mention = formatClassicFileMention(wsPayload, false, { closeDirectory: true })
      if (mention && typeof insertTextRef.current === 'function') {
        insertTextRef.current(mention.endsWith(' ') ? mention : `${mention} `)
      } else if (typeof actions.mentionWorkspaceFile === 'function') {
        actions.mentionWorkspaceFile(activeSessionId, wsPayload.path)
      } else if (mention) {
        feed?.emit?.('insert-file-mention', { sessionId: activeSessionId, path: wsPayload.path, text: mention.endsWith(' ') ? mention : `${mention} ` })
      }
    }
    if (wsRaw) {
      event.preventDefault()
      const wsPayload = parseWorkspaceFilePayload(wsRaw)
      if (wsPayload) insertWsPayload(wsPayload)
      return
    }
    const { files, skippedDirs } = extractDroppedFiles(event.dataTransfer)
    if (matchesWorkspaceDragDrop(internalWsDrag, files, skippedDirs)) {
      event.preventDefault()
      insertWsPayload({ path: internalWsDrag.path, kind: internalWsDrag.kind === 'dir' ? 'directory' : 'file' })
      return
    }
    if (files.length === 0 && skippedDirs === 0) return
    event.preventDefault()
    addFilesRef.current?.(files, skippedDirs > 0 ? { skippedDirs } : null)
  }

  const onContinueFailure = useMemo(() => {
    if (readOnly || isRoom) return null
    if (botId && typeof actions.resume === 'function') return () => actions.resume(botId, { sessionId: activeSessionId })
    if (isAgent) return () => send(t('Continue'))
    return null
  }, [readOnly, isRoom, botId, isAgent, activeSessionId, actions, send])

  useEffect(() => {
    if (!feed || typeof feed.on !== 'function') return undefined
    return feed.on((event, data) => {
      if (event !== 'send-confirmed' || typeof data?.requestId !== 'string' || data.requestId.trim() === '') return
      const reqId = data.requestId.trim()
      const keys = new Set()
      if (typeof data.chatId === 'string' && data.chatId !== '') keys.add(data.chatId)
      if (typeof data.sessionId === 'string' && data.sessionId !== '') keys.add(data.sessionId)
      if (activeChatKeyRef.current && (keys.has(activeChatKeyRef.current) || keys.has(composerSessionId) || keys.has(activeSessionId))) {
        keys.add(activeChatKeyRef.current)
      }
      const receipt = [{
        requestId: reqId,
        durable: true,
        ...(data.recovered === true ? { recovered: true } : {}),
      }]
      for (const key of keys) reconcileFailedSends(key, receipt)
    })
  }, [feed, activeSessionId, composerSessionId])
  const onWithdraw = useCallback(
    text => withdrawQueuedText({ chatId: activeChatId, chatKey: activeChatKey, sessionId: composerSessionId, text }),
    [activeChatId, activeChatKey, composerSessionId],
  )
  const transcriptPending = useMemo(() => pending.filter(entry => !entry.queued), [pending])
  const pendingQueue = useMemo(
    () => pending.filter(entry => entry.queued).map(entry => ({
      requestId: entry.requestId,
      text: entry.text,
      attachments: (entry.attachments ?? []).map(att => (att.type === 'image'
        ? { type: 'image', value: { previewUrl: att.attachment?.previewUrl, name: att.attachment?.name } }
        : { type: 'file', value: { name: att.attachment?.name, bytes: att.attachment?.bytes } })),
    })),
    [pending],
  )

  const stableHooks = useMemo(() => {
    const bound = { useRoster: hooks.useRoster }
    for (const [name, fallback] of HOOK_FALLBACKS) bound[name] = typeof hooks[name] === 'function' ? hooks[name] : s => s(fallback)
    return bound
  }, [hooks.useRoster, ...HOOK_FALLBACKS.map(([name]) => hooks[name])])
  const subagentSessionId = viewingSubagent?.sessionId ?? null
  const isViewingSubagent = Boolean(viewingSubagent)
  const tail = useMemo(() => h(ChatTail, {
    sessionId: activeSessionId,
    botId,
    subagentSessionId,
    isRoom,
    isClassic,
    readOnly,
    viewingSubagent: isViewingSubagent,
    actions,
    hooks: stableHooks,
  }), [activeSessionId, botId, subagentSessionId, isRoom, isClassic, readOnly, isViewingSubagent, actions, stableHooks])

  const transcript = h(ChatErrorBoundary, { name: 'transcript', resetKey: viewedSessionId ?? activeSessionId, variant: 'pane', actions },
    h(Transcript, {
      sessionId,
      activeSessionId,
      viewedSessionId,
      viewingSubagent,
      subagentStack,
      subagentAncestors,
      bot,
      room,
      isRoom,
      isAgent,
      isClassic,
      classicData,
      name,
      readOnly,
      pending,
      transcriptPending,
      tail,
      scrollerRef: scroller,
      transcriptRef,
      onClearPendingUsers: clearPendingUsers,
      onSessionUser,
      onPendingInboxIdsChange: setActivePendingIds,
      onWritingChange,
      onRetryableFailureChange: setRetryableFailure,
      onOpenSubagent: openSubagent,
      onPopSubagent: popSubagent,
      onSelectSubagentDepth: selectSubagentDepth,
      onSubagentCatalogChange,
      actions,
      hooks,
      snapshots: team.snapshots,
      feed,
      registry,
    }))
  const composer = h(ChatErrorBoundary, { name: 'composer', resetKey: composerSessionId, variant: 'compact', actions },
    h(ComposerArea, {
      activeSessionId,
      viewedSessionId,
      botId,
      isRoom,
      isClassic,
      name,
      locked,
      waitingForModel,
      readOnly,
      viewingSubagent,
      dmWriting,
      pendingQueue,
      hiddenQueueIds,
      watchParked,
      composerRootRef: setComposerRootEl,
      addFilesRef,
      withdrawRef,
      insertQuoteRef,
      insertTextRef,
      retryableFailure,
      onContinueFailure,
      runningRef,
      onSend: send,
      onStop,
      onWithdraw,
      popSubagent,
      actions,
      hooks,
      feed,
      externalSessionControls: sessionControls,
      onExternalSessionControlsChange: onSessionControlsChange,
      screenShare,
      screenShareState,
      conversationCovered,
    }))
  return h('div', {
    ref: chatRef,
    className: isClassic ? 'dsb-chat dsb-classic-chat' : 'dsb-chat',
    'data-bt-session': activeSessionId || undefined,
    'data-bt-bot-tint': bot ? '' : undefined,
    style: bot ? botTintStyle(bot.color) : undefined,
    'data-classic': isClassic ? '' : undefined,
    'data-bt-room': isRoom ? '' : undefined,
    'data-dragging': dragging || undefined,
    onDragEnter: traceActive ? undefined : onDragEnter,
    onDragOver: traceActive ? undefined : onDragOver,
    onDragLeave: traceActive ? undefined : onDragLeave,
    onDrop: traceActive ? undefined : onDrop,
  },
  dragging ? h('div', { className: 'dsb-dropzone', 'aria-hidden': true },
    h('div', { className: 'dsb-dropzone-card' }, draggingWorkspaceFile ? t('Drop to reference file') : t('Drop files to attach'))) : null,
  classicData ? h(ClassicSessionBar, {
    key: `bar:${classicSessionId}`,
    sessionId: classicSessionId,
    data: classicData,
    tabs: classicTabs,
    viewedId: viewingSubagent?.sessionId,
    onSelect: selectClassicSubagent,
  }) : null,
  classicData ? h('div', { className: 'dsb-classic-panels' },
    h('section', { ...classicTabs.panelProps('conversation'), className: 'dsb-classic-conversation', inert: traceActive },
      transcript, composer),
    h(ClassicPromptTrace, {
      key: classicSessionId,
      sessionId: classicSessionId,
      data: classicData,
      active: traceActive,
      panelProps: classicTabs.panelProps('trace'),
    })) : transcript,
  classicData ? null : composer,
  classicData && !viewingSubagent ? h(ClassicStatsFooter, { data: classicData }) : null,
  !traceActive ? h(TextSelectionOverlay, {
    sessionId: composerSessionId,
    containerRef: scroller,
    insertQuoteRef,
    canQuote: !subagentReadOnly && !readOnly && !locked,
    actions,
    useRoster: hooks.useRoster,
  }) : null)
}
