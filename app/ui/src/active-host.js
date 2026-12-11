const HOST_KEY = 'ds-bot:active-tree-host'
const LAYOUT_KEYS = new Set(['ds-bot:sidebar', 'ds-bot:surface', 'ds-bot:browser-width'])
const SEG_RE = /^[A-Za-z0-9._-]+$/

export function normalizeHostPath(raw) {
  const parts = Array.isArray(raw)
    ? raw.map(s => String(s ?? '').trim()).filter(Boolean)
    : String(raw ?? '').trim().replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  const segs = parts[0] === 'root' ? parts.slice(1) : parts
  if (segs.length === 0) return 'root'
  for (const s of segs) {
    if (s === '.' || s === '..' || !SEG_RE.test(s)) {
      throw Object.assign(new Error(`Invalid host segment "${s}"`), { code: 'bot/invalid' })
    }
  }
  return `root/${segs.join('/')}`
}

export const normalizeHostPathSafe = (raw) => {
  try { return normalizeHostPath(raw) } catch { return 'root' }
}

const readStored = () => {
  try { return normalizeHostPathSafe(globalThis.sessionStorage?.getItem(HOST_KEY) || 'root') } catch { return 'root' }
}
const writeStored = (p) => {
  try {
    if (p === 'root') globalThis.sessionStorage?.removeItem(HOST_KEY)
    else globalThis.sessionStorage?.setItem(HOST_KEY, p)
  } catch {}
}

let activePath = readStored()
let rootMode = false
const hostSubs = new Set()
const rootSubs = new Set()

export const getActiveHostPath = () => activePath
export function setActiveHostPath(next) {
  const norm = normalizeHostPath(next)
  if (norm === activePath) return activePath
  activePath = norm
  writeStored(norm)
  for (const fn of [...hostSubs]) { try { fn(norm) } catch {} }
  return activePath
}
export const subscribeActiveHost = (fn) => { hostSubs.add(fn); return () => hostSubs.delete(fn) }

export const isTreeRootMode = () => rootMode
export function setTreeRootMode(on) {
  const next = Boolean(on)
  if (next !== rootMode) {
    rootMode = next
    for (const fn of [...rootSubs]) { try { fn(rootMode) } catch {} }
  }
  if (!next && activePath !== 'root') setActiveHostPath('root')
}
export const subscribeTreeRootMode = (fn) => { rootSubs.add(fn); return () => rootSubs.delete(fn) }

export const isLocalOnlyTreeEndpoint = ep => typeof ep === 'string' && ep.startsWith('tree-')

export function buildActiveHostRpcBody(endpoint, payload = {}, hostPath = activePath) {
  const norm = normalizeHostPathSafe(hostPath)
  return (norm === 'root' || isLocalOnlyTreeEndpoint(endpoint))
    ? { endpoint, payload: payload ?? {} }
    : { endpoint: 'tree-rpc', payload: { path: norm, endpoint, payload: payload ?? {} } }
}

export const shownSessionStorageKey = (hostPath = activePath) => {
  const norm = normalizeHostPathSafe(hostPath)
  return norm === 'root' ? 'ds-bot:desktop-session' : `ds-bot:desktop-session:${norm}`
}

export function createHostScopedStorage(hostPath = activePath, base = globalThis.localStorage) {
  const norm = normalizeHostPathSafe(hostPath)
  if (norm === 'root' || !base) return base
  const pfx = `ds-bot:host:${norm}:`
  return {
    getItem(k) {
      try {
        const v = base.getItem(pfx + k)
        return v !== null ? v : (LAYOUT_KEYS.has(k) ? base.getItem(k) : null)
      } catch { return null }
    },
    setItem(k, v) { try { base.setItem(pfx + k, String(v)) } catch {} },
    removeItem(k) { try { base.removeItem(pfx + k) } catch {} },
  }
}

export function resetActiveHostForTests() {
  activePath = 'root'
  rootMode = false
  writeStored('root')
}
