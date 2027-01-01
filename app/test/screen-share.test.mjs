import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createScreenShare, SCREEN_SHARE_CHANNELS } from '../src/screen-share.mjs'

const ORIGIN = 'http://127.0.0.1:43117'

const flush = async (turns = 1) => {
  for (let i = 0; i < turns; i += 1) await new Promise(resolve => setImmediate(resolve))
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

const waitFor = async (check, what = 'the expected state', ms = 2_000) => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

const source = (id, name, thumbnail = 'data:image/png;base64,AA==') => ({
  id,
  name,
  thumbnail: { toDataURL: () => thumbnail },
})

class FakeWindow extends EventEmitter {
  constructor(contents) {
    super()
    this.webContents = contents
    this.destroyed = false
  }

  isDestroyed() { return this.destroyed }
}

function harness({ sources = [], timeoutMs = 30_000, permission = 'granted' } = {}) {
  const sent = []
  const callbacks = []
  const getSourcesCalls = []
  const permissionCalls = []
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: { url: `${ORIGIN}/chat` },
    isDestroyed: () => false,
    send: (channel, payload) => { sent.push([channel, payload]) },
  })
  const win = new FakeWindow(contents)
  let handler
  const session = { setDisplayMediaRequestHandler: (next) => { handler = next; session.displayMediaHandler = next } }
  const desktopCapturer = {
    getSources: async (options) => {
      getSourcesCalls.push(options)
      if (sources instanceof Error) throw sources
      return typeof sources === 'function' ? sources(options) : sources
    },
  }
  const systemPreferences = {
    getMediaAccessStatus: (kind) => {
      permissionCalls.push(kind)
      return permission
    },
  }
  const bridge = createScreenShare({
    session, desktopCapturer, systemPreferences,
    getWindow: () => win, getOrigin: () => ORIGIN, timeoutMs,
    log: { warn: () => {} },
  })
  bridge.install()
  bridge.watch(win)
  const request = (overrides = {}) => ({
    frame: contents.mainFrame, securityOrigin: ORIGIN,
    videoRequested: true, audioRequested: false, userGesture: true,
    ...overrides,
  })
  const dispatch = (overrides = {}) => {
    const id = bridge.prepare()
    handler(request(overrides), (value) => callbacks.push(value))
    return id
  }
  return { bridge, session, win, contents, sent, callbacks, getSourcesCalls, permissionCalls, request, dispatch }
}

test('a valid request lists sources with temporary ids and grants only the chosen source', async () => {
  const screen = source('screen:0:0', 'Entire screen')
  const window = source('window:42:0', 'Editor — project')
  const h = harness({ sources: [screen, window] })
  assert.equal(typeof h.session.displayMediaHandler, 'function')
  const id = h.dispatch()
  assert.equal(h.callbacks.length, 0, 'the request waits for the user')
  await flush()

  assert.equal(h.getSourcesCalls.length, 1)
  assert.deepEqual(h.getSourcesCalls[0], { types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 } })
  assert.equal(h.sent.length, 1)
  const [channel, payload] = h.sent[0]
  assert.equal(channel, SCREEN_SHARE_CHANNELS.pick)
  assert.equal(typeof payload.requestId, 'string')
  assert.equal(payload.requestId, id)
  assert.ok(payload.requestId.length > 0)
  assert.equal(payload.sources.length, 2)
  assert.deepEqual(payload.sources.map(({ name, kind, thumbnail }) => ({ name, kind, thumbnail })), [
    { name: 'Entire screen', kind: 'screen', thumbnail: 'data:image/png;base64,AA==' },
    { name: 'Editor — project', kind: 'window', thumbnail: 'data:image/png;base64,AA==' },
  ])
  for (const entry of payload.sources) {
    assert.deepEqual(Object.keys(entry).sort(), ['id', 'kind', 'name', 'thumbnail'])
    assert.notEqual(entry.id, 'screen:0:0')
    assert.notEqual(entry.id, 'window:42:0')
  }
  assert.equal(JSON.stringify(payload).includes('screen:0:0'), false, 'the raw source id stays in the main process')

  assert.equal(h.callbacks.length, 0)
  assert.equal(h.bridge.choose(payload.requestId, payload.sources[0].id), true)
  assert.deepEqual(h.callbacks, [{ video: screen }])
  assert.equal(h.bridge.choose(payload.requestId, payload.sources[0].id), false, 'a settled request cannot settle again')
  assert.equal(h.callbacks.length, 1)
})

