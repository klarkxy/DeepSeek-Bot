// Host capability declaration: every host reports once at startup what it can do.
// Backend tools, endpoint guards, and UI surfaces read this frozen record instead
// of branching on runtime names or ad-hoc environment flags.

export const DS_BOT_CAPABILITIES_ENV = 'DS_BOT_CAPABILITIES'
export const HOST_KINDS = Object.freeze(['desktop', 'serve', 'plugin'])
export const BROWSER_MODES = Object.freeze(['electron', 'cdp', 'none'])

const VALID_KINDS = new Set(HOST_KINDS)
const VALID_BROWSERS = new Set(BROWSER_MODES)

function defaultsForKind(kind, profileName) {
  if (kind === 'desktop') {
    return {
      kind: 'desktop',
      browser: 'electron',
      ownFrontend: true,
      managedEngine: true,
      desktopIpc: true,
      computerUse: true,
      chatgptSignIn: true,
      systemNotifications: true,
      nativeFolderPicker: true,
      directLinkDefault: false,
    }
  }
  if (kind === 'serve') {
    return {
      kind: 'serve',
      browser: 'none',
      ownFrontend: true,
      managedEngine: true,
      desktopIpc: false,
      computerUse: false,
      chatgptSignIn: false,
      systemNotifications: false,
      nativeFolderPicker: false,
      directLinkDefault: true,
    }
  }
  const isDshDesktop = profileName === 'desktop'
  return {
    kind: 'plugin',
    browser: isDshDesktop ? 'electron' : 'none',
    ownFrontend: false,
    managedEngine: false,
    desktopIpc: false,
    computerUse: true,
    chatgptSignIn: false,
    systemNotifications: isDshDesktop,
    nativeFolderPicker: isDshDesktop,
    directLinkDefault: false,
  }
}

export function createHostCapabilities(raw = {}, { profileName } = {}) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const kind = VALID_KINDS.has(input.kind) ? input.kind : 'plugin'
  const base = defaultsForKind(kind, profileName)
  const browser = VALID_BROWSERS.has(input.browser) ? input.browser : base.browser
  const pick = (key) => (typeof input[key] === 'boolean' ? input[key] : base[key])
  return Object.freeze({
    kind,
    browser,
    ownFrontend: pick('ownFrontend'),
    managedEngine: pick('managedEngine'),
    desktopIpc: pick('desktopIpc'),
    computerUse: pick('computerUse'),
    chatgptSignIn: pick('chatgptSignIn'),
    systemNotifications: pick('systemNotifications'),
    nativeFolderPicker: pick('nativeFolderPicker'),
    directLinkDefault: pick('directLinkDefault'),
  })
}

export function serializeHostCapabilities(raw = {}, options) {
  return JSON.stringify(createHostCapabilities(raw, options))
}

export function parseHostCapabilities(text, options) {
  if (typeof text !== 'string' || text.trim() === '') return null
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return createHostCapabilities(parsed, options)
  } catch {
    return null
  }
}

export function resolveHostCapabilities({ config, ctx, env = process.env } = {}) {
  const profileName = ctx?.get?.('profileContext')?.name
  if (config?.hostCapabilities !== undefined && config.hostCapabilities !== null && typeof config.hostCapabilities === 'object') {
    const explicit = createHostCapabilities(config.hostCapabilities, { profileName })
    if (config.ownWindow === true && !explicit.ownFrontend) {
      return createHostCapabilities({ ...explicit, ownFrontend: true }, { profileName })
    }
    return explicit
  }
  const fromEnv = parseHostCapabilities(env?.[DS_BOT_CAPABILITIES_ENV], { profileName })
  if (fromEnv !== null) {
    if (config?.ownWindow === true && !fromEnv.ownFrontend) {
      return createHostCapabilities({ ...fromEnv, ownFrontend: true }, { profileName })
    }
    return fromEnv
  }
  return createHostCapabilities(
    { kind: 'plugin', ...(config?.ownWindow === true ? { ownFrontend: true } : {}) },
    { profileName },
  )
}

export function hostCapabilitiesOf(rt, options) {
  return rt?.hostCapabilities ?? resolveHostCapabilities({ config: rt?.config, ctx: rt?.ctx, ...options })
}
