// Window-level lifecycle for the continuous screen share.
//
// One controller lives for the whole window. A share belongs to one chat by its stable
// Bot/room id and follows its current Session across part rollovers; switching chat,
// leaving the normal chat surface, clearing identity, a track ending, or unloading the
// page all stop it. The stream, its hidden video element and the request generation
// never leave memory.

export const SCREEN_SHARE_PHASES = Object.freeze({
  IDLE: 'idle',
  PICKING: 'picking',
  LIVE: 'live',
  PAUSED: 'paused',
})

// Which display-media path this window can use: Electron's source picker bridge, the
// browser's own getDisplayMedia in a secure context, or none (for example the DSH plugin
// shell, where the entry stays hidden).
export function screenShareModeOf(env = globalThis) {
  const bridge = env?.dsBotApp?.screenShare
  if (bridge && typeof bridge.prepare === 'function' && typeof bridge.onPick === 'function' && typeof bridge.choose === 'function' && typeof bridge.cancel === 'function') return 'electron'
  const mediaDevices = env?.navigator?.mediaDevices
  if (mediaDevices && typeof mediaDevices.getDisplayMedia === 'function' && env?.isSecureContext !== false) return 'browser'
  return null
}

const idleSnapshot = (supported, macOS) => Object.freeze({
  phase: SCREEN_SHARE_PHASES.IDLE,
  chatId: null,
  sessionId: null,
  sourceName: '',
  sourceKind: '',
  generation: 0,
  pick: null,
  confirming: false,
  loadingSources: false,
  nativeRequestPending: false,
  permission: null,
  error: null,
  supported,
  macOS,
})

