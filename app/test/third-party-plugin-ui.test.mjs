// End-to-end tests for third-party DSH Web client plugins (`dsh.client`) in DS Bot desktop:
//   - Settings sections & icons (`settings.section`, `settings.section.icon`, #2662 / #2655)
//   - Sidebar slots (`sidebar.panellist`, `sidebar.entry`, `sidebar.footer.action`, `main`, #2463)
//   - Markdown `dsh-ui` fences (`conversation.chat.markdown.fence`, #2665)
//   - Composer right slot (`conversation.input.right`)
//   - DSH RPC & Remote bridge (`ctx.connection.rpc.call`, `ctx.remote.<ns>.<method>`)
//   - ErrorBoundary isolation for throwing third-party plugins across every surface
//   - Clean unload & reload (style cleanup, slot disposal, factory cache invalidation)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const appRequire = createRequire(import.meta.url)

const entryCode = `
  import * as React from 'react'
  export { React }
  export { renderToStaticMarkup } from 'react-dom/server'
  export { createPluginRuntime } from './ui/src/plugin-runtime.js'
  export {
    createSlotRegistry,
    CONVERSATION_INPUT_RIGHT_SLOT,
    MAIN_PANEL_SLOT,
    MARKDOWN_FENCE_SLOT,
    SETTINGS_SECTION_ICON_SLOT,
    SETTINGS_SECTION_SLOT,
    SIDEBAR_ENTRY_SLOT,
    SIDEBAR_FOOTER_ACTION_SLOT,
    SIDEBAR_PANEL_LIST_SLOT,
    SIDEBAR_SETTINGS_SLOT,
    SlotEntryView,
    SlotErrorBoundary,
    FenceLayerBoundary,
    MarkdownFenceOutlet,
    slots as defaultSlots,
  } from './ui/src/slots.js'
  export { createLocale, setAppLocaleService } from './ui/src/locale.js'
  export { useDshSettingsBridge } from './ui/src/engine-settings-bridge.js'
  export { createDshFontPreferences } from './ui/src/dsh-font-preferences.js'
  export { appearanceCss } from '../ds-bot/src/client/appearance.js'
  export { patchAppearance, COMPUTER_APPEARANCE_FIELDS } from '../ds-bot/src/shared/appearance.js'
  export { SidebarFooterActions, SidebarMainPanel, SidebarSlotRows, useSidebarPanel } from './ui/src/sidebar-slots.js'
  export { MarkdownText } from './ui/src/primitives.js'
  export {
    createDshClientLoader,
    createDshConnectionRpc,
    createDshRemote,
  } from './ui/src/dsh-client-bridge.js'
  export {
    resetExternalUiPluginsForTest,
    syncExternalUiPlugins,
  } from './ui/src/ui-plugin-loader.js'
`

const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: appDir,
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  nodePaths: [`${appDir}/node_modules`],
  write: false,
  logLevel: 'silent',
  loader: { '.css': 'empty' },
  external: [
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    'react-dom/server',
    '@deepseek-ai/dsh-client-ui-primitives',
  ],
  plugins: [{
    name: 'dsh-test-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /code-highlight\.js$|math-render\.js$|markdown-image\.js$|file-references\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/app/ui/src')) return null
        return { path: args.path.split('/').pop(), namespace: 'test-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'test-stub' }, (args) => {
        if (args.path === 'code-highlight.js') {
          return { contents: 'export const useHighlightedCode = () => null; export const renderHighlightedBlock = () => null;', loader: 'js' }
        }
        if (args.path === 'math-render.js') {
          return {
            contents: `
              export const MathExpression = ({ tex }) => tex
              export const escapeCurrencyDollars = s => s
              export const normalizeMathDelimiters = s => s
              export const remarkCjkFriendlyStrong = () => () => {}
              export const remarkGuardCurrencyMath = () => () => {}
              export const serializeMathCopySelection = () => null
            `,
            loader: 'js',
          }
        }
        if (args.path === 'markdown-image.js') {
          return {
            contents: `
              import { createContext } from 'react'
              export const MarkdownImageSession = createContext(null)
              export const MarkdownImage = ({ src, alt }) => null
              export const isLocalMarkdownImage = () => false
              export const normalizeMarkdownImageContext = (value) => {
                if (typeof value === 'string') return value.trim() ? { sessionId: value.trim() } : null
                if (!value || typeof value !== 'object' || typeof value.sessionId !== 'string' || !value.sessionId.trim()) return null
                return { sessionId: value.sessionId.trim(), botId: value.botId, baseDir: value.baseDir }
              }
            `,
            loader: 'js',
          }
        }
        if (args.path === 'file-references.js') {
          return {
            contents: `
              export const FileRefChip = () => null
              export const isInlineCodeFilePath = () => null
              export const matchFileMention = () => null
              export const parseLocalFileHref = () => null
              export const remarkFileReferences = () => () => {}
            `,
            loader: 'js',
          }
        }
        return null
      })
    },
  }],
})

