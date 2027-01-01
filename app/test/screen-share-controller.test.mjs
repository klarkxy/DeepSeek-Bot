import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createScreenShareController, screenShareModeOf } from '../ui/src/screen-share-controller.js'

const flush = () => new Promise(resolve => setImmediate(resolve))

const waitFor = async (check, what = 'the expected state', ms = 2_000) => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function fakeTrack() {
  const listeners = new Map()
  return {
    enabled: true,
    stopped: false,
    addEventListener(type, fn) { listeners.set(type, fn) },
    stop() { this.stopped = true },
    emitEnded() { listeners.get('ended')?.() },
  }
}

function fakeStream() {
  const track = fakeTrack()
  return { track, getTracks: () => [track], getVideoTracks: () => [track] }
}

function fakeDocument() {
  const video = {
    srcObject: null, style: {}, setAttribute() {}, play() { return Promise.resolve() },
  }
  return {
    video,
    createElement(tag) { return tag === 'video' ? video : {} },
    body: { appendChild() {} },
  }
}

function electronEnv() {
  const state = { listener: null, chosen: [], cancelled: [], permission: 'granted', media: [] }
  const env = {
    dsBotApp: {
      screenShare: {
        prepare() { return `r${state.media.length + 1}` },
        onPick(listener) { state.listener = listener; return () => { state.listener = null } },
        choose(requestId, sourceId) { state.chosen.push([requestId, sourceId]); return Promise.resolve(true) },
        cancel(requestId) { state.cancelled.push(requestId); return Promise.resolve(true) },
        permission() { return Promise.resolve({ state: state.permission }) },
      },
    },
    navigator: {
      mediaDevices: {
        getDisplayMedia(options) {
          state.media.push(options)
          return new Promise((resolve, reject) => { state.resolve = resolve; state.reject = reject })
        },
      },
    },
    document: fakeDocument(),
    addEventListener() {},
    removeEventListener() {},
  }
  return { env, state }
}

function pickEvent(state, requestId = 'r1') {
  state.listener?.({
    requestId,
    sources: [
      { id: 's1', name: 'Main screen', kind: 'screen', thumbnail: '' },
      { id: 'w1', name: 'Docs window', kind: 'window', thumbnail: '' },
    ],
  })
}

test('screenShareModeOf: electron bridge, browser fallback, otherwise hidden', () => {
  assert.equal(screenShareModeOf({}), null)
  assert.equal(screenShareModeOf({ navigator: { mediaDevices: { getDisplayMedia() {} } } }), 'browser')
  assert.equal(screenShareModeOf({
    navigator: { mediaDevices: { getDisplayMedia() {} } },
    isSecureContext: false,
  }), null)
  assert.equal(screenShareModeOf({
    dsBotApp: { screenShare: { prepare() {}, onPick() {}, choose() {}, cancel() {} } },
  }), 'electron')
})

test('electron picker: pick list, choose, live, pause/resume, stop', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(controller.getSnapshot().supported, true)

  assert.equal(controller.begin({ chatId: 'b1', sessionId: 's1' }), true)
  assert.equal(controller.getSnapshot().phase, 'picking')
  assert.deepEqual(state.media.at(-1), { video: true, audio: false })

  pickEvent(state)
  assert.deepEqual(controller.getSnapshot().pick.sources.map(s => s.id), ['s1', 'w1'])
  assert.equal(await controller.choose('r1', 's1'), true)
  assert.deepEqual(state.chosen, [['r1', 's1']])
  assert.equal(controller.getSnapshot().pick, null)

  const stream = fakeStream()
  state.resolve(stream)
  await flush()
  assert.equal(controller.getSnapshot().phase, 'live')
  assert.equal(controller.getSnapshot().sourceName, 'Main screen')
  assert.equal(controller.getStream(), stream)
  assert.equal(controller.getVideo().srcObject, stream)

  assert.equal(controller.pause(), true)
  assert.equal(controller.getSnapshot().phase, 'paused')
  assert.equal(stream.track.enabled, false)
  assert.equal(controller.resume(), true)
  assert.equal(stream.track.enabled, true)

  assert.equal(controller.stop(), true)
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(stream.track.stopped, true)
  assert.equal(controller.getStream(), null)
})

