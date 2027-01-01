import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const prefix = '../../node_modules/pdfjs-dist/'
const pkgDir = new URL('../node_modules/pdfjs-dist/', import.meta.url)
const packageFiles = []
for (const dir of ['build', 'cmaps', 'standard_fonts', 'wasm']) {
  for (const name of readdirSync(new URL(`${dir}/`, pkgDir))) {
    packageFiles.push(`${prefix}${dir}/${name}`)
  }
}

function globRegExp(pattern) {
  const body = pattern
    .replace(/[.+?^$()|[\]\\]/g, '\\$&')
    .replace(/\{([^}]+)\}/g, (_, alts) => `(?:${alts.split(',').join('|')})`)
    .replace(/\*/g, '.*')
  return new RegExp(`^${body}$`)
}

function assetUrlFor(path) {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return name.endsWith('_nowasm_fallback.js') ? `./assets/pdf-wasm/${name}` : `./assets/${name}`
}

globalThis.__pdfSelectionGlob = (patterns) => {
  const list = Array.isArray(patterns) ? patterns : [patterns]
  const res = {}
  for (const pattern of list) {
    if (pattern.endsWith('.css')) {
      res[pattern] = async () => ({ default: {} })
      continue
    }
    const re = globRegExp(pattern)
    for (const file of packageFiles) {
      if (re.test(file)) res[file] = async () => assetUrlFor(file)
    }
  }
  return res
}

globalThis.__psvGetDocument = () => { throw new Error('getDocument not stubbed') }
globalThis.__psvViewers = []
globalThis.__psvBuses = []
globalThis.__psvResizeObservers = []

class FakeResizeObserver {
  constructor(cb) { this.cb = cb; this.targets = []; globalThis.__psvResizeObservers.push(this) }
  observe(target) { this.targets.push(target) }
  disconnect() { this.targets = [] }
}

globalThis.ResizeObserver = FakeResizeObserver

const stubs = {
  react: `
    export const createElement = (type, props, ...children) => ({ type, props: { ...props, children } })
    export const useRef = init => globalThis.__psvHooks.useRef(init)
    export const useEffect = (fn, deps) => globalThis.__psvHooks.useEffect(fn, deps)
  `,
  pdfjs: `
    export const AnnotationMode = { ENABLE: 1 }
    export const PermissionFlag = { PRINT: 4, MODIFY: 8, COPY: 16 }
    export const GlobalWorkerOptions = {}
    export function getDocument(params) { return globalThis.__psvGetDocument(params) }
  `,
  viewer: `
    export class EventBus {
      constructor() { this.handlers = new Map(); globalThis.__psvBuses.push(this) }
      on(name, fn) { if (!this.handlers.has(name)) this.handlers.set(name, []); this.handlers.get(name).push(fn) }
      emit(name) { for (const fn of this.handlers.get(name) ?? []) fn({}) }
    }
    export class PDFLinkService {
      setViewer(viewer) { this.viewer = viewer }
      setDocument(document) { this.document = document }
    }
    export class PDFViewer {
      constructor(options) {
        this.options = options
        this.pdfDocument = null
        this._scale = null
        this.scaleValues = []
        this.pagesPromise = Promise.resolve()
        globalThis.__psvViewers.push(this)
      }
      get currentScaleValue() { return this._scale }
      set currentScaleValue(value) { this._scale = value; this.scaleValues.push(value) }
      setDocument(document) { this.pdfDocument = document }
    }
  `,
}

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../ui/src/pdf-selection-view.js', import.meta.url))],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  plugins: [{
    name: 'pdf-selection-view-test',
    setup(bundler) {
      bundler.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'psv' }))
      bundler.onResolve({ filter: /^pdfjs-dist$/ }, () => ({ path: 'pdfjs', namespace: 'psv' }))
      bundler.onResolve({ filter: /^pdfjs-dist\/web\/pdf_viewer\.mjs$/ }, () => ({ path: 'viewer', namespace: 'psv' }))
      bundler.onLoad({ filter: /pdf-selection-view\.js$/, namespace: 'file' }, args => ({
        contents: readFileSync(args.path, 'utf8').replaceAll('import.meta.glob', 'globalThis.__pdfSelectionGlob'),
        loader: 'js',
      }))
      bundler.onLoad({ filter: /.*/, namespace: 'psv' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})

const code = outputFiles[0].text
const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
const { default: PdfSelectionView, PdfResources } = mod

function makeStage(clientWidth = 800) {
  return {
    clientWidth,
    ownerDocument: {
      baseURI: 'dsapp://window/index.html',
      getSelection: () => null,
      addEventListener() {},
    },
  }
}

