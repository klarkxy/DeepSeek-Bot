// Shared Electron-free engine startup for the desktop app, `ds-bot serve`, and Docker.
// Starts DSH strictly through `@deepseek-ai/dsh/profile-boot` with zero DSH patches.
import './install-socket-tos-guard.mjs'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import { resolve as resolvePath } from 'node:path'
import { loadLayeredEnv, reportSkippedBundles } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import {
  DS_BOT_CAPABILITIES_ENV,
  HOST_KINDS,
  createHostCapabilities,
  parseHostCapabilitiesPatch,
  serializeHostCapabilities,
} from 'ds-bot/host-capabilities'
import { writeAppPatch } from './app-patch.mjs'
import { reconcileGoal } from './goal-patch.mjs'
import { reconcileOfficeRuntime } from './office-patch.mjs'
import { CHECK_PROFILE, INSTALL_ANCHOR, PROFILE, loadAppProfile, loadCheckProfile } from './profile.mjs'
import { reconcileSearchSelector } from './search-patch.mjs'
import { unreadableSessions } from './session-check.mjs'

const VALID_KINDS = new Set(HOST_KINDS)
const VALID_UI_MODES = new Set(['web', 'none'])

const SYSTEM_CHROMIUM_CANDIDATES = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
]

function isExecutableFile(file, access = accessSync, exists = existsSync) {
  if (typeof file !== 'string' || file.trim() === '') return false
  try {
    if (!exists(file)) return false
    access(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function detectHeadlessChromium({
  env = process.env,
  exists = existsSync,
  access = accessSync,
} = {}) {
  const cdpUrl = typeof env?.DS_BOT_CDP_URL === 'string' ? env.DS_BOT_CDP_URL.trim() : ''
  if (cdpUrl !== '') return { available: true, cdpUrl }

  for (const key of ['DS_BOT_BROWSER_EXECUTABLE', 'CHROMIUM_PATH']) {
    const candidate = typeof env?.[key] === 'string' ? env[key].trim() : ''
    if (candidate !== '' && isExecutableFile(candidate, access, exists)) {
      return { available: true, executablePath: candidate }
    }
  }
  for (const candidate of SYSTEM_CHROMIUM_CANDIDATES) {
    if (isExecutableFile(candidate, access, exists)) {
      return { available: true, executablePath: candidate }
    }
  }
  return { available: false }
}

/**
 * DSH 0.2.2+ rejects wildcard bind addresses (`0.0.0.0` / `::`) at load.
 * Translate wildcards to the machine's concrete primary interface address,
 * falling back to loopback in isolated network namespaces.
 */
export function resolveListenHost(rawHost, { networkInterfacesFn = os.networkInterfaces } = {}) {
  const trimmed = typeof rawHost === 'string' && rawHost.trim() !== '' ? rawHost.trim() : '127.0.0.1'
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  if (unwrapped !== '0.0.0.0' && unwrapped !== '::') return unwrapped
  const wantFamily = unwrapped === '::' ? 'IPv6' : 'IPv4'
  const fallback = unwrapped === '::' ? '::1' : '127.0.0.1'
  try {
    const interfaces = networkInterfacesFn() ?? {}
    for (const entries of Object.values(interfaces)) {
      for (const info of entries ?? []) {
        const family = info.family === 4 ? 'IPv4' : info.family === 6 ? 'IPv6' : info.family
        if (family !== wantFamily || info.internal || typeof info.address !== 'string' || info.address === '') continue
        if (wantFamily === 'IPv6' && info.address.toLowerCase().startsWith('fe80:')) continue
        return info.address
      }
    }
  } catch {
    return fallback
  }
  return fallback
}

function parseTrustedHostSource(raw) {
  if (Array.isArray(raw)) return raw
  if (typeof raw !== 'string') return []
  const trimmed = raw.trim()
  if (trimmed === '') return []
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed)
    if (!Array.isArray(parsed)) {
      throw new Error('Invalid DS_BOT_TRUSTED_HOSTS JSON: expected an array of host strings.')
    }
    return parsed
  }
  return trimmed.split(',')
}

export function normalizeTrustedHosts(input, env = process.env) {
  const source = input !== undefined
    ? input
    : (env?.DS_BOT_TRUSTED_HOSTS ?? env?.DSH_TRUSTED_HOST ?? '')
  const rawList = parseTrustedHostSource(source)
  return [...new Set(rawList.map(item => String(item ?? '').trim()).filter(Boolean))]
}

function parseStandaloneCliArgs(argv) {
  const args = Array.isArray(argv) ? argv.slice(2) : []
  const out = { patchFiles: [] }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (typeof arg !== 'string' || !arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    const flag = eq >= 0 ? arg.slice(0, eq) : arg
    const readValue = () => {
      if (eq >= 0) return arg.slice(eq + 1)
      const next = args[i + 1]
      if (typeof next !== 'string' || next.startsWith('--')) {
        throw new Error(`Missing value for CLI option ${flag}`)
      }
      i += 1
      return next
    }
    if (flag === '--ui') out.ui = readValue()
    else if (flag === '--host') out.host = readValue()
    else if (flag === '--port') out.port = readValue()
    else if (flag === '--link-listen') out.linkListen = readValue()
    else if (flag === '--patch') out.patchFiles.push(readValue())
  }
  return out
}

function normalizeUiMode(raw) {
  if (raw === undefined || raw === '') return 'web'
  if (typeof raw === 'string' && VALID_UI_MODES.has(raw)) return raw
  throw new Error(`Invalid UI mode "${String(raw)}": expected "web" or "none".`)
}

export function resolveBootOptions(options = {}, { env = process.env, proc = process, argv = process.argv } = {}) {
  const hasIpc = typeof options.hasIpc === 'boolean'
    ? options.hasIpc
    : Boolean(proc?.connected) && typeof proc?.send === 'function'
  const cli = parseStandaloneCliArgs(argv)
  const predeclared = parseHostCapabilitiesPatch(env?.[DS_BOT_CAPABILITIES_ENV])
  const inferredKind = hasIpc ? 'desktop' : 'serve'
  const requestedKind = options.kind ?? predeclared?.kind ?? inferredKind
  if (!VALID_KINDS.has(requestedKind)) {
    throw new Error(`Invalid host capability kind "${String(requestedKind)}".`)
  }
  const kind = requestedKind
  const rawUi = options.ui !== undefined
    ? options.ui
    : (cli.ui !== undefined ? cli.ui : env?.DS_BOT_UI)
  const ui = normalizeUiMode(rawUi)
  const host = resolveListenHost(options.host ?? cli.host ?? env?.DS_BOT_HOST ?? '127.0.0.1')
  const port = String(options.port ?? cli.port ?? env?.DS_BOT_PORT ?? '0')
  const trustedHosts = normalizeTrustedHosts(options.trustedHosts, env)
  const rawLinkListen = options.linkListen ?? cli.linkListen ?? env?.DS_BOT_LINK_LISTEN
  const linkListen = typeof rawLinkListen === 'string' && rawLinkListen.trim() !== ''
    ? rawLinkListen.trim()
    : undefined
  const chromium = kind === 'serve'
    ? (options.chromium ?? detectHeadlessChromium({ env }))
    : { available: false }
  const hostCapabilities = createHostCapabilities({
    ...(predeclared ?? {}),
    kind,
    browser: kind === 'desktop' ? 'electron' : (chromium.available ? 'cdp' : 'none'),
    ownFrontend: kind === 'desktop' ? true : ui === 'web',
    desktopIpc: kind === 'desktop' && hasIpc,
    chatgptSignIn: kind === 'desktop' && hasIpc && (predeclared?.chatgptSignIn ?? true),
    ...(options.hostCapabilities ?? {}),
  }, { defaultKind: inferredKind })
  const hasExplicitPnpm = Object.prototype.hasOwnProperty.call(options, 'pnpm')
  const positionalPnpm = hasIpc && typeof argv?.[2] === 'string' && argv[2] !== '' && !argv[2].startsWith('-')
    ? argv[2]
    : undefined
  const pnpm = hasExplicitPnpm ? options.pnpm : positionalPnpm
  const rawPatchFiles = Array.isArray(options.patchFiles)
    ? options.patchFiles
    : (cli.patchFiles.length > 0 ? cli.patchFiles : [])
  const extraPatchFiles = rawPatchFiles
    .filter(item => typeof item === 'string' && item.trim() !== '')
    .map(item => resolvePath(item.trim()))
  const check = options.check !== undefined ? options.check : (env?.DS_BOT_CHECK || undefined)
  return {
    extraPatchFiles,
    hasIpc,
    kind,
    ui,
    host,
    port,
    trustedHosts,
    linkListen,
    chromium,
    hostCapabilities,
    pnpm,
    check,
  }
}

function runProfileWithoutDuplicateSignals(profileOptions, { manageSignals = false, proc = process } = {}) {
  if (!manageSignals || typeof proc?.on !== 'function' || typeof proc?.off !== 'function') {
    return runProfile(profileOptions)
  }
  const onNewListener = (event, listener) => {
    if ((event === 'SIGTERM' || event === 'SIGINT') && typeof listener === 'function' && /\binterrupt\((?:0|130)\)/.test(String(listener))) {
      queueMicrotask(() => {
        try { proc.off(event, listener) } catch {}
      })
    }
  }
  proc.on('newListener', onNewListener)
  const application = runProfile(profileOptions)
  const detachGuard = () => {
    try { proc.off('newListener', onNewListener) } catch {}
  }
  application.then(detachGuard, detachGuard)
  return application
}

export async function bootEngine(sendMessage = async () => {}, options = {}) {
  const resolved = resolveBootOptions(options)
  const { check, pnpm, host, port, ui, trustedHosts, linkListen, chromium, hostCapabilities, extraPatchFiles } = resolved
  const profile = check === undefined ? loadAppProfile() : loadCheckProfile()
  reportSkippedBundles('dsh', profile)
  const office = check === undefined ? reconcileOfficeRuntime(profile) : { patchFiles: [] }
  if (office.node !== undefined) process.env.DS_BOT_OFFICE_NODE = office.node
  if (pnpm !== undefined) {
    process.env.DS_BOT_PACKAGE_MANAGER = JSON.stringify({
      command: process.execPath,
      args: ['--expose-internals', pnpm],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
  }
  if (trustedHosts.length > 0) process.env.DS_BOT_TRUSTED_HOSTS = JSON.stringify(trustedHosts)
  else delete process.env.DS_BOT_TRUSTED_HOSTS
  if (check === undefined) {
    process.env[DS_BOT_CAPABILITIES_ENV] = serializeHostCapabilities(hostCapabilities)
    process.env.DS_BOT_HOST = host
    process.env.DS_BOT_PORT = port
    process.env.DS_BOT_UI = ui
    if (linkListen !== undefined) process.env.DS_BOT_LINK_LISTEN = linkListen
    if (chromium.executablePath && !process.env.DS_BOT_BROWSER_EXECUTABLE) {
      process.env.DS_BOT_BROWSER_EXECUTABLE = chromium.executablePath
    }
    if (chromium.cdpUrl && !process.env.DS_BOT_CDP_URL) {
      process.env.DS_BOT_CDP_URL = chromium.cdpUrl
    }
  }
  const application = runProfileWithoutDuplicateSignals({
    environment: loadLayeredEnv('dsh'),
    profile: check === undefined ? PROFILE : CHECK_PROFILE,
    resolvedProfile: { profile, installAnchor: INSTALL_ANCHOR },
    patchFiles: check === undefined
      ? [...writeAppPatch(profile), ...reconcileSearchSelector(profile), ...reconcileGoal(profile), ...office.patchFiles, ...extraPatchFiles]
      : [],
    args: ['--no-open', '--port', port],
    ...(pnpm === undefined ? {} : {
      packageManager: { command: process.execPath, args: ['--expose-internals', pnpm], env: { ELECTRON_RUN_AS_NODE: '1' } },
    }),
  }, { manageSignals: options.manageSignals === true })
  const finish = async () => {
    const { ctx } = await application
    if (check !== undefined) {
      const persistence = ctx.get('sessionPersistence')
      if (persistence === undefined) throw new Error(`The profile in ${profile.dir} does not store Sessions.`)
      await sendMessage({ type: 'checked', unreadable: await unreadableSessions(persistence, JSON.parse(readFileSync(check, 'utf8'))) })
      return
    }
    const [webServer, connection] = [ctx.get('webServer'), ctx.get('connection')]
    if (webServer === undefined || connection === undefined) {
      throw new Error(`The profile in ${profile.dir} does not start the engine's web server and connection`)
    }
    const missing = ['sessionController', 'workspaceRegistry'].filter(name => ctx.get(name) === undefined)
    if (missing.length > 0) {
      throw new Error(`The profile in ${profile.dir} did not start ${missing.join(', ')}; the engine log has the cause`)
    }
    const shownHost = host.includes(':') ? `[${host}]` : host
    const url = connection.authenticatedUrl(`http://${shownHost}:${String(webServer.port)}`)
    const injections = ui === 'none' ? [] : webServer.collectIndexInjections(connection.browserPeer)
    await sendMessage({
      type: 'ready',
      url,
      host,
      port: webServer.port,
      ui,
      hostCapabilities,
      injections,
    })
  }
  return { application, finish }
}
