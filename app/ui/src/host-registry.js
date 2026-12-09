// HostRegistry for the unified root terminal: manages local + remote tree host transports,
// `<hostPath>:<id>` composite Bot/Group/Approval/Question identifiers, prefix stripping
// before remote RPC dispatch, and root-only host-grouped sidebar sections.

export function normalizeHostPath(rawPath) {
  if (Array.isArray(rawPath)) {
    const clean = rawPath.map(s => String(s ?? '').trim()).filter(Boolean)
    if (clean.length === 0) return 'root'
    if (clean[0] !== 'root') clean.unshift('root')
    return clean.join('/')
  }
  const text = String(rawPath ?? '').trim().replace(/^\/+|\/+$/g, '')
  if (text === '' || text === 'root') return 'root'
  return text.startsWith('root/') ? text : `root/${text}`
}

export function formatCompositeHostId(hostPath, bareId) {
  const id = String(bareId ?? '')
  if (id === '') return ''
  const norm = normalizeHostPath(hostPath)
  if (norm === 'root') return id
  if (id.startsWith(`${norm}:`)) return id
  return `${norm}:${id}`
}

export function parseCompositeHostId(rawId) {
  const text = typeof rawId === 'string' ? rawId : String(rawId ?? '')
  if (!text.startsWith('root/')) {
    if (text.startsWith('root:')) {
      const bare = text.slice(5)
      return { hostPath: 'root', isRemote: false, bareId: bare, compositeId: bare }
    }
    return { hostPath: 'root', isRemote: false, bareId: text, compositeId: text }
  }
  const colon = text.indexOf(':')
  if (colon <= 5) {
    return { hostPath: 'root', isRemote: false, bareId: text, compositeId: text }
  }
  const hostPath = normalizeHostPath(text.slice(0, colon))
  const bareId = text.slice(colon + 1)
  return {
    hostPath,
    isRemote: hostPath !== 'root',
    bareId,
    compositeId: `${hostPath}:${bareId}`,
  }
}

const SCALAR_ID_KEYS = [
  'id',
  'botId',
  'roomId',
  'sessionId',
  'parentSessionId',
  'parent',
  'target',
  'admin',
  'a',
  'b',
]

const ARRAY_ID_KEYS = ['members', 'add', 'remove']

function invalidPayloadError(message) {
  return Object.assign(new Error(message), { code: 'bot/invalid' })
}

export function stripHostPrefixFromPayload(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { hostPath: 'root', strippedPayload: payload }
  }
  let detectedHost = typeof payload.hostPath === 'string' ? normalizeHostPath(payload.hostPath) : null
  const copy = { ...payload }
  delete copy.hostPath

  const bindHost = (candidateHost) => {
    if (detectedHost === null) {
      detectedHost = candidateHost
      return
    }
    if (detectedHost !== candidateHost) {
      throw invalidPayloadError(`Cross-host payload targets multiple machines ("${detectedHost}" vs "${candidateHost}")`)
    }
  }

  for (const key of SCALAR_ID_KEYS) {
    if (typeof copy[key] === 'string' && !copy[key].startsWith('tree-host:')) {
      const parsed = parseCompositeHostId(copy[key])
      if (parsed.isRemote) {
        bindHost(parsed.hostPath)
        copy[key] = parsed.bareId
      } else if (copy[key].startsWith('root:')) {
        bindHost('root')
        copy[key] = parsed.bareId
      }
    }
  }

  for (const listKey of ARRAY_ID_KEYS) {
    if (Array.isArray(copy[listKey])) {
      copy[listKey] = copy[listKey].map((item) => {
        if (typeof item !== 'string') return item
        const parsed = parseCompositeHostId(item)
        if (parsed.isRemote) {
          bindHost(parsed.hostPath)
          return parsed.bareId
        }
        if (item.startsWith('root:')) {
          bindHost('root')
          return parsed.bareId
        }
        return item
      })
    }
  }

  return { hostPath: detectedHost ?? 'root', strippedPayload: copy }
}

export function hostSectionLabel(host) {
  const title = host.hostName || host.routeId || host.pathKey
  if (!host.online) return `${title} · ○ offline`
  const modeBadge = host.transport === 'direct' ? '● direct' : '◌ relay'
  return `${title} · ${modeBadge}`
}