test('track ended stops the share; setContext mismatch or blocked stops it', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  controller.begin({ chatId: 'b1', sessionId: 's1' })
  pickEvent(state)
  await controller.choose('r1', 's1')
  const stream = fakeStream()
  state.resolve(stream)
  await flush()
  stream.track.emitEnded()
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(stream.track.stopped, true)

  // again, then switch chat context
  controller.begin({ chatId: 'b1', sessionId: 's1' })
  pickEvent(state, 'r2')
  await controller.choose('r2', 's1')
  const stream2 = fakeStream()
  state.resolve(stream2)
  await flush()
  controller.setContext({ chatId: 'b2', sessionId: 's2', blocked: false })
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(stream2.track.stopped, true)

  controller.begin({ chatId: 'b2', sessionId: 's2' })
  pickEvent(state, 'r3')
  await controller.choose('r3', 's1')
  const stream3 = fakeStream()
  state.resolve(stream3)
  await flush()
  controller.setContext({ chatId: 'b2', sessionId: 's2', blocked: true })
  assert.equal(controller.getSnapshot().phase, 'idle')
})

test('cancel pick, timeout auto-close and permission error stay safe', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env, timeoutMs: 60 })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  controller.begin({ chatId: 'b1', sessionId: 's1' })
  pickEvent(state)
  assert.equal(controller.cancelPick(), true)
  assert.equal(controller.getSnapshot().pick, null)
  assert.deepEqual(state.cancelled, ['r1'])
  state.reject(Object.assign(new Error('cancelled'), { name: 'NotAllowedError' }))
  await flush()
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(controller.getSnapshot().error, null, 'a user cancel must not surface a permission error')

  // A real denial (without cancel) shows the permission guidance and records the bridge state.
  state.permission = 'denied'
  controller.begin({ chatId: 'b1', sessionId: 's1' })
  pickEvent(state, 'r2')
  state.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }))
  await flush()
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(controller.getSnapshot().error, 'permission')
  assert.equal(controller.getSnapshot().permission, 'denied')

  controller.clearError()
  assert.equal(controller.getSnapshot().error, null)

  controller.begin({ chatId: 'b1', sessionId: 's1' })
  pickEvent(state, 'r3')
  await waitFor(() => controller.getSnapshot().pick === null, 'the picker timeout')
  assert.equal(controller.getSnapshot().error, 'failed')
  assert.ok(state.cancelled.includes('r3'))
  state.reject(Object.assign(new Error('timeout'), { name: 'AbortError' }))
  await flush()
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(controller.getSnapshot().error, 'failed')
})

test('Electron enumeration is cancellable and times out before any pick event', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env, timeoutMs: 30 })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  assert.equal(controller.begin(), true)
  assert.equal(controller.getSnapshot().loadingSources, true)
  assert.equal(controller.cancelPick(), true)
  assert.equal(controller.getSnapshot().loadingSources, false)
  assert.equal(controller.getSnapshot().error, null)
  state.reject(new Error('cancelled'))
  await flush()
  assert.equal(controller.begin(), true)
  await waitFor(() => controller.getSnapshot().error === 'failed', 'enumeration timeout')
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(controller.getSnapshot().loadingSources, false)
  assert.deepEqual(state.cancelled, ['r1', 'r2'])
  assert.equal(controller.begin(), false, 'a native request without a settlement cannot overlap a new one')
  const late = fakeStream()
  state.resolve(late)
  await flush()
  assert.equal(late.track.stopped, true)
  assert.equal(controller.getSnapshot().nativeRequestPending, false)
  assert.equal(controller.begin(), true)
  pickEvent(state, 'r3')
  assert.equal(controller.getSnapshot().pick.requestId, 'r3')
  controller.dispose()
})

test('switching source keeps the old stream on cancel and replaces once a new one arrives', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  controller.begin({ chatId: 'b1', sessionId: 's1' })
  pickEvent(state, 'r1')
  await controller.choose('r1', 's1')
  const first = fakeStream()
  state.resolve(first)
  await flush()

  controller.begin({ chatId: 'b1', sessionId: 's1' })
  assert.equal(controller.getSnapshot().phase, 'live')
  pickEvent(state, 'r2')
  assert.equal(controller.cancelPick(), true)
  state.reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }))
  await flush()
  assert.equal(controller.getSnapshot().phase, 'live')
  assert.equal(controller.getStream(), first)
  assert.equal(first.track.stopped, false)

  controller.begin({ chatId: 'b1', sessionId: 's1' })
  pickEvent(state, 'r3')
  await controller.choose('r3', 'w1')
  const second = fakeStream()
  state.resolve(second)
  await flush()
  assert.equal(controller.getStream(), second)
  assert.equal(first.track.stopped, true)
  assert.equal(controller.getSnapshot().sourceName, 'Docs window')
})

