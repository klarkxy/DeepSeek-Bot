// Pure state & polling model for the root terminal's Host Switcher.
// Keeps zero React/DOM dependencies so unit and integration tests run directly in Node.
import {
  getActiveHostPath,
  normalizeHostPath,
  setActiveHostPath,
  setTreeRootMode,
  subscribeActiveHost,
} from './active-host.js'

function nonNegativeInt(val) {
  return Number.isSafeInteger(val) && val >= 0 ? val : 0
}

export function buildHostSwitcherSnapshot(topology, activePathInput = getActiveHostPath()) {
  const activeHostPath = normalizeHostPath(activePathInput)
  if (!topology || topology.mode !== 'root') {
    return {
      mode: topology?.mode ?? 'standalone',
      activeHostPath: 'root',
      activeHost: null,
      hosts: [],
      otherPendingCount: 0,
      otherRunningCount: 0,
    }
  }

  const localRaw = topology.localHost ?? {}
  const localEntry = {
    hostPath: 'root',
    routeId: 'root',
    hostName: typeof localRaw.hostName === 'string' && localRaw.hostName.trim() !== '' ? localRaw.hostName.trim() : 'root',
    isLocal: true,
    depth: 0,
    online: true,
    transport: 'local',
    pendingCount: nonNegativeInt(localRaw.pendingCount),
    runningCount: nonNegativeInt(localRaw.runningCount),
    botCount: nonNegativeInt(localRaw.botCount),
    roomCount: nonNegativeInt(localRaw.roomCount),
  }

  const remoteEntries = []
  for (const item of Array.isArray(topology.hosts) ? topology.hosts : []) {
    if (!item || typeof item.pathKey !== 'string') continue
    const hostPath = normalizeHostPath(item.pathKey)
    if (hostPath === 'root') continue
    const online = Boolean(item.online)
    const transport = !online ? 'offline' : (item.transport === 'direct' ? 'direct' : 'relay')
    const depth = Array.isArray(item.path) ? Math.max(1, item.path.length - 1) : Math.max(1, hostPath.split('/').length - 1)
    const fallbackBots = Array.isArray(item.bots) ? item.bots.filter(b => !b?.hidden).length : 0
    const fallbackRooms = Array.isArray(item.rooms) ? item.rooms.length : 0
    remoteEntries.push({
      hostPath,
      routeId: item.routeId ?? hostPath.split('/').pop(),
      hostName: typeof item.hostName === 'string' && item.hostName.trim() !== '' ? item.hostName.trim() : (item.routeId ?? hostPath),
      isLocal: false,
      depth,
      online,
      transport,
      pendingCount: nonNegativeInt(item.pendingCount),
      runningCount: nonNegativeInt(item.runningCount),
      botCount: Number.isSafeInteger(item.botCount) ? item.botCount : fallbackBots,
      roomCount: Number.isSafeInteger(item.roomCount) ? item.roomCount : fallbackRooms,
    })
  }

  const hosts = [localEntry, ...remoteEntries]
  const activeHost = hosts.find(h => h.hostPath === activeHostPath) ?? localEntry
  let otherPendingCount = 0
  let otherRunningCount = 0
  for (const h of hosts) {
    if (h.hostPath === activeHost.hostPath) continue
    otherPendingCount += h.pendingCount
    otherRunningCount += h.runningCount
  }

  return {
    mode: 'root',
    activeHostPath: activeHost.hostPath,
    activeHost,
    hosts,
    otherPendingCount,
    otherRunningCount,
  }
}

export function createHostSwitcherController({
  callLocal,
  pollIntervalMs = 3_500,
  autoRevertRemovedHost = true,
} = {}) {
  if (typeof callLocal !== 'function') {
    throw new Error('createHostSwitcherController requires callLocal(endpoint, payload)')
  }

  let lastTopology = null
  let snapshot = buildHostSwitcherSnapshot(null, getActiveHostPath())
  let timer = null
  let started = false
  let inFlight = null
  const listeners = new Set()

  const emit = () => {
    for (const fn of [...listeners]) {
      try { fn(snapshot) } catch {}
    }
  }

  const recompute = () => {
    const currentActive = getActiveHostPath()
    if (
      autoRevertRemovedHost
      && lastTopology?.mode === 'root'
      && currentActive !== 'root'
      && !(Array.isArray(lastTopology.hosts) && lastTopology.hosts.some(h => normalizeHostPath(h?.pathKey) === currentActive))
    ) {
      setActiveHostPath('root')
      return
    }
    snapshot = buildHostSwitcherSnapshot(lastTopology, currentActive)
    emit()
  }

  async function refresh() {
    if (inFlight) return await inFlight
    inFlight = (async () => {
      try {
        const topo = await callLocal('tree-topology', {})
        lastTopology = topo
        setTreeRootMode(topo?.mode === 'root')
        recompute()
        return snapshot
      } finally {
        inFlight = null
      }
    })()
    return await inFlight
  }

  function selectHost(nextHostPath) {
    const norm = normalizeHostPath(nextHostPath)
    if (lastTopology?.mode === 'root' && norm !== 'root') {
      const target = snapshot.hosts.find(h => h.hostPath === norm)
      if (!target) {
        throw Object.assign(new Error(`Unknown tree host "${norm}"`), { code: 'bot/not-found' })
      }
      if (!target.online) {
        throw Object.assign(new Error(`Host "${target.hostName}" is currently offline`), { code: 'bot/offline' })
      }
    }
    setActiveHostPath(norm)
    return snapshot
  }

  function start() {
    if (started) return stop
    started = true
    const unsubActive = subscribeActiveHost(() => {
      recompute()
    })
    void refresh().catch(() => {})
    if (pollIntervalMs > 0) {
      timer = setInterval(() => {
        void refresh().catch(() => {})
      }, pollIntervalMs)
      timer.unref?.()
    }
    return () => {
      started = false
      unsubActive()
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
  }

  function stop() {
    started = false
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    refresh,
    selectHost,
    start,
    stop,
  }
}
