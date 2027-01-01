import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `export { Composer } from './app/ui/src/composer-area.js'
    export { ScreenSharePanel, ScreenSharePickerDialog } from './app/ui/src/screen-share.js'`,
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'screen-share-composer-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: 'assistant-stream.js', namespace: 'ss-stream' }))
      bundler.onLoad({ filter: /.*/, namespace: 'ss-stream' }, () => ({
        contents: `export const assembleAssistantStream = () => null; export const createAssistantStreamAccumulator = () => ({ apply() {}, snapshot: () => null })`,
        loader: 'js',
      }))
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'ss-stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'ss-stub' }, () => ({
        contents: `
          export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
          export const fileSizeText = bytes => Number.isFinite(bytes) ? bytes + ' B' : ''
          export const writeClipboard = async () => true
          export const MarkdownText = ({ text }) => text
          export const CopyableText = ({ text }) => text
          export const Shimmer = ({ children }) => children
          export const Spinner = () => null
          export const FishLogo = () => null
          export const InlineNotice = ({ children }) => children
          export const Pill = ({ children }) => children
          export const Button = ({ children, ...p }) => children
          export const Tooltip = ({ children }) => children
          export const formatDuration = ms => ms + 'ms'
        `,
        loader: 'js',
      }))
      bundler.onResolve({ filter: /^\.\/screen-share\.js$/ }, args => {
        if (args.importer.endsWith('composer-area.js')) return { path: 'screen-share-stub.js', namespace: 'ss-ui' }
        return null
      })
      bundler.onResolve({ filter: /[\\/](dialog|style-install)\.js$/ }, args => {
        if (!/[\\/]screen-share\.js$/.test(args.importer)) return null
        return { path: args.path, namespace: 'ss-picker-deps' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'ss-picker-deps' }, () => ({
        contents: 'export const Dialog = props => ({ type: "screen-share-dialog", props }); export const installStyles = () => {}',
        loader: 'js',
      }))
      bundler.onLoad({ filter: /.*/, namespace: 'ss-ui' }, () => ({
        contents: `
          export const state = globalThis.__ssState
          const shotFiles = state?.shotFiles ?? new WeakSet()
          export function markScreenShareFile(file) { shotFiles.add(file); return file }
          export function isScreenShareFile(file) { return shotFiles.has(file) }
          export function hasScreenShareFile(items) { return (items ?? []).some(item => shotFiles.has(item?.file)) }
          export function captureScreenShareFrame(args) { state.calls += 1; state.args.push(args); return state.next(args) }
          export const ScreenSharePickerDialog = () => null
        `,
        loader: 'js',
      }))
    },
  }],
})

let current
let effects = []
const slot = (make) => {
  const index = current.index++
  return (current.slots[index] ??= make())
}
const depsChanged = (prev, next) => {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true
  return false
}
class MiniComponent { constructor(props) { this.props = props; this.state = {} } setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } } }
let idSeq = 0
const react = {
  Component: MiniComponent,
  Fragment: 'fragment',
  Suspense: 'suspense',
  lazy: () => function LazyStub(props) {
    return props.controller && props.snapshot?.confirming ? ScreenSharePickerDialog(props) : null
  },
  memo: fn => fn,
  createContext: value => ({ _v: value, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._v,
  useId: () => slot(() => `id-${++idSeq}`),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial })),
  useEffect: (fn, deps) => {
    const cell = slot(() => ({ deps: null, cleanup: null }))
    if (cell.deps === null || deps === undefined || depsChanged(cell.deps, deps)) {
      cell.deps = deps ?? []
      effects.push(() => { cell.cleanup?.(); const clean = fn(); cell.cleanup = typeof clean === 'function' ? clean : null })
    }
  },
  useLayoutEffect: (fn, deps) => react.useEffect(fn, deps),
  useMemo: (make, deps) => {
    const cell = slot(() => ({ deps: null, value: undefined }))
    if (cell.deps === null || deps === undefined || depsChanged(cell.deps, deps)) { cell.deps = deps ?? []; cell.value = make() }
    return cell.value
  },
  useCallback: (fn, deps) => react.useMemo(() => fn, deps),
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}
let blobSeq = 0
const blobUrls = new Map()
const mod = { exports: {} }
const sandbox = {
  module: mod,
  exports: mod.exports,
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    throw new Error(`unexpected require ${name}`)
  },
  URL: { createObjectURL: file => { const url = `blob:test/${++blobSeq}`; blobUrls.set(url, file); return url }, revokeObjectURL: url => { blobUrls.delete(url) } },
  Buffer, Uint8Array, AbortController: globalThis.AbortController, AbortSignal: globalThis.AbortSignal,
  console: { ...console, error() {} },
  setTimeout: () => 0, clearTimeout() {},
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  document: {
    body: { dataset: {}, style: { setProperty() {} } },
    head: { appendChild() {} },
    createElement: () => ({ textContent: '', setAttribute() {} }),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  },
  window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
}
const shotFiles = new WeakSet()
sandbox.__ssState = { calls: 0, args: [], next: null, snapshot: null, shotFiles, mark(file) { shotFiles.add(file); return file } }
runInNewContext(outputFiles[0].text, sandbox)
const { Composer, ScreenSharePanel, ScreenSharePickerDialog } = mod.exports

