// Bidirectional tree edge transport (uplink & downlink), random-challenge handshake,
// 25s heartbeat (3 misses disconnect, 1008 no-reconnect, version mismatch rejection),
// blind `route/frame` ciphertext relay, root-encrypted `node/register` summaries,
// E2E Noise IK `RpcClient` tunnel adapter, and signed `node/revoke` subtree pruning.
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import {
  BaseTransport,
  NoiseIkSession,
  RpcClient,
  SecureMessageCodec,
  SecureTransport,
  createMessage,
  createNoisePrologue,
  decodeHandshakeHello,
  decodeMessage,
  deviceIdFor,
  encodeHandshakeHello,
  encodeMessage,
  fromBase64Url,
  toBase64Url,
  utf8ByteLength,
} from '../../../link.js'
import {
  DEFAULT_DIRECT_COOLDOWN_MS,
  DEFAULT_DIRECT_PROBE_TIMEOUT_MS,
  DEFAULT_DIRECT_TICKET_TTL_MS,
  DirectWsInnerTransport,
  TREE_DIRECT_WS_PATH,
  attachDirectResponderSocket,
  createDirectTicketBook,
  createRelayEdgeListener,
  dialRelayEdgeSocket,
  discoverDirectCandidates,
  sanitizeDirectCandidatesOnRoot,
} from './tree-direct-upgrade.js'
import {
  verifyMemberCertificate,
  verifyNodeChallengeSignature,
} from './tree-identity.js'

export const TREE_PROTOCOL_VERSION = 1
export const TREE_WS_PATH = '/v1/tree'
export const TREE_HEARTBEAT_INTERVAL_MS = 25_000
export const TREE_HEARTBEAT_MAX_MISSES = 3
export const TREE_REJECT_CLOSE_CODE = 1008
export const TREE_MAX_FRAME_BYTES = 1024 * 1024
export const TREE_MAX_DEPTH = 16
const MAX_RESPONDER_SESSIONS = 64

export const TREE_FRAME_TYPES = Object.freeze([
  'node/hello',
  'node/challenge',
  'node/auth',
  'node/welcome',
  'node/register',
  'node/heartbeat',
  'node/heartbeat_ack',
  'route/frame',
  'tunnel/offer',
  'tunnel/answer',
  'node/revoke',
])

const VALID_FRAME_TYPES = new Set(TREE_FRAME_TYPES)

export function encodeTreeFrame(frame) {
  if (!frame || typeof frame !== 'object' || !VALID_FRAME_TYPES.has(frame.type)) {
    throw new Error(`Invalid tree frame type "${String(frame?.type)}"`)
  }
  const json = JSON.stringify({ v: frame.v ?? TREE_PROTOCOL_VERSION, ...frame })
  if (utf8ByteLength(json) > TREE_MAX_FRAME_BYTES) {
    throw new Error('Tree frame exceeds maximum byte size')
  }
  return json
}

export function decodeTreeFrame(raw) {
  const text = typeof raw === 'string'
    ? raw
    : Buffer.isBuffer(raw)
      ? raw.toString('utf8')
      : Buffer.from(raw).toString('utf8')
  if (utf8ByteLength(text) > TREE_MAX_FRAME_BYTES) {
    throw new Error('Tree frame exceeds maximum byte size')
  }
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || !VALID_FRAME_TYPES.has(parsed.type)) {
    throw new Error('Unknown or malformed tree frame')
  }
  return parsed
}

export function isValidTreeRoutePath(path, incomingRole = null) {
  if (!Array.isArray(path) || path.length < 1 || path.length > TREE_MAX_DEPTH + 1) return false
  const seen = new Set()
  for (const hop of path) {
    if (typeof hop !== 'string' || hop.length === 0 || hop.length > 128) return false
    if (seen.has(hop)) return false
    seen.add(hop)
  }
  const fromRoot = path[0] === 'root'
  const toRoot = path[path.length - 1] === 'root'
  if (!fromRoot && !toRoot) return false
  if (incomingRole === 'parent' && !fromRoot) return false
  if (incomingRole === 'child' && !toRoot) return false
  return true
}

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

function x25519PublicFromBase64Url(pubB64) {
  const raw = Buffer.from(fromBase64Url(pubB64))
  if (raw.byteLength !== 32) throw new Error('Invalid X25519 public key length')
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
}

function x25519PrivateFromBase64Url(privB64) {
  const raw = Buffer.from(fromBase64Url(privB64))
  if (raw.byteLength !== 32) throw new Error('Invalid X25519 private key length')
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' })
}

export function encryptSubtreeSummaryForRoot(rootNoisePublicKey, summaryObject) {
  if (typeof rootNoisePublicKey !== 'string' || rootNoisePublicKey.trim() === '') {
    return ''
  }
  const recipientPub = x25519PublicFromBase64Url(rootNoisePublicKey)
  const { publicKey: ephPubObj, privateKey: ephPrivObj } = generateKeyPairSync('x25519')
  const ephSpki = ephPubObj.export({ format: 'der', type: 'spki' })
  const ephRaw = Buffer.from(ephSpki.subarray(ephSpki.byteLength - 32))
  const shared = diffieHellman({ privateKey: ephPrivObj, publicKey: recipientPub })
  const key = Buffer.from(hkdfSync('sha256', shared, ephRaw, Buffer.from('dsbot-tree-summary-v1', 'utf8'), 32))
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
  cipher.setAAD(ephRaw)
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(summaryObject), 'utf8')), cipher.final()])
  const tag = cipher.getAuthTag()
  return toBase64Url(new Uint8Array(Buffer.concat([ephRaw, iv, tag, ct])))
}

export function decryptSubtreeSummaryOnRoot(rootPrivateKey, _rootPublicKey, sealedText) {
  if (!sealedText || typeof sealedText !== 'string') return null
  const packed = Buffer.from(fromBase64Url(sealedText))
  if (packed.byteLength < 32 + 12 + 16 + 2) throw new Error('Malformed encrypted subtree summary')
  const ephRaw = packed.subarray(0, 32)
  const iv = packed.subarray(32, 44)
  const tag = packed.subarray(44, 60)
  const ct = packed.subarray(60)
  const ephPub = createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, ephRaw]), format: 'der', type: 'spki' })
  const rootPriv = x25519PrivateFromBase64Url(rootPrivateKey)
  const shared = diffieHellman({ privateKey: rootPriv, publicKey: ephPub })
  const key = Buffer.from(hkdfSync('sha256', shared, ephRaw, Buffer.from('dsbot-tree-summary-v1', 'utf8'), 32))
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
  decipher.setAAD(ephRaw)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(ct), decipher.final()])
  return JSON.parse(plain.toString('utf8'))
}

/**
 * Inner BaseTransport over opaque `route/frame` hops so `SecureTransport` (Noise IK)
 * and `RpcClient` run end-to-end between Root and any target node with zero middle plaintext.
 */
export class TreeRouteInnerTransport extends BaseTransport {
  constructor({ sessionId = randomUUID(), localDeviceId, remoteDeviceId, targetPath, sendRouteFrame }) {
    super()
    this.sessionId = sessionId
    this.localDeviceId = localDeviceId
    this.remoteDeviceId = remoteDeviceId
    this.targetPath = [...targetPath]
    this.sendRouteFrame = sendRouteFrame
    this.handshakeHandlers = new Set()
    this.seq = 0
    this.connected = false
    this.stats = { sentFrames: 0, receivedFrames: 0, sentBytes: 0, receivedBytes: 0 }
  }

  async connect() {
    this.connected = true
  }

  connectionInfo() {
    return {
      connectionId: this.sessionId,
      localDeviceId: this.localDeviceId,
      remoteDeviceId: this.remoteDeviceId,
    }
  }

  onHandshake(cb) {
    this.handshakeHandlers.add(cb)
    return () => this.handshakeHandlers.delete(cb)
  }

  async sendHandshake(step, bytes) {
    const b64 = toBase64Url(bytes)
    this.stats.sentFrames += 1
    this.stats.sentBytes += bytes.byteLength
    await this.sendRouteFrame({
      type: 'route/frame',
      path: this.targetPath,
      fromPath: ['root'],
      seq: ++this.seq,
      sessionId: this.sessionId,
      handshakeStep: step,
      ciphertext: b64,
    })
  }

  async send(bytes) {
    const b64 = toBase64Url(bytes)
    this.stats.sentFrames += 1
    this.stats.sentBytes += bytes.byteLength
    await this.sendRouteFrame({
      type: 'route/frame',
      path: this.targetPath,
      fromPath: ['root'],
      seq: ++this.seq,
      sessionId: this.sessionId,
      ciphertext: b64,
    })
  }

  deliverInboundFrame(frame) {
    if (!frame || frame.sessionId !== this.sessionId) return
    if (frame.sessionReset === true) {
      void this.close()
      return
    }
    if (typeof frame.ciphertext !== 'string') return
    let bytes
    try {
      bytes = fromBase64Url(frame.ciphertext)
    } catch {
      return
    }
    this.stats.receivedFrames += 1
    this.stats.receivedBytes += bytes.byteLength
    if (typeof frame.handshakeStep === 'number') {
      for (const cb of this.handshakeHandlers) {
        try { cb(frame.handshakeStep, bytes) } catch {}
      }
      return
    }
    this.emit(bytes)
  }

