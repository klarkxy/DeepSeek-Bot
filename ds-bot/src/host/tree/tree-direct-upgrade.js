// Direct Noise IK upgrade (`tunnel/offer` & `tunnel/answer`, single-use expiring tickets,
// `/v1/tree-direct` E2E Noise IK transport, seamless fallback + cooldown) and third-party
// Relay (`link/server`) virtual duplex edge adapter for symmetric-NAT hosts.
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { networkInterfaces } from 'node:os'
import { WebSocket } from 'ws'
import {
  BaseTransport,
  HostLink,
  NoiseIkSession,
  RelayTransport,
  RpcClient,
  SecureMessageCodec,
  SecureTransport,
  createMessage,
  createNoisePrologue,
  decodeHandshakeHello,
  decodeMessage,
  encodeHandshakeHello,
  encodeMessage,
  fromBase64Url,
  randomToken,
  toBase64Url,
  utf8ByteLength,
} from '../../../link.js'

export const TREE_DIRECT_WS_PATH = '/v1/tree-direct'
export const DEFAULT_DIRECT_TICKET_TTL_MS = 15_000
export const DEFAULT_DIRECT_PROBE_TIMEOUT_MS = 3_000
export const DEFAULT_DIRECT_COOLDOWN_MS = 30_000
const DIRECT_MAX_FRAME_BYTES = 1024 * 1024