function mount(Component, initialProps) {
  const states = new Map()
  let props = initialProps
  const runEffects = () => { const batch = effects; effects = []; for (const eff of batch) eff() }
  const expand = (node, path) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map((item, idx) => expand(item, `${path}.${idx}`))
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      if (node.type.prototype instanceof MiniComponent) {
        const instance = new node.type(node.props)
        try { return expand(instance.render(), `${path}:cls`) } catch { return null }
      }
      const key = `${path}:${node.type.name || 'fn'}`
      const st = states.get(key) ?? { slots: [] }
      states.set(key, st)
      const prev = current
      current = { slots: st.slots, index: 0 }
      try { return expand(node.type(node.props), `${key}:fn`) } finally { current = prev }
    }
    return { ...node, props: { ...node.props, children: expand(node.props?.children, `${path}:c`) } }
  }
  return { render(nextProps = props) { props = nextProps; const tree = expand(react.createElement(Component, props), 'root'); runEffects(); return tree } }
}
const all = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => all(child, match))
  if (!node || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...all(node.props?.children, match)]
}
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.props?.children)
}
const tick = () => new Promise(resolve => setImmediate(resolve))
const settle = async (n = 6) => { for (let i = 0; i < n; i += 1) await tick() }

function makeRoster() {
  const bot1 = { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1' }
  return { ready: true, bots: [bot1], byId: { b1: bot1 }, rooms: [], roomsById: {}, prefs: {}, models: [] }
}

function makeShot() { return { name: 'screen-share-1.jpg', type: 'image/jpeg', size: 100, arrayBuffer: async () => new Uint8Array(100).buffer } }

function makeState() {
  const ss = sandbox.__ssState
  ss.calls = 0
  ss.args = []
  ss.next = null
  ss.snapshot = { phase: 'live', chatId: 'b1', sessionId: 'b1', generation: 1, pick: null, permission: null, error: null, supported: true, sourceName: 'Screen 1' }
  const screenShare = {
    getSnapshot: () => ss.snapshot,
    setContext() {}, getVideo: () => ({ readyState: 2, videoWidth: 100, videoHeight: 100 }),
    begin() {}, stop() {}, pause() {}, resume() {}, choose: async () => true, cancelPick() {}, clearError() {},
  }
  return { ss, screenShare }
}

function makeProps(ss, screenShare, onSend) {
  const roster = makeRoster()
  const addFilesRef = { current: null }
  return {
    sessionId: 'b1', placeholder: 'Message Chief', disabled: false, running: false,
    onSend, addFilesRef,
    actions: { stageImage: async () => ({ id: 'img-1' }), stageFile: async () => ({ id: 'file-1' }), noteSent: () => () => {}, canReferenceChat: () => false, speech: () => null, canOpenFiles: () => false, canOpenTerminal: () => false },
    useUi: s => s({}), useRoster: s => s(roster), useWork: s => s({ bots: {}, approvals: [] }), useSessions: s => s({ ids: [], byId: {} }), useSessionQueues: s => s({}),
    screenShare, screenShareState: ss.snapshot,
  }
}

const typeText = (tree, value) => { const ta = all(tree, n => n.type === 'textarea')[0]; ta.props.onChange({ target: { value, selectionStart: value.length } }) }
const clickSend = tree => all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()

test('composer submits one screen-share frame for a new message', async () => {
  const { ss, screenShare } = makeState()
  ss.next = () => ({ file: makeShot() })
  const sent = []
  const inst = mount(Composer, makeProps(ss, screenShare, async (text, items, opts) => { sent.push({ text, items, opts }) }))
  let tree = inst.render()
  typeText(tree, 'hello')
  tree = inst.render()
  clickSend(tree)
  await settle()
  tree = inst.render()
  assert.equal(ss.calls, 1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].items.length, 1)
  assert.equal(sent[0].items[0].isImage, true)
  assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, '')
})

