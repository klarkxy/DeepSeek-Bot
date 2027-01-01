// Chat link routing in the standalone desktop app: plain left clicks on Markdown links
// and inline-code URLs open the current Bot's sidebar browser (with a safe one-time
// external fallback), while modifiers, non-Bot contexts, unsafe URLs and the native
// context-menu request all keep their own rules. Drives real MarkdownText and a real
// React capture handler through mini-dom.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installMiniDom } from './mini-dom.mjs'

installMiniDom()

const appDir = fileURLToPath(new URL('..', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'md-preview-link-'))
const entryCode = `
  import { createElement as h } from 'react'
  import { createRoot } from 'react-dom/client'
  import { flushSync } from 'react-dom'
  import { MarkdownText } from './ui/src/primitives.js'
  import { interceptChatLinkClick } from './ui/src/sidebar-links.js'
  export { h, createRoot, flushSync, MarkdownText }
  export { interceptChatLinkClick, onClassicPreviewClick, sidebarLinkUrl, resolveSidebarLinkBotId, sidebarLinksBlockedByUi, bindSidebarLinkBridge } from './ui/src/sidebar-links.js'
  export { CHAT_LINK_OPENING, readChatLinkOpening, writeChatLinkOpening } from '../ds-bot/src/client/chat-link-pref.js'
  export { indexRoster } from '../ds-bot/src/client/sources.js'
  export function ChatFlow({ botId, actions, origin, preference, children }) {
    return h('div', {
      className: 'dsb-flow',
      onClickCapture: event => interceptChatLinkClick(event, { botId, actions, origin, preference }),
    }, children)
  }
`
const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  // Match Vite even if a separately installed file:../ds-bot predates this checkout.
  alias: { 'ds-bot/sidebar-link-url': join(appDir, '../ds-bot/src/shared/sidebar-link-url.js') },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  nodePaths: [join(appDir, 'node_modules')],
  plugins: [{
    name: 'dedupe-react',
    setup(bundler) {
      bundler.onResolve({ filter: /^react(?:-dom)?(?:\/|$)/ }, (args) => {
        if (args.pluginData?.deduped) return undefined
        return bundler.resolve(args.path, { kind: args.kind, resolveDir: appDir, pluginData: { deduped: true } })
      })
    },
  }],
})
const bundlePath = join(dir, 'bundle.mjs')
writeFileSync(bundlePath, outputFiles[0].text)
const mod = await import(pathToFileURL(bundlePath).href)
const {
  h, createRoot, flushSync, MarkdownText, ChatFlow,
  interceptChatLinkClick, onClassicPreviewClick, sidebarLinkUrl, resolveSidebarLinkBotId, sidebarLinksBlockedByUi, bindSidebarLinkBridge,
  CHAT_LINK_OPENING, readChatLinkOpening, writeChatLinkOpening,
  indexRoster,
} = mod

const ORIGIN = 'http://127.0.0.1:4123'
const labels = { code: { copyLabel: 'Copy', copiedLabel: 'Copied' } }
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

function mounted() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  return {
    container,
    render(element) { flushSync(() => root.render(element)) },
    unmount() { root.unmount(); container.remove() },
  }
}

function click(el, init = {}) {
  const state = { prevented: false }
  const event = {
    type: 'click',
    bubbles: true,
    cancelable: true,
    composed: true,
    button: 0,
    detail: 1,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    ...init,
    target: el,
    preventDefault() { state.prevented = true; this.defaultPrevented = true },
    stopPropagation() { this.cancelBubble = true },
    composedPath: () => [el],
  }
  el.dispatchEvent(event)
  return state.prevented || event.defaultPrevented === true
}

function anchorByHref(container, href) {
  return [...container.querySelectorAll('a')].find(a => (a.getAttribute('href') ?? a.href ?? '') === href)
}

const DOC = [
  'Preview is ready:',
  '',
  '- [local demo](http://localhost:5173/demo?x=1)',
  '- `http://127.0.0.1:8080/app`',
  '- [public site](https://example.com/page)',
  '- [credentialed](http://user:pass@localhost:5173/admin)',
  '- [mention](https://bots.local/b1)',
  '- [mail](mailto:team@example.com)',
  '- [anchor](#section)',
].join('\n')