function formatWsHost(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

function isTailscaleIpv4(ip) {
  const parts = ip.split('.').map(Number)
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}

export function discoverDirectCandidates({
  listenHost = '',
  listenPort = 0,
  extraCandidates = [],
  includeNetworkInterfaces = true,
} = {}) {
  const seen = new Set()
  const ordered = []
  const pushUrl = (raw) => {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (trimmed === '') return
    let parsed
    try {
      parsed = new URL(trimmed)
    } catch {
      return
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return
    parsed.search = ''
    parsed.hash = ''
    if (parsed.pathname === '/' || parsed.pathname === '') {
      parsed.pathname = TREE_DIRECT_WS_PATH
    }
    const normalized = parsed.toString()
    if (!seen.has(normalized)) {
      seen.add(normalized)
      ordered.push(normalized)
    }
  }

  if (Array.isArray(extraCandidates)) {
    for (const item of extraCandidates) pushUrl(item)
  }

  if (Number.isInteger(listenPort) && listenPort > 0) {
    const cleanHost = String(listenHost || '').trim()
    const wildcard = cleanHost === '' || cleanHost === '0.0.0.0' || cleanHost === '::'
    if (!wildcard) {
      pushUrl(`ws://${formatWsHost(cleanHost)}:${listenPort}${TREE_DIRECT_WS_PATH}`)
    } else if (includeNetworkInterfaces) {
      const tailscaleIps = []
      const lanIpv4s = []
      const ipv6s = []
      const ifaces = networkInterfaces()
      for (const entries of Object.values(ifaces)) {
        for (const info of entries ?? []) {
          if (!info || info.internal) continue
          if (info.family === 'IPv4') {
            if (isTailscaleIpv4(info.address)) tailscaleIps.push(info.address)
            else lanIpv4s.push(info.address)
          } else if (info.family === 'IPv6' && !info.address.toLowerCase().startsWith('fe80:')) {
            const cleanV6 = info.address.split('%')[0]
            if (cleanV6) ipv6s.push(cleanV6)
          }
        }
      }
      for (const ip of [...tailscaleIps, ...lanIpv4s, ...ipv6s]) {
        pushUrl(`ws://${formatWsHost(ip)}:${listenPort}${TREE_DIRECT_WS_PATH}`)
      }
      if (ordered.length === 0) {
        pushUrl(`ws://127.0.0.1:${listenPort}${TREE_DIRECT_WS_PATH}`)
      }
    }
  }
  return ordered
}

export function sanitizeDirectCandidatesOnRoot(rawCandidates, {
  allowLoopback = true,
  maxCandidates = 8,
} = {}) {
  if (!Array.isArray(rawCandidates)) return []
  const seen = new Set()
  const valid = []
  for (const raw of rawCandidates) {
    if (valid.length >= maxCandidates) break
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.length > 512) continue
    let parsed
    try {
      parsed = new URL(trimmed)
    } catch {
      continue
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') continue
    if (parsed.username !== '' || parsed.password !== '') continue
    if (parsed.pathname !== TREE_DIRECT_WS_PATH) continue
    const portNum = parsed.port === '' ? (parsed.protocol === 'wss:' ? 443 : 80) : Number(parsed.port)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) continue
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (host === '' || host === '0.0.0.0' || host === '::') continue
    if (host.startsWith('169.254.') || host.startsWith('fe80:')) continue
    const isLoopback = host === 'localhost' || host === '::1' || host.startsWith('127.')
    if (isLoopback && !allowLoopback) continue
    parsed.search = ''
    parsed.hash = ''
    const clean = parsed.toString()
    if (!seen.has(clean)) {
      seen.add(clean)
      valid.push(clean)
    }
  }
  return valid
}

export function createDirectTicketBook({
  ttlMs = DEFAULT_DIRECT_TICKET_TTL_MS,
  maxTickets = 64,
  nowFn = Date.now,
} = {}) {
  const tickets = new Map()

  const sweep = (now) => {
    for (const [key, entry] of tickets.entries()) {
      if (now > entry.expiresAt) tickets.delete(key)
    }
  }

  const issue = ({ offerId, rootMachineId } = {}) => {
    const now = nowFn()
    sweep(now)
    while (tickets.size >= maxTickets) {
      const oldestKey = tickets.keys().next().value
      if (oldestKey === undefined) break
      tickets.delete(oldestKey)
    }
    const ticket = randomToken(32)
    const expiresAt = now + ttlMs
    tickets.set(ticket, {
      ticket,
      offerId: String(offerId || ''),
      rootMachineId: String(rootMachineId || ''),
      expiresAt,
    })
    return { ticket, expiresAt }
  }

  const redeem = (rawTicket) => {
    if (typeof rawTicket !== 'string' || rawTicket.trim() === '') return null
    const key = rawTicket.trim()
    const now = nowFn()
    const entry = tickets.get(key)
    // Single-use guarantee: consume immediately before expiry check.
    tickets.delete(key)
    sweep(now)
    if (!entry || now > entry.expiresAt) return null
    return entry
  }

  const clear = () => {
    tickets.clear()
  }

  return { issue, redeem, clear }
}

function encodeDirectWireFrame(frame) {
  const json = JSON.stringify(frame)
  if (utf8ByteLength(json) > DIRECT_MAX_FRAME_BYTES) {
    throw new Error('Direct wire frame exceeds maximum byte size')
  }
  return json
}

function decodeDirectWireFrame(raw) {
  const text = typeof raw === 'string'
    ? raw
    : Buffer.isBuffer(raw)
      ? raw.toString('utf8')
      : Buffer.from(raw).toString('utf8')
  if (utf8ByteLength(text) > DIRECT_MAX_FRAME_BYTES) {
    throw new Error('Direct wire frame exceeds maximum byte size')
  }
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
    throw new Error('Malformed direct wire frame')
  }
  return parsed
}

export class DirectWsInnerTransport extends BaseTransport {
  constructor({ candidateUrl, ticket, localDeviceId, remoteDeviceId, connectTimeoutMs = DEFAULT_DIRECT_PROBE_TIMEOUT_MS }) {
    super()
    this.candidateUrl = candidateUrl
    this.ticket = ticket
    this.localDeviceId = localDeviceId
    this.remoteDeviceId = remoteDeviceId
    this.connectTimeoutMs = connectTimeoutMs
    this.connectionId = ''
    this.ws = null
    this.closed = false
    this.closeReason = undefined
    this.handshakeHandlers = new Set()
    this.stats = { mode: 'Direct', connected: false, bytesSent: 0, bytesReceived: 0 }
  }