test('switching source publishes the new generation only once the new stream is adopted', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  controller.begin({ chatId: 'b1', sessionId: 's1' })
  pickEvent(state, 'r1')
  await controller.choose('r1', 's1')
  const first = fakeStream()
  state.resolve(first)
  await flush()
  const adopted = controller.getSnapshot().generation

  assert.equal(controller.begin({ chatId: 'b1', sessionId: 's1' }), true)
  pickEvent(state, 'r2')
  assert.equal(controller.getSnapshot().generation, adopted, 'the published generation must still describe the live stream')
  assert.equal(controller.getStream(), first)

  await controller.choose('r2', 'w1')
  const second = fakeStream()
  state.resolve(second)
  await flush()
  assert.notEqual(controller.getSnapshot().generation, adopted, 'adopting the new stream must publish its generation')
  assert.equal(controller.getStream(), second)
})

test('a switch cancelled while its request is in flight never replaces the live stream', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  controller.begin({ chatId: 'b1', sessionId: 's1' })
  pickEvent(state, 'r1')
  await controller.choose('r1', 's1')
  const first = fakeStream()
  state.resolve(first)
  await flush()

  controller.begin({ chatId: 'b1', sessionId: 's1' })
  pickEvent(state, 'r2')
  assert.equal(controller.cancelPick(), true)
  const late = fakeStream()
  state.resolve(late)
  await flush()
  assert.equal(controller.getStream(), first)
  assert.equal(first.track.stopped, false)
  assert.equal(late.track.stopped, true, 'a stream the user cancelled must be released')
  assert.equal(controller.getSnapshot().phase, 'live')
})

test('replacing a paused source binds the new video track disabled until resume', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  controller.begin({ chatId: 'b1', sessionId: 's1' })
  pickEvent(state, 'r1')
  await controller.choose('r1', 's1')
  const first = fakeStream()
  state.resolve(first)
  await flush()
  assert.equal(controller.pause(), true)

  assert.equal(controller.begin({ chatId: 'b1', sessionId: 's1' }), true)
  pickEvent(state, 'r2')
  await controller.choose('r2', 'w1')
  let enabledWhenBound
  Object.defineProperty(env.document.video, 'srcObject', {
    set(next) { enabledWhenBound = next?.track.enabled },
  })
  const replacement = fakeStream()
  state.resolve(replacement)
  await flush()

  assert.equal(controller.getStream(), replacement)
  assert.equal(controller.getSnapshot().phase, 'paused')
  assert.equal(enabledWhenBound, false)
  assert.equal(first.track.stopped, true)
  assert.equal(controller.resume(), true)
  assert.equal(replacement.track.enabled, true)
  controller.dispose()
})

test('rapid source switching keeps the active request and ignores a stale chooser reply', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  const begin = () => controller.begin({ chatId: 'b1', sessionId: 's1' })
  begin()
  pickEvent(state, 'r1')
  await controller.choose('r1', 's1')
  state.resolve(fakeStream())
  await flush()

  assert.equal(begin(), true)
  assert.equal(begin(), false)
  pickEvent(state, 'r2')
  let resolveOldChoice
  const choose = env.dsBotApp.screenShare.choose
  env.dsBotApp.screenShare.choose = (requestId, sourceId) => requestId === 'r2'
    ? new Promise(resolve => { resolveOldChoice = resolve })
    : choose(requestId, sourceId)
  const oldChoice = controller.choose('r2', 's1')
  assert.equal(controller.cancelPick(), true)
  state.reject(new Error('cancelled'))
  await flush()

  assert.equal(begin(), true)
  pickEvent(state, 'r3')
  resolveOldChoice(true)
  assert.equal(await oldChoice, false)
  assert.equal(controller.getSnapshot().pick?.requestId, 'r3')
  assert.equal(await controller.choose('r3', 'w1'), true)
  const replacement = fakeStream()
  state.resolve(replacement)
  await flush()
  assert.equal(controller.getStream(), replacement)
  assert.equal(controller.getSnapshot().sourceName, 'Docs window')
  controller.dispose()
})

