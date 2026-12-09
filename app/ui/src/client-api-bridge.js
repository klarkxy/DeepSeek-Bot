// Bridges `ds-bot/src/client/api.js` in the Vite app bundle to a lazily loaded `HostRegistry`
// so standalone and adopted machines incur zero cold-start JS or topology RPC overhead, while
// root machines and `<hostPath>:<id>` actions transparently route through `HostRegistry`.
import { call as rawCall } from '../../../ds-bot/src/client/api.js'

let activeRegistry = null
let loadingRegistry = null

function ensureRegistry() {
  if (activeRegistry) return Promise.resolve(activeRegistry)
  if (!loadingRegistry) {
    loadingRegistry = import('./host-registry.js').then(({ createHostRegistry }) => {
      activeRegistry = createHostRegistry({
        localTransport: { kind: 'local', hostPath: 'root', call: rawCall },
      })
      return activeRegistry
    })
  }
  return loadingRegistry
}

function isTreeId(val) {
  return typeof val === 'string' && (
    val.startsWith('root/')
    || val.startsWith('root:')
    || val.startsWith('tree-host:')
  )
}

function payloadTargetsTree(payload) {
  if (!payload || typeof payload !== 'object') return false
  if (typeof payload.hostPath === 'string' && payload.hostPath !== '' && payload.hostPath !== 'root') {
    return true
  }
  for (const v of Object.values(payload)) {
    if (isTreeId(v)) return true
    if (Array.isArray(v) && v.some(isTreeId)) return true
  }
  return false
}

export async function call(endpoint, payload, signal) {
  if (activeRegistry) return await activeRegistry.call(endpoint, payload, signal)
  if (endpoint === 'state') {
    const localState = await rawCall('state', payload, signal)
    if (localState?.treeMode === 'root') {
      const reg = await ensureRegistry()
      return await reg.hydrateInitialState(localState)
    }
    return localState
  }
  if (payloadTargetsTree(payload) || endpoint.startsWith('tree-')) {
    const reg = await ensureRegistry()
    return await reg.call(endpoint, payload, signal)
  }
  return await rawCall(endpoint, payload, signal)
}
