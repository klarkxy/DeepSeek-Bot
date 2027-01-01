// The native link menu's sidebar entry and its IPC bridge: the renderer says which Bot's chat
// is on screen, the main process re-checks that owner at click time, and the context clears on
// navigation, renderer exit and window close. Electron parts are test doubles: no display, no
// DSH, no data of the user.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { app, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, teamWindows, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

let win

before(async () => {
  await startApp()
  await waitFor(() => window() !== undefined, 'open the window')
  await waitFor(() => state.tray !== undefined, 'build the tray')
  hostState.release()
  await handOff()
  win = window()
})

after(() => app.quit())

const fromPage = (frame = win.webContents.mainFrame) => ({ sender: win.webContents, senderFrame: frame })

const setContext = (botId) => {
  win.webContents.mainFrame.url = win.url
  state.ipc.get('ds-bot:sidebar-link-context')(fromPage(), botId)
}

const menuFor = (params = {}) => {
  const before = state.contextMenus?.length ?? 0
  win.webContents.emit('context-menu', {}, {
    linkURL: 'https://example.com/docs',
    pageURL: win.url,
    frameURL: win.url,
    frame: win.webContents.mainFrame,
    ...params,
  })
  return (state.contextMenus?.length ?? 0) > before ? state.contextMenus.at(-1).template : []
}

const sidebarOpens = () => win.webContents.sent.filter(([channel]) => channel === 'ds-bot:open-sidebar-link')

test('shows the sidebar link entry only for the main frame with a Bot context and qualified URL, and emits the Bot and URL on click', () => {
  const origin = new URL(win.url).origin
  setContext('b1')
  const tpl = menuFor()
  assert.deepEqual(tpl.map(i => i.label), ['Open in Sidebar Browser', 'Open Link in Browser', 'Copy Link Address'])
  tpl[0].click()
  assert.deepEqual(sidebarOpens().at(-1), ['ds-bot:open-sidebar-link', { botId: 'b1', url: 'https://example.com/docs' }])

  setContext(null)
  assert.deepEqual(menuFor().map(i => i.label), ['Open Link in Browser', 'Copy Link Address'])

  setContext('b1')
  const rejected = [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'http:not-a-host',
    'https://user:pass@example.com/',
    `${origin}/api/bot`,
    `${origin.replace('127.0.0.1', 'localhost')}/`,
    'https://bot.mention.invalid/b1',
    'https://bots.local/b1',
    'https://example.com/a\nb',
    'http://169.254.169.254/latest/meta-data',
    'http://[::ffff:169.254.169.254]/latest/meta-data',
    'http://metadata.google.internal./x',
  ]
  for (const linkURL of rejected) {
    const rejectedTpl = menuFor({ linkURL })
    assert.equal(rejectedTpl.some(i => i.label === 'Open in Sidebar Browser'), false, `${JSON.stringify(linkURL)} must not offer the sidebar`)
  }
  const mailto = menuFor({ linkURL: 'mailto:user@example.com' })
  assert.deepEqual(mailto.map(i => i.label), ['Open Link in Browser', 'Copy Link Address'])

  const subframe = menuFor({ frame: {}, pageURL: `${origin}/chat`, frameURL: `${origin}/preview` })
  assert.deepEqual(subframe.map(i => i.label), ['Open Link in Browser', 'Copy Link Address'])
  const otherPage = menuFor({ pageURL: 'https://evil.example/page', frameURL: 'https://evil.example/page' })
  assert.deepEqual(otherPage.map(i => i.label), ['Open Link in Browser', 'Copy Link Address'])
})

test('ignores sidebar context from another sender or frame', () => {
  const origin = new URL(win.url).origin
  setContext('b1')
  const handler = state.ipc.get('ds-bot:sidebar-link-context')
  handler({ sender: {}, senderFrame: {} }, 'evil')
  handler({ sender: win.webContents, senderFrame: { url: `${origin}/subframe`, parent: win.webContents.mainFrame } }, 'evil')
  const tpl = menuFor()
  const item = tpl.find(i => i.label === 'Open in Sidebar Browser')
  assert.ok(item, 'invalid senders and subframes leave the context untouched')
  item.click()
  assert.deepEqual(sidebarOpens().at(-1), ['ds-bot:open-sidebar-link', { botId: 'b1', url: 'https://example.com/docs' }])
  setContext(null)
  assert.equal(menuFor().some(i => i.label === 'Open in Sidebar Browser'), false)
})

test('drops a menu click after the Bot context changes', () => {
  setContext('b1')
  const tpl = menuFor({ linkURL: 'https://example.com/old' })
  const item = tpl.find(i => i.label === 'Open in Sidebar Browser')
  assert.ok(item)
  const before = sidebarOpens().length
  setContext('b2')
  item.click()
  assert.equal(sidebarOpens().length, before, 'the old link must not go to the new Bot')
})

