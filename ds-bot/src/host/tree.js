// Host runtime integration for the DS Bot machine tree: mounts `createTreeNodeTransport`,
// encrypts local Bot/room summaries exclusively to Root's X25519 key, executes verified
// signed `root` commands, and exposes a 0600 local-owner loopback bridge for `ds-bot tree` & `--host`.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { toBase64Url } from '../../link.js'
import { createTreeNodeTransport } from './tree/tree-transport.js'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const TREE_LOCAL_FILE = 'tree-local.json'

function writeAtomic0600(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') {
    try { chmodSync(tmp, 0o600) } catch {}
  }
  renameSync(tmp, file)
  if (process.platform !== 'win32') {
    try { chmodSync(file, 0o600) } catch {}
  }
}

function safeTokenMatch(expected, provided) {
  if (typeof expected !== 'string' || typeof provided !== 'string') return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.byteLength !== b.byteLength || a.byteLength === 0) return false
  return timingSafeEqual(a, b)
}

export function startLocalOwnerTreeBridge(rt) {
  const token = toBase64Url(new Uint8Array(randomBytes(32)))
  const instanceId = toBase64Url(new Uint8Array(randomBytes(8)))
  const infoFile = join(rt.home, TREE_LOCAL_FILE)
  let closed = false
  let server = null
  let reconcileTimer = null

  const isReadOnlyHost = () => typeof rt.readOnly === 'function' && rt.readOnly() !== undefined

  const removeOwnBridgeFile = () => {
    try {
      const current = JSON.parse(readFileSync(infoFile, 'utf8'))
      if (current?.pid === process.pid && current?.instanceId === instanceId) {
        rmSync(infoFile, { force: true })
      }
    } catch {
      // File absent or owned by another writer instance.
    }
  }

  const stopListening = () => {
    removeOwnBridgeFile()
    if (server) {
      const s = server
      server = null
      try { s.close() } catch {}
    }
  }

  const ensureListening = () => {
    if (closed || isReadOnlyHost()) {
      if (server) stopListening()
      return
    }
    if (server) return

    const srv = createServer(async (req, res) => {
      const sendJson = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      try {
        const auth = String(req.headers.authorization ?? '')
        const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
        if (!safeTokenMatch(token, bearer)) {
          sendJson(401, { ok: false, error: { code: 'bot/unauthorized', message: 'Invalid local tree owner token' } })
          return
        }
        if (req.method !== 'POST' || req.url !== '/v1/tree-local') {
          sendJson(404, { ok: false, error: { code: 'bot/not-found', message: 'Not found' } })
          return
        }
        const chunks = []
        let total = 0
        for await (const chunk of req) {
          total += chunk.length
          if (total > 2 * 1024 * 1024) {
            sendJson(413, { ok: false, error: { code: 'bot/invalid', message: 'Payload too large' } })
            return
          }
          chunks.push(chunk)
        }
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
        const { endpoint, payload = {} } = body
        const result = await rt.channelCall(endpoint, payload)
        sendJson(200, result)
      } catch (error) {
        sendJson(400, {
          ok: false,
          error: { code: error?.code ?? 'bot/invalid', message: error?.message ?? String(error) },
        })
      }
    })

    server = srv
    srv.listen(0, '127.0.0.1', () => {
      if (closed || server !== srv || isReadOnlyHost()) {
        try { srv.close() } catch {}
        return
      }
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      if (port > 0) {
        writeAtomic0600(infoFile, {
          pid: process.pid,
          instanceId,
          baseUrl: `http://127.0.0.1:${port}`,
          token,
        })
      }
    })
    srv.unref?.()
  }

  ensureListening()
  if (typeof rt.readOnly === 'function') {
    reconcileTimer = setInterval(ensureListening, 1_000)
    reconcileTimer.unref?.()
  }

  return () => {
    if (closed) return
    closed = true
    if (reconcileTimer) {
      clearInterval(reconcileTimer)
      reconcileTimer = null
    }
    stopListening()
  }
}