test('cancel and timeout settle a request once with no source', async () => {
  const h = harness({ sources: [source('screen:0:0', 'Screen')] })
  h.dispatch()
  await flush()
  const { requestId } = h.sent[0][1]
  assert.equal(h.bridge.cancel(requestId), true)
  assert.deepEqual(h.callbacks, [{}])
  assert.equal(h.bridge.cancel(requestId), false)
  assert.equal(h.bridge.choose(requestId, h.sent[0][1].sources[0].id), false)
  assert.equal(h.callbacks.length, 1)

  const timed = harness({ sources: [source('screen:0:0', 'Screen')], timeoutMs: 80 })
  timed.dispatch()
  await flush()
  assert.equal(timed.callbacks.length, 0)
  await waitFor(() => timed.callbacks.length === 1, 'the picker timeout')
  assert.deepEqual(timed.callbacks, [{}])
  assert.equal(timed.bridge.cancel(timed.sent[0][1].requestId), false, 'a timed-out request cannot settle again')
  assert.equal(timed.callbacks.length, 1)
})

test('empty or missing native thumbnails leave the source selectable without an image', async () => {
  const empty = source('window:42:0', 'Minimized')
  empty.thumbnail = { isEmpty: () => true, toDataURL: () => 'data:image/png;base64,AA==' }
  const unencoded = source('window:43:0', 'Unavailable', 'data:image/png;base64,')
  const missing = { id: 'window:44:0', name: 'No preview' }
  const h = harness({ sources: [empty, unencoded, missing] })
  h.dispatch()
  await flush()
  const { requestId, sources } = h.sent[0][1]
  assert.deepEqual(sources.map(item => item.thumbnail), ['', '', ''])
  assert.equal(h.bridge.choose(requestId, sources[0].id), true)
  assert.deepEqual(h.callbacks, [{ video: empty }])
})

test('the picker timeout settles even while the source list is still loading', async () => {
  let releaseSources
  const pending = new Promise(resolve => { releaseSources = resolve })
  const h = harness({ sources: () => pending, timeoutMs: 80 })
  h.dispatch()
  await waitFor(() => h.callbacks.length === 1, 'the picker timeout during enumeration')
  assert.deepEqual(h.callbacks, [{}])
  releaseSources([source('screen:0:0', 'Screen')])
  await flush()
  assert.equal(h.sent.length, 0)
  assert.deepEqual(h.callbacks, [{}])
})

test('requests outside the main frame, origin, gesture or video-only shape are denied without a dialog', async () => {
  const h = harness({ sources: [source('screen:0:0', 'Screen')] })
  const bad = [
    h.request({ frame: { url: `${ORIGIN}/chat` } }),
    h.request({ securityOrigin: 'http://evil.example' }),
    h.request({ userGesture: false }),
    h.request({ audioRequested: true }),
    h.request({ videoRequested: false }),
  ]
  for (const request of bad) {
    // Prepare a fresh token for every negative case so refusal proves trusted() rejected it.
    assert.ok(h.bridge.prepare())
    const answers = []
    h.session.displayMediaHandler(request, (value) => answers.push(value))
    assert.deepEqual(answers, [{}])
  }
  h.contents.mainFrame.url = 'http://evil.example/chat'
  assert.ok(h.bridge.prepare())
  const answers = []
  h.session.displayMediaHandler(h.request(), (value) => answers.push(value))
  assert.deepEqual(answers, [{}])
  assert.equal(h.sent.length, 0)
  assert.equal(h.getSourcesCalls.length, 0, 'no dialog and no enumeration for a refused request')

  const gone = harness({ sources: [source('screen:0:0', 'Screen')] })
  assert.ok(gone.bridge.prepare())
  gone.win.destroyed = true
  const goneAnswers = []
  gone.session.displayMediaHandler(gone.request(), (value) => goneAnswers.push(value))
  assert.deepEqual(goneAnswers, [{}])
  assert.equal(gone.sent.length, 0)
  assert.equal(gone.getSourcesCalls.length, 0)

  // Main process caps sources at 64 matching preload.cjs so offered list and authorized map align.
  const many = Array.from({ length: 70 }, (_, i) => source(`window:${i}:0`, `Win ${i}`))
  const capped = harness({ sources: many })
  capped.dispatch()
  await flush()
  const payload = capped.sent[0][1]
  assert.equal(payload.sources.length, 64, 'sendPick caps sources at 64 matching preload.cjs')
  assert.equal(payload.sources[0].name, 'Win 0')
  assert.equal(payload.sources[63].name, 'Win 63')
  assert.equal(capped.bridge.choose(payload.requestId, payload.sources[63].id), true)
})