test('clears the sidebar context on navigation, renderer exit and window close', async () => {
  setContext('b1')
  assert.ok(menuFor().some(i => i.label === 'Open in Sidebar Browser'))
  win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }, win.url, false, true)
  assert.equal(menuFor().some(i => i.label === 'Open in Sidebar Browser'), false)

  setContext('b1')
  assert.ok(menuFor().some(i => i.label === 'Open in Sidebar Browser'))
  win.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 })
  assert.equal(menuFor().some(i => i.label === 'Open in Sidebar Browser'), false)

  setContext('b1')
  assert.ok(menuFor().some(i => i.label === 'Open in Sidebar Browser'))
  win.destroy()
  trayMenu()[0].click()
  await waitFor(() => teamWindows().length === 2, 'build a new window')
  const next = window()
  await waitFor(() => next.loaded.some(url => url.startsWith('http://127.0.0.1:')), 'load the team view')
  next.webContents.mainFrame.url = next.url
  next.webContents.emit('context-menu', {}, {
    linkURL: 'https://example.com/docs',
    pageURL: next.url,
    frameURL: next.url,
    frame: next.webContents.mainFrame,
  })
  const reopened = state.contextMenus.at(-1).template
  assert.equal(reopened.some(i => i.label === 'Open in Sidebar Browser'), false, 'a new window starts without a Bot context')
})

test('preload exposes setSidebarLinkContext and onOpenSidebarLink with unsubscribe', () => {
  const source = readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8')
  const sent = []
  const listeners = new Map()
  let exposed
  const ipcRenderer = {
    send: (channel, ...args) => sent.push([channel, ...args]),
    on: (channel, fn) => { (listeners.get(channel) ?? listeners.set(channel, new Set()).get(channel)).add(fn) },
    removeListener: (channel, fn) => { listeners.get(channel)?.delete(fn) },
    removeAllListeners: (channel) => { listeners.delete(channel) },
    invoke: async () => undefined,
  }
  class FakeMutationObserver { observe() {} }
  const root = { dataset: {}, style: { setProperty() {} }, getAttribute: () => null }
  const sandbox = {
    process: { platform: 'win32', argv: ['electron', '--ds-bot-origin=http://127.0.0.1:43117'] },
    require(name) {
      if (name === 'electron') return { contextBridge: { exposeInMainWorld: (_key, api) => { exposed = api } }, ipcRenderer }
      throw new Error(`unexpected require ${name}`)
    },
    location: { origin: 'http://127.0.0.1:43117', href: 'http://127.0.0.1:43117/' },
    document: { readyState: 'complete', documentElement: root, body: null },
    window: {},
    MutationObserver: FakeMutationObserver,
    console,
  }
  runInNewContext(source, sandbox)
  assert.ok(exposed)

  exposed.setSidebarLinkContext('  b1  ')
  exposed.setSidebarLinkContext('')
  exposed.setSidebarLinkContext(null)
  exposed.setSidebarLinkContext('b'.repeat(201))
  assert.deepEqual(sent.filter(([channel]) => channel === 'ds-bot:sidebar-link-context'), [
    ['ds-bot:sidebar-link-context', 'b1'],
    ['ds-bot:sidebar-link-context', null],
    ['ds-bot:sidebar-link-context', null],
    ['ds-bot:sidebar-link-context', null],
  ])

  const got = []
  assert.equal(typeof exposed.onOpenSidebarLink(null), 'function', 'a non-function listener gets a no-op unsubscribe')
  assert.equal(listeners.get('ds-bot:open-sidebar-link')?.size ?? 0, 0)
  const off = exposed.onOpenSidebarLink(payload => got.push(payload))
  assert.equal(typeof off, 'function')
  const handler = [...listeners.get('ds-bot:open-sidebar-link')][0]
  assert.ok(handler)
  handler({}, { botId: 'b1', url: 'https://example.com/' })
  handler({}, { botId: '', url: 'https://example.com/' })
  handler({}, { botId: 'b1', url: 42 })
  assert.deepEqual(got.map(payload => ({ ...payload })), [{ botId: 'b1', url: 'https://example.com/' }])
  off()
  assert.equal(listeners.get('ds-bot:open-sidebar-link')?.size ?? 0, 0)

  const received = []
  const stop = exposed.onOpenSidebarLink(payload => received.push(payload))
  const nextHandler = [...listeners.get('ds-bot:open-sidebar-link')][0]
  nextHandler({}, { botId: 'b1', url: 'https://example.com/' })
  assert.deepEqual(received.map(payload => ({ ...payload })), [{ botId: 'b1', url: 'https://example.com/' }])
  stop()
  assert.equal(listeners.get('ds-bot:open-sidebar-link')?.size ?? 0, 0)
})
