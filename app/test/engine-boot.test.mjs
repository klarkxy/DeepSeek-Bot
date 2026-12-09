import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as enginePlugin from '../engine/index.js'
import { normalizeTrustedHosts,
  resolveBootOptions, resolveListenHost, serve } from '../src/host.mjs'

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const root = mkdtempSync(join(tmpdir(), 'ds-bot-engine-boot-'))
after(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })

test('dsbot-engine honors nativeFolderPicker capability and --ui none headless mode', () => {
  assert.equal(
    enginePlugin.shouldUseNativeDirectoryPicker({
      platform: 'darwin',
      env: { DS_BOT_CAPABILITIES: JSON.stringify({ kind: 'serve', nativeFolderPicker: false }) },
    }),
    false,
  )
  let fallbackRegistered = false
  let prefixRegistered = false
  const plugins = []
  const fakeCtx = {
    plugin: (p) => { plugins.push(p) },
    effect: (fn) => { fn() },
    webServer: {
      register: () => { prefixRegistered = true; return () => {} },
      registerFallback: () => { fallbackRegistered = true; return () => {} },
    },
    connection: {
      authorizeIndex: () => true,
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    },
  }
  enginePlugin.apply(fakeCtx, { serveUi: false, nativeFolderPicker: false })
  assert.equal(plugins.length, 1, 'directory picker still mounts in --ui none mode')
  assert.equal(prefixRegistered, false, 'ui plugins route is omitted in --ui none mode')
  assert.equal(fallbackRegistered, false, 'static UI fallback is omitted in --ui none mode')
})