function makeFakeDocument() {
  const styles = []
  const bodyAttrs = new Map()
  const makeEl = (tag) => {
    const attrs = new Map()
    const el = {
      tagName: String(tag).toUpperCase(),
      textContent: '',
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
      hasAttribute: k => attrs.has(k),
      remove: () => {
        const idx = styles.indexOf(el)
        if (idx >= 0) styles.splice(idx, 1)
      },
    }
    return el
  }
  const head = {
    append: (el) => { if (el.tagName === 'STYLE') styles.push(el) },
    appendChild: (el) => { if (el.tagName === 'STYLE') styles.push(el); return el },
    querySelector: (selector) => {
      if (selector === 'style[data-dsb-dsh-tokens]') {
        return styles.find(el => el.hasAttribute('data-dsb-dsh-tokens')) ?? null
      }
      return null
    },
  }
  const body = {
    hasAttribute: k => bodyAttrs.has(k),
    setAttribute: (k, v) => bodyAttrs.set(k, String(v)),
    removeAttribute: k => bodyAttrs.delete(k),
  }
  return {
    head,
    body,
    styles,
    createElement: makeEl,
    querySelectorAll: (selector) => {
      if (selector === 'style:not([data-plugin])') {
        return styles.filter(el => !el.hasAttribute('data-plugin'))
      }
      if (selector === 'style[data-plugin]') {
        return styles.filter(el => el.hasAttribute('data-plugin'))
      }
      return []
    },
  }
}

function loadBundleModule() {
  const fakeDoc = makeFakeDocument()
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (spec) => {
      if (spec === '@deepseek-ai/dsh-client-ui-primitives') {
        return {
          Button: ({ children, ...props }) => appRequire('react').createElement('button', { 'data-dsh-btn': '1', ...props }, children),
        }
      }
      return appRequire(spec)
    },
    console,
    process,
    Buffer,
    URL,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    structuredClone,
    document: fakeDoc,
    window: null,
    navigator: {},
    localStorage: {
      _map: new Map(),
      getItem(k) { return this._map.has(k) ? this._map.get(k) : null },
      setItem(k, v) { this._map.set(k, String(v)) },
      removeItem(k) { this._map.delete(k) },
    },
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  return { mod: mod.exports, sandbox, fakeDoc }
}