function actionsWith(overrides = {}) {
  const calls = { opened: [], external: [], errors: [] }
  const actions = {
    browserOpenUrlResult: (botId, url) => { calls.opened.push([botId, url]); return Promise.resolve({ ok: true }) },
    openExternalUrl: (url) => { calls.external.push(url) },
    reportError: (error, where) => { calls.errors.push([error.message, where]) },
    ...overrides,
  }
  return { actions, calls }
}

test('chat markdown and inline-code links route plain left clicks to the sidebar browser', async () => {
  const { actions, calls } = actionsWith()
  const view = mounted()
  view.render(h(ChatFlow, { botId: 'b1', actions, origin: ORIGIN, preference: 'sidebar' },
    h(MarkdownText, { text: DOC, labels })))
  try {
    const local = anchorByHref(view.container, 'http://localhost:5173/demo?x=1')
    assert.ok(local, 'local preview markdown link renders')
    assert.equal(local.getAttribute('target'), '_blank', 'links keep the external target for non-taken paths')
    assert.equal(click(local), true, 'taken click prevents the native navigation')
    assert.deepEqual(calls.opened, [['b1', 'http://localhost:5173/demo?x=1']])

    const code = anchorByHref(view.container, 'http://127.0.0.1:8080/app')
    assert.ok(code && (code.className ?? '').includes('dsb-code-url'), 'inline-code URL renders as a code link')
    assert.equal(click(code), true)
    assert.deepEqual(calls.opened.at(-1), ['b1', 'http://127.0.0.1:8080/app'])

    const pub = anchorByHref(view.container, 'https://example.com/page')
    assert.ok(pub)
    assert.equal(click(pub), true)
    assert.deepEqual(calls.opened.at(-1), ['b1', 'https://example.com/page'])
    assert.equal(calls.external.length, 0, 'successful sidebar opens do not fall back externally')

    // Mentions, mailto and hash anchors are never taken over.
    const mention = anchorByHref(view.container, 'https://bots.local/b1')
    if (mention) assert.equal(click(mention), false, 'mention link stays for mention handling')
    const mail = anchorByHref(view.container, 'mailto:team@example.com')
    assert.ok(mail)
    assert.equal(click(mail), false, 'mailto keeps its native handler')
    const hash = anchorByHref(view.container, '#section')
    assert.ok(hash)
    assert.equal(click(hash), false, 'in-page anchor stays native')
    const cred = [...view.container.querySelectorAll('a')].find(a => String(a.getAttribute('href') ?? '').includes('localhost:5173/admin'))
    if (cred) assert.equal(click(cred), true, 'credentialed URL is blocked instead of opening outside')
    assert.equal(calls.opened.length, 3)
    assert.equal(calls.external.length, 0)
  } finally {
    view.unmount()
  }
})

test('inline-code Bot mention URLs render as plain code rather than external anchors', () => {
  const view = mounted()
  view.render(h(MarkdownText, {
    text: 'Mentions: `https://bots.local/b1` and `https://bot.mention.invalid/b2` vs `https://example.com/ok`',
    labels,
  }))
  try {
    assert.equal(anchorByHref(view.container, 'https://bots.local/b1'), undefined)
    assert.equal(anchorByHref(view.container, 'https://bot.mention.invalid/b2'), undefined)
    assert.ok(anchorByHref(view.container, 'https://example.com/ok'))
    const codes = [...view.container.querySelectorAll('code')].map(el => el.textContent)
    assert.ok(codes.includes('https://bots.local/b1'))
    assert.ok(codes.includes('https://bot.mention.invalid/b2'))
  } finally {
    view.unmount()
  }
})

