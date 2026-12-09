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

const ID_FIELD_KEYS = ['id', 'botId', 'roomId', 'sessionId', 'target', 'admin']

export function stripHostPrefixFromPayload(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { hostPath: 'root', strippedPayload: payload }
  }
  let detectedHost = typeof payload.hostPath === 'string' ? normalizeHostPath(payload.hostPath) : 'root'
  const copy = { ...payload }
  delete copy.hostPath

  for (const key of ID_FIELD_KEYS) {
    if (typeof copy[key] === 'string') {
      const parsed = parseCompositeHostId(copy[key])
      if (parsed.isRemote) {
        if (detectedHost === 'root') detectedHost = parsed.hostPath
        copy[key] = parsed.bareId
      }
    }
  }
  if (Array.isArray(copy.members)) {
    copy.members = copy.members.map((member) => {
      if (typeof member !== 'string') return member
      const parsed = parseCompositeHostId(member)
      if (parsed.isRemote) {
        if (detectedHost === 'root') detectedHost = parsed.hostPath
        return parsed.bareId
      }
      return member
    })
  }
  return { hostPath: detectedHost, strippedPayload: copy }
}

export function hostSectionLabel(host) {
  const title = host.hostName || host.routeId || host.pathKey
  if (!host.online) return `${title} · ○ offline`
  const modeBadge = host.transport === 'direct' ? '● direct' : '● relay'
  return `${title} · ${modeBadge}`
}

export function namespaceRemoteHostSummary(host) {
  const hostPath = normalizeHostPath(host.pathKey ?? host.path)
  const sectionId = `tree-host:${hostPath}`
  const bots = (Array.isArray(host.bots) ? host.bots : []).map((bot) => {
    const cid = formatCompositeHostId(hostPath, bot.id)
    return {
      ...bot,
      id: cid,
      sessionId: formatCompositeHostId(hostPath, bot.sessionId ?? bot.id),
      sectionId,
      hostPath,
      hostOnline: Boolean(host.online),
      hostTransport: host.transport || 'relay',
    }
  })
  const rooms = (Array.isArray(host.rooms) ? host.rooms : []).map((room) => {
    const cid = formatCompositeHostId(hostPath, room.id)
    return {
      ...room,
      id: cid,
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
    collapsed: !host.online,
    treeHost: {
      hostPath,
      routeId: host.routeId,
      online: Boolean(host.online),
      transport: host.transport || 'relay',
    },
  }
  return { section, bots, rooms }
}

export function createHostRegistry({ localTransport, customRemoteCaller } = {}) {
  if (!localTransport || typeof localTransport.call !== 'function') {
    throw new Error('createHostRegistry requires a localTransport with call()')
  }

  let latestTopology = { mode: 'standalone', routeId: null, hosts: [] }
  const directTransports = new Map() // hostPath -> { call(endpoint, payload), transport: 'direct' }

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
      const namespaced = namespaceRemoteHostSummary(effectiveHost)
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
          collapsed: false,
          treeHost: { hostPath: 'root', routeId: 'root', online: true, transport: 'local' },
        },
        ...baseSections,
        ...remoteSections,
      ],
      bots: [...localBots, ...remoteBots],
      rooms: [...localRooms, ...remoteRooms],
    }
  }

  const call = async (endpoint, payload = {}, signal) => {
    if (endpoint === 'state') {
      const [localState, topo] = await Promise.all([
        localTransport.call('state', payload, signal),
        refreshTopology(),
      ])
      return mergeTeamState(localState, topo)
    }

    const { hostPath, strippedPayload } = stripHostPrefixFromPayload(payload)
    if (hostPath === 'root') {
      return await localTransport.call(endpoint, payload, signal)
    }

    // Prefer an active direct upgraded transport if present (PR 7), falling back seamlessly to tree relay!
    const direct = directTransports.get(hostPath)
    if (direct && typeof direct.call === 'function') {
      try {
        return await direct.call(endpoint, strippedPayload, signal)
      } catch {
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

  return {
    call,
    getTopology,
    setTopology,
    refreshTopology,
    mergeTeamState,
    registerDirectHostTransport,
    openFeed: localTransport.openFeed,
    openSessionFollow: localTransport.openSessionFollow,
  }
}