test('a late stream after stop is released and never becomes live', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  controller.begin({ chatId: 'b1', sessionId: 's1' })
  controller.stop()
  const late = fakeStream()
  state.resolve(late)
  await flush()
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(late.track.stopped, true)
  assert.equal(controller.getStream(), null)
})

test('browser fallback waits for explicit consent before requesting media and pagehide stops', async () => {
  let handler = null
  let options = null
  const stream = fakeStream()
  const env = {
    navigator: { mediaDevices: { getDisplayMedia(o) { options = o; return Promise.resolve(stream) } } },
    document: fakeDocument(),
    addEventListener(type, fn) { if (type === 'pagehide') handler = fn },
    removeEventListener() {},
  }
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'r1', sessionId: 'r1' })
  assert.equal(controller.getSnapshot().supported, true)
  assert.equal(controller.begin({ chatId: 'r1', sessionId: 'r1' }), true)
  assert.equal(controller.getSnapshot().confirming, true)
  assert.equal(options, null)
  assert.equal(controller.cancelPick(), true)
  assert.equal(controller.confirmBrowserPick(), false)
  assert.equal(controller.getSnapshot().error, null)
  assert.equal(controller.begin(), true)
  assert.equal(controller.confirmBrowserPick(), true)
  assert.deepEqual(options, { video: true, audio: false }, 'call within the confirmation gesture')
  await flush()
  assert.deepEqual(options, { video: true, audio: false })
  assert.equal(controller.getSnapshot().phase, 'live')
  assert.ok(handler)
  handler()
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(stream.track.stopped, true)
})

test('switching context clears an idle permission error', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  controller.begin({ chatId: 'b1', sessionId: 's1' })
  state.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }))
  await flush()
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(controller.getSnapshot().error, 'permission')
  controller.setContext({ chatId: 'b2', sessionId: 's2', blocked: false })
  assert.equal(controller.getSnapshot().error, null, 'an error must not follow the user to another chat')

  controller.begin({ chatId: 'b2', sessionId: 's2' })
  state.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }))
  await flush()
  assert.equal(controller.getSnapshot().error, 'permission')
  controller.setContext({ chatId: 'b2', sessionId: 's2', blocked: true })
  assert.equal(controller.getSnapshot().error, null, 'entering Classic clears the error too')
})

test('a late pick event after its context is gone is cancelled in the main process', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  controller.begin({ chatId: 'b1', sessionId: 's1' })
  controller.setContext({ chatId: 'b2', sessionId: 's2', blocked: false })
  assert.equal(controller.getSnapshot().phase, 'idle')
  pickEvent(state, 'r1')
  assert.deepEqual(state.cancelled, ['r1', 'r1'])
  assert.equal(controller.getSnapshot().pick, null)
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(controller.begin(), false, 'do not overlap native display requests')
  state.reject(new Error('cancelled'))
  await flush()
  assert.equal(controller.begin(), true)
  pickEvent(state, 'r1')
  assert.equal(controller.getSnapshot().pick, null, 'an already queued pick cannot attach to the new request')
  pickEvent(state, 'r2')
  assert.equal(controller.getSnapshot().pick.requestId, 'r2')
  controller.dispose()
})

test('an expired picker closes and can be retried after native capture settles', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  controller.begin()
  pickEvent(state)
  assert.equal(await controller.choose('r1', 'unoffered'), false)
  assert.equal(controller.getSnapshot().pick.requestId, 'r1')
  env.dsBotApp.screenShare.choose = async () => false
  assert.equal(await controller.choose('r1', 's1'), false)
  assert.equal(controller.getSnapshot().pick, null)
  assert.equal(controller.getSnapshot().error, 'failed')
  state.reject(Object.assign(new Error('expired'), { name: 'NotAllowedError' }))
  await flush()
  assert.equal(controller.getSnapshot().error, 'failed')
  assert.equal(controller.begin(), true)
  controller.dispose()
})

