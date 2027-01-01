// Desktop-only lazy proxy for `ds-bot/src/client/bot-browsers.js` so Bot browser
// webview plumbing stays out of the cold-start eager JS bundle and loads on demand
// after roster hydration or on the first user/host browser action.
import { STORAGE } from '../../../../ds-bot/src/client/storage.js'
import { createChunkLoader } from '../retryable-lazy.js'

export { blockedAddress, browserAddress } from 'ds-bot/browser-url-policy'

const loadBotBrowsersChunk = createChunkLoader(
  () => import('../../../../ds-bot/src/client/bot-browsers.js'),
  /\/bot-browsers(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedModule = null
let inflightModule = null
let loadAttempt = 0

function loadBotBrowsersModule() {
  if (cachedModule !== null) return Promise.resolve(cachedModule)
  if (inflightModule === null) {
    const attempt = loadAttempt
    inflightModule = loadBotBrowsersChunk(attempt)
      .catch(() => loadBotBrowsersChunk(attempt + 1))
      .then((mod) => {
        cachedModule = mod
        return mod
      })
      .catch((err) => {
        loadAttempt = attempt + 2
        throw err
      })
      .finally(() => {
        inflightModule = null
      })
  }
  return inflightModule
}

export function createBotBrowsers(options) {
  const { createSource } = options
  const tabs = createSource({})
  const pages = createSource({})
  const holds = createSource({})
  let real = null
  let initPromise = null
  let disposed = false
  let detachMirrors = null
  let hasPendingHolds = false
  let pendingHolds = null
  let pendingRetainIds = null
  let retainSeq = 0
  // Bots this window saw on the team while the real module was still cold. A deleted
  // Bot must lose its tabs and on-disk logins even when the browser feature is off and
  // nothing ever pulled the chunk in, so the cold proxy tracks them like the real one.
  const coldSeen = new Set()
  const storage = options?.storage === undefined ? globalThis.localStorage : options.storage
  // Bot ids with a saved tab strip (the real module's persisted `STORAGE.browsers` map).
  const savedBotIds = () => {
    try {
      const value = JSON.parse(storage?.getItem(STORAGE.browsers) ?? '{}')
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : []
    } catch {
      return []
    }
  }
  const pendingOps = []
  const preViewBuffer = []
  const readyListeners = new Set()
  let activeViewListener = null
  let offPreViews = null

  const notifyReady = () => {
    for (const listener of [...readyListeners]) {
      try { listener() } catch { /* listener failure */ }
    }
  }

  const ensureReal = () => {
    if (disposed) return Promise.resolve(null)
    if (real !== null) return Promise.resolve(real)
    if (initPromise === null) {
      initPromise = loadBotBrowsersModule()
        .then((mod) => {
          if (disposed) return null
          let deferredReplay = null
          // Plain two-level copies, never prototype-chain writes: the real Electron
          // contextBridge deeply freezes `bridge` and `bridge.views`, and assigning a
          // `subscribe` own property through an inherited read-only one throws TypeError.
          const realOptions = offPreViews !== null && options?.bridge?.views
            ? {
                ...options,
                bridge: {
                  ...options.bridge,
                  views: {
                    ...options.bridge.views,
                    subscribe(listener) {
                      if (typeof listener !== 'function') return () => {}
                      let unsubscribed = false
                      deferredReplay = () => {
                        if (disposed || unsubscribed) return
                        activeViewListener = listener
                        while (preViewBuffer.length > 0 && !disposed && activeViewListener === listener) {
                          const change = preViewBuffer.shift()
                          try { listener(change) } catch (error) { console.error('DS Bot: a browser view listener failed', error) }
                        }
                      }
                      return () => {
                        unsubscribed = true
                        if (activeViewListener === listener) activeViewListener = null
                        offPreViews?.()
                        offPreViews = null
                      }
                    },
                  },
                },
              }
            : options
          const next = mod.createBotBrowsers(realOptions)
          real = next
          const live = () => !disposed && real === next
          if (hasPendingHolds) next.setHolds(pendingHolds)
          tabs.set(next.tabs.getSnapshot())
          pages.set(next.pages.getSnapshot())
          holds.set(next.holds.getSnapshot())
          const offTabs = next.tabs.subscribe(() => { if (real === next) tabs.set(next.tabs.getSnapshot()) })
          const offPages = next.pages.subscribe(() => { if (real === next) pages.set(next.pages.getSnapshot()) })
          const offHolds = next.holds.subscribe(() => { if (real === next) holds.set(next.holds.getSnapshot()) })
          detachMirrors = () => { offTabs(); offPages(); offHolds() }
          // Native events buffered during cold start go first, so nothing that runs
          // later (retain, deferred ops, onReady listeners) sees a pre-replay state.
          deferredReplay?.()
          if (live() && pendingRetainIds !== null) {
            const ids = pendingRetainIds
            const seenCold = [...coldSeen]
            const seq = retainSeq
            pendingRetainIds = null
            coldSeen.clear()
            // Seed the real module's own seen-set with every Bot the cold proxy saw, then
            // retain the live roster: Bots deleted while cold are forgotten exactly once.
            // If a newer retain() landed before this settles, do not overwrite it with stale ids.
            void Promise.resolve(next.retain([...ids, ...seenCold]))
              .then(() => (real === next && retainSeq === seq ? next.retain(ids) : undefined))
              .catch(() => {})
          }
          while (pendingOps.length > 0 && live()) {
            const op = pendingOps.shift()
            try { op.fn(next) } catch { /* best-effort deferred op */ }
          }
          // dispose() ran during init (from a replayed event or a deferred op) and already
          // tore this instance down: never hand it out or announce it.
          if (!live()) return null
          notifyReady()
          return live() ? next : null
        })
        .catch((err) => {
          const failed = pendingOps.splice(0, pendingOps.length)
          for (const op of failed) {
            try { op.onError?.(err) } catch { /* ignore */ }
          }
          initPromise = null
          throw err
        })
    }
    // A caller resuming after the load must not get an instance disposed meanwhile.
    return initPromise.then(inst => (inst !== null && !disposed && real === inst ? inst : null))
  }

  // Subscribe immediately at proxy creation so native browser view events fired
  // during cold start (preload does not replay past events) are buffered in order
  // and handed off cleanly once the real bot-browsers module initializes.
  if (typeof options?.bridge?.views?.subscribe === 'function') {
    offPreViews = options.bridge.views.subscribe((change) => {
      if (disposed) return
      if (activeViewListener !== null) {
        try { activeViewListener(change) } catch (error) { console.error('DS Bot: a browser view listener failed', error) }
        return
      }
      if (change?.type === 'closed' && change.tabId) {
        // Compress intermediate events of the same tab away, but always keep the final
        // `closed` event: the real module must see it so the tab is also removed from
        // the persisted strip entries that have not been restored into live state yet
        // (otherwise a tab closed during cold start comes back on the next restore).
        for (let i = preViewBuffer.length - 1; i >= 0; i -= 1) {
          if (preViewBuffer[i]?.tabId === change.tabId) preViewBuffer.splice(i, 1)
        }
        preViewBuffer.push(change)
      } else {
        preViewBuffer.push(change)
      }
      void ensureReal().catch(() => {})
    })
  }

  const whenReady = (fn, onError = null) => {
    if (disposed) return
    if (real !== null) {
      fn(real)
      return
    }
    pendingOps.push({ fn, onError })
    void ensureReal().catch(() => {})
  }

  const runVoid = (fn) => {
    if (disposed) return
    if (real !== null) {
      fn(real)
      return
    }
    pendingOps.push({ fn, onError: null })
    void ensureReal().catch(() => {})
  }

  const onReal = (fn, fallback) => ensureReal().then(inst => (inst ? fn(inst) : fallback))

  return {
    tabs,
    pages,
    holds,
    ready: ensureReal,
    whenReady,
    ensureReal,
    // Fires each time the real module instance becomes usable, including the recovery
    // after a failed first load: serveBrowserReads re-arms its host poll from this.
    onReady: (listener) => {
      if (typeof listener !== 'function' || disposed) return () => {}
      readyListeners.add(listener)
      return () => { readyListeners.delete(listener) }
    },
    ensureTabs: (botId) => { runVoid(inst => inst.ensureTabs(botId)) },
    openTab: (botId) => {
      if (real !== null) return real.openTab(botId)
      runVoid(inst => inst.openTab(botId))
      return null
    },
    closeTab: (...args) => onReal(inst => inst.closeTab(...args)),
    activate: (botId, tabId) => { runVoid(inst => inst.activate(botId, tabId)) },
    show: (tabId, box) => { runVoid(inst => inst.show(tabId, box)) },
    navigate: (...args) => onReal(inst => inst.navigate(...args), false),
    command: (...args) => onReal(inst => inst.command(...args)),
    focus: tabId => onReal(inst => inst.focus(tabId)),
    execute: (...args) => onReal(inst => inst.execute(...args)),
    setPreview: (...args) => onReal(inst => inst.setPreview(...args)),
    clearConsoleErrors: (tabId) => { runVoid(inst => inst.clearConsoleErrors(tabId)) },
    openUrlResult: (opts) => onReal(inst => inst.openUrlResult(opts), { ok: false, error: 'This Bot has no browser panel here.' }),
    openPages: () => (real !== null ? real.openPages() : {}),
    read: (...args) => onReal(inst => inst.read(...args)),
    list: (...args) => onReal(inst => inst.list(...args)),
    setHolds: (next) => {
      pendingHolds = next
      hasPendingHolds = true
      if (real !== null) real.setHolds(next)
      else holds.set(next && typeof next === 'object' ? next : {})
    },
    retain: (ids) => {
      retainSeq += 1
      if (real !== null) return real.retain(ids)
      if (disposed) return Promise.resolve()
      pendingRetainIds = ids
      const keep = new Set(ids)
      const known = new Set([...coldSeen, ...savedBotIds()])
      for (const botId of keep) coldSeen.add(botId)
      // A Bot gone from the team that this window saw, or that left a saved strip from an
      // earlier run, needs the real module to close its tabs and drop its logins.
      if ([...known].some(botId => !keep.has(botId))) void ensureReal().catch(() => {})
      return Promise.resolve()
    },
    dispose: () => {
      disposed = true
      preViewBuffer.length = 0
      activeViewListener = null
      readyListeners.clear()
      offPreViews?.()
      offPreViews = null
      const cancelled = pendingOps.splice(0, pendingOps.length)
      for (const op of cancelled) {
        try { op.onError?.(new Error('Disposed')) } catch { /* ignore */ }
      }
      pendingRetainIds = null
      coldSeen.clear()
      detachMirrors?.()
      detachMirrors = null
      const current = real
      real = null
      current?.dispose()
    },
  }
}

export function serveBrowserReads({ browsers, post, loadModule = loadBotBrowsersModule, retryMs = 1000, ...rest }) {
  let stopped = false
  let stopReal = null
  let arming = false
  let retryTimer = null
  let failures = 0
  // A failed first module/ensureReal load must not silence host polling for the rest
  // of the session: re-arm when the browsers proxy later recovers (any user or host
  // action that pulls the chunk in), and back off on a timer so a cold start with a
  // transient chunk failure heals without any interaction at all.
  const offReady = typeof browsers?.onReady === 'function'
    ? browsers.onReady(() => {
      if (stopped || stopReal !== null || arming) return
      arm()
    })
    : null
  const scheduleRetry = () => {
    if (stopped || retryTimer !== null) return
    failures += 1
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (!stopped && stopReal === null && !arming) arm()
    }, Math.min(15_000, retryMs * 2 ** Math.min(failures, 4)))
    retryTimer.unref?.()
  }
  function arm() {
    if (stopped || arming || stopReal !== null) return
    arming = true
    void Promise.all([
      loadModule(),
      typeof browsers?.ensureReal === 'function' ? browsers.ensureReal() : Promise.resolve(browsers),
    ]).then(([mod, real]) => {
      if (stopped || !real) return
      if (stopReal !== null) return
      const target = browsers?.openUrl !== undefined ? { ...real, openUrl: browsers.openUrl } : real
      failures = 0
      const stopper = mod.serveBrowserReads({ ...rest, browsers: target, post })
      if (stopped) {
        // stop() ran while this arm was settling: never leak a live host poll.
        stopper?.()
        return
      }
      stopReal = stopper
    }).catch(() => {
      scheduleRetry()
    }).finally(() => {
      arming = false
    })
  }
  arm()
  return () => {
    stopped = true
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    offReady?.()
    stopReal?.()
    stopReal = null
  }
}