export function namespaceRemoteHostSummary(host, { collapsedOverride } = {}) {
  const hostPath = normalizeHostPath(host.pathKey ?? host.path)
  const sectionId = `tree-host:${hostPath}`
  const bots = (Array.isArray(host.bots) ? host.bots : []).map((bot) => {
    const cid = formatCompositeHostId(hostPath, bot.id)
    return {
      ...bot,
      id: cid,
      sessionId: formatCompositeHostId(hostPath, bot.sessionId ?? bot.id),
      ...(Array.isArray(bot.parts) ? { parts: bot.parts.map(p => formatCompositeHostId(hostPath, p)) } : {}),
      sectionId,
      hostPath,
      hostOnline: Boolean(host.online),
      hostTransport: host.transport || 'relay',
    }
  })
  const rooms = (Array.isArray(host.rooms) ? host.rooms : [])
    .filter(room => room && room.named !== false)
    .map((room) => {
      const cid = formatCompositeHostId(hostPath, room.id)
      return {
        ...room,
        named: true,
        id: cid,
        sessionId: formatCompositeHostId(hostPath, room.sessionId ?? room.id),
        ...(room.admin ? { admin: formatCompositeHostId(hostPath, room.admin) } : {}),
        members: Array.isArray(room.members)
          ? room.members.map(m => formatCompositeHostId(hostPath, m))
          : [],
        sectionId,
        hostPath,
        hostOnline: Boolean(host.online),
        hostTransport: host.transport || 'relay',
      }
    })
  const section = {
    id: sectionId,
    name: hostSectionLabel(host),
    collapsed: typeof collapsedOverride === 'boolean' ? collapsedOverride : !host.online,
    treeHost: {
      hostPath,
      routeId: host.routeId,
      online: Boolean(host.online),
      transport: host.transport || 'relay',
    },
  }
  return { section, bots, rooms }
}

function isDirectTransportFailure(error) {
  if (!error) return true
  const code = typeof error.code === 'string' ? error.code : ''
  if (code.startsWith('bot/')) return false
  return true
}