test('browser fallback exits quietly on picker cancel and reports confirmed site denial or SecurityError', async () => {
  const env = {
    navigator: { mediaDevices: { getDisplayMedia() { return Promise.reject(Object.assign(new Error('cancel'), { name: 'NotAllowedError' })) } } },
    document: fakeDocument(),
    addEventListener() {},
    removeEventListener() {},
  }
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'r1', sessionId: 'r1' })
  assert.equal(controller.begin({ chatId: 'r1', sessionId: 'r1' }), true)
  assert.equal(controller.confirmBrowserPick(), true)
  await flush()
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(controller.getSnapshot().error, null, 'picker cancel without denied permission must not pop an error dialog')
  assert.equal(controller.getSnapshot().permission, null)

  // Prompt state from Permissions API also means user cancelled, not permission denied.
  env.navigator.permissions = { query: async ({ name }) => {
    assert.equal(name, 'display-capture')
    return { state: 'prompt' }
  } }
  assert.equal(controller.begin(), true)
  assert.equal(controller.confirmBrowserPick(), true)
  await flush()
  assert.equal(controller.getSnapshot().error, null)
  assert.equal(controller.getSnapshot().permission, 'prompt')

  // Confirmed 'denied' permission surfaces the browser-permission guidance modal.
  env.navigator.permissions = { query: async ({ name }) => {
    assert.equal(name, 'display-capture')
    return { state: 'denied' }
  } }
  assert.equal(controller.begin(), true)
  assert.equal(controller.confirmBrowserPick(), true)
  await flush()
  assert.equal(controller.getSnapshot().error, 'browser-permission')
  assert.equal(controller.getSnapshot().permission, 'denied')

  const failing = {
    navigator: { mediaDevices: { getDisplayMedia() { return Promise.reject(Object.assign(new Error('no source'), { name: 'NotFoundError' })) } } },
    document: fakeDocument(),
    addEventListener() {},
    removeEventListener() {},
  }
  const failed = createScreenShareController({ env: failing })
  failed.setContext({ chatId: 'r1', sessionId: 'r1' })
  failed.begin({ chatId: 'r1', sessionId: 'r1' })
  failed.confirmBrowserPick()
  await flush()
  assert.equal(failed.getSnapshot().error, 'failed')
})

test('a hung getDisplayMedia after choose() times out via streamStartTimeoutMs, clears nativeRequestPending, and releases late streams', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env, timeoutMs: 40, streamStartTimeoutMs: 30 })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  assert.equal(controller.begin(), true)
  pickEvent(state, 'r1')
  assert.equal(await controller.choose('r1', 's1'), true)
  assert.equal(controller.getSnapshot().nativeRequestPending, true)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(controller.getSnapshot().nativeRequestPending, false, 'startup timeout clears nativeRequestPending')
  assert.equal(controller.getSnapshot().error, 'failed')
  // Late MediaStream arriving after startup timeout is stopped and never adopted.
  const late = fakeStream()
  state.resolve(late)
  await flush()
  assert.equal(late.track.stopped, true, 'late MediaStream after startup timeout must be released')
  assert.equal(controller.getStream(), null)
  // User can start a fresh request after recovery.
  assert.equal(controller.begin(), true)
  controller.dispose()
})

test('leaving a chat while native startup hangs releases the lock and discards stale streams', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env, streamStartTimeoutMs: 90 })
  t.after(() => controller.dispose())
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  controller.begin()
  pickEvent(state, 'r1')
  assert.equal(await controller.choose('r1', 's1'), true)
  const resolveOld = state.resolve
  controller.setContext({ chatId: 'b2', sessionId: 's2' })
  assert.equal(controller.begin(), false)
  t.mock.timers.tick(90)
  assert.equal(controller.getSnapshot().nativeRequestPending, false)
  assert.equal(controller.getSnapshot().error, null)
  assert.equal(controller.begin(), true)
  const late = fakeStream()
  resolveOld(late)
  await Promise.resolve()
  assert.equal(late.track.stopped, true)
  assert.equal(controller.getSnapshot().nativeRequestPending, true)
})

test('refreshPermission records the bridge permission state', async () => {
  const { env, state } = electronEnv()
  state.permission = 'denied'
  const controller = createScreenShareController({ env })
  assert.equal(await controller.refreshPermission(), 'denied')
  assert.equal(controller.getSnapshot().permission, 'denied')
})

test('the first Electron picker shows recording permission before a source is chosen', async () => {
  const { env, state } = electronEnv()
  state.permission = 'restricted'
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  assert.equal(controller.begin(), true)
  pickEvent(state)
  await flush()
  assert.equal(controller.getSnapshot().pick.requestId, 'r1')
  assert.equal(controller.getSnapshot().permission, 'restricted')
  controller.dispose()
})