test('a newer trusted request settles the pending one and takes over', async () => {
  const screen = source('screen:0:0', 'Screen')
  const h = harness({ sources: [screen] })
  h.dispatch()
  await flush()
  const first = h.sent[0][1]
  h.dispatch()
  assert.deepEqual(h.callbacks, [{}], 'the older pending request is settled empty')
  await flush()
  assert.equal(h.sent.length, 2)
  const second = h.sent[1][1]
  assert.notEqual(second.requestId, first.requestId)
  assert.equal(h.bridge.choose(first.requestId, first.sources[0].id), false, 'the old picker can no longer grant')
  assert.equal(h.bridge.choose(second.requestId, second.sources[0].id), true)
  assert.equal(h.callbacks.length, 2)
  assert.deepEqual(h.callbacks[1], { video: screen })
})

test('cancelling a prepared request prevents a pick during slow enumeration', async () => {
  let releaseSources
  const h = harness({ sources: () => new Promise(resolve => { releaseSources = resolve }) })
  h.session.displayMediaHandler(h.request(), value => h.callbacks.push(value))
  assert.deepEqual(h.callbacks, [{}], 'unprepared display capture is denied')
  const prepared = h.bridge.prepare()
  assert.equal(h.bridge.cancel(prepared), true)
  h.session.displayMediaHandler(h.request(), value => h.callbacks.push(value))
  assert.deepEqual(h.callbacks, [{}, {}], 'cancellation before the native handler consumes the preparation')
  const id = h.dispatch()
  await flush()
  assert.equal(h.bridge.cancel(id), true)
  releaseSources([source('screen:0:0', 'Old screen')])
  await flush()
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.callbacks, [{}, {}, {}])
})

test('a source id never offered by the request is refused and the picker stays open', async () => {
  const screen = source('screen:0:0', 'Screen')
  const h = harness({ sources: [screen] })
  h.dispatch()
  await flush()
  const payload = h.sent[0][1]
  assert.equal(h.bridge.choose(payload.requestId, 'screen:0:0'), false, 'a raw source id is not an authorization')
  assert.equal(h.bridge.choose('not-a-request', payload.sources[0].id), false)
  assert.equal(h.callbacks.length, 0)
  assert.equal(h.bridge.choose(payload.requestId, payload.sources[0].id), true)
  assert.deepEqual(h.callbacks, [{ video: screen }])
})

test('a main-frame navigation and a closed window each settle a pending request empty', async () => {
  const h = harness({ sources: [source('screen:0:0', 'Screen')] })
  h.dispatch()
  await flush()
  h.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  assert.deepEqual(h.callbacks, [{}])

  const closed = harness({ sources: [source('screen:0:0', 'Screen')] })
  closed.dispatch()
  await flush()
  closed.win.emit('closed')
  assert.deepEqual(closed.callbacks, [{}])

  const subframe = harness({ sources: [source('screen:0:0', 'Screen')] })
  subframe.dispatch()
  await flush()
  subframe.contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
  assert.equal(subframe.callbacks.length, 0, 'a subframe navigation is not the page going away')
})

test('a source listing failure denies the request', async () => {
  const h = harness({ sources: new Error('no display') })
  h.dispatch()
  await flush(2)
  assert.deepEqual(h.callbacks, [{}])
  assert.equal(h.sent.length, 0)
})

test('one source (a Linux portal picker) is listed but never chosen without the user', async () => {
  const only = source('screen:0:0', 'Portal screen')
  const h = harness({ sources: [only] })
  h.dispatch()
  await flush()
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0][1].sources.length, 1)
  assert.equal(h.callbacks.length, 0, 'the only source is not granted automatically')
  assert.equal(h.bridge.choose(h.sent[0][1].requestId, h.sent[0][1].sources[0].id), true)
  assert.deepEqual(h.callbacks, [{ video: only }])
})