  getStats() {
    return { ...this.stats }
  }

  async close() {
    if (!this.connected) return
    this.connected = false
    this.emitClose()
  }
}

/**
 * Responder-side Noise IK E2E RPC endpoint on an adopted node.
 */
export function createNodeSecureSessionResponder(responderOpts) {
  const { onRpc, sendReplyFrame } = responderOpts
  const sessions = new Map()

  const broadcastEvent = async (eventPayload) => {
    const encoded = encodeMessage(createMessage('event', eventPayload))
    for (const sess of sessions.values()) {
      if (!sess.noise.complete) continue
      try {
        for (const frame of sess.outgoing.encode(encoded)) {
          const ct = sess.noise.encrypt(frame)
          await sess.reply({ ciphertext: toBase64Url(ct) })
        }
      } catch {}
    }
  }

  const handleFrame = async (frame) => {
    const { sessionId, handshakeStep, ciphertext, path } = frame
    if (typeof sessionId !== 'string' || typeof ciphertext !== 'string') return
    const myPath = Array.isArray(path) ? [...path] : []
    const reversePath = myPath.length > 0 ? [...myPath].reverse() : ['root']

    if (handshakeStep === 1) {
      const localId = responderOpts.localIdentity
      const remotePub = responderOpts.expectedRootNoisePublicKey
      const remoteDeviceId = responderOpts.expectedRootDeviceId
      if (!remoteDeviceId || !localId?.privateKey || !localId?.publicKey) return
      let noise
      let step2
      try {
        noise = new NoiseIkSession({
          role: 'responder',
          localPrivateKey: localId.privateKey,
          localPublicKey: localId.publicKey,
          ...(remotePub ? { remotePublicKey: remotePub } : {}),
          prologue: createNoisePrologue(sessionId, localId.deviceId, remoteDeviceId),
        })
        const helloBytes = noise.readHandshake(fromBase64Url(ciphertext))
        decodeHandshakeHello(helloBytes)
        step2 = noise.writeHandshake(encodeHandshakeHello({ name: localId.hostName ?? localId.deviceId }))
      } catch {
        try { noise?.destroy() } catch {}
        return
      }
      if (!sessions.has(sessionId) && sessions.size >= MAX_RESPONDER_SESSIONS) {
        const oldestKey = sessions.keys().next().value
        if (oldestKey !== undefined) {
          const evicted = sessions.get(oldestKey)
          try { evicted?.noise?.destroy() } catch {}
          sessions.delete(oldestKey)
        }
      }
      const prev = sessions.get(sessionId)
      if (prev) {
        try { prev.noise.destroy() } catch {}
      }
      let seq = 0
      const reply = async (extra) => {
        await sendReplyFrame({
          type: 'route/frame',
          path: reversePath,
          fromPath: myPath,
          seq: ++seq,
          sessionId,
          ...extra,
        })
      }
      sessions.set(sessionId, {
        noise,
        incoming: new SecureMessageCodec(),
        outgoing: new SecureMessageCodec(),
        reply,
      })
      await reply({ handshakeStep: 2, ciphertext: toBase64Url(step2) })
      return
    }

    const sess = sessions.get(sessionId)
    if (!sess || !sess.noise.complete) {
      if (!frame.sessionReset && handshakeStep === undefined && reversePath[reversePath.length - 1] === 'root') {
        await sendReplyFrame({
          type: 'route/frame',
          path: reversePath,
          fromPath: myPath,
          seq: 1,
          sessionId,
          sessionReset: true,
          ciphertext: '',
        }).catch(() => {})
      }
      return
    }
    let decodedBytes
    try {
      decodedBytes = sess.incoming.decode(sess.noise.decrypt(fromBase64Url(ciphertext)))
    } catch {
      try { sess.noise.destroy() } catch {}
      sessions.delete(sessionId)
      return
    }
    if (!decodedBytes) return
    let msg
    try {
      msg = decodeMessage(decodedBytes)
    } catch {
      try { sess.noise.destroy() } catch {}
      sessions.delete(sessionId)
      return
    }
    if (!msg || msg.type !== 'rpc.request') return
    const reqId = msg.id
    const { method, params } = msg.payload ?? {}
    let outMsg
    try {
      const result = await onRpc(method, params)
      outMsg = createMessage('rpc.response', { requestId: reqId, result })
    } catch (error) {
      outMsg = createMessage('rpc.error', {
        requestId: reqId,
        code: error?.code ?? 'bot/refused',
        message: error?.message ?? String(error),
      })
    }
    for (const chunk of sess.outgoing.encode(encodeMessage(outMsg))) {
      const ct = sess.noise.encrypt(chunk)
      await sess.reply({ ciphertext: toBase64Url(ct) })
    }
  }

  const closeAll = () => {
    for (const sess of sessions.values()) {
      try { sess.noise.destroy() } catch {}
    }
    sessions.clear()
  }

  return { handleFrame, broadcastEvent, closeAll }
}

/**
 * Full bidirectional TreeNodeTransport managing physical WebSocket edges (uplink or downlink),
 * challenge-response mutual authentication, 25s heartbeats, opaque `route/frame` relay,
 * encrypted subtree registration, and signed `node/revoke` enforcement.
 */