test('blocked or stale contexts reject start, clearing either identity stops, and dispose removes the video', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  const context = { chatId: 'b1', sessionId: 's1' }
  assert.equal(controller.begin(context), false)
  controller.setContext({ ...context, blocked: true })
  assert.equal(controller.begin(context), false)
  assert.equal(state.media.length, 0)
  let removals = 0
  env.document.video.remove = () => { removals += 1 }
  for (const field of ['chatId', 'sessionId']) {
    controller.setContext(context)
    assert.equal(controller.begin({ ...context, sessionId: 'stale' }), false)
    assert.equal(controller.begin(), true)
    const stream = fakeStream()
    state.resolve(stream)
    await flush()
    assert.equal(controller.getVideo(), env.document.video)
    controller.setContext({ ...context, [field]: null })
    assert.equal(controller.getSnapshot().phase, 'idle')
    assert.equal(stream.track.stopped, true)
  }
  controller.dispose()
  controller.dispose()
  assert.equal(removals, 1)
  assert.equal(controller.getVideo(), null)
})

test('choosing a source clears the picker timeout so a slow MediaStream still becomes live', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env, timeoutMs: 40 })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  assert.equal(controller.begin(), true)
  pickEvent(state, 'r1')
  assert.equal(await controller.choose('r1', 's1'), true)
  assert.equal(controller.getSnapshot().pick, null)
  // Wait past the original picker timeout before Chromium delivers the MediaStream.
  await new Promise(resolve => setTimeout(resolve, 70))
  assert.equal(controller.getSnapshot().error, null)
  const stream = fakeStream()
  state.resolve(stream)
  await flush()
  assert.equal(controller.getSnapshot().phase, 'live')
  assert.equal(controller.getSnapshot().error, null)
  assert.equal(controller.getStream(), stream)
  assert.equal(stream.track.stopped, false)
  controller.dispose()
})

test('receiving sources near the enumeration deadline restarts the selection timeout', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env, timeoutMs: 80 })
  controller.setContext({ chatId: 'b1', sessionId: 's1' })
  assert.equal(controller.begin(), true)
  await new Promise(resolve => setTimeout(resolve, 55))
  pickEvent(state, 'r1')
  // Wait past the original 80ms deadline from begin(), but within the restarted 80ms selection window.
  await new Promise(resolve => setTimeout(resolve, 45))
  assert.equal(controller.getSnapshot().pick?.requestId, 'r1')
  assert.equal(controller.getSnapshot().error, null)
  assert.equal(await controller.choose('r1', 's1'), true)
  const stream = fakeStream()
  state.resolve(stream)
  await flush()
  assert.equal(controller.getSnapshot().phase, 'live')
  controller.dispose()
})

test('same-chat part rollover keeps the live stream active and updates bound sessionId', async () => {
  const { env, state } = electronEnv()
  const controller = createScreenShareController({ env })
  controller.setContext({ chatId: 'b1', sessionId: 'part-1', blocked: false })
  assert.equal(controller.begin(), true)
  pickEvent(state, 'r1')
  assert.equal(await controller.choose('r1', 's1'), true)
  const stream = fakeStream()
  state.resolve(stream)
  await flush()
  const gen = controller.getSnapshot().generation
  assert.equal(controller.getSnapshot().phase, 'live')
  assert.equal(controller.getSnapshot().sessionId, 'part-1')

  // Part rollover within the same Bot chat updates sessionId without stopping or changing generation.
  controller.setContext({ chatId: 'b1', sessionId: 'part-2', blocked: false })
  assert.equal(controller.getSnapshot().phase, 'live')
  assert.equal(controller.getSnapshot().chatId, 'b1')
  assert.equal(controller.getSnapshot().sessionId, 'part-2')
  assert.equal(controller.getSnapshot().generation, gen)
  assert.equal(stream.track.stopped, false)

  // Entering a blocked surface (e.g. sidebar panel / subagent / modal) still stops the share.
  controller.setContext({ chatId: 'b1', sessionId: 'part-2', blocked: true })
  assert.equal(controller.getSnapshot().phase, 'idle')
  assert.equal(stream.track.stopped, true)
  controller.dispose()
})
