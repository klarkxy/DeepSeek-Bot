// Shared Electron-free engine startup for the desktop app, `ds-bot serve`, and Docker.
// Starts DSH strictly through `@deepseek-ai/dsh/profile-boot` with zero DSH patches.
import './install-socket-tos-guard.mjs'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import { loadLayeredEnv, reportSkippedBundles } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import {
  DS_BOT_CAPABILITIES_ENV,
  createHostCapabilities,
  parseHostCapabilities,
  serializeHostCapabilities,
} from '../../ds-bot/src/shared/host-capabilities.js'
import { writeAppPatch } from './app-patch.mjs'
import { reconcileGoal } from './goal-patch.mjs'
import { reconcileOfficeRuntime } from './office-patch.mjs'
import { CHECK_PROFILE, INSTALL_ANCHOR, PROFILE, loadAppProfile, loadCheckProfile } from './profile.mjs'
import { reconcileSearchSelector } from './search-patch.mjs'
import { unreadableSessions } from './session-check.mjs'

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

export function normalizeTrustedHosts(input, env = process.env) {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(',')
      : String(env?.DS_BOT_TRUSTED_HOSTS ?? env?.DSH_TRUSTED_HOST ?? '').split(',')
  return [...new Set(rawList.map(item => String(item ?? '').trim()).filter(Boolean))]
}

export function resolveBootOptions(options = {}, { env = process.env, proc = process, argv = process.argv } = {}) {
  const hasIpc = typeof options.hasIpc === 'boolean'
    ? options.hasIpc
    : Boolean(proc?.connected) && typeof proc?.send === 'function'
  const predeclared = parseHostCapabilities(env?.[DS_BOT_CAPABILITIES_ENV])
  const kind = options.kind ?? predeclared?.kind ?? (hasIpc ? 'desktop' : 'serve')
  const ui = options.ui === 'none' || env?.DS_BOT_UI === 'none' ? 'none' : 'web'
  const host = resolveListenHost(options.host ?? env?.DS_BOT_HOST ?? '127.0.0.1')
  const port = String(options.port ?? env?.DS_BOT_PORT ?? '0')
  const trustedHosts = normalizeTrustedHosts(options.trustedHosts, env)
  const linkListen = typeof options.linkListen === 'string' && options.linkListen.trim() !== ''
    ? options.linkListen.trim()
    : (typeof env?.DS_BOT_LINK_LISTEN === 'string' && env.DS_BOT_LINK_LISTEN.trim() !== '' ? env.DS_BOT_LINK_LISTEN.trim() : undefined)
  const chromium = kind === 'serve'
    ? (options.chromium ?? detectHeadlessChromium({ env }))
    : { available: false }
  const hostCapabilities = createHostCapabilities({
    ...(predeclared ?? {}),
    kind,
    browser: kind === 'desktop' ? 'electron' : (chromium.available ? 'cdp' : 'none'),
    ownFrontend: kind === 'desktop' ? true : ui === 'web',
    desktopIpc: kind === 'desktop' && hasIpc,
    ...(options.hostCapabilities ?? {}),
  })
  const pnpm = options.pnpm !== undefined ? options.pnpm : argv[2]
  const check = options.check !== undefined ? options.check : (env?.DS_BOT_CHECK || undefined)
  return {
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

export async function bootEngine(sendMessage = async () => {}, options = {}) {
  const resolved = resolveBootOptions(options)
  const { check, pnpm, host, port, ui, trustedHosts, linkListen, chromium, hostCapabilities } = resolved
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
  if (check === undefined) {
    process.env[DS_BOT_CAPABILITIES_ENV] = serializeHostCapabilities(hostCapabilities)
    process.env.DS_BOT_HOST = host
    process.env.DS_BOT_PORT = port
    process.env.DS_BOT_UI = ui
    if (trustedHosts.length > 0) process.env.DS_BOT_TRUSTED_HOSTS = JSON.stringify(trustedHosts)
    else delete process.env.DS_BOT_TRUSTED_HOSTS
    if (linkListen !== undefined) process.env.DS_BOT_LINK_LISTEN = linkListen
    if (chromium.executablePath && !process.env.DS_BOT_BROWSER_EXECUTABLE) {
      process.env.DS_BOT_BROWSER_EXECUTABLE = chromium.executablePath
    }
    if (chromium.cdpUrl && !process.env.DS_BOT_CDP_URL) {
      process.env.DS_BOT_CDP_URL = chromium.cdpUrl
    }
  }
  const application = runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: check === undefined ? PROFILE : CHECK_PROFILE,
    resolvedProfile: { profile, installAnchor: INSTALL_ANCHOR },
    patchFiles: check === undefined
      ? [...writeAppPatch(profile), ...reconcileSearchSelector(profile), ...reconcileGoal(profile), ...office.patchFiles]
      : [],
    args: ['--no-open', '--port', port],
    ...(pnpm === undefined ? {} : {
      packageManager: { command: process.execPath, args: ['--expose-internals', pnpm], env: { ELECTRON_RUN_AS_NODE: '1' } },
    }),
  })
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