test('third-party DSH plugin renders settings.section + icon + reactive hooks + locale and isolates crashes', async () => {
  const { mod, sandbox, fakeDoc } = loadBundleModule()
  const h = mod.React.createElement
  const locale = mod.createLocale('zh')
  mod.setAppLocaleService(locale)

  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    seedOverrides: {
      '@deepseek-ai/dsh-client-ui-primitives': {
        Button: ({ children, ...props }) => h('button', { 'data-dsh-btn': '1', ...props }, children),
      },
    },
    scriptLoader: async (url) => {
      if (url.includes('dsh-ssh')) {
        sandbox.__ModuleLoader__.load({
          id: '@linxin666/dsh-ssh',
          factory: (req) => {
            const React = req('react')
            const { createSnapshotStore } = req('@deepseek-ai/dsh-client-store')
            const { Button } = req('@deepseek-ai/dsh-client-ui-primitives')
            // Simulate a plugin injecting its own <style> tag on materialization.
            const style = fakeDoc.createElement('style')
            style.textContent = '.ssh-host{color:var(--dsw-alias-label-primary)}'
            fakeDoc.head.append(style)

            const store = createSnapshotStore({ hosts: ['prod-1'] })
            return {
              apply(ctx) {
                ctx.locale.register('dsh-ssh', {
                  en: { title: 'SSH Hosts', add: 'Add host' },
                  zh: { title: 'SSH 主机', add: '添加主机' },
                })
                ctx.slots.register({
                  name: 'settings.section.icon',
                  id: 'dsh-ssh',
                  component: ({ size }) => React.createElement('span', { 'data-ssh-icon': size }, 'S'),
                })
                ctx.slots.register({
                  name: 'settings.section',
                  id: 'dsh-ssh',
                  priority: 50,
                  locale: 'dsh-ssh',
                  options: { label: () => ctx.locale.t('dsh-ssh', 'title') },
                  inject: () => ({
                    hooks: { hosts: store },
                    addHost: (host) => store.update(draft => { draft.hosts.push(host) }),
                  }),
                  component: ({ useHosts, t }) => {
                    const list = useHosts(s => s.hosts)
                    return React.createElement('div', { className: 'ssh-settings' },
                      React.createElement('h3', null, t('title')),
                      React.createElement('span', { 'data-hosts': list.join(',') }, list.join(', ')),
                      React.createElement(Button, null, t('add')))
                  },
                })
                ctx.slots.register({
                  name: 'settings.section',
                  id: 'dsh-ssh-broken',
                  options: { label: 'Broken Section' },
                  component: () => { throw new Error('boom from third-party settings section') },
                })
              },
            }
          },
        })
      }
    },
  })

  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        uiPluginsDir: '/tmp/ui-plugins',
        plugins: [{
          id: 'dsh:@linxin666/dsh-ssh',
          name: 'SSH Manager',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: '@linxin666/dsh-ssh',
          url: '/api/ui-plugins/files/dsh%3A%40linxin666%2Fdsh-ssh/dist/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3A%40linxin666%2Fdsh-ssh/',
          clientDir: 'dist',
          pages: [],
          inject: [],
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(runtime.getSnapshot().find(p => p.id === 'dsh:@linxin666/dsh-ssh')?.status, 'active')
  assert.ok(fakeDoc.head.querySelector('style[data-dsb-dsh-tokens]'), 'DSH CSS token bridge stylesheet must be mounted')
  assert.equal(
    fakeDoc.styles.filter(el => el.getAttribute('data-plugin') === '@linxin666/dsh-ssh').length,
    1,
    'plugin-injected <style> tag must be claimed under data-plugin',
  )

  let capturedBridge = null
  function BridgeProbe() {
    capturedBridge = mod.useDshSettingsBridge(slots, { runtime, surfaceMode: 'bot' })
    return h('div', null,
      capturedBridge.renderSlot('settings.section.icon', { size: 16 }, { only: 'dsh-ssh' }),
      capturedBridge.renderSlot('settings.section', { close: () => {} }, { only: 'dsh-ssh' }))
  }

  const html = mod.renderToStaticMarkup(h(BridgeProbe))
  assert.ok(capturedBridge.sections.some(s => s.id === 'dsh-ssh' && s.label === 'SSH 主机'), 'localized third-party settings section is registered')
  assert.match(html, /dsb-dsh-plugin-surface/, 'third-party settings section wraps in DSH plugin surface')
  assert.match(html, /data-ssh-icon="16"/)
  assert.match(html, /SSH 主机/)
  assert.match(html, /prod-1/)
  assert.match(html, /添加主机/)

  // Throwing settings section is isolated by SlotErrorBoundary instead of crashing the Settings dialog.
  const brokenEntry = slots.list(mod.SETTINGS_SECTION_SLOT).find(e => e.id === 'dsh-ssh-broken')
  assert.ok(brokenEntry)
  const boundary = new mod.SlotErrorBoundary({ slotName: 'settings.section:dsh-ssh-broken', resetKey: 'dsh-ssh-broken' })
  assert.equal(mod.SlotErrorBoundary.getDerivedStateFromError(new Error('boom')).failed, true)
  boundary.state = { ...boundary.state, failed: true }
  const fallbackHtml = mod.renderToStaticMarkup(boundary.render())
  assert.match(fallbackHtml, /dsb-slot-error/)
  assert.match(fallbackHtml, /Retry/)

  // Unloading via manifest sync removes slots AND owned <style data-plugin> tags cleanly.
  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ uiPluginsDir: '/tmp/ui-plugins', plugins: [] }),
    }),
  })
  assert.equal(slots.list(mod.SETTINGS_SECTION_SLOT).length, 0, 'all third-party settings sections disposed on unload')
  assert.equal(
    fakeDoc.styles.filter(el => el.getAttribute('data-plugin') === '@linxin666/dsh-ssh').length,
    0,
    'plugin-injected <style> tag removed on unload',
  )
  mod.resetExternalUiPluginsForTest()
})