export function createScreenShareController({ env = globalThis, timeoutMs = 30_000, streamStartTimeoutMs = timeoutMs * 3 } = {}) {
  const mode = screenShareModeOf(env)
  let snapshot = idleSnapshot(mode !== null, mode === 'electron' && env.dsBotApp.screenShare.platform === 'darwin')
  const listeners = new Set()
  let stream = null
  let video = null
  let generation = 0
  let pickTimer = null
  let startupTimer = null
  let pending = null
  // Electron doesn't expose renderer constraints in its display-media callback. Keep
  // a stopped native request from overlapping the next request and lending it a pick.
  let electronRequest = null
  let context = { chatId: null, sessionId: null, blocked: true }
  let disposed = false
  let offPick = null
  let onPageHide = null

  const publish = (patch) => {
    snapshot = Object.freeze({ ...snapshot, ...patch })
    for (const listener of [...listeners]) {
      try { listener() } catch { /* one listener must not break the rest */ }
    }
  }

  const clearPickTimer = () => {
    if (pickTimer !== null) {
      clearTimeout(pickTimer)
      pickTimer = null
    }
  }

  const clearStartupTimer = () => {
    if (startupTimer !== null) {
      clearTimeout(startupTimer)
      startupTimer = null
    }
  }

  const armPickTimer = (gen) => {
    clearPickTimer()
    pickTimer = setTimeout(() => {
      if (pending?.gen !== gen || pending.source !== null) return
      cancelRequest(pending.requestId)
      failPick(gen)
    }, timeoutMs)
  }

  const armStartupTimer = (gen) => {
    clearStartupTimer()
    startupTimer = setTimeout(() => {
      startupTimer = null
      if (disposed || electronRequest !== gen) return
      electronRequest = null
      if (pending?.gen !== gen) {
        publish({ nativeRequestPending: false })
        return
      }
      pending = null
      const switching = snapshot.phase === SCREEN_SHARE_PHASES.LIVE || snapshot.phase === SCREEN_SHARE_PHASES.PAUSED
      if (switching) publish({ pick: null, loadingSources: false, nativeRequestPending: false, error: 'failed' })
      else publish({ phase: SCREEN_SHARE_PHASES.IDLE, chatId: null, sessionId: null, pick: null, loadingSources: false, nativeRequestPending: false, error: 'failed' })
    }, streamStartTimeoutMs)
  }

  const cancelRequest = (requestId) => {
    try { void Promise.resolve(env.dsBotApp?.screenShare?.cancel?.(requestId)).catch(() => {}) } catch { /* the request is gone */ }
  }

  const releaseStream = (target) => {
    if (target === null || target === undefined) return
    try {
      for (const track of target.getTracks?.() ?? []) {
        try { track.stop?.() } catch { /* the track is gone */ }
      }
    } catch { /* the stream is gone */ }
  }

  const ensureVideo = () => {
    if (video !== null) return video
    try {
      const document = env.document
      if (!document || typeof document.createElement !== 'function') return null
      video = document.createElement('video')
      video.muted = true
      video.playsInline = true
      video.autoplay = true
      video.setAttribute?.('aria-hidden', 'true')
      if (video.style) {
        video.style.position = 'fixed'
        video.style.width = '1px'
        video.style.height = '1px'
        video.style.opacity = '0'
        video.style.pointerEvents = 'none'
      }
      document.body?.appendChild?.(video)
    } catch {
      video = null
    }
    return video
  }

  const adoptStream = (next, gen, sourceName, sourceKind) => {
    const previous = stream
    const paused = snapshot.phase === SCREEN_SHARE_PHASES.PAUSED
    stream = next
    for (const track of next?.getVideoTracks?.() ?? next?.getTracks?.() ?? []) {
      try {
        if (paused) track.enabled = false
        track.addEventListener?.('ended', () => {
          if (stream === next) stop()
        })
      } catch { /* no event target */ }
    }
    const node = ensureVideo()
    if (node) {
      try {
        node.srcObject = next
        void Promise.resolve(node.play?.()).catch(() => {})
      } catch { /* the element is gone */ }
    }
    if (previous !== null && previous !== next) releaseStream(previous)
    publish({
      phase: paused ? SCREEN_SHARE_PHASES.PAUSED : SCREEN_SHARE_PHASES.LIVE,
      chatId: snapshot.chatId,
      sessionId: snapshot.sessionId,
      sourceName: sourceName || '',
      sourceKind: sourceKind || '',
      generation: gen,
      pick: null,
      error: null,
    })
  }

  const refreshPermission = () => {
    const gen = generation
    return Promise.resolve()
      .then(() => mode === 'browser'
        ? env.navigator.permissions?.query?.({ name: 'display-capture' })
        : env.dsBotApp?.screenShare?.permission?.())
      .then((result) => {
        const state = typeof result?.state === 'string' ? result.state : null
        if (!disposed && generation === gen) publish({ permission: state })
        return state
      })
      .catch(() => null)
  }

  const failPick = (gen, error) => {
    if (pending === null || pending.gen !== gen || generation !== gen) return
    const cancelled = pending.cancelled === true
    pending = null
    clearPickTimer()
    if (electronRequest === gen && startupTimer === null) armStartupTimer(gen)
    const switching = snapshot.phase === SCREEN_SHARE_PHASES.LIVE || snapshot.phase === SCREEN_SHARE_PHASES.PAUSED
    const finish = (failure, permissionPatch) => {
      const base = switching
        ? { pick: null, loadingSources: false, error: failure }
        : { phase: SCREEN_SHARE_PHASES.IDLE, chatId: null, sessionId: null, pick: null, loadingSources: false, error: failure }
      publish(permissionPatch !== undefined ? { ...base, permission: permissionPatch } : base)
    }
    if (cancelled) {
      finish(null)
      return
    }
    // Browsers throw NotAllowedError both when the user clicks Cancel in the native picker
    // and when site permission is denied: only surface a permission-blocked dialog when
    // Permissions API confirms 'denied', letting ordinary cancellations exit quietly.
    if (mode === 'browser' && error?.name === 'NotAllowedError') {
      finish(null)
      void Promise.resolve()
        .then(() => env.navigator?.permissions?.query?.({ name: 'display-capture' }))
        .then((result) => {
          const state = typeof result?.state === 'string' ? result.state : null
          if (disposed || generation !== gen) return
          if (state === 'denied') finish('browser-permission', 'denied')
          else if (state !== null) publish({ permission: state })
        })
        .catch(() => {})
      return
    }
    const denied = error?.name === 'NotAllowedError' || error?.name === 'SecurityError'
    const failure = denied ? (mode === 'browser' ? 'browser-permission' : 'permission') : 'failed'
    if (denied) void refreshPermission()
    finish(failure)
  }

  const begin = ({ chatId = context.chatId, sessionId = context.sessionId } = {}) => {
    if (disposed || mode === null || context.blocked || chatId == null || sessionId == null
      || chatId !== context.chatId || sessionId !== context.sessionId) return false
    if (pending !== null || electronRequest !== null) return false
    const switching = snapshot.phase === SCREEN_SHARE_PHASES.LIVE || snapshot.phase === SCREEN_SHARE_PHASES.PAUSED
    const gen = ++generation
    pending = { gen, requestId: null, source: null }
    // While switching, the published generation keeps describing the stream that is still
    // live; adoptStream publishes the new one. Publishing it here would bind the preview to
    // the old stream and hide a stream swap from a frame capture that is already running.
    const confirming = mode === 'browser'
    if (switching) publish({ error: null, confirming, permission: null })
    else publish({
      phase: SCREEN_SHARE_PHASES.PICKING,
      chatId,
      sessionId,
      sourceName: '',
      sourceKind: '',
      generation: gen,
      pick: null,
      confirming,
      permission: null,
      error: null,
    })
    return confirming || requestMedia(gen)
  }

  const requestMedia = (gen) => {
    if (pending?.gen !== gen || disposed || context.blocked) return false
    let request
    try {
      if (mode === 'electron') {
        // Register before invoking capture without yielding the click's user activation.
        const requestId = env.dsBotApp.screenShare.prepare()
        if (typeof requestId !== 'string' || requestId === '') {
          failPick(gen)
          return true
        }
        pending.requestId = requestId
      }
      request = env.navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
    } catch (error) {
      if (pending.requestId !== null) cancelRequest(pending.requestId)
      failPick(gen, error)
      return true
    }
    if (mode === 'electron') electronRequest = gen
    if (mode === 'electron') {
      armPickTimer(gen)
      publish({ loadingSources: true, nativeRequestPending: true })
    }
    const finishNativeRequest = () => {
      if (electronRequest !== gen) return
      electronRequest = null
      clearStartupTimer()
      if (!disposed) publish({ nativeRequestPending: false })
    }
    Promise.resolve(request).then((next) => {
      finishNativeRequest()
      if (disposed || generation !== gen || pending?.gen !== gen || pending.cancelled === true) {
        if (pending?.gen === gen) {
          pending = null
          clearPickTimer()
          clearStartupTimer()
        }
        releaseStream(next)
        return
      }
      const sourceName = pending.source?.name || next?.getVideoTracks?.()?.[0]?.label || ''
      const sourceKind = pending.source?.kind || ''
      pending = null
      clearPickTimer()
      clearStartupTimer()
      adoptStream(next, gen, sourceName, sourceKind)
    }, (error) => {
      finishNativeRequest()
      if (pending?.gen === gen && pending.requestId !== null) cancelRequest(pending.requestId)
      failPick(gen, error)
    })
    return true
  }

  const confirmBrowserPick = () => {
    if (!snapshot.confirming || pending === null) return false
    const { gen } = pending
    publish({ confirming: false })
    return requestMedia(gen)
  }

  const onPick = (payload) => {
    if (disposed) return
    if (payload === null || typeof payload !== 'object' || typeof payload.requestId !== 'string') return
    if (pending?.requestId !== payload.requestId || pending.cancelled) {
      cancelRequest(payload.requestId)
      return
    }
    const sources = Array.isArray(payload.sources) ? payload.sources : []
    // Restart the selection deadline once sources arrive so enumeration time (e.g. a
    // Wayland system portal) never truncates the user's time in DS Bot's picker.
    armPickTimer(pending.gen)
    publish({ loadingSources: false, pick: { requestId: payload.requestId, sources } })
    void refreshPermission()
  }

  const choose = async (requestId, sourceId) => {
    const pick = snapshot.pick
    const request = pending
    if (request === null || request.source !== null || pick === null || pick.requestId !== requestId) return false
    const source = pick.sources.find(item => item?.id === sourceId)
    if (!source) return false
    request.source = source
    let ok = false
    try {
      ok = await env.dsBotApp.screenShare.choose(requestId, sourceId)
    } catch {
      ok = false
    }
    if (pending !== request || snapshot.pick !== pick) return ok === true && snapshot.generation === request.gen && stream !== null
    if (ok !== true) {
      cancelRequest(requestId)
      failPick(request.gen)
      return false
    }
    // The main process granted the chosen source: swap the picker timer for a dedicated
    // stream-startup watchdog so a hung Chromium/Wayland portal cannot wedge begin() forever.
    clearPickTimer()
    armStartupTimer(request.gen)
    publish({ pick: null })
    return true
  }

  const cancelPick = () => {
    if (snapshot.confirming) {
      pending = null
      if (snapshot.phase === SCREEN_SHARE_PHASES.PICKING) return stop()
      publish({ confirming: false })
      return true
    }
    if (pending?.requestId == null || (!snapshot.loadingSources && snapshot.pick === null)) return false
    cancelRequest(pending.requestId)
    pending.cancelled = true
    failPick(pending.gen)
    return true
  }

  const pause = () => {
    if (snapshot.phase !== SCREEN_SHARE_PHASES.LIVE || stream === null) return false
    for (const track of stream.getVideoTracks?.() ?? stream.getTracks?.() ?? []) track.enabled = false
    publish({ phase: SCREEN_SHARE_PHASES.PAUSED })
    return true
  }

  const resume = () => {
    if (snapshot.phase !== SCREEN_SHARE_PHASES.PAUSED || stream === null) return false
    for (const track of stream.getVideoTracks?.() ?? stream.getTracks?.() ?? []) track.enabled = true
    publish({ phase: SCREEN_SHARE_PHASES.LIVE })
    return true
  }

  const stop = () => {
    if (snapshot.phase === SCREEN_SHARE_PHASES.IDLE && snapshot.pick === null && snapshot.error === null && pending === null) return false
    generation += 1
    const requestId = pending?.requestId
    pending = null
    clearPickTimer()
    // Native cancellation can race an already granted source. Keep the deadline
    // until Chromium settles, even if this chat is no longer visible.
    if (!disposed && electronRequest !== null && startupTimer === null) armStartupTimer(electronRequest)
    if (requestId != null) cancelRequest(requestId)
    const previous = stream
    stream = null
    releaseStream(previous)
    if (video) {
      try { video.srcObject = null } catch { /* gone */ }
    }
    publish({
      phase: SCREEN_SHARE_PHASES.IDLE,
      chatId: null,
      sessionId: null,
      sourceName: '',
      sourceKind: '',
      generation,
      pick: null,
      confirming: false,
      loadingSources: false,
      error: null,
    })
    return true
  }

  const setContext = (next = {}) => {
    const previous = context
    context = {
      chatId: next.chatId ?? null,
      sessionId: next.sessionId ?? null,
      blocked: Boolean(next.blocked),
    }
    const sameChatRollover = !context.blocked
      && previous.chatId !== null
      && context.chatId === previous.chatId
      && context.sessionId !== null
      && previous.sessionId !== context.sessionId
    if (sameChatRollover) {
      if (snapshot.chatId === context.chatId && snapshot.sessionId !== context.sessionId) {
        publish({ sessionId: context.sessionId })
      }
      return
    }
    const moved = previous.chatId !== context.chatId || previous.sessionId !== context.sessionId
    if (!(context.blocked || moved)) return
    if (snapshot.phase !== SCREEN_SHARE_PHASES.IDLE || pending !== null || snapshot.error !== null) {
      stop()
    }
  }

  const clearError = () => { if (snapshot.error !== null) publish({ error: null }) }

  const dispose = () => {
    disposed = true
    listeners.clear()
    clearStartupTimer()
    stop()
    try { video?.remove?.() } catch { /* gone */ }
    video = null
    try { offPick?.() } catch { /* gone */ }
    offPick = null
    if (onPageHide !== null) {
      try { env.removeEventListener?.('pagehide', onPageHide) } catch { /* gone */ }
      onPageHide = null
    }
  }

  const subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  if (mode === 'electron') {
    try { offPick = env.dsBotApp.screenShare.onPick(onPick) } catch { offPick = null }
  }
  if (typeof env.addEventListener === 'function') {
    onPageHide = () => { stop() }
    try { env.addEventListener('pagehide', onPageHide) } catch { onPageHide = null }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe,
    begin,
    confirmBrowserPick,
    choose,
    cancelPick,
    pause,
    resume,
    stop,
    setContext,
    clearError,
    refreshPermission,
    getStream: () => stream,
    getVideo: () => video,
    dispose,
  }
}