describe('headless engine-boot options and no-IPC signal lifecycle', () => {
  test('resolveListenHost translates 0.0.0.0 and :: to concrete addresses with loopback fallback', () => {
    assert.equal(resolveListenHost('127.0.0.1'), '127.0.0.1')
    assert.equal(
      resolveListenHost('0.0.0.0', {
        networkInterfacesFn: () => ({
          lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
          eth0: [{ family: 'IPv4', internal: false, address: '10.20.30.40' }],
        }),
      }),
      '10.20.30.40',
    )
    assert.equal(resolveListenHost('0.0.0.0', { networkInterfacesFn: () => ({}) }), '127.0.0.1')
    assert.equal(resolveListenHost('::', { networkInterfacesFn: () => ({}) }), '::1')
  })

  test('resolveBootOptions builds serve vs desktop hostCapabilities based on IPC presence', () => {
    const headless = resolveBootOptions(
      { ui: 'none', host: '127.0.0.1', port: 18080, trustedHosts: 'a.example.com, b.example.com' },
      { env: {}, proc: { connected: false, send: undefined }, argv: ['node', 'host.mjs'] },
    )
    assert.equal(headless.kind, 'serve')
    assert.equal(headless.hostCapabilities.ownFrontend, false)
    assert.equal(headless.hostCapabilities.desktopIpc, false)
    assert.equal(headless.hostCapabilities.computerUse, false)
    assert.equal(headless.hostCapabilities.directLinkDefault, true)
    assert.deepEqual(headless.trustedHosts, ['a.example.com', 'b.example.com'])

    const desktop = resolveBootOptions(
      {},
      { env: {}, proc: { connected: true, send: () => {} }, argv: ['node', 'host.mjs'] },
    )
    assert.equal(desktop.kind, 'desktop')
    assert.equal(desktop.hostCapabilities.browser, 'electron')
    assert.equal(desktop.hostCapabilities.desktopIpc, true)
  })

  test('a Host without IPC shuts down cleanly on SIGTERM with exit code 0 and removes signal listeners', async () => {
    const proc = new EventEmitter()
    proc.connected = false
    let shutdownCode
    serve(async () => ({
      application: Promise.resolve({
        shutdown: { shutdown: async (code) => { shutdownCode = code } },
      }),
      finish: async () => {},
    }), { proc })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(proc.listenerCount('SIGTERM'), 1)
    assert.equal(proc.listenerCount('SIGINT'), 1)
    proc.emit('SIGTERM')
    for (let i = 0; i < 10 && shutdownCode === undefined; i += 1) {
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(shutdownCode, 0)
    assert.equal(proc.listenerCount('SIGTERM'), 0)
    assert.equal(proc.listenerCount('SIGINT'), 0)
  })

  test('serve invokes onReady and onFatal hooks in headless mode', async () => {
    const proc = new EventEmitter()
    proc.connected = false
    const events = []
    const handles = serve(async (report) => ({
      application: Promise.resolve({
        shutdown: { shutdown: async (code) => { events.push(`shutdown:${code}`) } },
      }),
      finish: async () => {
        await report({ type: 'ready', url: 'http://127.0.0.1:19999/?token=abc', host: '127.0.0.1', port: 19999 })
      },
    }), {
      proc,
      onReady: (msg) => { events.push(`ready:${msg.port}`) },
      onFatal: (_err, info) => { events.push(`fatal:${info.message}`) },
    })
    for (let i = 0; i < 10 && !events.includes('ready:19999'); i += 1) {
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.deepEqual(events, ['ready:19999'])
    await handles.fatal(new Error('boom'))
    assert.deepEqual(events, ['ready:19999', 'fatal:boom', 'shutdown:1'])
  })

  test('a real no-IPC Host child boots the ds-bot profile with --ui none and exits 0 on SIGTERM releasing state.lock', async (t) => {
    const freePort = await new Promise((resolve, reject) => {
      const srv = net.createServer()
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address()
        const p = typeof addr === 'object' && addr ? addr.port : 0
        srv.close(() => resolve(p))
      })
    })
    const home = mkdtempSync(join(root, 'headless-e2e-'))
    t.after(() => { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })
    const child = spawn(process.execPath, [join(appDir, 'src', 'host.mjs')], {
      cwd: home,
      env: {
        ...process.env,
        DSH_HOME: home,
        DS_BOT_HOST: '127.0.0.1',
        DS_BOT_PORT: String(freePort),
        DS_BOT_UI: 'none',
        DS_BOT_LINK_LISTEN: '127.0.0.1:0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
    child.stdout.on('data', () => {})

    const lockFile = join(home, 'bot', 'state.lock')
    const bootDeadline = Date.now() + 45_000
    let serverReady = false
    let lockReady = false
    while (Date.now() < bootDeadline && (!serverReady || !lockReady)) {
      if (!serverReady) {
        try {
          const res = await fetch(`http://127.0.0.1:${freePort}/`)
          serverReady = res.status === 404
        } catch {}
      }
      if (!lockReady) lockReady = existsSync(lockFile)
      if (!serverReady || !lockReady) {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    assert.equal(serverReady, true, `headless webServer must listen on ${freePort} (stderr: ${stderr.slice(-500)})`)
    assert.equal(lockReady, true, `state.lock must be acquired (stderr: ${stderr.slice(-500)})`)

    const startedStop = Date.now()
    const exited = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`headless Host did not exit within 10s on SIGTERM; stderr: ${stderr}`))
      }, 10_000)
      child.on('exit', (code, signal) => { clearTimeout(timer); resolve([code, signal]) })
    })
    child.kill('SIGTERM')
    const [code] = await exited
    assert.equal(code, 0, `headless Host must exit 0 on SIGTERM (stderr: ${stderr.slice(-500)})`)
    assert.ok(Date.now() - startedStop < 5_000, 'SIGTERM shutdown completes promptly')
    assert.equal(existsSync(lockFile), false, 'state.lock must be released on graceful SIGTERM exit')
  }, { timeout: 120_000 })

  test('resolveBootOptions validates CLI --ui, option precedence, partial DS_BOT_CAPABILITIES, pnpm, and JSON trustedHosts', () => {
    const noIpc = { connected: false, send: undefined }
    const fromCli = resolveBootOptions({}, {
      env: {},
      proc: noIpc,
      argv: ['node', 'host.mjs', '--ui', 'none', '--port', '3099'],
    })
    assert.equal(fromCli.ui, 'none')
    assert.equal(fromCli.port, '3099')
    assert.equal(fromCli.pnpm, undefined)
    assert.equal(fromCli.hostCapabilities.ownFrontend, false)

    assert.equal(
      resolveBootOptions({ ui: 'web' }, { env: { DS_BOT_UI: 'none' }, proc: noIpc, argv: ['node', 'host.mjs'] }).ui,
      'web',
    )
    assert.throws(
      () => resolveBootOptions({ ui: 'bogus' }, { env: {}, proc: noIpc, argv: ['node', 'host.mjs'] }),
      /Invalid UI mode/,
    )
    assert.throws(
      () => resolveBootOptions({}, { env: { DS_BOT_UI: 'NONE' }, proc: noIpc, argv: ['node', 'host.mjs'] }),
      /Invalid UI mode/,
    )

    const partial = resolveBootOptions({}, {
      env: { DS_BOT_CAPABILITIES: JSON.stringify({ directLinkDefault: false }) },
      proc: noIpc,
      argv: ['node', 'host.mjs'],
    })
    assert.equal(partial.hostCapabilities.kind, 'serve')
    assert.equal(partial.hostCapabilities.computerUse, false)
    assert.equal(partial.hostCapabilities.managedEngine, true)
    assert.equal(partial.hostCapabilities.directLinkDefault, false)

    assert.deepEqual(
      normalizeTrustedHosts(undefined, { DS_BOT_TRUSTED_HOSTS: '["alpha.test","beta.test"]' }),
      ['alpha.test', 'beta.test'],
    )
    assert.deepEqual(normalizeTrustedHosts(undefined, { DS_BOT_TRUSTED_HOSTS: '[]' }), [])
    assert.equal(
      enginePlugin.shouldUseNativeDirectoryPicker({
        platform: 'darwin',
        env: { DS_BOT_CAPABILITIES: JSON.stringify({ kind: 'serve' }) },
      }),
      false,
    )
  })

})