export function createHostRegistry({ localTransport, customRemoteCaller } = {}) {
  if (!localTransport || typeof localTransport.call !== 'function') {
    throw new Error('createHostRegistry requires a localTransport with call()')
  }

  let latestTopology = { mode: 'standalone', routeId: null, hosts: [] }
  const directTransports = new Map() // hostPath -> { call(endpoint, payload), transport: 'direct' }
  const collapsedHostSections = new Map() // `tree-host:<path>` -> boolean

  let cachedFullLocalState = null
  let lastKnownLocalRevision = null
  let currentSyntheticRevision = null
  let lastTopoFingerprint = ''
  let topoEpoch = 0

  const registerDirectHostTransport = (hostPath, transport) => {
    const norm = normalizeHostPath(hostPath)
    if (norm === 'root') return () => {}
    directTransports.set(norm, transport)
    return () => {
      if (directTransports.get(norm) === transport) directTransports.delete(norm)
    }
  }

  const getTopology = () => latestTopology
  const setTopology = (topo) => {
    if (topo && typeof topo === 'object') {
      latestTopology = {
        mode: topo.mode ?? 'standalone',
        routeId: topo.routeId ?? null,
        hosts: Array.isArray(topo.hosts)
          ? topo.hosts.map((h) => {
              const hp = normalizeHostPath(h.pathKey ?? h.path)
              return {
                ...h,
                pathKey: hp,
                transport: directTransports.has(hp) ? 'direct' : (h.transport || 'relay'),
              }
            })
          : [],
      }
    }
    return latestTopology
  }

  const refreshTopology = async () => {
    try {
      const topo = await localTransport.call('tree-topology', {})
      return setTopology(topo)
    } catch {
      return latestTopology
    }
  }

  const fingerprintTopology = (topo) => {
    if (topo?.mode !== 'root' || !Array.isArray(topo.hosts) || topo.hosts.length === 0) return ''
    return JSON.stringify({
      hosts: topo.hosts.map((h) => {
        const hp = normalizeHostPath(h.pathKey ?? h.path)
        return {
          p: hp,
          o: Boolean(h.online),
          t: directTransports.has(hp) ? 'direct' : (h.transport || 'relay'),
          n: h.hostName ?? '',
          b: h.bots ?? [],
          r: h.rooms ?? [],
        }
      }),
      folds: [...collapsedHostSections.entries()],
    })
  }

  const mergeTeamState = (localState, topology = latestTopology) => {
    if (!localState || typeof localState !== 'object') return localState
    // Only the root host renders the multi-machine tree ("机器 -> Bot / 群");
    // standalone and adopted node terminals render only their own local team.
    if (topology?.mode !== 'root' || !Array.isArray(topology.hosts) || topology.hosts.length === 0) {
      return localState
    }

    const baseSections = Array.isArray(localState.sections)
      ? localState.sections.filter(s => !String(s?.id ?? '').startsWith('tree-host:'))
      : []
    const localHostSectionId = 'tree-host:root'
    const localHostLabel = `${localState.hostName || 'This Machine'} · ● local`
    const localBots = (Array.isArray(localState.bots) ? localState.bots : []).map(bot => (
      bot.sectionId ? bot : { ...bot, sectionId: localHostSectionId, hostPath: 'root' }
    ))
    const localRooms = (Array.isArray(localState.rooms) ? localState.rooms : []).map(room => (
      room.sectionId ? room : { ...room, sectionId: localHostSectionId, hostPath: 'root' }
    ))

    const remoteSections = []
    const remoteBots = []
    const remoteRooms = []

    for (const host of topology.hosts) {
      const hp = normalizeHostPath(host.pathKey ?? host.path)
      const effectiveHost = directTransports.has(hp)
        ? { ...host, transport: 'direct' }
        : host
      const sectionId = `tree-host:${hp}`
      const namespaced = namespaceRemoteHostSummary(effectiveHost, {
        collapsedOverride: collapsedHostSections.get(sectionId),
      })
      remoteSections.push(namespaced.section)
      remoteBots.push(...namespaced.bots)
      remoteRooms.push(...namespaced.rooms)
    }

    return {
      ...localState,
      treeTopology: topology,
      sections: [
        {
          id: localHostSectionId,
          name: localHostLabel,
          collapsed: collapsedHostSections.get(localHostSectionId) === true,
          treeHost: { hostPath: 'root', routeId: 'root', online: true, transport: 'local' },
        },
        ...baseSections,
        ...remoteSections,
      ],
      bots: [...localBots, ...remoteBots],
      rooms: [...localRooms, ...remoteRooms],
    }
  }

  const nextSyntheticRevision = (baseRev) => {
    const numericBase = Number.isSafeInteger(baseRev) && baseRev >= 0 ? baseRev : 0
    const candidate = numericBase * 1_000_000 + (topoEpoch % 1_000_000)
    currentSyntheticRevision = currentSyntheticRevision !== null && candidate <= currentSyntheticRevision
      ? currentSyntheticRevision + 1
      : candidate
    return currentSyntheticRevision
  }

  const call = async (endpoint, payload = {}, signal) => {
    if (endpoint === 'state') {
      const outgoingPayload = (
        payload
        && typeof payload === 'object'
        && currentSyntheticRevision !== null
        && payload.since === currentSyntheticRevision
        && lastKnownLocalRevision !== null
      )
        ? { ...payload, since: lastKnownLocalRevision }
        : payload

      const [rawLocalState, topo] = await Promise.all([
        localTransport.call('state', outgoingPayload, signal),
        refreshTopology(),
      ])

      if (!rawLocalState || typeof rawLocalState !== 'object') return rawLocalState

      const hasRootHosts = topo?.mode === 'root' && Array.isArray(topo.hosts) && topo.hosts.length > 0
      if (!hasRootHosts) {
        if (lastTopoFingerprint !== '') {
          lastTopoFingerprint = ''
          currentSyntheticRevision = null
          if (rawLocalState.unchanged === true) {
            const fresh = await localTransport.call('state', { ...(payload ?? {}), since: -1 }, signal)
            cachedFullLocalState = fresh
            if (Number.isSafeInteger(fresh?.revision)) lastKnownLocalRevision = fresh.revision
            return fresh
          }
        }
        if (rawLocalState.unchanged !== true) {
          cachedFullLocalState = rawLocalState
          if (Number.isSafeInteger(rawLocalState.revision)) lastKnownLocalRevision = rawLocalState.revision
        }
        return rawLocalState
      }

      const fp = fingerprintTopology(topo)
      const topoChanged = fp !== lastTopoFingerprint

      if (rawLocalState.unchanged === true && !topoChanged && currentSyntheticRevision !== null) {
        return {
          ...rawLocalState,
          revision: currentSyntheticRevision,
        }
      }

      let baseFull = rawLocalState
      if (rawLocalState.unchanged === true) {
        if (cachedFullLocalState) {
          baseFull = { ...cachedFullLocalState, ...rawLocalState }
          delete baseFull.unchanged
        } else {
          baseFull = await localTransport.call('state', { ...(payload ?? {}), since: -1 }, signal)
        }
      }

      cachedFullLocalState = baseFull
      if (Number.isSafeInteger(baseFull?.revision)) {
        lastKnownLocalRevision = baseFull.revision
      }
      if (topoChanged) {
        lastTopoFingerprint = fp
        topoEpoch += 1
      }
      const merged = mergeTeamState(baseFull, topo)
      delete merged.unchanged
      if (Number.isSafeInteger(baseFull?.revision)) {
        merged.revision = nextSyntheticRevision(baseFull.revision)
      }
      return merged
    }

    // Virtual host section actions stay client-side so local `roster.js` never receives unknown `tree-host:*` IDs.
    if (endpoint === 'section-save' && typeof payload?.id === 'string' && payload.id.startsWith('tree-host:')) {
      collapsedHostSections.set(payload.id, Boolean(payload.collapsed))
      return { id: payload.id, collapsed: Boolean(payload.collapsed) }
    }
    if (endpoint === 'section-delete' && typeof payload?.id === 'string' && payload.id.startsWith('tree-host:')) {
      throw Object.assign(new Error('Host tree sections cannot be deleted'), { code: 'bot/refused' })
    }
    if (endpoint === 'section-order' && Array.isArray(payload?.ids)) {
      const localIds = payload.ids.filter(id => typeof id === 'string' && !id.startsWith('tree-host:'))
      if (localIds.length === 0) return true
      return await localTransport.call(endpoint, { ...payload, ids: localIds }, signal)
    }

    const { hostPath, strippedPayload } = stripHostPrefixFromPayload(payload)
    if (hostPath === 'root') {
      return await localTransport.call(endpoint, strippedPayload, signal)
    }

    // Prefer an active direct upgraded transport if present (PR 7), falling back to tree relay ONLY on transport drops!
    const direct = directTransports.get(hostPath)
    if (direct && typeof direct.call === 'function') {
      try {
        return await direct.call(endpoint, strippedPayload, signal)
      } catch (error) {
        if (!isDirectTransportFailure(error)) throw error
        directTransports.delete(hostPath)
      }
    }

    if (typeof customRemoteCaller === 'function') {
      return await customRemoteCaller(hostPath, endpoint, strippedPayload, signal)
    }
    return await localTransport.call('tree-rpc', {
      path: hostPath,
      endpoint,
      payload: strippedPayload,
    }, signal)
  }

  const hydrateInitialState = async (rawLocalState) => {
    if (!rawLocalState || typeof rawLocalState !== 'object') return rawLocalState
    if (rawLocalState.unchanged === true && !cachedFullLocalState) {
      return await call('state', { since: -1 })
    }
    const topo = await refreshTopology()
    cachedFullLocalState = rawLocalState
    if (Number.isSafeInteger(rawLocalState.revision)) {
      lastKnownLocalRevision = rawLocalState.revision
    }
    if (topo?.mode !== 'root' || !Array.isArray(topo.hosts) || topo.hosts.length === 0) {
      return rawLocalState
    }
    lastTopoFingerprint = fingerprintTopology(topo)
    topoEpoch += 1
    const merged = mergeTeamState(rawLocalState, topo)
    delete merged.unchanged
    if (Number.isSafeInteger(rawLocalState.revision)) {
      merged.revision = nextSyntheticRevision(rawLocalState.revision)
    }
    return merged
  }

  return {
    call,
    hydrateInitialState,
    getTopology,
    setTopology,
    refreshTopology,
    mergeTeamState,
    registerDirectHostTransport,
    openFeed: localTransport.openFeed,
    openSessionFollow: localTransport.openSessionFollow,
  }
}