  isOpen() {
    return Boolean(!this.closed && this.ws && this.ws.readyState === WebSocket.OPEN && this.connectionId !== '')
  }

  async connect() {
    if (this.ws) return
    const targetUrl = new URL(this.candidateUrl)
    targetUrl.searchParams.set('ticket', this.ticket)
    const ws = new WebSocket(targetUrl.toString(), { maxPayload: DIRECT_MAX_FRAME_BYTES })
    this.ws = ws

    await new Promise((resolveConnect, rejectConnect) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        const err = Object.assign(new Error('Direct upgrade probe timed out'), { code: 'DIRECT_PROBE_TIMEOUT' })
        this.closeReason = err
        try { ws.terminate() } catch {}
        rejectConnect(err)
      }, this.connectTimeoutMs)
      timer.unref?.()

      const onInitialMessage = (raw) => {
        let frame
        try {
          frame = decodeDirectWireFrame(raw)
        } catch (err) {
          finishError(err)
          return
        }
        if (frame.type !== 'direct/ready' || typeof frame.connectionId !== 'string' || frame.connectionId === '') {
          finishError(new Error('Expected direct/ready prologue frame'))
          return
        }
        this.connectionId = frame.connectionId
        this.stats.connected = true
        ws.off('message', onInitialMessage)
        ws.on('message', onRuntimeMessage)
        settled = true
        clearTimeout(timer)
        resolveConnect()
      }

      const onRuntimeMessage = (raw) => {
        let frame
        try {
          frame = decodeDirectWireFrame(raw)
        } catch {
          void this.close()
          return
        }
        if (frame.type === 'direct/handshake' && typeof frame.step === 'number' && typeof frame.data === 'string') {
          const bytes = fromBase64Url(frame.data)
          this.stats.bytesReceived += bytes.byteLength
          for (const cb of this.handshakeHandlers) cb(frame.step, bytes)
          return
        }
        if (frame.type === 'direct/data' && typeof frame.ciphertext === 'string') {
          const bytes = fromBase64Url(frame.ciphertext)
          this.stats.bytesReceived += bytes.byteLength
          this.emit(bytes)
        }
      }

      const finishError = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.closeReason = err instanceof Error ? err : new Error(String(err))
        try { ws.close(1008, 'Direct handshake error') } catch {}
        rejectConnect(this.closeReason)
      }

      ws.on('message', onInitialMessage)
      ws.on('error', (err) => {
        if (!settled) {
          finishError(err)
          return
        }
        void this.close()
      })
      ws.on('close', (code, reasonBuf) => {
        const reasonText = reasonBuf ? reasonBuf.toString() : ''
        if (!settled) {
          settled = true
          clearTimeout(timer)
          const err = Object.assign(new Error(`Direct socket closed (${code}): ${reasonText}`), { code })
          this.closeReason = err
          rejectConnect(err)
          return
        }
        if (!this.closed) {
          this.closed = true
          this.stats.connected = false
          this.emitClose()
        }
      })
    })
  }

  connectionInfo() {
    if (!this.connectionId) throw new Error('Direct transport is not connected')
    return {
      connectionId: this.connectionId,
      localDeviceId: this.localDeviceId,
      remoteDeviceId: this.remoteDeviceId,
    }
  }

  onHandshake(cb) {
    this.handshakeHandlers.add(cb)
    return () => this.handshakeHandlers.delete(cb)
  }

  async sendHandshake(step, bytes) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Direct WebSocket is not open')
    }
    this.stats.bytesSent += bytes.byteLength
    this.ws.send(encodeDirectWireFrame({
      type: 'direct/handshake',
      step,
      data: toBase64Url(bytes),
    }))
  }

  async send(bytes) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Direct WebSocket is not open')
    }
    this.stats.bytesSent += bytes.byteLength
    this.ws.send(encodeDirectWireFrame({
      type: 'direct/data',
      ciphertext: toBase64Url(bytes),
    }))
  }

  getStats() {
    return { ...this.stats, connected: this.isOpen() }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.stats.connected = false
    const sock = this.ws
    this.ws = null
    if (sock) {
      try {
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          sock.close(1000, 'Closed')
        }
      } catch {}
    }
    this.emitClose()
  }
}