test('MarkdownText no longer intercepts local preview links by itself', () => {
  const opened = []
  const view = mounted()
  view.render(h(MarkdownText, { text: DOC, labels, onOpenPreview: url => opened.push(url) }))
  try {
    const local = anchorByHref(view.container, 'http://localhost:5173/demo?x=1')
    assert.ok(local)
    assert.equal(local.getAttribute('target'), '_blank')
    assert.equal(click(local), false)
    assert.deepEqual(opened, [], 'the old per-link preview onClick is gone')
  } finally {
    view.unmount()
  }
})

test('Classic assistant previews keep their sidebar route without changing public links', () => {
  const previous = globalThis.location
  globalThis.location = { origin: ORIGIN }
  const { actions, calls } = actionsWith()
  try {
    for (const href of ['http://localhost:5173/demo', 'http://192.168.1.2:5173/demo']) {
      const event = makeEvent(href)
      onClassicPreviewClick(event, { sessionId: 'classic-session', actions })
      assert.equal(event.defaultPrevented, true)
    }
    for (const href of ['http://localhost:4123/api/state', 'http://[::ffff:0:7f00:1]:4123/']) {
      const event = makeEvent(href)
      assert.equal(onClassicPreviewClick(event, { sessionId: 'classic-session', actions }), true)
      assert.equal(event.defaultPrevented, true)
      assert.deepEqual(calls.errors.pop(), ['This address is not allowed.', 'sidebar-link'])
    }
    assert.deepEqual(calls.external, [])
    for (const event of [makeEvent('https://example.com/'), makeEvent('http://localhost:5173/', { ctrlKey: true })]) {
      onClassicPreviewClick(event, { sessionId: 'classic-session', actions })
      assert.equal(event.defaultPrevented, false)
    }
    assert.deepEqual(calls.opened, [
      ['classic-session', 'http://localhost:5173/demo'],
      ['classic-session', 'http://192.168.1.2:5173/demo'],
    ])
  } finally {
    globalThis.location = previous
  }
})

test('only an unmodified primary click with sidebar preference takes over', async () => {
  for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    const { actions, calls } = actionsWith()
    const view = mounted()
    view.render(h(ChatFlow, { botId: 'b1', actions, origin: ORIGIN, preference: 'sidebar' },
      h(MarkdownText, { text: '[site](https://example.com/page)', labels })))
    try {
      const anchor = anchorByHref(view.container, 'https://example.com/page')
      assert.ok(anchor)
      assert.equal(click(anchor, init), false, `modifier/middle click stays native: ${JSON.stringify(init)}`)
      await tick()
      assert.equal(calls.opened.length, 0)
      assert.equal(calls.external.length, 0)
    } finally {
      view.unmount()
    }
  }

  const { actions, calls } = actionsWith()
  const view = mounted()
  view.render(h(ChatFlow, { botId: 'b1', actions, origin: ORIGIN, preference: 'system' },
    h(MarkdownText, { text: '[site](https://example.com/page)', labels })))
  try {
    const anchor = anchorByHref(view.container, 'https://example.com/page')
    assert.equal(click(anchor), false, 'system preference keeps the external path')
    await tick()
    assert.equal(calls.opened.length, 0)
  } finally {
    view.unmount()
  }
})

test('links outside markdown bodies and invalid contexts stay native', async () => {
  const { actions, calls } = actionsWith()
  const view = mounted()
  const render = botId => view.render(h(ChatFlow, { botId, actions, origin: ORIGIN, preference: 'sidebar' },
    h('div', null,
      h('a', { href: 'https://example.com/raw' }, 'raw'),
      h(MarkdownText, { text: '[site](https://example.com/page)', labels }))))
  try {
    render('b1')
    const raw = anchorByHref(view.container, 'https://example.com/raw')
    assert.equal(click(raw), false, 'raw anchors outside MarkdownText are not taken over')
    assert.equal(click(anchorByHref(view.container, 'https://example.com/page')), true)
    render(null)
    assert.equal(click(anchorByHref(view.container, 'https://example.com/page')), false, 'no Bot context keeps the native external path')
    await tick()
    assert.deepEqual(calls.opened, [['b1', 'https://example.com/page']])
    assert.equal(calls.external.length, 0)
  } finally {
    view.unmount()
  }
})

