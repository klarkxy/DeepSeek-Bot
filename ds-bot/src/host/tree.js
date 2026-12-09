// Host runtime integration for the DS Bot machine tree: mounts `createTreeNodeTransport`,
// encrypts local Bot/room summaries exclusively to Root's X25519 key, executes verified
// signed `root` commands, and exposes `tree-listen`, `tree-connect`, `tree-topology`, `tree-rpc`.
import { createTreeNodeTransport } from './tree/tree-transport.js'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

export function install(rt) {
  const getLocalSummary = () => {
    const bots = Object.values(rt.state?.bots ?? {}).map(b => ({
      id: b.id,
      name: b.name,
      role: b.role ?? '',
      hidden: Boolean(b.hidden),
    }))
    const rooms = Object.values(rt.state?.rooms ?? {}).map(r => ({
      id: r.id,
      name: r.name,
      members: Array.isArray(r.members) ? [...r.members] : [],
    }))
    return {
      hostName: rt.treeStore.publicStatus().hostName,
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
    void rt.load().then(() => { if (active) transport.pushRegisterUpstream() }, () => {})
    return () => {
      active = false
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
  })
}