export function install(rt) {
  const getLocalSummary = () => {
    const bots = Object.values(rt.state?.bots ?? {}).map(b => ({
      id: b.id,
      sessionId: rt.chatOf?.(b.id) ?? b.sessionId ?? b.id,
      name: b.name,
      role: b.role ?? '',
      model: b.model ?? '',
      hidden: Boolean(b.hidden),
    }))
    const rooms = Object.values(rt.state?.rooms ?? {})
      .filter(r => r && r.named !== false)
      .map(r => ({
        id: r.id,
        sessionId: rt.sessionOfRoom?.(r) ?? r.sessionId ?? r.id,
        name: r.name,
        named: true,
        admin: r.admin ?? '',
        members: Array.isArray(r.members) ? [...r.members] : [],
      }))
    const inboxItems = typeof rt.inboxView === 'function' ? rt.inboxView() : []
    const pendingCount = Array.isArray(inboxItems)
      ? inboxItems.filter(item => item && (item.group === 'decide' || item.group === 'fix')).length
      : 0
    let runningCount = 0
    if (rt.live && typeof rt.live.values === 'function') {
      for (const entry of rt.live.values()) {
        if (entry?.turn !== undefined) runningCount += 1
      }
    }
    return {
      hostName: rt.treeStore.publicStatus().hostName,
      botCount: bots.filter(b => !b.hidden).length,
      roomCount: rooms.length,
      pendingCount,
      runningCount,
      bots,
      rooms,
      capabilities: rt.hostCapabilities,
    }
  }

  const transport = createTreeNodeTransport({
    treeStore: rt.treeStore,
    getLocalSummary,
    onRootRpc: async (method, params) => {
      if (method === 'tree.command') {
        return await rt.executeSignedRootCommand(params?.envelope)
      }
      throw invalid(`Unsupported tree RPC method "${String(method)}"`)
    },
    onTopologyChanged: () => {
      rt.notifyLive?.()
    },
  })

  rt.tree = transport
  rt.ctx.effect(() => {
    let active = true
    let summaryTimer = null
    let lastPushedJson = ''
    const pushIfSummaryChanged = () => {
      if (!active) return
      if (rt.treeStore.publicStatus().mode !== 'adopted') return
      const nextJson = JSON.stringify(getLocalSummary())
      if (nextJson === lastPushedJson) return
      lastPushedJson = nextJson
      transport.pushRegisterUpstream()
    }
    const scheduleSummaryPush = () => {
      if (!active || summaryTimer !== null) return
      if (rt.treeStore.publicStatus().mode !== 'adopted') return
      summaryTimer = setTimeout(() => {
        summaryTimer = null
        pushIfSummaryChanged()
      }, 250)
      summaryTimer.unref?.()
    }
    transport.resume?.()
    const stopBridge = startLocalOwnerTreeBridge(rt)
    const offLeave = rt.treeStore.onLeave?.(() => {
      void transport.disconnectActiveTreeSessions()
    })
    const offSaved = rt.onSaved?.(scheduleSummaryPush)
    const offInbox = rt.onInboxChanged?.(scheduleSummaryPush)
    const offStatus = rt.ctx.on?.('agent/status', scheduleSummaryPush)
    void rt.load().then(() => {
      if (!active) return
      lastPushedJson = JSON.stringify(getLocalSummary())
      transport.pushRegisterUpstream()
    }, () => {})
    return () => {
      active = false
      if (summaryTimer !== null) {
        clearTimeout(summaryTimer)
        summaryTimer = null
      }
      offStatus?.()
      offInbox?.()
      offSaved?.()
      offLeave?.()
      stopBridge()
      void transport.stop()
    }
  }, 'ds-bot: machine tree transport')

  rt.registerChannelRoutes('tree-transport', {
    'tree-listen': {
      handler: async ({ body }) => await transport.listen({
        host: typeof body?.host === 'string' ? body.host : '127.0.0.1',
        port: body?.port !== undefined ? Number(body.port) : 0,
      }),
    },
    'tree-connect': {
      handler: async ({ body }) => {
        if (typeof body?.url !== 'string' || body.url.trim() === '') {
          throw invalid('A WebSocket URL is required for tree-connect')
        }
        const edge = transport.connectEdge(body.url.trim(), {
          autoReconnect: body?.autoReconnect !== false,
        })
        return await edge.ready
      },
    },
    'tree-topology': {
      readOnly: true,
      handler: () => transport.decryptRootTopology(),
    },
    'tree-rpc': {
      handler: async ({ body }) => {
        if (!body?.path || !body?.endpoint) {
          throw invalid('tree-rpc requires target path and endpoint')
        }
        return await transport.callRemoteAsRoot(body.path, body.endpoint, body.payload ?? {})
      },
    },
    'tree-revoke': {
      handler: ({ body }) => {
        if (typeof body?.routeId !== 'string' || body.routeId.trim() === '') {
          throw invalid('tree-revoke requires routeId')
        }
        return transport.revokeSubtree(body.routeId.trim())
      },
    },
    'tree-upgrade-direct': {
      handler: async ({ body }) => {
        if (!body?.path) throw invalid('tree-upgrade-direct requires target path')
        return await transport.upgradeToDirect(body.path, { force: body?.force === true })
      },
    },
    'tree-listen-relay': {
      handler: async ({ body }) => {
        if (typeof body?.relayUrl !== 'string' || body.relayUrl.trim() === '') {
          throw invalid('tree-listen-relay requires relayUrl')
        }
        const listener = await transport.listenRelayEdge({
          relayUrl: body.relayUrl.trim(),
          accessToken: typeof body?.accessToken === 'string' ? body.accessToken : undefined,
        })
        return {
          relayUrl: listener.relayUrl,
          hostDeviceId: listener.hostDeviceId,
          hostPublicKey: listener.hostPublicKey,
          accessToken: listener.accessToken,
        }
      },
    },
    'tree-connect-relay': {
      handler: async ({ body }) => {
        if (typeof body?.relayUrl !== 'string' || !body?.targetMachineId || !body?.targetPublicKey) {
          throw invalid('tree-connect-relay requires relayUrl, targetMachineId, and targetPublicKey')
        }
        const edge = transport.connectRelayEdge({
          relayUrl: body.relayUrl.trim(),
          accessToken: typeof body?.accessToken === 'string' ? body.accessToken : undefined,
          targetMachineId: body.targetMachineId,
          targetPublicKey: body.targetPublicKey,
          autoReconnect: body?.autoReconnect !== false,
        })
        return await edge.ready
      },
    },
  })
}