test('third-party DSH plugin renders sidebar.panellist, main panel, sidebar.entry, footer action, and layout service', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })

  let selectedPanel = null
  runtime.provide('layout', {
    selectPanel: id => { selectedPanel = id },
    closePanel: () => { selectedPanel = null },
    toggleSidebar: () => {},
  })

  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dshmarket',
        factory: (req) => {
          const React = req('react')
          return {
            apply(ctx) {
              ctx.slots.register({
                name: 'sidebar.panellist',
                id: 'dshmarket',
                options: { label: () => 'Plugin Market' },
                component: ({ size }) => React.createElement('span', { 'data-market-ico': size }, 'M'),
              })
              ctx.slots.register({
                name: 'main',
                key: 'dshmarket',
                component: () => React.createElement('div', { 'data-market-panel': '1' }, 'Market catalog ready'),
              })
              ctx.slots.register({
                name: 'sidebar.entry',
                id: 'market-badge',
                component: ({ wide }) => React.createElement('div', { 'data-market-entry': String(wide) }, 'New plugins'),
              })
              ctx.slots.register({
                name: 'sidebar.footer.action',
                id: 'market-sync',
                component: () => React.createElement('button', { type: 'button', 'data-market-foot': '1' }, 'Sync'),
              })
              ctx.layout.selectPanel('dshmarket')
            },
          }
        },
      })
    },
  })

  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:dshmarket',
          name: 'Plugin Market',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dshmarket',
          url: '/api/ui-plugins/files/dsh%3Adshmarket/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adshmarket/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(selectedPanel, 'dshmarket', 'third-party plugin can invoke ctx.layout.selectPanel')

  const sidebarHtml = mod.renderToStaticMarkup(h(mod.SidebarSlotRows, {
    registry: slots,
    wide: true,
    activePanel: 'dshmarket',
    onSelectPanel: () => {},
  }))
  assert.match(sidebarHtml, /Plugin Market/)
  assert.match(sidebarHtml, /aria-current="page"/)
  assert.match(sidebarHtml, /data-market-entry="true"/)

  const footerHtml = mod.renderToStaticMarkup(h(mod.SidebarFooterActions, {
    registry: slots,
    wide: true,
    className: 'dsb-sidebar-footer-actions',
  }))
  assert.match(footerHtml, /data-market-foot="1"/)

  const panelEntry = slots.list(mod.MAIN_PANEL_SLOT).find(e => e.key === 'dshmarket')
  assert.ok(panelEntry)
  const panelHtml = mod.renderToStaticMarkup(h(mod.SidebarMainPanel, {
    entry: panelEntry,
    onClose: () => {},
    registry: slots,
  }))
  assert.match(panelHtml, /dsb-sidebar-plugin-panel-title">Plugin Market</)
  assert.match(panelHtml, /dsb-dsh-plugin-surface/)
  assert.match(panelHtml, /Market catalog ready/)
  mod.resetExternalUiPluginsForTest()
})