test('composer reuses an existing screen-share file and does not capture again', async () => {
  const { ss, screenShare } = makeState()
  const file = makeShot()
  ss.mark(file)
  const sent = []
  const props = makeProps(ss, screenShare, async (text, items) => { sent.push({ text, items }) })
  const inst = mount(Composer, props)
  let tree = inst.render()
  props.addFilesRef.current([file])
  tree = inst.render()
  await settle()
  typeText(tree, 'with restored shot')
  tree = inst.render()
  clickSend(tree)
  await settle()
  assert.equal(ss.calls, 0, 'an existing screen-share file must not capture a second frame')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].items.length, 1)
  assert.equal(sent[0].items[0].file, file)
})

test('a stale capture after a draft edit cancels the submit and keeps the new draft', async () => {
  const { ss, screenShare } = makeState()
  let resolveShot
  ss.next = () => new Promise(resolve => { resolveShot = resolve })
  const sent = []
  const inst = mount(Composer, makeProps(ss, screenShare, async (...a) => sent.push(a)))
  let tree = inst.render()
  typeText(tree, 'first text'); tree = inst.render(); clickSend(tree)
  await tick()
  assert.equal(ss.calls, 1)
  typeText(tree, 'edited while capturing'); tree = inst.render()
  resolveShot({ file: makeShot() })
  await settle()
  assert.equal(sent.length, 0)
  tree = inst.render()
  assert.match(String(all(tree, n => n.type === 'textarea')[0].props.value), /edited while capturing/)
  assert.match(textOf(tree), /Message not sent because the draft changed/)
})

test('a capture lock blocks a double submit until the first capture resolves', async () => {
  const { ss, screenShare } = makeState()
  let resolveShot
  ss.next = () => new Promise(resolve => { resolveShot = resolve })
  const sent = []
  const inst = mount(Composer, makeProps(ss, screenShare, async (...a) => sent.push(a)))
  let tree = inst.render()
  typeText(tree, 'double'); tree = inst.render()
  const sendBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0]
  sendBtn.props.onClick(); sendBtn.props.onClick()
  await tick()
  assert.equal(ss.calls, 1)
  resolveShot({ file: makeShot() })
  await settle()
  assert.equal(sent.length, 1)
})

test('a stopped share during capture reports the unsent message and keeps the draft', async () => {
  const { ss, screenShare } = makeState()
  let resolveShot
  ss.next = () => new Promise(resolve => { resolveShot = resolve })
  const sent = []
  const inst = mount(Composer, makeProps(ss, screenShare, async (...args) => sent.push(args)))
  typeText(inst.render(), 'keep my message')
  clickSend(inst.render())
  await tick()
  ss.snapshot = { ...ss.snapshot, phase: 'idle', generation: 2 }
  resolveShot({ file: makeShot() })
  await settle()
  assert.equal(sent.length, 0)
  const tree = inst.render()
  assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, 'keep my message')
  assert.match(textOf(tree), /Message not sent because screen sharing changed/)
})

test('pausing, submitting again and resuming during capture sends the draft only once', async () => {
  const { ss, screenShare } = makeState()
  let resolveShot
  ss.next = () => new Promise(resolve => { resolveShot = resolve })
  const sent = []
  const props = makeProps(ss, screenShare, async (...args) => sent.push(args))
  const inst = mount(Composer, props)
  let tree = inst.render()
  typeText(tree, 'send once')
  tree = inst.render()
  clickSend(tree)
  await tick()
  assert.equal(ss.calls, 1)

  ss.snapshot.phase = 'paused'
  clickSend(inst.render())
  ss.snapshot.phase = 'live'
  resolveShot({ file: makeShot() })
  await settle()

  assert.equal(sent.length, 1)
  assert.equal(sent[0][0], 'send once')
  assert.equal(sent[0][1].length, 1)
})