test('explicit sidebar opens fall back only for downloads and report other failures', async () => {
  const url = 'https://example.com/page'
  for (const [result, expected, error] of [
    [() => Promise.resolve({ ok: false, fallback: true }), [url]],
    [() => Promise.resolve({ ok: false, error: 'ERR_BLOCKED_BY_CLIENT' }), [], 'ERR_BLOCKED_BY_CLIENT'],
    [() => Promise.resolve({ ok: false, error: 'ERR_CONNECTION_REFUSED' }), [], 'ERR_CONNECTION_REFUSED'],
    [() => Promise.reject(new Error('navigation failed')), [], 'navigation failed'],
    [() => { throw new Error('bridge failed') }, [], 'bridge failed'],
  ]) {
    const { actions, calls } = actionsWith({
      browserOpenUrlResult: (botId, href, downloadFallback) => {
        assert.deepEqual([botId, href, downloadFallback], ['b1', url, true])
        return result()
      },
    })
    const view = mounted()
    view.render(h(ChatFlow, { botId: 'b1', actions, origin: ORIGIN, preference: 'sidebar' },
      h(MarkdownText, { text: '[site](https://example.com/page)', labels })))
    try {
      const anchor = anchorByHref(view.container, 'https://example.com/page')
      assert.equal(click(anchor), true)
      await tick()
      assert.deepEqual(calls.external, expected)
      assert.deepEqual(calls.errors, error ? [[error, 'sidebar-link']] : [])
      let listener
      bindSidebarLinkBridge({
        bridge: { onOpenSidebarLink(fn) { listener = fn } },
        getContext: () => 'b1',
        getOrigin: () => ORIGIN,
        actions,
      })
      listener({ botId: 'b1', url })
      await tick()
      assert.deepEqual(calls.external, [...expected, ...expected])
      assert.deepEqual(calls.errors, error ? [[error, 'sidebar-link'], [error, 'sidebar-link']] : [])
    } finally {
      view.unmount()
    }
  }
})

test('unsafe URLs are never routed to the sidebar or its external fallback', async () => {
  for (const url of [
    'http://user:pass@example.com/x',
    'http://127.0.0.1:4123/api/state',
    'http://localhost:4123/x',
    'http://169.254.169.254/latest/meta-data',
    'http://169.254.170.2/v2/credentials',
    'http://100.100.100.200/latest/meta-data',
    'http://168.63.129.16/',
    'http://[::ffff:a83f:8110]/',
    'http://[febf::1]/',
    'http://metadata.google.internal/x',
    'http://metadata.google.internal./x',
    'http://metadata.goog/',
    'http://[fd00:ec2::254]/x',
    'http://[::ffff:169.254.169.254]/latest/meta-data',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[0:0:0:0:0:ffff:169.254.169.254]/',
    'http://[::ffff:100.100.100.200]/x',
    'http://[64:ff9b::169.254.169.254]/x',
    'http://[::ffff:127.0.0.2]:4123/',
    'http://[::127.0.0.1]:4123/',
    'https://bots.local/b1',
    'https://bot.mention.invalid/b1',
    'javascript:alert(1)',
    'file:///tmp/x',
  ]) {
    assert.equal(sidebarLinkUrl(url, ORIGIN), null, `unsafe URL rejected: ${url}`)
  }
  assert.equal(sidebarLinkUrl('https://example.com/a?b=1#c', ORIGIN), 'https://example.com/a?b=1#c')
  assert.equal(sidebarLinkUrl('http://localhost:5173/demo', ORIGIN), 'http://localhost:5173/demo')
  assert.equal(sidebarLinkUrl('https://example.com/\u0001', ORIGIN), null)
  assert.equal(sidebarLinkUrl('https://example.com/'), null)
  assert.equal(sidebarLinkUrl('https://example.com/', ORIGIN), 'https://example.com/')

  const { actions, calls } = actionsWith()
  for (const href of ['http://user:pass@example.com/x', 'http://169.254.169.254/', 'http://127.0.0.1:4123/']) {
    const event = makeEvent(href)
    assert.equal(interceptChatLinkClick(event, { botId: 'b1', actions, origin: ORIGIN, preference: 'sidebar' }), true)
    assert.equal(event.defaultPrevented, true, 'a policy-rejected URL never reaches native navigation')
  }
  await tick()
  assert.equal(calls.opened.length, 0)
  assert.equal(calls.external.length, 0, 'a security-rejected URL never borrows the failure fallback')
  assert.deepEqual(calls.errors, Array.from({ length: 3 }, () => ['This address is not allowed.', 'sidebar-link']))
})