export function attachDirectResponderSocket(ws, {
  localIdentity,
  expectedRootNoisePublicKey,
  expectedRootDeviceId,
  onRpc,
  handshakeTimeoutMs = 10_000,
}) {
  if (!expectedRootNoisePublicKey || !expectedRootDeviceId) {
    try { ws.close(1008, 'Node is not adopted by a root') } catch {}
    return { close: () => {}, broadcastEvent: async () => {} }
  }

  const connectionId = randomUUID()
  const noise = new NoiseIkSession({
    role: 'responder',
    localPrivateKey: localIdentity.privateKey,
    localPublicKey: localIdentity.publicKey,
    remotePublicKey: expectedRootNoisePublicKey,
    prologue: createNoisePrologue(connectionId, localIdentity.deviceId, expectedRootDeviceId),
  })
  const incoming = new SecureMessageCodec()
  const outgoing = new SecureMessageCodec()
  let closed = false
  let sendTail = Promise.resolve()

  const sendEncrypted = (plainBytes) => {
    const run = sendTail.then(async () => {
      if (closed || !noise.complete || ws.readyState !== WebSocket.OPEN) return
      for (const chunk of outgoing.encode(plainBytes)) {
        const ct = noise.encrypt(chunk)
        ws.send(encodeDirectWireFrame({ type: 'direct/data', ciphertext: toBase64Url(ct) }))
      }
    })
    sendTail = run.catch(() => {})
    return run
  }

  const cleanup = () => {
    if (closed) return
    closed = true
    clearTimeout(hsTimer)
    try { noise.destroy() } catch {}
    incoming.reset()
    outgoing.reset()
  }

  const hsTimer = setTimeout(() => {
    if (!noise.complete && !closed) {
      cleanup()
      try { ws.close(1008, 'Direct Noise handshake timeout') } catch {}
    }
  }, handshakeTimeoutMs)
  hsTimer.unref?.()

  ws.on('close', cleanup)
  ws.on('error', cleanup)

  ws.on('message', async (raw) => {
    if (closed) return
    let frame
    try {
      frame = decodeDirectWireFrame(raw)
    } catch {
      cleanup()
      try { ws.close(1008, 'Malformed direct frame') } catch {}
      return
    }
    try {
      if (!noise.complete) {
        if (frame.type !== 'direct/handshake' || frame.step !== 1 || typeof frame.data !== 'string') {
          throw new Error('Expected step 1 Noise handshake')
        }
        const helloBytes = noise.readHandshake(fromBase64Url(frame.data))
        decodeHandshakeHello(helloBytes)
        const step2 = noise.writeHandshake(encodeHandshakeHello({ name: localIdentity.hostName ?? localIdentity.deviceId }))
        clearTimeout(hsTimer)
        ws.send(encodeDirectWireFrame({
          type: 'direct/handshake',
          step: 2,
          data: toBase64Url(step2),
        }))
        return
      }
      if (frame.type !== 'direct/data' || typeof frame.ciphertext !== 'string') return
      const decodedBytes = incoming.decode(noise.decrypt(fromBase64Url(frame.ciphertext)))
      if (!decodedBytes) return
      const msg = decodeMessage(decodedBytes)
      if (msg.type !== 'rpc.request') return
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
      await sendEncrypted(encodeMessage(outMsg))
    } catch {
      cleanup()
      try { ws.close(1008, 'Direct Noise session failed') } catch {}
    }
  })

  try {
    ws.send(encodeDirectWireFrame({ type: 'direct/ready', connectionId }))
  } catch {
    cleanup()
  }

  return {
    broadcastEvent: async (eventPayload) => {
      if (closed || !noise.complete) return
      await sendEncrypted(encodeMessage(createMessage('event', eventPayload)))
    },
    close: () => {
      cleanup()
      try { ws.close(1000, 'Closed') } catch {}
    },
  }
}