test('third-party dsh-ui markdown fence renders inside MarkdownText and falls back cleanly when throwing', async () => {
  const { mod, sandbox } = loadBundleModule()
  const h = mod.React.createElement
  const runtime = mod.createPluginRuntime({ slots: mod.defaultSlots })

  const dshLoader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: 'dsh-genui',
        factory: (req) => {
          const React = req('react')
          return {
            apply(ctx) {
              ctx.slots.register({
                name: 'conversation.chat.markdown.fence',
                key: 'dsh-ui',
                id: 'genui-card',
                component: ({ lang, code, streaming, meta, sessionId, children }) => {
                  const parsed = JSON.parse(code)
                  if (parsed.crash) throw new Error('broken card payload')
                  return React.createElement('section', {
                    'data-genui-card': parsed.title,
                    'data-lang': lang,
                    'data-meta': meta ?? '',
                    'data-streaming': String(streaming),
                    'data-session': sessionId ?? '',
                  }, parsed.title)
                },
              })
            },
          }
        },
      })
    },
  })

  await mod.syncExternalUiPlugins(runtime, {
    dshLoader,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plugins: [{
          id: 'dsh:dsh-genui',
          name: 'GenUI',
          source: 'dsh-bundle',
          kind: 'dsh-client',
          packageName: 'dsh-genui',
          url: '/api/ui-plugins/files/dsh%3Adsh-genui/client.js',
          assetsBase: '/api/ui-plugins/files/dsh%3Adsh-genui/',
        }],
      }),
    }),
  })
  await new Promise(resolve => setTimeout(resolve, 25))

  const md = [
    'Before card.',
    '',
    '```dsh-ui mode=card',
    '{"title":"Revenue Q4"}',
    '```',
    '',
    '```js',
    'console.log(42)',
    '```',
  ].join('\n')

  const html = mod.renderToStaticMarkup(h(mod.MarkdownText, {
    text: md,
    sessionId: 'sess-99',
    streaming: false,
    labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } },
  }))

  assert.match(html, /dsb-fence-seat dsb-dsh-plugin-surface/, 'dsh-ui fence mounts inside fence seat')
  assert.match(html, /data-genui-card="Revenue Q4"/, 'dsh-ui fence renderer receives parsed code')
  assert.match(html, /data-lang="dsh-ui"/)
  assert.match(html, /data-meta="mode=card"/, 'fence info-string meta is forwarded')
  assert.match(html, /data-session="sess-99"/, 'sessionId is forwarded')
  assert.match(html, /md-code-lang">js</, 'regular js fence still renders normal code block')
  assert.match(html, /console\.log\(42\)/)

  // Verify FenceLayerBoundary falls back cleanly to the inner default code block on crash
  // without breaking sibling fences.
  const fallbackEl = h('div', { className: 'md-code' }, '{"crash":true}')
  const boundaryInst = new mod.FenceLayerBoundary({
    lang: 'dsh-ui',
    entryId: 'bad-fence',
    fallback: fallbackEl,
    children: h('div', null, 'should not render'),
  })
  assert.equal(mod.FenceLayerBoundary.getDerivedStateFromError(new Error('fence crash')).failed, true)
  boundaryInst.state = { failed: true }
  const recoveredHtml = mod.renderToStaticMarkup(boundaryInst.render())
  assert.match(recoveredHtml, /class="md-code"/, 'crashing fence layer falls back to the plain code block')

  // Verify conversation.input.right slot renders cleanly via SlotEntryView.
  const inputSlots = mod.createSlotRegistry()
  inputSlots.register({
    name: mod.CONVERSATION_INPUT_RIGHT_SLOT,
    id: 'voice-plugin-btn',
    component: ({ sessionId }) => h('button', { type: 'button', 'data-input-right': sessionId }, 'Voice'),
  })
  const inputEntry = inputSlots.list(mod.CONVERSATION_INPUT_RIGHT_SLOT)[0]
  const inputHtml = mod.renderToStaticMarkup(h(mod.SlotEntryView, {
    name: mod.CONVERSATION_INPUT_RIGHT_SLOT,
    entry: inputEntry,
    owner: { sessionId: 'sess-99' },
    registry: inputSlots,
  }))
  assert.match(inputHtml, /data-input-right="sess-99"/)

  mod.resetExternalUiPluginsForTest()
})