test('Inbox or New Chat covering a mounted composer stops screen share without restarting it', () => {
  const { ss, screenShare } = makeState()
  const blocked = []
  let stopped = 0
  screenShare.setContext = context => { blocked.push(context.blocked) }
  screenShare.stop = () => { stopped += 1; ss.snapshot.phase = 'idle' }
  const props = makeProps(ss, screenShare, async () => {})
  const inst = mount(Composer, props)
  const tree = inst.render()
  typeText(tree, 'keep this draft')
  assert.equal(ss.snapshot.phase, 'live')

  const covered = inst.render({ ...props, conversationCovered: true })
  assert.deepEqual(blocked, [false, true])
  assert.equal(stopped, 1)
  assert.equal(ss.snapshot.phase, 'idle')
  assert.equal(all(covered, n => n.type === 'textarea')[0].props.value, 'keep this draft')

  inst.render(props)
  assert.deepEqual(blocked, [false, true, false])
  assert.equal(ss.snapshot.phase, 'idle')
})

test('the same Inbox, New Chat, and sidebar plugin panel cover state reaches the composer', () => {
  const source = name => readFileSync(new URL(name, import.meta.url), 'utf8')
  const app = source('../ui/src/app.js')
  assert.match(source('../../ds-bot/src/client/overlays.js'), /coversConversation = ui => Boolean\(ui\.newChat\) \|\| ui\.inbox === true/)
  assert.match(app, /const conversationCovered = hooks\.useUi\(coversConversation\)/)
  assert.match(app, /useInert\(mainRef, conversationCovered\)/)
  assert.match(app, /h\(Chat, \{[^}]*screenShareState,\s+conversationCovered:\s*conversationCovered \|\| sidebarPanelOpen,/)
  assert.match(source('../ui/src/chat.js'), /h\(ComposerArea, \{[^}]*screenShareState,\s+conversationCovered,/)
  assert.match(source('../ui/src/composer-area.js'), /h\(Composer, \{[^}]*screenShareState,\s+conversationCovered,/)
})

test('App clears its screen share reference before disposing the old controller', () => {
  const src = readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
  assert.match(src, /const controller = screenShareRef\.current\s+screenShareRef\.current = null\s+controller\?\.dispose\(\)/)
})

test('paused screen share does not capture and a capture failure blocks the send with an inline message', async () => {
  const { ss, screenShare } = makeState()
  ss.snapshot.phase = 'paused'
  const sent = []
  const inst = mount(Composer, makeProps(ss, screenShare, async (...a) => sent.push(a)))
  let tree = inst.render()
  typeText(tree, 'paused message'); tree = inst.render(); clickSend(tree); await settle()
  assert.equal(ss.calls, 0)
  assert.equal(sent.length, 1)

  ss.snapshot.phase = 'live'
  ss.next = async () => { throw new Error('Screen sharing frame is not ready. Pause screen sharing to send your message.') }
  typeText(tree, 'will fail'); tree = inst.render(); clickSend(tree); await settle()
  tree = inst.render()
  assert.equal(ss.calls, 1)
  assert.equal(sent.length, 1)
  assert.match(textOf(tree), /Screen sharing frame is not ready/)
})

test('the screen-share injection point sits after slash handling and before draft files and request identity', () => {
  const src = readFileSync(new URL('../ui/src/composer-area.js', import.meta.url), 'utf8')
  const share = src.indexOf('if (screenShare && !isAgentChat && !isSubagent)')
  const before = src.indexOf('if (!fellThrough) return')
  const sentAt = src.indexOf('const sentAt = Date.now()')
  const files = src.indexOf('const files = draftFilesOf(items)', sentAt)
  assert.ok(share >= 0 && before >= 0 && sentAt >= 0 && files >= 0, 'the injection-point anchors must exist')
  assert.ok(share > before && share < sentAt && sentAt < files)
  assert.match(src, /hasScreenShareFile\(items\)/)
  assert.match(src, /draftEditSeqRef\.current !== seq/)
  assert.match(src, /now\.generation !== gen/)
})

test('the lazy screen-share import is guarded and its dialog stays mounted after activation', () => {
  const src = readFileSync(new URL('../ui/src/composer-area.js', import.meta.url), 'utf8')
  const load = src.indexOf('await loadScreenShareModule()')
  assert.ok(load >= 0, 'the retryable frame module loader call must exist')
  const tryAt = src.lastIndexOf('try {', load)
  const catchAt = src.indexOf('} catch (failure)', load)
  assert.ok(tryAt >= 0 && tryAt < load && catchAt > load, 'the lazy import must sit inside the capture try/catch')
  assert.match(src, /ScreenShareDialog = createLazyGate\([\s\S]*?snapshot\?\.pick \|\| snapshot\?\.error \|\| snapshot\?\.confirming/)
  assert.match(src, /screenShare \? h\(ScreenShareDialog/)
})

test('browser preflight discloses per-message capture and retains the dialog during exit', () => {
  let continued = 0
  const controller = { confirmBrowserPick: () => { continued += 1 } }
  const roster = makeRoster()
  roster.byId.b1.model = 'text-only'
  roster.models = [{ ref: 'text-only', input: ['text'] }]
  const props = { controller, roster, chatId: 'b1', snapshot: { confirming: true } }
  const inst = mount(ScreenSharePickerDialog, props)
  const tree = inst.render()
  assert.match(textOf(tree), /Each time you send a message/)
  assert.match(textOf(tree), /current model does not accept images/)
  const dialog = all(tree, n => n.type === 'screen-share-dialog')[0]
  dialog.props.footer.find(button => textOf(button) === 'Continue').props.onClick()
  assert.equal(continued, 1)
  const leaving = inst.render({ ...props, snapshot: {} })
  assert.equal(all(leaving, n => n.type === 'screen-share-dialog')[0].props.leaving, true)
})

test('browser permission errors use browser guidance and Electron picker warnings use system guidance', () => {
  const props = { controller: {}, snapshot: { error: 'browser-permission' } }
  const inst = mount(ScreenSharePickerDialog, props)
  const ambiguous = inst.render()
  assert.match(textOf(ambiguous), /browser site permissions/)
  assert.match(all(ambiguous, n => n.type === 'screen-share-dialog')[0].props.title, /failed/)
  const denied = inst.render({ ...props, snapshot: { ...props.snapshot, permission: 'denied' } })
  assert.match(all(denied, n => n.type === 'screen-share-dialog')[0].props.title, /permission is blocked/)
  assert.doesNotMatch(textOf(denied), /System Settings/)
  const electron = inst.render({ ...props, snapshot: { pick: { requestId: 'first', sources: [] }, permission: 'restricted', macOS: true } })
  assert.match(textOf(electron), /System Settings/)
})

test('only confirmed macOS denial shows System Settings guidance on Electron failure', () => {
  for (const [macOS, permission, blocked] of [
    [true, 'denied', true], [true, 'restricted', true], [true, 'granted', false],
    [true, 'unknown', false], [true, null, false], [false, 'denied', false],
  ]) {
    const tree = mount(ScreenSharePickerDialog, { snapshot: { error: 'permission', macOS, permission } }).render()
    const dialog = all(tree, n => n.type === 'screen-share-dialog')[0]
    assert.match(dialog.props.title, blocked ? /permission is blocked/ : /failed/)
    assert.equal(textOf(tree).includes('System Settings'), blocked)
  }
})

test('the Electron loading dialog offers cancel before any sources arrive', () => {
  let cancelled = 0
  const controller = { cancelPick: () => { cancelled += 1 } }
  const tree = mount(ScreenSharePickerDialog, { controller, snapshot: { loadingSources: true } }).render()
  assert.match(textOf(tree), /Loading/)
  const dialog = all(tree, n => n.type === 'screen-share-dialog')[0]
  dialog.props.footer.props.onClick()
  assert.equal(cancelled, 1)
})

test('the composer keeps the Bot picker and its model warning after a part rollover', () => {
  const { ss, screenShare } = makeState()
  const roster = makeRoster()
  roster.byId.b1.sessionId = 'part-2'
  roster.byId.b1.model = 'text-only'
  roster.models = [{ ref: 'text-only', input: ['text'] }]
  let context
  screenShare.setContext = next => { context = next }
  const tree = mount(Composer, {
    ...makeProps(ss, screenShare),
    sessionId: 'part-2',
    useRoster: select => select(roster),
    screenShareState: { supported: true, confirming: true },
  }).render()
  assert.equal(context.chatId, 'b1')
  assert.equal(context.sessionId, 'part-2')
  assert.equal(context.blocked, false)
  assert.match(textOf(tree), /This screen is shared with Chief/)
  assert.match(textOf(tree), /current model does not accept images/)
})

test('the six screen-share dedupe rules are guarded in the send path', () => {
  const src = readFileSync(new URL('../ui/src/composer-area.js', import.meta.url), 'utf8')
  const chatSrc = readFileSync(new URL('../ui/src/chat.js', import.meta.url), 'utf8')
  // New normal message captures once, and every later arrival of the same File is detected by
  // the in-memory WeakSet (never by file name) and captures nothing.
  assert.match(src, /if \(!frame\.hasScreenShareFile\(items\)\)/)
  // FailedSendBar direct retry reuses the original items and request identity.
  assert.match(src, /await onSend\(entry\.text, entry\.items, retryOptions\)/)
  // bot/stale auto re-upload reuses the same staged items (no new capture exists on that path).
  assert.match(chatSrc, /firstError\?\.code === 'bot\/stale' && staged\?\.hadPreStaged/)
  assert.match(chatSrc, /await dispatchSend\(firstError\.code === 'bot\/stale',/)
  // Queue / steer go through the same submit() and later sends reuse the submitted items.
  assert.match(src, /void submit\(\{ mode: running \? submitMode : undefined \}\)/)
  assert.match(src, /void submit\(\{ mode: running \? runningEnter : undefined \}\)/)
  // Slash commands return before the capture block: the block sits after `if (!fellThrough) return`.
  const share = src.indexOf('if (screenShare && !isAgentChat && !isSubagent)')
  assert.ok(share > src.indexOf('if (!fellThrough) return'))
  // A restored draft's screenshot is the same File object, so hasScreenShareFile stops a second capture.
  assert.match(src, /frame\.hasScreenShareFile\(items\)/)
})

test('HeaderPill wires the screen-share pod through extraPods and activeExtraPod', () => {
  const src = readFileSync(new URL('../../ds-bot/src/client/header.js', import.meta.url), 'utf8')
  assert.match(src, /screenShareState && subjectId && screenShareState\.chatId === subjectId/)
  assert.match(src, /activeExtraPod === 'screen-share'/)
  assert.match(src, /const screenShareOpen = activeExtraPod === 'screen-share' && showScreenShare/)
  assert.match(src, /extraOpen = learningOpen \|\| todoOpen \|\| computerOpen \|\| (?:liveVoiceOpen \|\| )?memberWorkOpen \|\| (?:workerOpen \|\| )?screenShareOpen/)
  // The pod node itself comes from the lazy screen-share module, so its dot, copy and
  // source name stay out of the cold bundle.
  assert.match(src, /h\(screenSharePod, \{/)
  assert.doesNotMatch(src, /MonitorIcon/)
  assert.match(src, /screenShareState\.phase === 'live' \|\| screenShareState\.phase === 'paused'/)
})

test('the screen-share pod, picker and panel live in the lazy chunk and keep the cold bundle free of their CSS', () => {
  const lazy = readFileSync(new URL('../ui/src/screen-share.js', import.meta.url), 'utf8')
  assert.match(lazy, /export function ScreenSharePod/)
  assert.match(lazy, /export function ScreenSharePickerDialog/)
  assert.match(lazy, /export function ScreenSharePanel/)
  assert.match(lazy, /installStyles\(SCREEN_SHARE_CSS, 'screen-share'\)/)
  assert.doesNotMatch(lazy, /\.css'/)
  // No second copy of the stylesheet is left behind to drift from the injected one.
  assert.equal(existsSync(new URL('../ui/src/screen-share.css', import.meta.url)), false)
  // The cold-bundle files only name the chunk; none of its styles or icons reach them.
  for (const file of ['../ui/src/app.js', '../ui/src/composer-area.js', '../../ds-bot/src/client/header.js']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /dsb-screen-share-(bar|panel|source|thumb|preview|paused-tag|empty|warning|privacy|seg|note|stop)/)
  }
})

test('composer screen-share toolbar button exposes title, aria-pressed, and pending disabled state', () => {
  const { ss, screenShare } = makeState()
  const props = makeProps(ss, screenShare, async () => {})
  const buttonOf = (snapshot) => {
    ss.snapshot = snapshot
    const tree = mount(Composer, { ...props, screenShareState: snapshot }).render()
    return all(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Share screen')[0]
  }
  const idle = buttonOf({ ...ss.snapshot, phase: 'idle', nativeRequestPending: false })
  assert.equal(idle.props.title, 'Share screen')
  assert.equal(idle.props['aria-pressed'], false)
  assert.equal(idle.props.disabled, false)
  const pending = buttonOf({ ...ss.snapshot, phase: 'picking', nativeRequestPending: true })
  assert.equal(pending.props.disabled, true)
  const live = buttonOf({ ...ss.snapshot, phase: 'live', nativeRequestPending: false })
  assert.equal(live.props['aria-pressed'], true)
})

test('same-chat part rollover keeps screen share running on mounted Composer and captures on the new part', async () => {
  const { ss, screenShare } = makeState()
  const contexts = []
  let stopped = 0
  screenShare.setContext = ctx => {
    contexts.push(ctx)
    if (!ctx.blocked && ss.snapshot.chatId === ctx.chatId && ctx.sessionId) {
      ss.snapshot = { ...ss.snapshot, sessionId: ctx.sessionId }
    }
  }
  screenShare.stop = () => { stopped += 1; ss.snapshot = { ...ss.snapshot, phase: 'idle' } }
  ss.next = () => ({ file: makeShot() })
  const sent = []
  const roster = makeRoster()
  const baseProps = makeProps(ss, screenShare, async (text, items) => { sent.push({ text, items }) })
  const inst = mount(Composer, { ...baseProps, useRoster: select => select(roster) })
  let tree = inst.render()
  assert.equal(stopped, 0)

  // Roll over the same Bot's active part without changing chatId.
  const rolledRoster = { ...roster, byId: { b1: { ...roster.byId.b1, sessionId: 'part-2', parts: ['b1'] } } }
  tree = inst.render({ ...baseProps, sessionId: 'part-2', useRoster: select => select(rolledRoster), screenShareState: ss.snapshot })
  assert.equal(stopped, 0, 'part rollover within the same Bot chat must not stop screen sharing')
  assert.equal(contexts.at(-1).chatId, 'b1')
  assert.equal(contexts.at(-1).sessionId, 'part-2')
  assert.equal(ss.snapshot.phase, 'live')

  typeText(tree, 'after rollover')
  tree = inst.render({ ...baseProps, sessionId: 'part-2', useRoster: select => select(rolledRoster), screenShareState: ss.snapshot })
  clickSend(tree)
  await settle()
  assert.equal(ss.calls, 1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].items.length, 1)
})

test('a same-chat part rollover during async capture surfaces an inline error instead of dropping silently', async () => {
  const { ss, screenShare } = makeState()
  let resolveShot
  ss.next = () => new Promise(resolve => { resolveShot = resolve })
  const sent = []
  const roster = makeRoster()
  const baseProps = makeProps(ss, screenShare, async (...args) => sent.push(args))
  const inst = mount(Composer, { ...baseProps, useRoster: select => select(roster) })
  let tree = inst.render()
  typeText(tree, 'mid-capture rollover')
  tree = inst.render()
  clickSend(tree)
  await tick()
  assert.equal(ss.calls, 1)

  const rolledRoster = { ...roster, byId: { b1: { ...roster.byId.b1, sessionId: 'part-2', parts: ['b1'] } } }
  inst.render({ ...baseProps, sessionId: 'part-2', useRoster: select => select(rolledRoster), screenShareState: ss.snapshot })
  resolveShot({ file: makeShot() })
  await settle()
  assert.equal(sent.length, 0)
  tree = inst.render({ ...baseProps, sessionId: 'part-2', useRoster: select => select(rolledRoster), screenShareState: ss.snapshot })
  assert.equal(all(tree, n => n.type === 'textarea')[0].props.value, 'mid-capture rollover')
  assert.match(textOf(tree), /Message not sent because screen sharing changed/)
})

test('reusing an existing screen-share file still cancels submit when the draft edits while loading screen-share.js', async () => {
  const { ss, screenShare } = makeState()
  const file = makeShot()
  ss.mark(file)
  const sent = []
  const props = makeProps(ss, screenShare, async (...args) => sent.push(args))
  const inst = mount(Composer, props)
  let tree = inst.render()
  props.addFilesRef.current([file])
  tree = inst.render()
  await settle()
  typeText(tree, 'original retry text')
  tree = inst.render()
  clickSend(tree)
  // Edit synchronously before the async import('./screen-share.js') microtask settles.
  typeText(tree, 'edited before import settled')
  tree = inst.render()
  await settle()
  assert.equal(ss.calls, 0)
  assert.equal(sent.length, 0)
  tree = inst.render()
  assert.match(String(all(tree, n => n.type === 'textarea')[0].props.value), /edited before import settled/)
  assert.match(textOf(tree), /Message not sent because the draft changed/)
})

test('Share screen entry requires live controller and hydrated chatId, disables Switch source/ComposerPlus while pending, and rejects non-image downgrade', async () => {
  const { ss, screenShare } = makeState()
  const baseProps = makeProps(ss, screenShare, async () => {})

  // 1. Null controller (e.g. StrictMode teardown/remount) hides the Share screen button & plus menu item.
  const noCtrlInst = mount(Composer, { ...baseProps, screenShare: null, screenShareState: { ...ss.snapshot, supported: true } })
  let noCtrlTree = noCtrlInst.render()
  assert.equal(all(noCtrlTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Share screen').length, 0)
  const noCtrlPlusBtn = all(noCtrlTree, n => n.type === 'button' && n.props?.className === 'bt-plus')[0]
  noCtrlPlusBtn.props.onClick()
  noCtrlTree = noCtrlInst.render()
  assert.equal(all(noCtrlTree, n => n.type === 'button' && n.props?.role === 'menuitem' && textOf(n).includes('Share screen')).length, 0)

  // 2. Unhydrated roster (chatId === null) hides the Share screen toolbar button.
  const emptyRoster = { ready: false, byId: {}, roomsById: {}, models: [] }
  const coldTree = mount(Composer, { ...baseProps, useRoster: select => select(emptyRoster) }).render()
  assert.equal(all(coldTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Share screen').length, 0)

  // 3. nativeRequestPending disables ComposerPlus Share screen menuitem AND ScreenSharePanel Switch source.
  const pendingSnap = { ...ss.snapshot, nativeRequestPending: true }
  const pendingInst = mount(Composer, { ...baseProps, screenShareState: pendingSnap })
  let pendingTree = pendingInst.render()
  const pendingPlusBtn = all(pendingTree, n => n.type === 'button' && n.props?.className === 'bt-plus')[0]
  pendingPlusBtn.props.onClick()
  pendingTree = pendingInst.render()
  const shareMenuItem = all(pendingTree, n => n.type === 'button' && n.props?.role === 'menuitem' && textOf(n).includes('Share screen'))[0]
  assert.ok(shareMenuItem, 'Share screen menuitem rendered in ComposerPlus')
  assert.equal(shareMenuItem.props.disabled, true, 'Share screen menuitem disabled while nativeRequestPending')
  const panelTree = mount(ScreenSharePanel, { controller: screenShare, snapshot: pendingSnap }).render()
  const switchBtn = all(panelTree, n => n.type === 'button' && textOf(n) === 'Switch source')[0]
  assert.equal(switchBtn.props.disabled, true, 'Switch source disabled while nativeRequestPending')

  // 4. Mid-capture imageLimits.mediaTypes removing image/jpeg rejects the shot instead of attaching a non-image file.
  const { ss: ss4, screenShare: screenShare4 } = makeState()
  ss4.snapshot = { ...ss4.snapshot, chatId: 'b4', sessionId: 'b4' }
  let resolveShot
  ss4.next = () => new Promise(resolve => { resolveShot = resolve })
  const sent = []
  const bot4 = { id: 'b4', name: 'Chief', role: 'Lead', sessionId: 'b4' }
  const liveRoster = { ready: true, bots: [bot4], byId: { b4: bot4 }, rooms: [], roomsById: {}, prefs: {}, models: [], imageLimits: { maxImages: 4, maxImageBytes: 5_000_000, maxBatchBytes: 10_000_000, mediaTypes: ['image/jpeg'] } }
  const props4 = { ...makeProps(ss4, screenShare4, async (...a) => sent.push(a)), sessionId: 'b4' }
  const inst = mount(Composer, { ...props4, useRoster: select => select(liveRoster) })
  let tree = inst.render()
  typeText(tree, 'disallow jpeg mid-capture')
  tree = inst.render()
  clickSend(tree)
  await tick(); await tick()
  liveRoster.imageLimits = { maxImages: 4, maxImageBytes: 5_000_000, maxBatchBytes: 10_000_000, mediaTypes: ['image/png'] }
  inst.render({ ...props4, useRoster: select => select({ ...liveRoster }) })
  resolveShot({ file: makeShot() })
  await settle()
  assert.equal(sent.length, 0, 'non-image downgrade must not attach JPEG as a generic file')
})