/**
 * Virtual WebSocket-compatible duplex stream used to run unmodified tree edge handshakes,
 * heartbeats, registrations, revocations, and `route/frame` relaying over `link/server`.
 */
export class VirtualTreeSocket extends EventEmitter {
  constructor({ sendRaw, onLocalClose }) {
    super()
    this.readyState = WebSocket.OPEN
    this._sendRaw = sendRaw
    this._onLocalClose = onLocalClose
  }

  send(data) {
    if (this.readyState !== WebSocket.OPEN) return
    void Promise.resolve(this._sendRaw(String(data))).catch(() => {
      this._remoteClose(1006, 'Relay send failed')
    })
  }

  close(code = 1000, reason = '') {
    if (this.readyState === WebSocket.CLOSED) return
    this.readyState = WebSocket.CLOSED
    const reasonStr = typeof reason === 'string' ? reason : String(reason ?? '')
    void Promise.resolve(this._onLocalClose?.(code, reasonStr)).catch(() => {})
    this.emit('close', code, Buffer.from(reasonStr, 'utf8'))
  }

  terminate() {
    this.close(1006, 'Terminated')
  }

  _deliverMessage(raw) {
    if (this.readyState !== WebSocket.OPEN) return
    this.emit('message', raw)
  }

  _remoteClose(code = 1000, reason = '') {
    if (this.readyState === WebSocket.CLOSED) return
    this.readyState = WebSocket.CLOSED
    const reasonStr = typeof reason === 'string' ? reason : String(reason ?? '')
    this.emit('close', code, Buffer.from(reasonStr, 'utf8'))
  }
}

export async function createRelayEdgeListener({
  relayUrl,
  accessToken = randomToken(32),
  identity, // { deviceId, publicKey, privateKey, hostName? }
  allowedPeerMachineIds, // optional Set or predicate (deviceId) => boolean
  onIncomingSocket,
  timeoutMs = 10_000,
}) {
  if (typeof relayUrl !== 'string' || relayUrl.trim() === '') {
    throw new Error('relayUrl is required for createRelayEdgeListener')
  }
  const sessions = new Map() // edgeSessionId -> { ws, peerDeviceId }

  const isPeerAllowed = (deviceId) => {
    if (!allowedPeerMachineIds) return true
    if (typeof allowedPeerMachineIds === 'function') return Boolean(allowedPeerMachineIds(deviceId))
    if (allowedPeerMachineIds instanceof Set) return allowedPeerMachineIds.has(deviceId)
    return true
  }

  let hostLink = null
  hostLink = new HostLink({
    url: relayUrl.trim(),
    identity: {
      deviceId: identity.deviceId,
      publicKey: identity.publicKey,
      privateKey: identity.privateKey,
    },
    accessToken,
    name: identity.hostName || identity.deviceId,
    admits: deviceId => isPeerAllowed(deviceId),
    authorize: deviceId => isPeerAllowed(deviceId),
    onStatus: (st) => {
      if (st === 'offline' || st === 'stopped') {
        for (const [sid, entry] of [...sessions.entries()]) {
          sessions.delete(sid)
          entry.ws._remoteClose(1006, 'Relay server disconnected')
        }
      }
    },
    handle: async (method, params, { deviceId }) => {
      if (method === 'tree.edge.open') {
        const edgeSessionId = typeof params?.edgeSessionId === 'string' ? params.edgeSessionId : ''
        if (!edgeSessionId || sessions.has(edgeSessionId)) {
          throw new Error('Invalid or duplicate edgeSessionId')
        }
        const vws = new VirtualTreeSocket({
          sendRaw: (raw) => {
            hostLink.emit('tree.edge.frame', null, targetDev => (
              targetDev === deviceId ? { edgeSessionId, raw } : { ignore: true }
            ))
          },
          onLocalClose: (code, reason) => {
            sessions.delete(edgeSessionId)
            hostLink.emit('tree.edge.close', null, targetDev => (
              targetDev === deviceId ? { edgeSessionId, code, reason } : { ignore: true }
            ))
          },
        })
        sessions.set(edgeSessionId, { ws: vws, peerDeviceId: deviceId })
        onIncomingSocket(vws)
        return { ok: true }
      }
      if (method === 'tree.edge.frame') {
        const entry = sessions.get(params?.edgeSessionId)
        if (!entry || entry.peerDeviceId !== deviceId || typeof params?.raw !== 'string') {
          throw new Error('Unknown relay tree edge session')
        }
        entry.ws._deliverMessage(params.raw)
        return { ok: true }
      }
      if (method === 'tree.edge.close') {
        const entry = sessions.get(params?.edgeSessionId)
        if (entry && entry.peerDeviceId === deviceId) {
          sessions.delete(params.edgeSessionId)
          entry.ws._remoteClose(
            Number.isInteger(params?.code) ? params.code : 1000,
            typeof params?.reason === 'string' ? params.reason : '',
          )
        }
        return { ok: true }
      }
      throw new Error(`Unsupported tree relay edge method "${String(method)}"`)
    },
  })

  hostLink.start()
  await hostLink.waitOnline(timeoutMs)

  return {
    relayUrl: relayUrl.trim(),
    hostDeviceId: identity.deviceId,
    hostPublicKey: identity.publicKey,
    accessToken,
    async close() {
      for (const [sid, entry] of [...sessions.entries()]) {
        sessions.delete(sid)
        entry.ws._remoteClose(1000, 'Listener closed')
      }
      await hostLink.stop()
    },
  }
}