test('dsh-client-bridge RPC & remote facade speaks DSH client-request / server-response wire format', async () => {
  const { mod } = loadBundleModule()
  const requests = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push({ url, method: init.method, body })
    if (body.method === 'ssh/fail') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          type: 'server-response',
          rpcId: body.rpcId,
          result: { ok: false, error: { code: 'E_DENIED', message: 'Permission denied' } },
        }),
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: { echo: body.payload } },
      }),
    }
  }

  const rpc = mod.createDshConnectionRpc(fetchImpl)
  const remote = mod.createDshRemote(rpc)

  const okValue = await remote.ssh.listHosts({ group: 'prod' })
  assert.deepEqual(okValue, { echo: { group: 'prod' } })
  assert.equal(requests[0].url, 'api/ssh/listHosts')
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].body.type, 'client-request')
  assert.equal(requests[0].body.method, 'ssh/listHosts')

  const unmount = remote.$mount([{ namespace: 'market', method: 'search' }])
  const searchRes = await remote.market.search({ q: 'genui' })
  assert.deepEqual(searchRes, { echo: { q: 'genui' } })
  assert.equal(requests[1].url, 'api/market/search')
  unmount()

  await assert.rejects(
    () => remote.ssh.fail({}),
    err => err.message === 'Permission denied' && err.code === 'E_DENIED',
  )
})

test('DSH shared settings remain after their first plugin leaves; bundles stay scoped to their owner', async () => {
  const { mod, sandbox } = loadBundleModule()
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const h = mod.React.createElement
  const render = tree => mod.renderToStaticMarkup(tree)
  const a = '@settings/first'
  const b = '@settings/second'
  const childSlot = 'fixture.session.settings.item'
  const feature = (packageName, label) => ({
    apply(ctx) {
      const { root } = ctx
      assert.strictEqual(root, root.root)
      let page = root.get('fixtureSessionSettings', false)
      if (!page) {
        const stop = root.slots.inject('settings.section', () => root.slots.register({
          name: 'settings.section', id: 'fixture-session', label: 'Session management',
          children: { [childSlot]: { kind: 'list', scope: 'root' } },
        }, ({ renderSlot }) => renderSlot(childSlot, {})))
        page = { count: 0, cleanup() { stop(); unprovide() } }
        const unprovide = root.provide('fixtureSessionSettings', page)
      }
      page.count += 1
      const row = ctx.slots.inject(childSlot, () => ctx.slots.register({
        name: childSlot, id: 'same-id', label,
      }, () => h('p', null, label)))
      const bundle = ctx.slots.inject('plugins.bundle.config', () => [
        ctx.slots.register({ name: 'plugins.bundle.config', key: packageName, label: 'Bundle config' }, () => h('p', null, label + ' config')),
        ...(packageName === a ? [ctx.slots.register({ name: 'plugins.bundle.config', key: b, label: 'Wrong package' }, () => h('p', null, 'Wrong package'))] : []),
      ])
      return () => {
        row()
        bundle()
        if (--page.count === 0) page.cleanup()
      }
    },
  })
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async url => {
      const name = url.endsWith('/a') ? a : b
      sandbox.__ModuleLoader__.load({ id: name, factory: () => feature(name, name === a ? 'Auto title' : 'Safe auto') })
    },
  })
  const add = async (id, packageName, url) => runtime.use(
    { id, packageName },
    await loader.loadDshClientPlugin({ packageName }, { url, runtime }),
  )
  const removeA = await add('first', a, '/a')
  const removeB = await add('second', b, '/b')
  function Page({ readOnly = false } = {}) {
    const dsh = mod.useDshSettingsBridge(registry, { runtime, readOnly })
    const cards = dsh.extensionSettings({ name: b })
    const [fallback] = dsh.extensionSettings({ name: '@klarkxy/dsh-shortcuts' })
    assert.equal(fallback?.destination?.page, readOnly ? undefined : 'shortcuts')
    assert.equal(dsh.extensionSettings({ name: '@klarkxy/dsh-shortcuts-lookalike' }).length, 0)
    const section = cards.find(entry => entry.kind === 'section')
    const bundle = cards.find(entry => entry.kind === 'bundle')
    return h('main', null,
      h('div', { 'data-anchor': section?.destination?.anchor }, cards.map(entry => entry.label).join(', ')),
      dsh.renderSlot('settings.section', { subTarget: section?.destination?.id }, { only: section ? section.destination.page : 'bogus' }),
      bundle && dsh.renderExtensionSetting({ ...bundle }),
      bundle && dsh.renderExtensionSetting(bundle),
    )
  }
  let html = render(h(Page))
  assert.match(html, /Auto title/)
  assert.match(html, /Safe auto config/)
  assert.doesNotMatch(html, /Wrong package/)
  const anchor = html.match(/ data-anchor="([^"]+)"/)?.[1]
  assert.ok(anchor?.startsWith('dsh-row-') && !anchor.includes(':'))
  assert.ok(html.includes('data-dsh-settings-anchor="' + anchor + '"'))
  assert.equal((html.match(/Safe auto config/g) || []).length, 1, 'a forged descriptor must not mount a live view')
  const before = registry.getSettingsVersion()
  removeA()
  assert.ok(registry.getSettingsVersion() > before)
  html = render(h(Page))
  assert.doesNotMatch(html, /Auto title/)
  assert.match(html, /Safe auto config/)
  assert.doesNotMatch(render(h(Page, { readOnly: true })), /Safe auto/)
  removeB()
  assert.equal(registry.list('settings.section').length, 0)
  assert.equal(registry.list(childSlot).length, 0)
  assert.equal(registry.list('plugins.bundle.config').length, 0)
})

