import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { createHeadlessCdpConnector } from '../src/host/browser-plugins.js'
import { parseLinkListenAddress } from '../src/host/phone.js'
import {
  createHostCapabilities,
  parseHostCapabilities,
  resolveHostCapabilities,
  serializeHostCapabilities,
} from '../src/shared/host-capabilities.js'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function makeCtx(profileName = 'ds-bot') {
  const ctx = fakeContext({ services: { profileContext: { name: profileName } } })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    if (options.path === '/api/bot') route = options
    return register(options)
  }
  ctx.call = async (endpoint, payload = {}) => {
    const res = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }
  return ctx
}

test('resolveHostCapabilities models desktop, serve, and plugin declarations deterministically', () => {
  const desktop = resolveHostCapabilities({
    env: { DS_BOT_CAPABILITIES: serializeHostCapabilities({ kind: 'desktop' }) },
  })
  assert.equal(Object.isFrozen(desktop), true)
  assert.deepEqual(desktop, {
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
  })

  const serveNoUi = resolveHostCapabilities({
    config: { hostCapabilities: { kind: 'serve', ownFrontend: false, browser: 'cdp' } },
  })
  assert.deepEqual(serveNoUi, {
    kind: 'serve',
    browser: 'cdp',
    ownFrontend: false,
    managedEngine: true,
    desktopIpc: false,
    computerUse: false,
    chatgptSignIn: false,
    systemNotifications: false,
    nativeFolderPicker: false,
    directLinkDefault: true,
  })

  const dshDesktopPlugin = resolveHostCapabilities({
    ctx: { get: name => (name === 'profileContext' ? { name: 'desktop' } : undefined) },
    env: {},
  })
  assert.equal(dshDesktopPlugin.kind, 'plugin')
  assert.equal(dshDesktopPlugin.browser, 'electron')
  assert.equal(dshDesktopPlugin.ownFrontend, false)
  assert.equal(dshDesktopPlugin.managedEngine, false)
  assert.equal(dshDesktopPlugin.chatgptSignIn, false)

  assert.equal(parseHostCapabilities('not-json'), null)
  assert.equal(createHostCapabilities({ kind: 'unknown' }).kind, 'plugin')
})

test('serve host capabilities disable computer use and ChatGPT sign-in while starting DirectHostLink by default', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-serve-caps-'))
  const botHome = join(dir, 'bot')
  mkdirSync(botHome, { recursive: true })
  writeFileSync(join(botHome, 'state.json'), JSON.stringify({ version: 1, mainBotIds: ['chief'], bots: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } }, rooms: {} }))
  const ctx = makeCtx('ds-bot')
  t.after(async () => {
    await ctx.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  const rt = createRuntime(ctx, {
    home: botHome,
    github: false,
    hostCapabilities: { kind: 'serve', browser: 'none', ownFrontend: true },
    linkListen: '127.0.0.1:0',
  })

  const stateRes = await ctx.call('state', {})
  assert.equal(stateRes.ok, true)
  assert.equal(stateRes.value.hostCapabilities.kind, 'serve')
  assert.equal(stateRes.value.computer.available, false)
  assert.equal(stateRes.value.computer.enabled, false)

  const chatgptRes = await ctx.call('chatgpt', {})
  assert.equal(chatgptRes.ok, true)
  assert.equal(chatgptRes.value.state, 'unsupported')

  const compRes = await ctx.call('computer-set-enabled', { enabled: true })
  assert.equal(compRes.ok, false)
  assert.match(compRes.error.message, /not available on this host/i)

  const deadline = Date.now() + 5_000
  let phone = rt.phoneView()
  while (phone.status !== 'online' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
    phone = rt.phoneView()
  }
  assert.equal(phone.on, true)
  assert.equal(phone.mode, 'direct')
  assert.equal(phone.status, 'online')
  assert.equal(phone.listening?.host, '127.0.0.1')
  assert.ok(Number.isInteger(phone.listening?.port) && phone.listening.port > 0)
})

test('parseLinkListenAddress handles IPv4, IPv6, bare host, and bare port', () => {
  assert.deepEqual(parseLinkListenAddress('127.0.0.1:19000'), { host: '127.0.0.1', port: 19000 })
  assert.deepEqual(parseLinkListenAddress('[::1]:19001'), { host: '::1', port: 19001 })
  assert.deepEqual(parseLinkListenAddress('[::1]', 17831), { host: '::1', port: 17831 })
  assert.deepEqual(parseLinkListenAddress('100.64.0.9', 17831), { host: '100.64.0.9', port: 17831 })
  assert.deepEqual(parseLinkListenAddress('0'), { host: '127.0.0.1', port: 0 })
})

test('createHeadlessCdpConnector launches per-Bot Chromium once, reuses while alive, and kills on dispose', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cdp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const spawned = []
  const spawnImpl = (cmd, args) => {
    const child = new EventEmitter()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.killed = false
    child.kill = () => {
      child.killed = true
      child.exitCode = 0
      child.emit('exit', 0, 'SIGTERM')
    }
    spawned.push({ cmd, args, child })
    setImmediate(() => {
      child.stderr.write(`DevTools listening on ws://127.0.0.1:${41000 + spawned.length}/devtools/browser/fake\n`)
    })
    return child
  }

  const connector = createHeadlessCdpConnector({
    profileRoot: dir,
    executablePath: '/usr/bin/fake-chromium',
    spawnImpl,
  })
  const first = await connector.connectCdp('bot-a')
  const second = await connector.connectCdp('bot-a')
  const other = await connector.connectCdp('bot-b')
  assert.equal(first, 'ws://127.0.0.1:41001/devtools/browser/fake')
  assert.equal(second, first)
  assert.equal(other, 'ws://127.0.0.1:41002/devtools/browser/fake')
  assert.equal(spawned.length, 2)

  connector.dispose()
  assert.equal(spawned.every(entry => entry.child.killed), true)
})

test('production host and engine sources contain zero DS_BOT_APP checks', () => {
  const roots = [
    join(REPO_ROOT, 'app', 'src'),
    join(REPO_ROOT, 'app', 'engine'),
    join(REPO_ROOT, 'ds-bot', 'src'),
  ]
  const files = [join(REPO_ROOT, 'ds-bot', 'index.js'), join(REPO_ROOT, 'ds-bot', 'web-fetch.js')]
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      const st = statSync(full)
      if (st.isDirectory()) walk(full)
      else if (/\.(?:m?js|cjs|ts)$/.test(name)) files.push(full)
    }
  }
  for (const root of roots) walk(root)

  const offenders = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    if (/\bDS_BOT_APP\b/.test(text)) offenders.push(file.slice(REPO_ROOT.length + 1))
  }
  assert.deepEqual(offenders, [])
})