test('permission reports the screen capture status read from systemPreferences', () => {
  const h = harness({ permission: 'denied' })
  assert.deepEqual(h.bridge.permission(), { state: 'denied' })
  assert.deepEqual(h.permissionCalls, ['screen'])
  assert.deepEqual(harness({ permission: 'unexpected' }).bridge.permission(), { state: 'unknown' })
})

test('dispose cancels a pending request and drops the handler to deny', async () => {
  const h = harness({ sources: [source('screen:0:0', 'Screen')] })
  h.dispatch()
  await flush()
  const payload = h.sent[0][1]
  h.bridge.dispose()
  assert.deepEqual(h.callbacks, [{}])
  assert.equal(h.bridge.cancel(payload.requestId), false)
  const answers = []
  h.session.displayMediaHandler(h.request(), (value) => answers.push(value))
  assert.deepEqual(answers, [{}], 'the replacement handler refuses every request')
  assert.equal(h.getSourcesCalls.length, 1, 'the replacement handler does not enumerate sources')
})

test('the preload bridge exposes the pick listener and answers only through the main process', async () => {
  const preloadSrc = readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8')
  const ipc = new EventEmitter()
  const invoked = []
  ipc.invoke = async (...args) => { invoked.push(args); return true }
  ipc.sendSync = (...args) => { invoked.push(args); return 'r1' }
  ipc.send = () => {}
  let exposed
  const fakeElectron = {
    contextBridge: { exposeInMainWorld: (name, api) => { if (name === 'dsBotApp') exposed = api } },
    ipcRenderer: ipc,
  }
  const prevArgv = process.argv
  const prevLocation = globalThis.location
  const prevDocument = globalThis.document
  const prevWindow = globalThis.window
  process.argv = [...prevArgv, '--ds-bot-origin=http://127.0.0.1:41234']
  globalThis.location = { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' }
  globalThis.document = { readyState: 'loading', addEventListener: () => {} }
  globalThis.window = { addEventListener: () => {} }
  try {
    new Function('require', 'process', preloadSrc)((id) => (id === 'electron' ? fakeElectron : undefined), process)
  } finally {
    process.argv = prevArgv
    globalThis.location = prevLocation
    globalThis.document = prevDocument
    globalThis.window = prevWindow
  }

  assert.ok(exposed && exposed.screenShare && typeof exposed.screenShare.onPick === 'function')
  assert.equal(exposed.screenShare.prepare(), 'r1')
  assert.equal(exposed.screenShare.platform, process.platform)
  const seen = []
  const off = exposed.screenShare.onPick(pick => seen.push(pick))
  ipc.emit('ds-bot:screen-share-pick', {}, {
    requestId: 'r1',
    sources: [
      { id: 's1', name: 'Screen', kind: 'screen', thumbnail: 'data:image/png;base64,AA==' },
      { id: 3, name: 'bad' },
    ],
  })
  assert.deepEqual(seen, [{
    requestId: 'r1',
    sources: [{ id: 's1', name: 'Screen', kind: 'screen', thumbnail: 'data:image/png;base64,AA==' }],
  }])
  off()
  ipc.emit('ds-bot:screen-share-pick', {}, { requestId: 'r2', sources: [] })
  assert.equal(seen.length, 1)
  await exposed.screenShare.choose('r1', 's1')
  await exposed.screenShare.cancel('r1')
  await exposed.screenShare.permission()
  assert.deepEqual(invoked, [
    ['ds-bot:screen-share-prepare'],
    ['ds-bot:screen-share-choose', 'r1', 's1'],
    ['ds-bot:screen-share-cancel', 'r1'],
    ['ds-bot:screen-share-permission'],
  ])
})

test('sending the picker restarts the main-process timeout after slow source enumeration', async () => {
  const screen = source('screen:0:0', 'Screen')
  const h = harness({
    timeoutMs: 80,
    sources: async () => {
      await sleep(55)
      return [screen]
    },
  })
  h.dispatch()
  await waitFor(() => h.sent.length === 1, 'slow enumeration to send picker')
  // Wait past the original 80ms from dispatch(), but within the restarted 80ms picker window.
  await sleep(45)
  assert.equal(h.callbacks.length, 0)
  const { requestId, sources } = h.sent[0][1]
  assert.equal(h.bridge.choose(requestId, sources[0].id), true)
  assert.deepEqual(h.callbacks, [{ video: screen }])
})