function makeEvent(href, init = {}) {
  const markdown = { nodeType: 1 }
  const anchor = {
    nodeType: 1,
    href,
    getAttribute(name) { return name === 'href' ? href : null },
    closest(selector) {
      if (selector === 'a') return anchor
      if (selector === '.md_markdown') return markdown
      return null
    },
  }
  return {
    defaultPrevented: false,
    button: 0,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    target: anchor,
    preventDefault() { this.defaultPrevented = true },
    ...init,
  }
}

test('sidebar link context requires a visible Bot chat, browser bridge and open browser', () => {
  const base = {
    surface: { mode: 'bot' },
    roster: { browser: true, byId: { b1: { id: 'b1' } }, roomsById: { r1: { id: 'r1' } } },
    ui: {},
    shown: 'b1',
    bridge: { setSidebarLinkContext() {} },
    actions: { browserOpenUrlResult() {} },
  }
  assert.equal(resolveSidebarLinkBotId(base), 'b1')
  const rolledRoster = indexRoster({
    browser: true,
    bots: [{ id: 'b1', sessionId: 's-b1' }],
    rooms: [{ id: 'r1', sessionId: 's-r1' }],
  })
  assert.equal(resolveSidebarLinkBotId({ ...base, roster: rolledRoster, shown: 's-b1' }), 'b1')
  assert.equal(resolveSidebarLinkBotId({ ...base, roster: rolledRoster, shown: 's-r1' }), null)
  assert.equal(resolveSidebarLinkBotId({ ...base, surface: { mode: 'agent' } }), null, 'Classic mode has no sidebar context')
  assert.equal(resolveSidebarLinkBotId({ ...base, shown: 'r1' }), null, 'group chats have no sidebar context')
  assert.equal(resolveSidebarLinkBotId({ ...base, shown: 'missing' }), null)
  assert.equal(resolveSidebarLinkBotId({ ...base, roster: { ...base.roster, browser: false } }), null)
  assert.equal(resolveSidebarLinkBotId({ ...base, roster: { ...base.roster, browser: undefined } }), null)
  assert.equal(resolveSidebarLinkBotId({ ...base, bridge: undefined }), null)
  assert.equal(resolveSidebarLinkBotId({ ...base, bridge: {} }), null)
  assert.equal(resolveSidebarLinkBotId({ ...base, actions: {} }), null)
  for (const ui of [
    { settings: { page: 'general' } }, { newChat: 'new' }, { inbox: true }, { chatCovered: true },
    { overlayModal: true }, { palette: {} }, { groupSearch: {} }, { exchange: ['b1', 'b2'] },
    { groupActivity: {} }, { voice: 's1' }, { memory: 'b1' }, { shortcuts: true }, { releaseNotes: {} },
    { announcements: {} }, { signIn: 'b1' }, { pendingOpen: {} }, { leftDrawer: true },
  ]) {
    assert.equal(resolveSidebarLinkBotId({ ...base, ui }), null, `overlay blocks sidebar context: ${JSON.stringify(ui)}`)
    assert.equal(sidebarLinksBlockedByUi(ui), true)
  }
  assert.equal(resolveSidebarLinkBotId({ ...base, ui: { details: 'b1', view: 'browser' } }), 'b1')
})