function mountSelectionView(props, stage) {
  const slots = []
  const effects = []
  let cursor = 0
  const api = {
    useRef(init) {
      const index = cursor++
      if (!slots[index]) slots[index] = { kind: 'ref', ref: { current: init } }
      return slots[index].ref
    },
    useEffect(fn, deps) {
      const index = cursor++
      const prev = slots[index]
      if (!prev || deps.some((value, i) => value !== prev.deps[i])) {
        effects.push(() => {
          prev?.cleanup?.()
          slots[index] = { kind: 'effect', deps, cleanup: fn() }
        })
      }
    },
  }
  const render = (nextProps) => {
    cursor = 0
    globalThis.__psvHooks = api
    const tree = PdfSelectionView(nextProps)
    const inner = tree.props.children[0] ?? tree.props.children
    inner.props.ref.current = stage
    for (const run of effects.splice(0)) run()
  }
  render(props)
  const unmount = () => {
    for (const slot of slots) slot?.cleanup?.()
  }
  unmount.rerender = render
  return unmount
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
}

function resetRuntime() {
  globalThis.__psvViewers.length = 0
  globalThis.__psvBuses.length = 0
  globalThis.__psvResizeObservers.length = 0
}

test('PdfResources resolves every PDF.js wasm asset (including qcms and quickjs), CMaps, and standard fonts', async () => {
  const resourceMap = globalThis.__pdfSelectionGlob([`${prefix}wasm/*`])
  for (const name of ['jbig2.wasm', 'openjpeg.wasm', 'qcms_bg.wasm', 'quickjs-eval.wasm', 'jbig2_nowasm_fallback.js', 'openjpeg_nowasm_fallback.js']) {
    assert.equal(typeof resourceMap[`${prefix}wasm/${name}`], 'function', `${name} must be in the bundled resource map`)
  }

  const requested = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    requested.push(String(url))
    return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
  }
  try {
    const factory = new PdfResources({ cMapUrl: 'cmaps/', standardFontDataUrl: 'standard_fonts/', wasmUrl: './assets/pdf-wasm/' })
    for (const filename of ['qcms_bg.wasm', 'jbig2.wasm', 'openjpeg.wasm', 'quickjs-eval.wasm']) {
      const bytes = await factory.fetch({ kind: 'wasmUrl', filename })
      assert.deepEqual(Array.from(bytes), [1, 2, 3], `${filename} should fetch bundled asset bytes`)
    }
    const cmap = await factory.fetch({ kind: 'cMapUrl', filename: 'GBK-EUC-H.bcmap' })
    assert.deepEqual(Array.from(cmap), [1, 2, 3])
    const fontFile = readdirSync(new URL('standard_fonts/', pkgDir)).find(name => /\.(ttf|pfb)$/.test(name))
    const font = await factory.fetch({ kind: 'standardFontDataUrl', filename: fontFile })
    assert.deepEqual(Array.from(font), [1, 2, 3])
    assert.ok(requested.every(url => url.startsWith('./assets/')), 'resources come from the Vite asset map, not directory URLs')
    await assert.rejects(() => factory.fetch({ kind: 'wasmUrl', filename: 'missing.wasm' }), /Unknown PDF resource/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('getDocument disables worker fetch so PdfResources is used and passes CMap and standard font options', async () => {
  resetRuntime()
  let seenParams = null
  globalThis.__psvGetDocument = (params) => {
    seenParams = params
    return { promise: Promise.resolve({ getPermissions: async () => null }), destroy: async () => {} }
  }
  const stage = makeStage(800)
  const unmount = mountSelectionView({ url: 'blob:pdf', zoom: null, setSelection() {}, onFailure() {} }, stage)
  try {
    await settle()
    assert.ok(seenParams, 'getDocument must be called')
    assert.equal(seenParams.useWorkerFetch, false)
    assert.equal(seenParams.cMapUrl, 'cmaps/')
    assert.equal(seenParams.cMapPacked, true)
    assert.equal(seenParams.standardFontDataUrl, 'standard_fonts/')
    assert.equal(seenParams.BinaryDataFactory, PdfResources)
    assert.equal(seenParams.wasmUrl, 'dsapp://window/assets/pdf-wasm/', 'JS fallback modules stay in the emitted pdf-wasm directory')
  } finally {
    unmount()
  }
})

test('a fixed zoom applied while the tab is hidden is applied once the stage gets a width', async () => {
  resetRuntime()
  globalThis.__psvGetDocument = () => ({
    promise: Promise.resolve({ getPermissions: async () => null }),
    destroy: async () => {},
  })
  const stage = makeStage(0)
  const unmount = mountSelectionView({ url: 'blob:pdf', zoom: 150, setSelection() {}, onFailure() {} }, stage)
  try {
    await settle()
    const viewer = globalThis.__psvViewers[0]
    const bus = globalThis.__psvBuses[0]
    const observer = globalThis.__psvResizeObservers[0]
    bus.emit('pagesinit')
    assert.ok(!viewer.scaleValues.includes('1.5'), 'hidden stage (clientWidth 0) cannot apply scale yet')
    stage.clientWidth = 640
    observer.cb()
    assert.equal(viewer.currentScaleValue, '1.5')
  } finally {
    unmount()
  }
})

test('a fixed zoom changed while the tab is hidden defers scale until the stage gets a width', async () => {
  resetRuntime()
  globalThis.__psvGetDocument = () => ({
    promise: Promise.resolve({ getPermissions: async () => null }),
    destroy: async () => {},
  })
  const stage = makeStage(800)
  const baseProps = { url: 'blob:pdf', zoom: 100, setSelection() {}, onFailure() {} }
  const unmount = mountSelectionView(baseProps, stage)
  try {
    await settle()
    const viewer = globalThis.__psvViewers[0]
    const bus = globalThis.__psvBuses[0]
    const observer = globalThis.__psvResizeObservers[0]
    bus.emit('pagesinit')
    assert.equal(viewer.currentScaleValue, '1')

    stage.clientWidth = 0
    unmount.rerender({ ...baseProps, zoom: 175 })
    assert.ok(!viewer.scaleValues.includes('1.75'), 'hidden stage must skip direct currentScaleValue write')

    stage.clientWidth = 720
    observer.cb()
    assert.equal(viewer.currentScaleValue, '1.75', 'ResizeObserver must apply deferred fixed zoom once visible')
  } finally {
    unmount()
  }
})

test('a PDF without COPY permission reports a permission-blocked failure and renders no text layer', async () => {
  resetRuntime()
  globalThis.__psvGetDocument = () => ({
    promise: Promise.resolve({ getPermissions: async () => new Set([4]) }),
    destroy: async () => {},
  })
  const failures = []
  const unmount = mountSelectionView({
    url: 'blob:locked',
    zoom: null,
    setSelection() {},
    onFailure: (url, blocked) => failures.push([url, blocked]),
  }, makeStage(800))
  try {
    await settle()
    assert.deepEqual(failures, [['blob:locked', true]])
    assert.equal(globalThis.__psvViewers[0].pdfDocument, null)
  } finally {
    unmount()
  }
})

test('installed pdfjs-dist runtime contract matches PdfSelectionView exports, getPermissions Set|null, and viewer options', async () => {
  const realPdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  assert.equal(typeof realPdfjs.getDocument, 'function')
  assert.ok(realPdfjs.GlobalWorkerOptions && 'workerSrc' in realPdfjs.GlobalWorkerOptions)
  assert.equal(typeof realPdfjs.AnnotationMode?.ENABLE, 'number')
  assert.equal(typeof realPdfjs.PermissionFlag?.COPY, 'number')

  // Verify real installed pdfjs-dist worker & typings match the Set<number> | null permissions contract
  // and PDFViewer accepts enablePermissions + abortSignal.
  const apiTypes = readFileSync(new URL('../node_modules/pdfjs-dist/types/src/display/api.d.ts', import.meta.url), 'utf8')
  assert.match(apiTypes, /getPermissions\(\):\s*Promise<Set<number> \| null>/)
  assert.match(apiTypes, /BinaryDataFactory\?:/)
  const workerSrc = readFileSync(new URL('../node_modules/pdfjs-dist/build/pdf.worker.mjs', import.meta.url), 'utf8')
  assert.match(workerSrc, /#readPermissions\(\)\s*\{[\s\S]*?const permissions = new Set\(\)/)
  const viewerSrc = readFileSync(new URL('../node_modules/pdfjs-dist/web/pdf_viewer.mjs', import.meta.url), 'utf8')
  assert.match(viewerSrc, /enablePermissions\s*=/)
  assert.match(viewerSrc, /abortSignal\s*=/)

  // Also verify PdfSelectionView handles both Set and Array permission lists defensively.
  resetRuntime()
  globalThis.__psvGetDocument = () => ({
    promise: Promise.resolve({ getPermissions: async () => [4] }),
    destroy: async () => {},
  })
  const failures = []
  const unmount = mountSelectionView({
    url: 'blob:locked-array',
    zoom: null,
    setSelection() {},
    onFailure: (url, blocked) => failures.push([url, blocked]),
  }, makeStage(800))
  try {
    await settle()
    assert.deepEqual(failures, [['blob:locked-array', true]])
    assert.equal(globalThis.__psvViewers[0].pdfDocument, null)
  } finally {
    unmount()
  }
})