test('DSH font preferences update canonical DS Bot appearance, notify and respect readonly', async () => {
  const { mod, sandbox } = loadBundleModule()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  const roster = { prefs: { appearance: { uiFont: 'Inter', fontSize: 17 } }, readOnly: false }
  const subscriptions = new Set()
  const fontPreferences = mod.createDshFontPreferences({
    getRoster: () => roster,
    subscribeRoster: (fn) => { subscriptions.add(fn); return () => subscriptions.delete(fn) },
    setPrefs(change) {
      roster.prefs.appearance = mod.patchAppearance(roster.prefs.appearance, change.appearance)
      for (const listener of subscriptions) listener()
    },
  })
  runtime.provide('settings.fontPreferences', fontPreferences)
  const received = []
  let theme
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: '@settings/font',
        factory: () => ({ apply(ctx) {
          theme = ctx.theme
          ctx.on('theme/change', snapshot => received.push(snapshot))
        } }),
      })
    },
  })
  const remove = runtime.use({ id: '@settings/font' }, await loader.loadDshClientPlugin(
    { packageName: '@settings/font' }, { url: '/font.js', runtime },
  ))
  const initial = theme.getTheme()
  assert.equal(initial.fontFamilies.text, 'Inter')
  assert.equal(initial.fontSizes.text, 17)
  assert.strictEqual(theme.getTheme(), initial)
  theme.setFontSize('terminal', 19)
  theme.setFontSize('code', 16)
  theme.setFontFamily('terminal', 'JetBrains Mono')
  await Promise.resolve()
  assert.equal(received.length, 3)
  assert.equal(theme.getTheme().fontSizes.terminal, 19)
  assert.equal(theme.getTheme().fontSizes.code, 16)
  assert.equal(theme.getTheme().fontFamilies.terminal, 'JetBrains Mono')
  assert.equal(theme.getTheme().fontSizes.text, 17)
  const css = mod.appearanceCss({ appearance: roster.prefs.appearance, fonts: true, user: false })
  assert.match(css, /--bt-terminal-font-family:"JetBrains Mono"/)
  assert.match(css, /--bt-terminal-font-size:19px/)
  assert.match(css, /--bt-message-code-fs:16px/)
  assert.throws(() => mod.patchAppearance({}, { terminalFont: 'bad; property' }), /list of font/)
  assert.ok(['codeFontSize', 'terminalFont', 'terminalFontSize'].every(field => mod.COMPUTER_APPEARANCE_FIELDS.has(field)))
  roster.readOnly = true
  theme.setFontSize('terminal', 15)
  await Promise.resolve()
  assert.equal(theme.getTheme().fontSizes.terminal, 19)
  assert.equal(received.length, 3)
  remove()
  assert.equal(subscriptions.size, 0)
})