export function createTreeNodeTransport({
  treeStore,
  getLocalSummary, // () => ({ hostName, bots, rooms, capabilities }) for encryptedSummary to Root
  onRootRpc, // async (method, params) => result (executed on target node)
  onFrameObserved, // optional hook for tests/diagnostics
  onTopologyChanged,
  onTunnelSignal,
  heartbeatIntervalMs = TREE_HEARTBEAT_INTERVAL_MS,
  heartbeatMaxMisses = TREE_HEARTBEAT_MAX_MISSES,
  reconnectDelayMs = 1_000,
  directUpgrade = true,
  directProbeTimeoutMs = DEFAULT_DIRECT_PROBE_TIMEOUT_MS,
  directTicketTtlMs = DEFAULT_DIRECT_TICKET_TTL_MS,
  directCooldownMs = DEFAULT_DIRECT_COOLDOWN_MS,
  extraDirectCandidates = [],
  includeNetworkInterfaces = true,
  allowLoopbackDirectCandidates = true,
  nowFn = Date.now,
} = {}) {
  const transportInstanceId = randomUUID()
  let httpServer = null
  let wsServer = null
  let listenPort = 0
  let listenHost = '127.0.0.1'
  let stopped = false

  // Parent edge (at most 1 active logical parent edge for non-root nodes)
  let parentEdge = null
  // Direct child edges keyed by opaque child `routeId`
  const childEdges = new Map()
  // Opaque subtree table stored on this node: childRouteId -> { routeId, instanceId, online, encryptedSummary, children: [...] }
  const childRegistrations = new Map()
  // Active outbound dialers (so 1008 disables reconnect and stop() cleans timers)
  const dialers = new Set()
  // Root-only: active E2E SecureTransport + RpcClient relay tunnels keyed by pathKey (`root/r_mid/r_leaf`)
  const rootClients = new Map()
  const inFlightRootClients = new Map()
  const rootInnerSessions = new Map() // sessionId -> TreeRouteInnerTransport
  const knownNodeInstanceIds = new Map() // routeId -> last observed transportInstanceId
  // Root-only: upgraded direct E2E SecureTransport + RpcClient tunnels keyed by pathKey
  const directClients = new Map()
  const directCooldownUntil = new Map()
  const inFlightUpgrades = new Map()
  const pendingTunnelOffers = new Map() // offerId -> { resolve, reject, timer }
  // Target-node: single-use ticket book & active direct responder sessions
  const ticketBook = createDirectTicketBook({ ttlMs: directTicketTtlMs, nowFn })
  const directResponders = new Set()
  const relayListeners = new Set()
  let configuredDirectCandidates = Array.isArray(extraDirectCandidates) ? [...extraDirectCandidates] : extraDirectCandidates

  const identity = () => treeStore.nodeNoiseIdentity()
  const status = () => treeStore.publicStatus()
  const isRevoked = routeId => Boolean(treeStore.isRouteRevoked?.(routeId))

  const responder = createNodeSecureSessionResponder({
    get localIdentity() {
      const id = identity()
      return {
        deviceId: id.machineId,
        publicKey: id.publicKey,
        privateKey: id.privateKey,
        hostName: status().hostName,
      }
    },
    get expectedRootNoisePublicKey() {
      return identity().rootNoisePublicKey || undefined
    },
    get expectedRootDeviceId() {
      const rnk = identity().rootNoisePublicKey
      return rnk ? treeStoreNodeIdFromNoise(rnk) : undefined
    },
    onRpc: async (method, params) => {
      if (typeof onRootRpc === 'function') return await onRootRpc(method, params)
      throw new Error(`Unsupported tree RPC method "${String(method)}"`)
    },
    sendReplyFrame: async (frame) => {
      await routeFrame(frame)
    },
  })

  function treeStoreNodeIdFromNoise(pubB64) {
    return deviceIdFor(pubB64)
  }

  function deviceIdForNoise(pubB64) {
    return deviceIdFor(pubB64)
  }

  function sendJson(ws, frame) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(encodeTreeFrame(frame))
      return true
    } catch {
      return false
    }
  }

  function myRouteId() {
    return identity().routeId
  }

  function invalidateRelayTunnelsThrough(routeId) {
    for (const [pathKey, clientEntry] of [...rootClients.entries()]) {
      if (pathKey.split('/').includes(routeId)) {
        rootClients.delete(pathKey)
        rootInnerSessions.delete(clientEntry.inner.sessionId)
        void clientEntry.rpcClient.close().catch(() => {})
      }
    }
  }

  function invalidateTargetTunnels(routeId, { includeSubtree = false, clearCooldown = false } = {}) {
    invalidateRelayTunnelsThrough(routeId)
    for (const [pathKey, directEntry] of [...directClients.entries()]) {
      const parts = pathKey.split('/')
      const matches = includeSubtree ? parts.includes(routeId) : parts[parts.length - 1] === routeId
      if (matches) {
        directClients.delete(pathKey)
        if (clearCooldown) directCooldownUntil.delete(pathKey)
        void directEntry.rpcClient.close().catch(() => {})
      }
    }
  }

  function sanitizeSubtreeItems(rawChildren, depth = 1, seen = new Set()) {
    if (!Array.isArray(rawChildren) || depth > TREE_MAX_DEPTH) return []
    const cleaned = []
    for (const item of rawChildren) {
      if (!item || typeof item.routeId !== 'string' || item.routeId === '' || item.routeId === 'root') continue
      if (seen.has(item.routeId) || isRevoked(item.routeId)) continue
      const nextSeen = new Set(seen)
      nextSeen.add(item.routeId)
      cleaned.push({
        routeId: item.routeId,
        instanceId: typeof item.instanceId === 'string' ? item.instanceId : '',
        online: item.online !== false,
        encryptedSummary: typeof item.encryptedSummary === 'string' ? item.encryptedSummary : '',
        children: sanitizeSubtreeItems(item.children, depth + 1, nextSeen),
      })
    }
    return cleaned
  }

  function pruneRouteFromRegistrations(targetRouteId) {
    let changed = childRegistrations.delete(targetRouteId)
    const filterList = (items) => {
      if (!Array.isArray(items) || items.length === 0) return []
      const out = []
      for (const item of items) {
        if (!item || item.routeId === targetRouteId) {
          changed = true
          continue
        }
        out.push({
          ...item,
          children: filterList(item.children),
        })
      }
      return out
    }
    for (const [childId, reg] of childRegistrations.entries()) {
      childRegistrations.set(childId, {
        ...reg,
        children: filterList(reg.children),
      })
    }
    return changed
  }

  function reconcileRootTunnelsFromRegistrations(items, parentOnline = true) {
    if (!Array.isArray(items)) return
    for (const item of items) {
      if (!item || typeof item.routeId !== 'string') continue
      const effectiveOnline = Boolean(parentOnline && item.online !== false)
      const prevInstance = knownNodeInstanceIds.get(item.routeId)
      if (item.instanceId) {
        if (prevInstance && prevInstance !== item.instanceId) {
          invalidateTargetTunnels(item.routeId, { includeSubtree: false, clearCooldown: true })
        }
        knownNodeInstanceIds.set(item.routeId, item.instanceId)
      }
      if (!effectiveOnline) {
        invalidateRelayTunnelsThrough(item.routeId)
      }
      if (Array.isArray(item.children) && item.children.length > 0) {
        reconcileRootTunnelsFromRegistrations(item.children, effectiveOnline)
      }
    }
  }

  function buildMyRegisterFrame() {
    const id = identity()
    const st = status()
    if (!id.routeId || st.mode === 'standalone') return null
    let encryptedSummary = ''
    if (st.mode === 'adopted' && id.rootNoisePublicKey && typeof getLocalSummary === 'function') {
      const local = getLocalSummary()
      encryptedSummary = encryptSubtreeSummaryForRoot(id.rootNoisePublicKey, {
        routeId: id.routeId,
        machineId: id.machineId,
        machinePublicKey: id.publicKey,
        ...local,
        timestamp: Date.now(),
      })
    }
    const children = []
    for (const [childRouteId, reg] of childRegistrations.entries()) {
      if (isRevoked(childRouteId)) continue
      children.push({
        routeId: childRouteId,
        instanceId: typeof reg.instanceId === 'string' ? reg.instanceId : '',
        online: childEdges.has(childRouteId) && reg.online !== false,
        encryptedSummary: reg.encryptedSummary || '',
        children: Array.isArray(reg.children) ? reg.children : [],
      })
    }
    return {
      type: 'node/register',
      routeId: id.routeId,
      instanceId: transportInstanceId,
      online: true,
      encryptedSummary,
      children,
    }
  }

  function pushRegisterUpstream() {
    if (status().mode === 'root') {
      const topItems = [...childRegistrations.values()].map(c => ({
        ...c,
        online: childEdges.has(c.routeId) && c.online !== false,
      }))
      reconcileRootTunnelsFromRegistrations(topItems, true)
      onTopologyChanged?.()
      return
    }
    if (!parentEdge || parentEdge.ws.readyState !== WebSocket.OPEN) return
    const frame = buildMyRegisterFrame()
    if (frame) sendJson(parentEdge.ws, frame)
  }

  function findNextChildHop(targetRouteId, subtreeList) {
    for (const [directChildId, reg] of childRegistrations.entries()) {
      if (directChildId === targetRouteId) return directChildId
      if (containsRouteInSubtree(reg.children, targetRouteId, 1, new Set([directChildId]))) return directChildId
    }
    if (Array.isArray(subtreeList)) {
      for (const item of subtreeList) {
        if (item.routeId === targetRouteId) return item.routeId
      }
    }
    if (status().mode === 'root' && typeof treeStore.getIssuedMember === 'function') {
      let cur = targetRouteId
      const seen = new Set()
      for (let d = 0; d < TREE_MAX_DEPTH && cur && cur !== 'root' && !seen.has(cur); d += 1) {
        seen.add(cur)
        const member = treeStore.getIssuedMember(cur)
        if (!member) break
        if (member.parentRouteId === 'root') return cur
        cur = member.parentRouteId
      }
    }
    return null
  }

  function containsRouteInSubtree(children, targetRouteId, depth = 1, visited = new Set()) {
    if (!Array.isArray(children) || depth > TREE_MAX_DEPTH) return false
    for (const c of children) {
      if (!c || typeof c.routeId !== 'string' || visited.has(c.routeId)) continue
      if (c.routeId === targetRouteId) return true
      const nextVisited = new Set(visited)
      nextVisited.add(c.routeId)
      if (containsRouteInSubtree(c.children, targetRouteId, depth + 1, nextVisited)) {
        return true
      }
    }
    return false
  }

  async function routeFrame(frame, incomingRole = null) {
    const myId = myRouteId()
    if (!myId || !isValidTreeRoutePath(frame?.path, incomingRole)) return false
    const destination = frame.path[frame.path.length - 1]

    if (destination === myId) {
      if (myId === 'root') {
        const inner = rootInnerSessions.get(frame.sessionId)
        if (inner) {
          inner.deliverInboundFrame(frame)
          return true
        }
        return false
      }
      await responder.handleFrame(frame)
      return true
    }

    // Relay without inspecting or decrypting inner payload.
    const myIdx = frame.path.indexOf(myId)
    if (myIdx >= 0 && myIdx + 1 < frame.path.length) {
      const nextHop = frame.path[myIdx + 1]
      const child = childEdges.get(nextHop)
      if (child && child.ws.readyState === WebSocket.OPEN) {
        return sendJson(child.ws, frame)
      }
      if (parentEdge && parentEdge.peerRouteId === nextHop && parentEdge.ws.readyState === WebSocket.OPEN) {
        return sendJson(parentEdge.ws, frame)
      }
    }
    if (destination === 'root' && parentEdge && parentEdge.ws.readyState === WebSocket.OPEN) {
      return sendJson(parentEdge.ws, frame)
    }
    const inferredHop = findNextChildHop(destination)
    if (inferredHop && childEdges.has(inferredHop)) {
      return sendJson(childEdges.get(inferredHop).ws, frame)
    }
    return false
  }

  function attachAuthenticatedEdge(ws, role, peerRouteId) {
    if (role === 'child' && isRevoked(peerRouteId)) {
      try { ws.close(TREE_REJECT_CLOSE_CODE, 'Revoked by root') } catch {}
      return
    }

    const edge = {
      ws,
      role,
      peerRouteId,
      misses: 0,
      heartbeatTimer: null,
    }

    const teardown = () => {
      if (edge.heartbeatTimer) {
        clearInterval(edge.heartbeatTimer)
        edge.heartbeatTimer = null
      }
      if (role === 'parent' && parentEdge === edge) {
        parentEdge = null
        responder.closeAll()
      } else if (role === 'child' && childEdges.get(peerRouteId) === edge) {
        childEdges.delete(peerRouteId)
        const prev = childRegistrations.get(peerRouteId)
        if (prev) prev.online = false
        invalidateRelayTunnelsThrough(peerRouteId)
        pushRegisterUpstream()
      }
    }

    if (role === 'parent') {
      if (parentEdge && parentEdge !== edge) {
        if (parentEdge.heartbeatTimer) clearInterval(parentEdge.heartbeatTimer)
        try { parentEdge.ws.close(1000, 'Replaced') } catch {}
      }
      responder.closeAll()
      parentEdge = edge
    } else {
      const old = childEdges.get(peerRouteId)
      if (old && old !== edge) {
        if (old.heartbeatTimer) clearInterval(old.heartbeatTimer)
        invalidateRelayTunnelsThrough(peerRouteId)
        try { old.ws.close(1000, 'Replaced') } catch {}
      } else {
        invalidateRelayTunnelsThrough(peerRouteId)
      }
      childEdges.set(peerRouteId, edge)
      if (!childRegistrations.has(peerRouteId)) {
        childRegistrations.set(peerRouteId, {
          routeId: peerRouteId,
          instanceId: '',
          online: true,
          encryptedSummary: '',
          children: [],
        })
      } else {
        childRegistrations.get(peerRouteId).online = true
      }
    }

    edge.heartbeatTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        teardown()
        return
      }
      edge.misses += 1
      if (edge.misses > heartbeatMaxMisses) {
        teardown()
        try { ws.terminate() } catch {}
        return
      }
      sendJson(ws, { type: 'node/heartbeat', ts: Date.now() })
    }, heartbeatIntervalMs)
    edge.heartbeatTimer.unref?.()

    ws.on('close', teardown)
    ws.on('error', () => {})

    ws.on('message', (raw) => {
      let frame
      try {
        frame = decodeTreeFrame(raw)
      } catch {
        try { ws.close(TREE_REJECT_CLOSE_CODE, 'Malformed frame') } catch {}
        return
      }
      edge.misses = 0
      onFrameObserved?.(frame, { role, peerRouteId })

      if (frame.type === 'node/heartbeat') {
        sendJson(ws, { type: 'node/heartbeat_ack', ts: frame.ts ?? Date.now() })
        return
      }
      if (frame.type === 'node/heartbeat_ack') {
        return
      }
      if (frame.type === 'node/register' && role === 'child') {
        if (frame.routeId !== peerRouteId) return
        if (isRevoked(peerRouteId)) {
          try { ws.close(TREE_REJECT_CLOSE_CODE, 'Revoked by root') } catch {}
          return
        }
        const seen = new Set(['root', peerRouteId])
        if (myRouteId()) seen.add(myRouteId())
        childRegistrations.set(peerRouteId, {
          routeId: peerRouteId,
          instanceId: typeof frame.instanceId === 'string' ? frame.instanceId : '',
          online: frame.online !== false,
          encryptedSummary: typeof frame.encryptedSummary === 'string' ? frame.encryptedSummary : '',
          children: sanitizeSubtreeItems(frame.children, 1, seen),
        })
        pushRegisterUpstream()
        return
      }
      if (frame.type === 'route/frame') {
        void routeFrame(frame, role).catch(() => {})
        return
      }
      if (frame.type === 'tunnel/offer' || frame.type === 'tunnel/answer') {
        if (!isValidTreeRoutePath(frame.path, role)) return
        const myId = myRouteId()
        const dest = frame.path[frame.path.length - 1]
        if (dest && dest !== myId) {
          forwardSignalAlongPath(frame, role)
          return
        }
        handleLocalTunnelSignal(frame)
        return
      }
      if (frame.type === 'node/revoke' && role === 'parent') {
        handleInboundRevocation(frame)
      }
    })

    if (role === 'child') {
      for (const revocation of treeStore.listRevocations?.() ?? []) {
        sendJson(ws, { type: 'node/revoke', revocation })
      }
    }
    pushRegisterUpstream()
  }

  function forwardSignalAlongPath(frame, incomingRole = null) {
    const myId = myRouteId()
    if (!myId || !isValidTreeRoutePath(frame?.path, incomingRole)) return false
    const dest = frame.path[frame.path.length - 1]
    const myIdx = frame.path.indexOf(myId)
    if (myIdx >= 0 && myIdx + 1 < frame.path.length) {
      const nextHop = frame.path[myIdx + 1]
      const c = childEdges.get(nextHop)
      if (c && c.ws.readyState === WebSocket.OPEN) return sendJson(c.ws, frame)
      if (parentEdge && parentEdge.peerRouteId === nextHop && parentEdge.ws.readyState === WebSocket.OPEN) {
        return sendJson(parentEdge.ws, frame)
      }
    }
    if (dest === 'root' && parentEdge && parentEdge.ws.readyState === WebSocket.OPEN) {
      return sendJson(parentEdge.ws, frame)
    }
    const hop = findNextChildHop(dest)
    if (hop && childEdges.has(hop)) {
      return sendJson(childEdges.get(hop).ws, frame)
    }
    return false
  }

  function resolveLocalDirectCandidates() {
    const extra = typeof configuredDirectCandidates === 'function'
      ? configuredDirectCandidates()
      : configuredDirectCandidates
    return discoverDirectCandidates({
      listenHost,
      listenPort,
      extraCandidates: Array.isArray(extra) ? extra : [],
      includeNetworkInterfaces,
    })
  }

  function handleLocalTunnelSignal(frame) {
    onTunnelSignal?.(frame, replyFrame => forwardSignalAlongPath(replyFrame))
    const st = status()
    const id = identity()

    if (frame.type === 'tunnel/offer') {
      if (st.mode !== 'adopted' || !id.rootNoisePublicKey) return
      let verifiedOffer
      try {
        verifiedOffer = treeStore.verifyIncomingTunnelOffer(frame.offer, { now: nowFn() })
      } catch {
        return
      }
      const candidates = resolveLocalDirectCandidates()
      let ticket = ''
      let expiresAt = 0
      if (candidates.length > 0) {
        const issued = ticketBook.issue({
          offerId: verifiedOffer.offerId,
          rootMachineId: verifiedOffer.rootMachineId,
        })
        ticket = issued.ticket
        expiresAt = issued.expiresAt
      }
      const sealedAnswer = encryptSubtreeSummaryForRoot(id.rootNoisePublicKey, {
        offerId: verifiedOffer.offerId,
        candidates,
        ticket,
        expiresAt,
      })
      const myPath = Array.isArray(frame.path) && frame.path.length > 0 ? [...frame.path] : [id.routeId]
      const reversePath = [...myPath].reverse()
      forwardSignalAlongPath({
        type: 'tunnel/answer',
        path: reversePath,
        fromPath: myPath,
        offerId: verifiedOffer.offerId,
        sealedAnswer,
      })
      return
    }

    if (frame.type === 'tunnel/answer') {
      if (st.mode !== 'root' || typeof frame.offerId !== 'string') return
      const waiter = pendingTunnelOffers.get(frame.offerId)
      if (!waiter) return
      pendingTunnelOffers.delete(frame.offerId)
      clearTimeout(waiter.timer)
      try {
        const decrypted = decryptSubtreeSummaryOnRoot(id.privateKey, id.publicKey, frame.sealedAnswer)
        if (!decrypted || decrypted.offerId !== frame.offerId) {
          waiter.reject(new Error('Mismatched tunnel/answer offerId'))
          return
        }
        waiter.resolve(decrypted)
      } catch (err) {
        waiter.reject(err)
      }
    }
  }

  function handleIncomingDirectSocket(ws, rawTicket) {
    const redeemed = ticketBook.redeem(rawTicket)
    if (!redeemed) {
      try { ws.close(TREE_REJECT_CLOSE_CODE, 'Invalid or expired direct ticket') } catch {}
      return
    }
    const id = identity()
    const st = status()
    if (st.mode !== 'adopted' || !id.rootNoisePublicKey) {
      try { ws.close(TREE_REJECT_CLOSE_CODE, 'Node is not adopted by a root') } catch {}
      return
    }
    const session = attachDirectResponderSocket(ws, {
      localIdentity: {
        deviceId: id.machineId,
        publicKey: id.publicKey,
        privateKey: id.privateKey,
        hostName: st.hostName,
      },
      expectedRootNoisePublicKey: id.rootNoisePublicKey,
      expectedRootDeviceId: deviceIdForNoise(id.rootNoisePublicKey),
      onRpc: async (method, params) => {
        if (typeof onRootRpc === 'function') return await onRootRpc(method, params)
        throw new Error(`Unsupported tree RPC method "${String(method)}"`)
      },
    })
    directResponders.add(session)
    ws.on('close', () => directResponders.delete(session))
  }

  function handleInboundRevocation(frame) {
    let body
    try {
      body = treeStore.applyRevocation(frame.revocation)
    } catch {
      return
    }
    const target = body.revokedRouteId
    const nextHop = findNextChildHop(target)
    const pruned = pruneRouteFromRegistrations(target)
    if (childEdges.has(target)) {
      const child = childEdges.get(target)
      childEdges.delete(target)
      try { child.ws.close(TREE_REJECT_CLOSE_CODE, 'Revoked by root') } catch {}
      pushRegisterUpstream()
      return
    }
    if (nextHop && childEdges.has(nextHop)) {
      sendJson(childEdges.get(nextHop).ws, frame)
    } else {
      for (const child of childEdges.values()) {
        sendJson(child.ws, frame)
      }
    }
    if (pruned) pushRegisterUpstream()
  }

  function buildAuthDescriptor() {
    const id = identity()
    const st = status()
    return {
      isRoot: st.mode === 'root',
      routeId: id.routeId,
      machineId: id.machineId,
      signPublicKey: id.signPublicKey,
      memberCert: id.memberCert,
    }
  }

  function verifyPeerDescriptor(peerDesc, expectedNonce, signature) {
    const id = identity()
    if (!id.pinnedRootPublicKey || !id.routeId) {
      throw new Error('Local host is not initialized in a tree')
    }
    let peerSignPub = ''
    let logicalRole = '' // 'child' (peer is our direct child) | 'parent' (peer is our direct parent)
    let peerRouteId = ''

    if (peerDesc?.isRoot === true) {
      if (id.memberCert?.parentRouteId !== 'root') {
        throw new Error('Root cannot directly attach to a non-top-level node')
      }
      const expectedRootNoise = id.rootNoisePublicKey
      if (!expectedRootNoise || deviceIdForNoise(expectedRootNoise) !== peerDesc.machineId) {
        throw new Error('Peer machineId does not match pinned root host identity')
      }
      if (typeof peerDesc.signPublicKey !== 'string' || peerDesc.signPublicKey !== id.pinnedRootPublicKey) {
        throw new Error('Peer signPublicKey does not match pinned root Ed25519 key')
      }
      peerSignPub = id.pinnedRootPublicKey
      logicalRole = 'parent'
      peerRouteId = 'root'
    } else {
      const cert = peerDesc?.memberCert
      verifyMemberCertificate(cert, { expectedRootPublicKey: id.pinnedRootPublicKey })
      if (peerDesc?.machineId !== cert.machineId) {
        throw new Error('Peer machineId does not match signed member certificate')
      }
      if (isRevoked(cert.routeId)) {
        throw new Error(`Route "${cert.routeId}" has been revoked by root`)
      }
      if (cert.parentRouteId === id.routeId) {
        logicalRole = 'child'
        peerRouteId = cert.routeId
      } else if (id.memberCert && cert.routeId === id.memberCert.parentRouteId) {
        logicalRole = 'parent'
        peerRouteId = cert.routeId
      } else {
        throw new Error('Peer certificate is neither a direct child nor our assigned parent')
      }
      peerSignPub = cert.machineSignPublicKey
    }

    const challengePayload = {
      protocolVersion: TREE_PROTOCOL_VERSION,
      nonce: expectedNonce,
      machineId: peerDesc.machineId,
      routeId: peerRouteId,
    }
    if (!verifyNodeChallengeSignature(peerSignPub, challengePayload, signature)) {
      throw new Error('Challenge signature verification failed')
    }
    return { logicalRole, peerRouteId }
  }

  function handleIncomingSocket(ws) {
    const listenerNonce = toBase64Url(new Uint8Array(randomBytes(24)))
    let authenticated = false
    let pendingHello = null
    const handshakeTimer = setTimeout(() => {
      if (!authenticated) {
        try { ws.close(TREE_REJECT_CLOSE_CODE, 'Handshake timeout') } catch {}
      }
    }, 10_000)
    handshakeTimer.unref?.()

    const onHandshakeMsg = (raw) => {
      let frame
      try {
        frame = decodeTreeFrame(raw)
      } catch {
        clearTimeout(handshakeTimer)
        try { ws.close(TREE_REJECT_CLOSE_CODE, 'Malformed handshake frame') } catch {}
        return
      }
      if (!pendingHello) {
        if (frame.type !== 'node/hello' || frame.protocolVersion !== TREE_PROTOCOL_VERSION) {
          clearTimeout(handshakeTimer)
          try { ws.close(TREE_REJECT_CLOSE_CODE, 'Protocol version mismatch') } catch {}
          return
        }
        pendingHello = frame
        sendJson(ws, {
          type: 'node/challenge',
          protocolVersion: TREE_PROTOCOL_VERSION,
          nonce: listenerNonce,
          listener: buildAuthDescriptor(),
        })
        return
      }
      if (frame.type !== 'node/auth') {
        clearTimeout(handshakeTimer)
        try { ws.close(TREE_REJECT_CLOSE_CODE, 'Expected node/auth') } catch {}
        return
      }
      try {
        const { logicalRole, peerRouteId } = verifyPeerDescriptor(
          pendingHello.dialer,
          listenerNonce,
          frame.signature,
        )
        const id = identity()
        const mySig = id.challengeSigner.signChallenge({
          protocolVersion: TREE_PROTOCOL_VERSION,
          nonce: pendingHello.dialerNonce,
          machineId: id.machineId,
          routeId: id.routeId,
        })
        sendJson(ws, {
          type: 'node/welcome',
          protocolVersion: TREE_PROTOCOL_VERSION,
          listener: buildAuthDescriptor(),
          signature: mySig,
        })
        authenticated = true
        clearTimeout(handshakeTimer)
        ws.off('message', onHandshakeMsg)
        attachAuthenticatedEdge(ws, logicalRole, peerRouteId)
      } catch (err) {
        clearTimeout(handshakeTimer)
        try { ws.close(TREE_REJECT_CLOSE_CODE, String(err?.message ?? 'Auth rejected').slice(0, 120)) } catch {}
      }
    }

    ws.on('message', onHandshakeMsg)
  }

  async function listen({ host = '127.0.0.1', port = 0 } = {}) {
    if (httpServer) await stopListener()
    listenHost = host
    httpServer = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    wsServer = new WebSocketServer({ noServer: true, maxPayload: TREE_MAX_FRAME_BYTES })
    httpServer.on('upgrade', (req, socket, head) => {
      let parsedUrl
      try {
        parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
      } catch {
        socket.destroy()
        return
      }
      if (parsedUrl.pathname === TREE_WS_PATH) {
        wsServer.handleUpgrade(req, socket, head, (ws) => {
          handleIncomingSocket(ws)
        })
        return
      }
      if (parsedUrl.pathname === TREE_DIRECT_WS_PATH) {
        const ticket = parsedUrl.searchParams.get('ticket') ?? ''
        wsServer.handleUpgrade(req, socket, head, (ws) => {
          handleIncomingDirectSocket(ws, ticket)
        })
        return
      }
      socket.destroy()
    })
    await new Promise((resolveListen, rejectListen) => {
      httpServer.once('error', rejectListen)
      httpServer.listen(port, host, () => {
        const addr = httpServer.address()
        listenPort = typeof addr === 'object' && addr ? addr.port : port
        resolveListen()
      })
    })
    const shownHost = listenHost.includes(':') ? `[${listenHost}]` : listenHost
    return {
      host: listenHost,
      port: listenPort,
      url: `ws://${shownHost}:${listenPort}${TREE_WS_PATH}`,
    }
  }

  async function stopListener() {
    if (!httpServer) return
    const srv = httpServer
    const wss = wsServer
    httpServer = null
    wsServer = null
    listenPort = 0
    for (const client of wss?.clients ?? []) {
      try { client.terminate() } catch {}
    }
    await new Promise(r => srv.close(() => r()))
  }

  function connectEdge(url, { protocolVersion = TREE_PROTOCOL_VERSION, autoReconnect = true } = {}) {
    let permanentlyRejected = false
    let closedByCaller = false
    let reconnectTimer = null
    let currentWs = null

    let readyResolve
    let readyReject
    let initialSettled = false
    const readyPromise = new Promise((res, rej) => {
      readyResolve = res
      readyReject = rej
    })
    readyPromise.catch(() => {})

    const dial = () => {
      if (stopped || closedByCaller || permanentlyRejected) return
      const ws = new WebSocket(url, { maxPayload: TREE_MAX_FRAME_BYTES })
      currentWs = ws
      const dialerNonce = toBase64Url(new Uint8Array(randomBytes(24)))
      let authenticated = false

      const onMsg = (raw) => {
        let frame
        try {
          frame = decodeTreeFrame(raw)
        } catch {
          try { ws.close(TREE_REJECT_CLOSE_CODE, 'Malformed frame') } catch {}
          return
        }
        if (frame.type === 'node/challenge') {
          if (frame.protocolVersion !== TREE_PROTOCOL_VERSION) {
            permanentlyRejected = true
            try { ws.close(TREE_REJECT_CLOSE_CODE, 'Version mismatch') } catch {}
            return
          }
          const id = identity()
          const sig = id.challengeSigner.signChallenge({
            protocolVersion: TREE_PROTOCOL_VERSION,
            nonce: frame.nonce,
            machineId: id.machineId,
            routeId: id.routeId,
          })
          sendJson(ws, {
            type: 'node/auth',
            signature: sig,
          })
          return
        }
        if (frame.type === 'node/welcome') {
          try {
            const { logicalRole, peerRouteId } = verifyPeerDescriptor(
              frame.listener,
              dialerNonce,
              frame.signature,
            )
            authenticated = true
            ws.off('message', onMsg)
            attachAuthenticatedEdge(ws, logicalRole, peerRouteId)
            if (!initialSettled) {
              initialSettled = true
              readyResolve({ logicalRole, peerRouteId })
            }
          } catch (err) {
            permanentlyRejected = true
            try { ws.close(TREE_REJECT_CLOSE_CODE, 'Mutual auth failed') } catch {}
            if (!initialSettled) {
              initialSettled = true
              readyReject(err)
            }
          }
        }
      }

      ws.on('open', () => {
        sendJson(ws, {
          type: 'node/hello',
          protocolVersion,
          dialerNonce,
          dialer: buildAuthDescriptor(),
        })
      })

      ws.on('message', onMsg)

      ws.on('close', (code, reasonBuf) => {
        const reason = reasonBuf ? reasonBuf.toString() : ''
        if (code === TREE_REJECT_CLOSE_CODE) {
          permanentlyRejected = true
          if (!initialSettled) {
            initialSettled = true
            readyReject(Object.assign(new Error(`Tree peer rejected connection (1008): ${reason}`), { code: 1008 }))
          }
          return
        }
        if (!authenticated && !initialSettled && !autoReconnect) {
          initialSettled = true
          readyReject(new Error(`Tree connection closed (${code}): ${reason}`))
          return
        }
        if (!stopped && !closedByCaller && !permanentlyRejected && autoReconnect) {
          reconnectTimer = setTimeout(dial, reconnectDelayMs)
          reconnectTimer.unref?.()
        }
      })

      ws.on('error', () => {})
    }

    const handle = {
      ready: readyPromise,
      isRejected: () => permanentlyRejected,
      close() {
        closedByCaller = true
        if (reconnectTimer) clearTimeout(reconnectTimer)
        if (!initialSettled) {
          initialSettled = true
          readyReject(new Error('Tree connection closed before ready'))
        }
        try { currentWs?.close(1000, 'Closed') } catch {}
        dialers.delete(handle)
      },
    }
    dialers.add(handle)
    dial()
    return handle
  }

  function decryptRootTopology() {
    const st = status()
    const id = identity()
    if (st.mode !== 'root') {
      return {
        mode: st.mode,
        routeId: id.routeId,
        parentConnected: Boolean(parentEdge && parentEdge.ws.readyState === WebSocket.OPEN),
        children: [...childRegistrations.values()]
          .filter(c => !isRevoked(c.routeId))
          .map(c => ({
            routeId: c.routeId,
            online: childEdges.has(c.routeId) && c.online !== false,
          })),
      }
    }

    const hosts = []
    const visited = new Set(['root'])
    const hasMemberRegistry = typeof treeStore.getIssuedMember === 'function'

    const walk = (items, prefixPath, depth) => {
      if (!Array.isArray(items) || depth > TREE_MAX_DEPTH) return
      const expectedParentRouteId = prefixPath[prefixPath.length - 1]
      for (const item of items) {
        if (!item || typeof item.routeId !== 'string' || item.routeId === '' || visited.has(item.routeId)) {
          continue
        }
        if (isRevoked(item.routeId)) continue
        const issued = hasMemberRegistry ? treeStore.getIssuedMember(item.routeId) : null
        if (hasMemberRegistry) {
          if (!issued || issued.revokedAt || issued.parentRouteId !== expectedParentRouteId) {
            continue
          }
        }
        visited.add(item.routeId)
        const currentPath = [...prefixPath, item.routeId]
        let summary = null
        if (item.encryptedSummary) {
          try {
            summary = decryptSubtreeSummaryOnRoot(id.privateKey, id.publicKey, item.encryptedSummary)
          } catch {
            summary = null
          }
        }
        if (summary && typeof summary === 'object') {
          if (summary.routeId && summary.routeId !== item.routeId) {
            summary = null
          } else if (issued && (
            summary.machineId !== issued.cert.machineId
            || summary.machinePublicKey !== issued.cert.machinePublicKey
          )) {
            summary = null
          }
        }
        const pathKey = currentPath.join('/')
        const activeDirect = directClients.get(pathKey)
        const hasLiveDirect = Boolean(activeDirect && activeDirect.inner.isOpen())
        hosts.push({
          routeId: item.routeId,
          path: currentPath,
          pathKey,
          online: Boolean(item.online) || hasLiveDirect,
          transport: hasLiveDirect ? 'direct' : 'relay',
          ...(summary
            ? {
                machineId: issued ? issued.cert.machineId : summary.machineId,
                machinePublicKey: issued ? issued.cert.machinePublicKey : summary.machinePublicKey,
                hostName: summary.hostName,
                botCount: Number.isSafeInteger(summary.botCount) && summary.botCount >= 0
                  ? summary.botCount
                  : (Array.isArray(summary.bots) ? summary.bots.filter(b => !b?.hidden).length : 0),
                roomCount: Number.isSafeInteger(summary.roomCount) && summary.roomCount >= 0
                  ? summary.roomCount
                  : (Array.isArray(summary.rooms) ? summary.rooms.length : 0),
                pendingCount: Number.isSafeInteger(summary.pendingCount) && summary.pendingCount >= 0 ? summary.pendingCount : 0,
                runningCount: Number.isSafeInteger(summary.runningCount) && summary.runningCount >= 0 ? summary.runningCount : 0,
                bots: summary.bots ?? [],
                rooms: summary.rooms ?? [],
                capabilities: summary.capabilities ?? null,
              }
            : {}),
        })
        if (Array.isArray(item.children) && item.children.length > 0 && item.online) {
          walk(item.children, currentPath, depth + 1)
        }
      }
    }

    const topItems = [...childRegistrations.values()].map(c => ({
      ...c,
      online: childEdges.has(c.routeId) && c.online !== false,
    }))
    walk(topItems, ['root'], 1)
    const rawLocal = typeof getLocalSummary === 'function' ? (getLocalSummary() ?? {}) : {}
    const localBots = Array.isArray(rawLocal.bots) ? rawLocal.bots : []
    const localRooms = Array.isArray(rawLocal.rooms) ? rawLocal.rooms : []
    const localHost = {
      hostPath: 'root',
      hostName: typeof rawLocal.hostName === 'string' && rawLocal.hostName.trim() !== '' ? rawLocal.hostName.trim() : st.hostName,
      botCount: Number.isSafeInteger(rawLocal.botCount) ? rawLocal.botCount : localBots.filter(b => !b?.hidden).length,
      roomCount: Number.isSafeInteger(rawLocal.roomCount) ? rawLocal.roomCount : localRooms.length,
      pendingCount: Number.isSafeInteger(rawLocal.pendingCount) ? rawLocal.pendingCount : 0,
      runningCount: Number.isSafeInteger(rawLocal.runningCount) ? rawLocal.runningCount : 0,
    }
    return {
      mode: 'root',
      routeId: 'root',
      localHost,
      hosts,
    }
  }

  async function openRootRpcClient(targetPath, { onEvent } = {}) {
    const st = status()
    const id = identity()
    if (st.mode !== 'root') throw new Error('Only the root host can open E2E tree RPC clients')
    const normalizedPath = normalizeRootPath(targetPath)
    const pathKey = normalizedPath.join('/')

    const existing = rootClients.get(pathKey)
    if (existing) {
      if (onEvent) existing.rpcClient.onEvent(onEvent)
      return existing.rpcClient
    }
    if (inFlightRootClients.has(pathKey)) {
      const client = await inFlightRootClients.get(pathKey)
      if (onEvent) client.onEvent(onEvent)
      return client
    }

    const connectPromise = (async () => {
      const topo = decryptRootTopology()
      const targetInfo = topo.hosts.find(h => h.pathKey === pathKey)
      if (!targetInfo || !targetInfo.online || !targetInfo.machinePublicKey || !targetInfo.machineId) {
        throw new Error(`Target host "${pathKey}" is offline or has not registered its summary`)
      }

      const inner = new TreeRouteInnerTransport({
        localDeviceId: id.machineId,
        remoteDeviceId: targetInfo.machineId,
        targetPath: normalizedPath,
        sendRouteFrame: async (frame) => {
          const ok = await routeFrame(frame)
          if (!ok) throw new Error(`Failed to route frame toward ${pathKey}`)
        },
      })
      const secure = new SecureTransport(
        inner,
        { deviceId: id.machineId, publicKey: id.publicKey, privateKey: id.privateKey },
        { deviceId: targetInfo.machineId, identityKey: targetInfo.machinePublicKey },
        { hello: { name: st.hostName }, handshakeTimeoutMs: 10_000 },
      )
      const rpcClient = new RpcClient(secure, 15_000)
      const entry = { inner, secure, rpcClient, targetInfo }
      rootInnerSessions.set(inner.sessionId, inner)
      rpcClient.onClose(() => {
        rootInnerSessions.delete(inner.sessionId)
        if (rootClients.get(pathKey) === entry) rootClients.delete(pathKey)
      })
      try {
        await rpcClient.connect()
      } catch (error) {
        rootInnerSessions.delete(inner.sessionId)
        if (rootClients.get(pathKey) === entry) rootClients.delete(pathKey)
        await rpcClient.close().catch(() => {})
        throw error
      }
      if (stopped) {
        rootInnerSessions.delete(inner.sessionId)
        await rpcClient.close().catch(() => {})
        throw new Error('Transport stopped')
      }
      rootClients.set(pathKey, entry)
      return rpcClient
    })()

    inFlightRootClients.set(pathKey, connectPromise)
    try {
      const rpcClient = await connectPromise
      if (onEvent) rpcClient.onEvent(onEvent)
      return rpcClient
    } finally {
      if (inFlightRootClients.get(pathKey) === connectPromise) {
        inFlightRootClients.delete(pathKey)
      }
    }
  }

  function normalizeRootPath(targetPath) {
    const arr = Array.isArray(targetPath)
      ? [...targetPath]
      : String(targetPath).split('/').filter(Boolean)
    if (arr[0] !== 'root') arr.unshift('root')
    return arr
  }

  function teardownDirectClient(pathKey, { enterCooldown = true } = {}) {
    const existing = directClients.get(pathKey)
    if (!existing) return
    directClients.delete(pathKey)
    if (enterCooldown) {
      directCooldownUntil.set(pathKey, nowFn() + directCooldownMs)
    }
    void existing.rpcClient.close().catch(() => {})
    onTopologyChanged?.()
  }

  async function upgradeToDirect(targetPath, { force = false } = {}) {
    const st = status()
    const id = identity()
    if (st.mode !== 'root') throw new Error('Only the root host can initiate direct tunnel upgrades')
    const normalizedPath = normalizeRootPath(targetPath)
    const pathKey = normalizedPath.join('/')

    const existingDirect = directClients.get(pathKey)
    if (existingDirect && existingDirect.inner.isOpen()) {
      return { upgraded: true, transport: 'direct', candidateUrl: existingDirect.candidateUrl }
    }
    if (inFlightUpgrades.has(pathKey)) {
      return await inFlightUpgrades.get(pathKey)
    }

    const now = nowFn()
    const cooldownUntil = directCooldownUntil.get(pathKey) ?? 0
    if (!force && now < cooldownUntil) {
      return { upgraded: false, transport: 'relay', reason: 'cooldown', cooldownUntil }
    }

    const runUpgrade = (async () => {
      const topo = decryptRootTopology()
      const targetInfo = topo.hosts.find(h => h.pathKey === pathKey)
      if (!targetInfo || !targetInfo.online || !targetInfo.machineId || !targetInfo.machinePublicKey) {
        return { upgraded: false, transport: 'relay', reason: 'offline' }
      }

      const offer = treeStore.createTunnelOffer({
        targetRouteId: targetInfo.routeId,
        targetMachineId: targetInfo.machineId,
        ttlMs: directTicketTtlMs,
        now: nowFn(),
      })

      let answer
      try {
        answer = await new Promise((resolveAnswer, rejectAnswer) => {
          const timer = setTimeout(() => {
            pendingTunnelOffers.delete(offer.offerId)
            rejectAnswer(new Error('Timed out waiting for tunnel/answer'))
          }, directProbeTimeoutMs)
          timer.unref?.()
          pendingTunnelOffers.set(offer.offerId, { resolve: resolveAnswer, reject: rejectAnswer, timer })
          const sent = forwardSignalAlongPath({
            type: 'tunnel/offer',
            path: normalizedPath,
            fromPath: ['root'],
            offer,
          })
          if (!sent) {
            clearTimeout(timer)
            pendingTunnelOffers.delete(offer.offerId)
            rejectAnswer(new Error('Unable to send tunnel/offer along relay path'))
          }
        })
      } catch (err) {
        const until = nowFn() + directCooldownMs
        directCooldownUntil.set(pathKey, until)
        return { upgraded: false, transport: 'relay', reason: err?.message ?? 'offer_timeout', cooldownUntil: until }
      }

      const candidates = sanitizeDirectCandidatesOnRoot(answer?.candidates, {
        allowLoopback: allowLoopbackDirectCandidates,
      })
      const ticket = typeof answer?.ticket === 'string' ? answer.ticket : ''
      if (candidates.length === 0 || ticket === '') {
        const until = nowFn() + directCooldownMs
        directCooldownUntil.set(pathKey, until)
        return { upgraded: false, transport: 'relay', reason: 'no_candidates', cooldownUntil: until }
      }

      let lastErr = null
      for (const candidateUrl of candidates) {
        const inner = new DirectWsInnerTransport({
          candidateUrl,
          ticket,
          localDeviceId: id.machineId,
          remoteDeviceId: targetInfo.machineId,
          connectTimeoutMs: directProbeTimeoutMs,
        })
        const secure = new SecureTransport(
          inner,
          { deviceId: id.machineId, publicKey: id.publicKey, privateKey: id.privateKey },
          { deviceId: targetInfo.machineId, identityKey: targetInfo.machinePublicKey },
          { hello: { name: st.hostName }, handshakeTimeoutMs: directProbeTimeoutMs },
        )
        const rpcClient = new RpcClient(secure, 15_000)
        try {
          await rpcClient.connect()
          const directEntry = { inner, secure, rpcClient, candidateUrl, targetInfo }
          directClients.set(pathKey, directEntry)
          directCooldownUntil.delete(pathKey)
          rpcClient.onClose(() => {
            if (directClients.get(pathKey) === directEntry && !stopped) {
              teardownDirectClient(pathKey, { enterCooldown: true })
            }
          })
          onTopologyChanged?.()
          return { upgraded: true, transport: 'direct', candidateUrl }
        } catch (err) {
          lastErr = err
          await rpcClient.close().catch(() => {})
        }
      }

      const until = nowFn() + directCooldownMs
      directCooldownUntil.set(pathKey, until)
      return {
        upgraded: false,
        transport: 'relay',
        reason: lastErr?.message ?? 'direct_probe_failed',
        cooldownUntil: until,
      }
    })()

    inFlightUpgrades.set(pathKey, runUpgrade)
    try {
      return await runUpgrade
    } finally {
      if (inFlightUpgrades.get(pathKey) === runUpgrade) inFlightUpgrades.delete(pathKey)
    }
  }

  function isTransportDropError(error) {
    if (!error) return false
    if (error.name === 'RpcClientError') return true
    return error.code === 'TRANSPORT_CLOSED'
      || error.code === 'CLIENT_CLOSED'
      || error.code === 'RPC_TIMEOUT'
  }

  async function callRemoteAsRoot(targetPath, endpoint, payload = {}) {
    const normalizedPath = normalizeRootPath(targetPath)
    const pathKey = normalizedPath.join('/')
    const topo = decryptRootTopology()
    const targetInfo = topo.hosts.find(h => h.pathKey === pathKey)
    if (!targetInfo || !targetInfo.machineId) {
      throw new Error(`Target host "${pathKey}" is not online`)
    }

    const commandId = randomUUID()
    const activeDirect = directClients.get(pathKey)
    if (activeDirect && activeDirect.inner.isOpen()) {
      const directEnvelope = treeStore.signCommandForTarget({
        targetMachineId: targetInfo.machineId,
        endpoint,
        payload,
        commandId,
        now: nowFn(),
      })
      try {
        return await activeDirect.rpcClient.rpc('tree.command', { envelope: directEnvelope })
      } catch (error) {
        if (!isTransportDropError(error)) throw error
        teardownDirectClient(pathKey, { enterCooldown: true })
      }
    } else if (directUpgrade && nowFn() >= (directCooldownUntil.get(pathKey) ?? 0) && !inFlightUpgrades.has(pathKey)) {
      // Zero-blocking background upgrade: current RPC proceeds over relay immediately (0 ms delay).
      void upgradeToDirect(normalizedPath).catch(() => {})
    }

    const hadCachedRelay = rootClients.has(pathKey)
    const relayClient = await openRootRpcClient(normalizedPath)
    const relayEnvelope = treeStore.signCommandForTarget({
      targetMachineId: targetInfo.machineId,
      endpoint,
      payload,
      commandId,
      now: nowFn(),
    })
    try {
      return await relayClient.rpc('tree.command', { envelope: relayEnvelope })
    } catch (error) {
      if (!hadCachedRelay || !isTransportDropError(error)) throw error
      const stale = rootClients.get(pathKey)
      if (stale?.rpcClient === relayClient) {
        rootClients.delete(pathKey)
        rootInnerSessions.delete(stale.inner.sessionId)
        await relayClient.close().catch(() => {})
      }
      const freshClient = await openRootRpcClient(normalizedPath)
      const retryEnvelope = treeStore.signCommandForTarget({
        targetMachineId: targetInfo.machineId,
        endpoint,
        payload,
        commandId,
        now: nowFn(),
      })
      return await freshClient.rpc('tree.command', { envelope: retryEnvelope })
    }
  }

  function revokeSubtree(routeId) {
    const revocation = treeStore.createRevocation({ routeId })
    const revokeFrame = { type: 'node/revoke', revocation }
    const hop = childEdges.has(routeId) ? routeId : findNextChildHop(routeId)
    pruneRouteFromRegistrations(routeId)
    knownNodeInstanceIds.delete(routeId)
    if (childEdges.has(routeId)) {
      const child = childEdges.get(routeId)
      childEdges.delete(routeId)
      sendJson(child.ws, revokeFrame)
      try { child.ws.close(TREE_REJECT_CLOSE_CODE, 'Revoked by root') } catch {}
    } else if (hop && childEdges.has(hop)) {
      sendJson(childEdges.get(hop).ws, revokeFrame)
    } else {
      for (const child of childEdges.values()) {
        sendJson(child.ws, revokeFrame)
      }
    }
    invalidateTargetTunnels(routeId, { includeSubtree: true, clearCooldown: true })
    onTopologyChanged?.()
    return revocation
  }

  function sendTunnelFrame(frame) {
    return forwardSignalAlongPath(frame)
  }

  async function listenRelayEdge({ relayUrl, accessToken, allowedPeerMachineIds, timeoutMs = 10_000 } = {}) {
    const id = identity()
    const st = status()
    const listener = await createRelayEdgeListener({
      relayUrl,
      ...(accessToken ? { accessToken } : {}),
      identity: {
        deviceId: id.machineId,
        publicKey: id.publicKey,
        privateKey: id.privateKey,
        hostName: st.hostName,
      },
      allowedPeerMachineIds,
      timeoutMs,
      onIncomingSocket: ws => handleIncomingSocket(ws),
    })
    relayListeners.add(listener)
    return {
      relayUrl: listener.relayUrl,
      hostDeviceId: listener.hostDeviceId,
      hostPublicKey: listener.hostPublicKey,
      accessToken: listener.accessToken,
      close: async () => {
        relayListeners.delete(listener)
        await listener.close()
      },
    }
  }

  function connectRelayEdge({
    relayUrl,
    accessToken,
    targetMachineId,
    targetPublicKey,
    protocolVersion = TREE_PROTOCOL_VERSION,
    autoReconnect = true,
  } = {}) {
    let permanentlyRejected = false
    let closedByCaller = false
    let reconnectTimer = null
    let currentWs = null

    let readyResolve
    let readyReject
    let initialSettled = false
    const readyPromise = new Promise((res, rej) => {
      readyResolve = res
      readyReject = rej
    })
    readyPromise.catch(() => {})

    const dial = async () => {
      if (stopped || closedByCaller || permanentlyRejected) return
      const id = identity()
      const st = status()
      let ws
      try {
        ws = await dialRelayEdgeSocket({
          relayUrl,
          ...(accessToken ? { accessToken } : {}),
          identity: {
            deviceId: id.machineId,
            publicKey: id.publicKey,
            privateKey: id.privateKey,
            hostName: st.hostName,
          },
          targetMachineId,
          targetPublicKey,
        })
      } catch (err) {
        if (!autoReconnect && !initialSettled) {
          initialSettled = true
          readyReject(err)
          return
        }
        if (!stopped && !closedByCaller && !permanentlyRejected && autoReconnect) {
          reconnectTimer = setTimeout(() => { void dial() }, reconnectDelayMs)
          reconnectTimer.unref?.()
        }
        return
      }
      if (stopped || closedByCaller || permanentlyRejected) {
        ws.close(1000, 'Closed')
        return
      }
      currentWs = ws
      const dialerNonce = toBase64Url(new Uint8Array(randomBytes(24)))
      let authenticated = false

      const onMsg = (raw) => {
        let frame
        try {
          frame = decodeTreeFrame(raw)
        } catch {
          ws.close(TREE_REJECT_CLOSE_CODE, 'Malformed frame')
          return
        }
        if (frame.type === 'node/challenge') {
          if (frame.protocolVersion !== TREE_PROTOCOL_VERSION) {
            permanentlyRejected = true
            ws.close(TREE_REJECT_CLOSE_CODE, 'Version mismatch')
            return
          }
          const sig = id.challengeSigner.signChallenge({
            protocolVersion: TREE_PROTOCOL_VERSION,
            nonce: frame.nonce,
            machineId: id.machineId,
            routeId: id.routeId,
          })
          sendJson(ws, { type: 'node/auth', signature: sig })
          return
        }
        if (frame.type === 'node/welcome') {
          try {
            const { logicalRole, peerRouteId } = verifyPeerDescriptor(
              frame.listener,
              dialerNonce,
              frame.signature,
            )
            authenticated = true
            ws.off('message', onMsg)
            attachAuthenticatedEdge(ws, logicalRole, peerRouteId)
            if (!initialSettled) {
              initialSettled = true
              readyResolve({ logicalRole, peerRouteId })
            }
          } catch (err) {
            permanentlyRejected = true
            ws.close(TREE_REJECT_CLOSE_CODE, 'Mutual auth failed')
            if (!initialSettled) {
              initialSettled = true
              readyReject(err)
            }
          }
        }
      }

      ws.on('message', onMsg)
      ws.on('close', (code, reasonBuf) => {
        const reason = reasonBuf ? reasonBuf.toString() : ''
        if (code === TREE_REJECT_CLOSE_CODE) {
          permanentlyRejected = true
          if (!initialSettled) {
            initialSettled = true
            readyReject(Object.assign(new Error(`Tree peer rejected connection (1008): ${reason}`), { code: 1008 }))
          }
          return
        }
        if (!authenticated && !initialSettled && !autoReconnect) {
          initialSettled = true
          readyReject(new Error(`Tree relay edge closed (${code}): ${reason}`))
          return
        }
        if (!stopped && !closedByCaller && !permanentlyRejected && autoReconnect) {
          reconnectTimer = setTimeout(() => { void dial() }, reconnectDelayMs)
          reconnectTimer.unref?.()
        }
      })

      sendJson(ws, {
        type: 'node/hello',
        protocolVersion,
        dialerNonce,
        dialer: buildAuthDescriptor(),
      })
    }

    const handle = {
      ready: readyPromise,
      isRejected: () => permanentlyRejected,
      close() {
        closedByCaller = true
        if (reconnectTimer) clearTimeout(reconnectTimer)
        if (!initialSettled) {
          initialSettled = true
          readyReject(new Error('Tree relay edge closed before ready'))
        }
        try { currentWs?.close(1000, 'Closed') } catch {}
        dialers.delete(handle)
      },
    }
    dialers.add(handle)
    void dial()
    return handle
  }

  function setExtraDirectCandidates(candidates) {
    configuredDirectCandidates = Array.isArray(candidates) ? [...candidates] : candidates
  }

  function directConnectionState(targetPath) {
    const pathKey = normalizeRootPath(targetPath).join('/')
    const active = directClients.get(pathKey)
    return {
      pathKey,
      transport: active && active.inner.isOpen() ? 'direct' : 'relay',
      candidateUrl: active?.candidateUrl ?? null,
      cooldownUntil: directCooldownUntil.get(pathKey) ?? 0,
      upgrading: inFlightUpgrades.has(pathKey),
    }
  }

  function inspectInternalMemoryForAudit() {
    return {
      parentPeerRouteId: parentEdge?.peerRouteId ?? null,
      directChildRouteIds: [...childEdges.keys()],
      childRegistrations: [...childRegistrations.values()],
    }
  }

  async function disconnectActiveTreeSessions() {
    ticketBook.clear()
    for (const waiter of pendingTunnelOffers.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('Tree sessions disconnected'))
    }
    pendingTunnelOffers.clear()
    for (const d of [...dialers]) d.close()
    for (const entry of [...directClients.values()]) {
      await entry.rpcClient.close().catch(() => {})
    }
    directClients.clear()
    directCooldownUntil.clear()
    for (const sess of [...directResponders]) {
      sess.close()
    }
    directResponders.clear()
    for (const rl of [...relayListeners]) {
      await rl.close().catch(() => {})
    }
    relayListeners.clear()
    for (const entry of [...rootClients.values()]) {
      await entry.rpcClient.close().catch(() => {})
    }
    rootClients.clear()
    rootInnerSessions.clear()
    inFlightRootClients.clear()
    knownNodeInstanceIds.clear()
    responder.closeAll()
    if (parentEdge) {
      if (parentEdge.heartbeatTimer) clearInterval(parentEdge.heartbeatTimer)
      try { parentEdge.ws.close(TREE_REJECT_CLOSE_CODE, 'Node left tree') } catch {}
      parentEdge = null
    }
    for (const child of childEdges.values()) {
      if (child.heartbeatTimer) clearInterval(child.heartbeatTimer)
      try { child.ws.close(TREE_REJECT_CLOSE_CODE, 'Node left tree') } catch {}
    }
    childEdges.clear()
    childRegistrations.clear()
    await stopListener()
    onTopologyChanged?.()
  }

  function resume() {
    stopped = false
  }

  async function stop() {
    stopped = true
    await disconnectActiveTreeSessions()
  }

  return {
    listen,
    connectEdge,
    listenRelayEdge,
    connectRelayEdge,
    decryptRootTopology,
    openRootRpcClient,
    callRemoteAsRoot,
    upgradeToDirect,
    setExtraDirectCandidates,
    directConnectionState,
    revokeSubtree,
    pushRegisterUpstream,
    broadcastEventToRoot: async (event) => {
      if (stopped || status().mode !== 'adopted') return
      await responder.broadcastEvent(event)
      for (const sess of directResponders) {
        await sess.broadcastEvent(event).catch(() => {})
      }
    },
    sendTunnelFrame,
    inspectInternalMemoryForAudit,
    disconnectActiveTreeSessions,
    resume,
    stop,
  }
}
