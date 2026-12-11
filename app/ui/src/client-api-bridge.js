// Thin active-host RPC bridge for `ds-bot/src/client/api.js` in the Vite app bundle.
// Keeps zero `<hostPath>:<id>` prefix rewriting: local `root` and `tree-*` endpoints execute
// directly on local `api/bot`, while switched remote hosts tunnel raw payloads via `tree-rpc`.
import { call as rawCall } from '../../../ds-bot/src/client/api.js'
import {
  getActiveHostPath,
  isLocalOnlyTreeEndpoint,
  normalizeHostPathSafe,
  setActiveHostPath,
  setTreeRootMode,
} from './active-host.js'

let rootVerifiedOnBoot = false
let bootVerifyPromise = null

async function ensureLocalRootIfRestoredRemote(hostPath, signal) {
  if (rootVerifiedOnBoot) return true
  if (!bootVerifyPromise) {
    bootVerifyPromise = (async () => {
      try {
        const topo = await rawCall('tree-topology', {}, signal)
        rootVerifiedOnBoot = true
        if (topo?.mode === 'root') {
          setTreeRootMode(true)
          const target = Array.isArray(topo.hosts)
            ? topo.hosts.find(h => typeof h?.pathKey === 'string' && normalizeHostPathSafe(h.pathKey) === hostPath)
            : null
          if (target && target.online) return true
        } else {
          setTreeRootMode(false)
        }
      } catch {
        // Fall back safely to local host below.
      } finally {
        bootVerifyPromise = null
      }
      setActiveHostPath('root')
      return false
    })()
  }
  return await bootVerifyPromise
}

export async function call(endpoint, payload, signal) {
  const hostPath = getActiveHostPath()
  if (hostPath === 'root' || isLocalOnlyTreeEndpoint(endpoint)) {
    const res = await rawCall(endpoint, payload, signal)
    if (endpoint === 'state' && hostPath === 'root' && res && typeof res.treeMode === 'string') {
      rootVerifiedOnBoot = true
      setTreeRootMode(res.treeMode === 'root')
    }
    return res
  }
  const okRoot = await ensureLocalRootIfRestoredRemote(hostPath, signal)
  if (!okRoot) {
    return await rawCall(endpoint, payload, signal)
  }
  return await rawCall('tree-rpc', {
    path: hostPath,
    endpoint,
    payload: payload ?? {},
  }, signal)
}