test('session-log-deepseek routes to Privacy page and general items cannot mount inline', async () => {
  const { mod } = loadBundleModule()
  const h = mod.React.createElement
  const render = tree => mod.renderToStaticMarkup(tree)
  const registry = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots: registry })
  const removePlugin = runtime.use(
    { id: '@deepseek-ai/dsh-session-log-deepseek', packageName: '@deepseek-ai/dsh-session-log-deepseek' },
    (ctx) => {
      ctx.slots.register({
        name: 'settings.general.item',
        id: 'session-log-deepseek',
        label: 'Session log upload',
      }, () => h('div', null, 'Raw telemetry toggle'))
    },
  )
  let captured
  function Page() {
    const dsh = mod.useDshSettingsBridge(registry, { runtime, readOnly: false })
    const entries = dsh.extensionSettings({ name: '@deepseek-ai/dsh-session-log-deepseek' })
    captured = { entries, inline: entries[0] ? dsh.renderExtensionSetting(entries[0]) : null }
    return h('div', null, captured.inline)
  }
  const html = render(h(Page))
  assert.equal(captured.entries.length, 1)
  assert.equal(captured.entries[0].destination?.page, 'privacy')
  assert.equal(Object.keys(captured.entries[0].destination).length, 1)
  assert.equal(captured.inline, null)
  assert.doesNotMatch(html, /Raw telemetry toggle/)
  removePlugin()
})

test('DSH font preferences resolve dynamically when provided late or replaced on the runtime', async () => {
  const { mod, sandbox } = loadBundleModule()
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  let theme
  const received = []
  const loader = mod.createDshClientLoader({
    targetGlobal: sandbox,
    scriptLoader: async () => {
      sandbox.__ModuleLoader__.load({
        id: '@settings/font-late',
        factory: () => ({ apply(ctx) {
          theme = ctx.theme
          ctx.on('theme/change', snapshot => received.push(snapshot))
        } }),
      })
    },
  })
  const removePlugin = runtime.use({ id: '@settings/font-late' }, await loader.loadDshClientPlugin(
    { packageName: '@settings/font-late' }, { url: '/font-late.js', runtime },
  ))
  assert.throws(() => theme.setFontSize('terminal', 18), /unavailable/)

  const makePrefs = (initialSize) => {
    const roster = { prefs: { appearance: { fontSize: initialSize } }, readOnly: false }
    const subs = new Set()
    const svc = mod.createDshFontPreferences({
      getRoster: () => roster,
      subscribeRoster: (fn) => { subs.add(fn); return () => subs.delete(fn) },
      setPrefs(change) {
        roster.prefs.appearance = mod.patchAppearance(roster.prefs.appearance, change.appearance)
        for (const fn of subs) fn()
      },
    })
    return { svc, subs }
  }

  const first = makePrefs(16)
  const disposeFirst = runtime.provide('settings.fontPreferences', first.svc)
  await Promise.resolve()
  assert.equal(theme.getTheme().fontSizes.text, 16)
  theme.setFontSize('terminal', 20)
  await Promise.resolve()
  assert.equal(theme.getTheme().fontSizes.terminal, 20)
  assert.equal(received.at(-1)?.fontSizes.terminal, 20)

  const second = makePrefs(18)
  const disposeSecond = runtime.provide('settings.fontPreferences', second.svc)
  await Promise.resolve()
  assert.equal(first.subs.size, 0, 'old fontPreferences subscription must be cleaned up on replacement')
  assert.equal(theme.getTheme().fontSizes.text, 18)
  theme.setFontFamily('code', 'Fira Code')
  await Promise.resolve()
  assert.equal(theme.getTheme().fontFamilies.code, 'Fira Code')
  assert.equal(received.at(-1)?.fontFamilies.code, 'Fira Code')

  disposeSecond()
  disposeFirst()
  removePlugin()
  assert.equal(second.subs.size, 0)
})
