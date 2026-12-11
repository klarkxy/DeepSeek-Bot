import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import React from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { importTeam } from '../src/import.mjs'
import {
  buildActiveHostRpcBody,
  createHostScopedStorage,
  getActiveHostPath,
  isTreeRootMode,
  normalizeHostPath,
  resetActiveHostForTests,
  setActiveHostPath,
  setTreeRootMode,
  shownSessionStorageKey,
} from '../ui/src/active-host.js'
import {
  buildHostSwitcherSnapshot,
  createHostSwitcherController,
} from '../ui/src/host-switcher-model.js'
import { uploadAttachment } from '../ui/src/upload.js'
import { installMiniDom } from './mini-dom.mjs'

describe('HostSwitcher whole-window active host switching & storage isolation', () => {
  test('normalizes valid tree host paths, rejects injection segments, and builds bare-ID RPC bodies', () => {
    resetActiveHostForTests()
    assert.equal(normalizeHostPath(''), 'root')
    assert.equal(normalizeHostPath('root'), 'root')
    assert.equal(normalizeHostPath('r_mid/r_leaf'), 'root/r_mid/r_leaf')
    assert.equal(normalizeHostPath(['root', 'r_gpu']), 'root/r_gpu')

    for (const bad of ['../etc', 'root/..', 'r1?foo=1', 'r1#hash', 'r1&x=2', 'r1:bot']) {
      assert.throws(() => normalizeHostPath(bad), { code: 'bot/invalid' })
    }

    assert.deepEqual(buildActiveHostRpcBody('send', { id: 'main', text: 'hi' }, 'root'), {
      endpoint: 'send',
      payload: { id: 'main', text: 'hi' },
    })
    assert.deepEqual(buildActiveHostRpcBody('send', { id: 'main', text: 'hi' }, 'root/r_gpu'), {
      endpoint: 'tree-rpc',
      payload: {
        path: 'root/r_gpu',
        endpoint: 'send',
        payload: { id: 'main', text: 'hi' },
      },
    })
    // Tree administration routes always execute on local root even while viewing a remote host.
    assert.deepEqual(buildActiveHostRpcBody('tree-topology', {}, 'root/r_gpu'), {
      endpoint: 'tree-topology',
      payload: {},
    })
  })

  test('isolates per-host storage keys for bare IDs while preserving shared layout fallbacks and RPC upload staging', async () => {
    resetActiveHostForTests()
    const backing = new Map()
    const fakeBaseStorage = {
      getItem: k => (backing.has(k) ? backing.get(k) : null),
      setItem: (k, v) => { backing.set(k, String(v)) },
      removeItem: (k) => { backing.delete(k) },
    }
    fakeBaseStorage.setItem('ds-bot:unread', JSON.stringify({ main: true }))
    fakeBaseStorage.setItem('ds-bot:sidebar', JSON.stringify({ pref: 'open', width: 312 }))

    const localStore = createHostScopedStorage('root', fakeBaseStorage)
    const gpuStore = createHostScopedStorage('root/r_gpu', fakeBaseStorage)

    assert.equal(localStore.getItem('ds-bot:unread'), JSON.stringify({ main: true }))
    assert.equal(gpuStore.getItem('ds-bot:unread'), null, 'remote host bare "main" unread state must never leak from local')
    assert.equal(gpuStore.getItem('ds-bot:sidebar'), JSON.stringify({ pref: 'open', width: 312 }), 'layout width falls back cleanly')

    gpuStore.setItem('ds-bot:unread', JSON.stringify({ main: false, trainer: true }))
    assert.equal(localStore.getItem('ds-bot:unread'), JSON.stringify({ main: true }), 'writing remote bare "main" never overwrites local')
    assert.equal(gpuStore.getItem('ds-bot:unread'), JSON.stringify({ main: false, trainer: true }))

    assert.equal(shownSessionStorageKey('root'), 'ds-bot:desktop-session')
    assert.equal(shownSessionStorageKey('root/r_gpu'), 'ds-bot:desktop-session:root/r_gpu')

    setTreeRootMode(true)
    setActiveHostPath('root/r_gpu')
    await assert.rejects(
      () => uploadAttachment(new Blob(['hello']), { name: 'note.txt' }),
      { code: 'bot/upload-unavailable' },
    )
    setTreeRootMode(false)
    assert.equal(getActiveHostPath(), 'root', 'leaving tree root mode automatically resets active host to root')
  })

  test('tracks background pending/running badges, blocks offline selection, and auto-reverts when active host is revoked', async () => {
    resetActiveHostForTests()
    let currentTopo = {
      mode: 'root',
      routeId: 'root',
      localHost: { hostName: 'MacBook-Root', botCount: 2, roomCount: 1, pendingCount: 1, runningCount: 0 },
      hosts: [
        {
          routeId: 'r_gpu',
          path: ['root', 'r_gpu'],
          pathKey: 'root/r_gpu',
          hostName: 'Linux-GPU',
          online: true,
          transport: 'direct',
          botCount: 3,
          roomCount: 1,
          pendingCount: 2,
          runningCount: 1,
        },
        {
          routeId: 'r_vps',
          path: ['root', 'r_vps'],
          pathKey: 'root/r_vps',
          hostName: 'Edge-VPS',
          online: false,
          transport: 'relay',
          botCount: 1,
          roomCount: 0,
          pendingCount: 0,
          runningCount: 0,
        },
      ],
    }

    const ctrl = createHostSwitcherController({
      callLocal: async (ep) => {
        assert.equal(ep, 'tree-topology')
        return currentTopo
      },
      pollIntervalMs: 0,
    })
    const stop = ctrl.start()
    try {
      const snap1 = await ctrl.refresh()
      assert.equal(isTreeRootMode(), true)
      assert.equal(snap1.activeHostPath, 'root')
      assert.equal(snap1.otherPendingCount, 2, 'while on root, badge reflects Linux-GPU 2 pending items')
      assert.equal(snap1.otherRunningCount, 1)

      assert.throws(() => ctrl.selectHost('root/r_vps'), { code: 'bot/offline' })

      ctrl.selectHost('root/r_gpu')
      const snap2 = ctrl.getSnapshot()
      assert.equal(getActiveHostPath(), 'root/r_gpu')
      assert.equal(snap2.activeHost.hostName, 'Linux-GPU')
      assert.equal(snap2.activeHost.transport, 'direct')
      assert.equal(snap2.otherPendingCount, 1, 'while on Linux-GPU, badge reflects MacBook-Root 1 pending item')

      // Simulate revoking r_gpu from the tree: refresh auto-reverts active host to local root.
      currentTopo = {
        ...currentTopo,
        hosts: currentTopo.hosts.filter(h => h.routeId !== 'r_gpu'),
      }
      const snap3 = await ctrl.refresh()
      assert.equal(getActiveHostPath(), 'root')
      assert.equal(snap3.activeHostPath, 'root')
    } finally {
      stop()
      resetActiveHostForTests()
    }
  })

  test('renders HostSwitcherRow only on root, displays pending badge, and switches active host via PopoverMenu', async () => {
    resetActiveHostForTests()
    installMiniDom()
    globalThis.IS_REACT_ACT_ENVIRONMENT = true

    const repoDir = fileURLToPath(new URL('../..', import.meta.url))
    const appDir = fileURLToPath(new URL('..', import.meta.url))
    const { outputFiles } = await build({
      stdin: {
        contents: `
          export { HostSwitcherRow, createHostSwitcherController } from './app/ui/src/host-switcher.js'
          export { getActiveHostPath, resetActiveHostForTests } from './app/ui/src/active-host.js'
        `,
        resolveDir: repoDir,
        loader: 'js',
      },
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      write: false,
      logLevel: 'silent',
      nodePaths: [`${appDir}/node_modules`],
      external: ['react', 'react-dom'],
    })

    const mod = { exports: {} }
    runInNewContext(outputFiles[0].text, {
      module: mod,
      exports: mod.exports,
      require: (id) => {
        if (id === 'react') return React
        if (id === 'react-dom') return ReactDOM
        throw new Error(`Unexpected require: ${id}`)
      },
      globalThis,
      window: globalThis.window,
      document: globalThis.document,
      Element: globalThis.Element,
      HTMLElement: globalThis.HTMLElement,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      requestAnimationFrame: fn => setTimeout(fn, 0),
      cancelAnimationFrame: id => clearTimeout(id),
      console,
    })

    const { HostSwitcherRow, createHostSwitcherController: createBundledCtrl, getActiveHostPath: getBundledActive, resetActiveHostForTests: resetBundled } = mod.exports
    resetBundled()

    const standaloneCtrl = createBundledCtrl({
      callLocal: async () => ({ mode: 'standalone', routeId: 'local', children: [] }),
      pollIntervalMs: 0,
    })
    await standaloneCtrl.refresh()

    const container = globalThis.document.createElement('div')
    globalThis.document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await React.act(async () => {
        root.render(React.createElement(HostSwitcherRow, { wide: true, controller: standaloneCtrl }))
      })
      assert.equal(container.innerHTML, '', 'standalone/adopted nodes must render zero HostSwitcher DOM')

      const rootCtrl = createBundledCtrl({
        callLocal: async () => ({
          mode: 'root',
          routeId: 'root',
          localHost: { hostName: 'Studio-Mac', botCount: 2, roomCount: 1, pendingCount: 0, runningCount: 0 },
          hosts: [
            {
              routeId: 'r_gpu',
              path: ['root', 'r_gpu'],
              pathKey: 'root/r_gpu',
              hostName: 'DGX-Worker',
              online: true,
              transport: 'direct',
              botCount: 4,
              roomCount: 1,
              pendingCount: 3,
              runningCount: 1,
            },
          ],
        }),
        pollIntervalMs: 0,
      })
      await rootCtrl.refresh()

      await React.act(async () => {
        root.render(React.createElement(HostSwitcherRow, { wide: true, controller: rootCtrl }))
      })
      const btn = container.querySelector('.dsb-host-switcher')
      assert.ok(btn, 'root node must render HostSwitcher trigger button')
      assert.match(btn.textContent, /Studio-Mac/)
      assert.match(btn.textContent, /3/, 'background pending badge count must render on trigger')

      await React.act(async () => {
        btn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, preventDefault() {}, stopPropagation() {} })
      })
      const items = [...globalThis.document.body.querySelectorAll('[role="menuitemradio"]')]
      assert.equal(items.length, 2, 'PopoverMenu must render local + remote host items')
      const gpuItem = items.find(el => el.textContent.includes('DGX-Worker'))
      assert.ok(gpuItem)

      await React.act(async () => {
        gpuItem.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, preventDefault() {}, stopPropagation() {} })
      })
      assert.equal(getBundledActive(), 'root/r_gpu', 'clicking remote host item switches active host path')
    } finally {
      await React.act(async () => { root.unmount() })
      container.remove()
      resetBundled()
    }
  })

  test('importTeam leaves tree.json, tree-root.key, and tree-local.json behind so unique root keys are never cloned across DSH_HOME', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dsb-import-tree-exclude-'))
    try {
      const fromHome = join(tmp, 'from')
      const toHome = join(tmp, 'to')
      const wsDir = join(tmp, 'ws')
      mkdirSync(join(fromHome, 'bot'), { recursive: true })
      mkdirSync(join(fromHome, 'profiles', 'web'), { recursive: true })
      writeFileSync(join(fromHome, 'profiles', 'web', 'package.json'), '{"name":"web"}')
      writeFileSync(join(fromHome, 'bot', 'state.json'), JSON.stringify({
        version: 1,
        mainBotIds: ['chief'],
        bots: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief', createdAt: 1 } },
        rooms: {},
      }))
      writeFileSync(join(fromHome, 'bot', 'tree.json'), '{"mode":"root","rootVault":{"nonExportable":true}}')
      writeFileSync(join(fromHome, 'bot', 'tree-root.key'), 'super-secret-wrapping-key-0123456789')
      writeFileSync(join(fromHome, 'bot', 'tree-local.json'), '{"token":"ephemeral"}')

      await importTeam({ from: fromHome, to: toHome, workspace: wsDir, skipWork: true })
      assert.equal(existsSync(join(toHome, 'bot', 'state.json')), true)
      assert.equal(existsSync(join(toHome, 'bot', 'tree.json')), false)
      assert.equal(existsSync(join(toHome, 'bot', 'tree-root.key')), false)
      assert.equal(existsSync(join(toHome, 'bot', 'tree-local.json')), false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