export async function dialRelayEdgeSocket({
  relayUrl,
  accessToken = randomToken(32),
  identity, // { deviceId, publicKey, privateKey, hostName? }
  targetMachineId,
  targetPublicKey,
  handshakeTimeoutMs = 10_000,
}) {
  const edgeSessionId = randomUUID()
  const relay = new RelayTransport(relayUrl.trim(), {
    deviceId: identity.deviceId,
    identityKey: identity.publicKey,
    accessToken,
    targetDeviceId: targetMachineId,
    handshakeTimeoutMs,
  })
  const secure = new SecureTransport(
    relay,
    {
      deviceId: identity.deviceId,
      publicKey: identity.publicKey,
      privateKey: identity.privateKey,
    },
    {
      deviceId: targetMachineId,
      identityKey: targetPublicKey,
    },
    { hello: { name: identity.hostName || identity.deviceId }, handshakeTimeoutMs },
  )
  const rpcClient = new RpcClient(secure, 15_000)

  let localClosing = false
  const vws = new VirtualTreeSocket({
    sendRaw: async (raw) => {
      await rpcClient.rpc('tree.edge.frame', { edgeSessionId, raw })
    },
    onLocalClose: async (code, reason) => {
      localClosing = true
      await rpcClient.rpc('tree.edge.close', { edgeSessionId, code, reason }).catch(() => {})
      await rpcClient.close().catch(() => {})
    },
  })

  rpcClient.onEvent((evt) => {
    if (!evt || typeof evt !== 'object') return
    if (evt.event === 'tree.edge.frame' && evt.data?.edgeSessionId === edgeSessionId && typeof evt.data?.raw === 'string') {
      vws._deliverMessage(evt.data.raw)
      return
    }
    if (evt.event === 'tree.edge.close' && evt.data?.edgeSessionId === edgeSessionId) {
      localClosing = true
      const closeCode = Number.isInteger(evt.data.code) ? evt.data.code : 1000
      const closeReason = typeof evt.data.reason === 'string' ? evt.data.reason : ''
      vws._remoteClose(closeCode, closeReason)
      void rpcClient.close().catch(() => {})
    }
  })

  rpcClient.onClose(() => {
    if (!localClosing) {
      vws._remoteClose(1006, 'Relay tunnel closed')
    }
  })

  await rpcClient.connect()
  try {
    await rpcClient.rpc('tree.edge.open', { edgeSessionId })
  } catch (error) {
    localClosing = true
    await rpcClient.close().catch(() => {})
    throw error
  }
  return vws
}