test('chat link opening preference persists device-locally and falls back to sidebar', () => {
  assert.equal(CHAT_LINK_OPENING, 'ds-bot:chat-link-opening')
  const map = new Map()
  const storage = {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
  }
  assert.equal(readChatLinkOpening(storage), 'sidebar', 'missing value defaults to sidebar')
  storage.setItem(CHAT_LINK_OPENING, 'bogus')
  assert.equal(readChatLinkOpening(storage), 'sidebar', 'invalid value falls back to sidebar')
  assert.equal(writeChatLinkOpening('system', storage), 'system')
  assert.equal(storage.getItem(CHAT_LINK_OPENING), 'system')
  assert.equal(readChatLinkOpening(storage), 'system')
  assert.equal(writeChatLinkOpening('invalid', storage), 'sidebar')
  assert.equal(storage.getItem(CHAT_LINK_OPENING), 'sidebar')
  const broken = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') } }
  assert.equal(readChatLinkOpening(broken), 'sidebar')
  assert.equal(writeChatLinkOpening('system', broken), 'system', 'storage failures do not throw')
  assert.equal(readChatLinkOpening(broken), 'system', 'in-memory fallback keeps read consistent after setItem failure')
  // Read-only quota-exhausted storage where getItem still returns old value stays consistent with written preference.
  const quotaExceeded = {
    getItem: () => 'sidebar',
    setItem() { throw new Error('QuotaExceededError') },
  }
  assert.equal(readChatLinkOpening(quotaExceeded), 'sidebar')
  assert.equal(writeChatLinkOpening('system', quotaExceeded), 'system')
  assert.equal(readChatLinkOpening(quotaExceeded), 'system', 'settings switch and click handler agree when setItem fails')
})

test('chat link clicks read the stored preference at click time when none is passed', async () => {
  const orig = globalThis.localStorage
  const map = new Map([[CHAT_LINK_OPENING, 'system']])
  globalThis.localStorage = {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
  }
  try {
    const { actions, calls } = actionsWith()
    const systemEvent = makeEvent('https://example.com/page')
    assert.equal(interceptChatLinkClick(systemEvent, { botId: 'b1', actions, origin: ORIGIN }), false)
    await tick()
    assert.equal(calls.opened.length, 0, 'stored system preference keeps the external path')
    assert.equal(calls.external.length, 0)

    map.delete(CHAT_LINK_OPENING)
    const sidebarEvent = makeEvent('https://example.com/page')
    assert.equal(interceptChatLinkClick(sidebarEvent, { botId: 'b1', actions, origin: ORIGIN }), true)
    await tick()
    assert.deepEqual(calls.opened, [['b1', 'https://example.com/page']])
  } finally {
    globalThis.localStorage = orig
  }
})

test('native context-menu request re-checks the owner, URL and ignores the preference', async () => {
  let listener = null
  let unsubscribed = 0
  const bridge = {
    onOpenSidebarLink(fn) {
      listener = fn
      return () => { unsubscribed += 1 }
    },
  }
  const { actions, calls } = actionsWith()
  let context = 'b1'
  const off = bindSidebarLinkBridge({
    bridge,
    getContext: () => context,
    getOrigin: () => ORIGIN,
    actions,
  })
  assert.equal(typeof listener, 'function')
  listener({ botId: 'b1', url: 'https://example.com/menu' })
  await tick()
  assert.deepEqual(calls.opened, [['b1', 'https://example.com/menu']])
  assert.equal(calls.external.length, 0)

  listener({ botId: 'b2', url: 'https://example.com/menu' })
  listener({ botId: 'b1', url: 'http://user:pass@example.com/x' })
  listener({ botId: 'b1', url: 'http://127.0.0.1:4123/api/state' })
  listener({ botId: 'b1' })
  listener(null)
  await tick()
  assert.equal(calls.opened.length, 1, 'mismatched owner, unsafe URL and bad payloads are ignored')

  context = 'b2'
  listener({ botId: 'b1', url: 'https://example.com/menu' })
  await tick()
  assert.equal(calls.opened.length, 1, 'switching Bot after the menu opened drops the request')

  off()
  assert.equal(unsubscribed, 1)
})
