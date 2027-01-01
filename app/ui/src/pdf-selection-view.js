import { createElement as h, useEffect, useRef } from 'react'
import { AnnotationMode, getDocument, GlobalWorkerOptions, PermissionFlag } from 'pdfjs-dist'
import { pdfPreviewSelection } from './preview-quote.js'

const viewerStyles = import.meta.glob('../../node_modules/pdfjs-dist/web/pdf_viewer.css')

const resources = import.meta.glob([
  '../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
  '../../node_modules/pdfjs-dist/cmaps/*.bcmap',
  '../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}',
  '../../node_modules/pdfjs-dist/wasm/*.wasm',
  '../../node_modules/pdfjs-dist/wasm/*.js',
], { query: '?url&no-inline', import: 'default' })
const resourceDirs = { cMapUrl: 'cmaps', standardFontDataUrl: 'standard_fonts', wasmUrl: 'wasm' }

// PDF.js routes CMap, standard font, and WASM byte requests here whenever useWorkerFetch is
// false, so Vite's hashed asset URLs never need to match a public directory layout.
export class PdfResources {
  async fetch({ kind, filename }) {
    const load = resources[`../../node_modules/pdfjs-dist/${resourceDirs[kind]}/${filename}`]
    if (!load) throw new Error('Unknown PDF resource')
    const response = await fetch(await load())
    if (!response.ok) throw new Error('Could not load PDF resource')
    return new Uint8Array(await response.arrayBuffer())
  }
}

export default function PdfSelectionView({ url, zoom, setSelection, onFailure }) {
  const container = useRef(null)
  const viewer = useRef(null)
  const zoomRef = useRef(zoom)
  const initialScaleApplied = useRef(false)
  zoomRef.current = zoom

  useEffect(() => {
    const stage = container.current
    const abort = new AbortController()
    const { signal } = abort
    let loading
    initialScaleApplied.current = false
    const updateSelection = () => setSelection(pdfPreviewSelection(stage, stage.ownerDocument.getSelection(), url))
    void (async () => {
      const [{ EventBus, PDFLinkService, PDFViewer }, , workerSrc, fallbackSrc] = await Promise.all([
        import('pdfjs-dist/web/pdf_viewer.mjs'),
        viewerStyles['../../node_modules/pdfjs-dist/web/pdf_viewer.css'](),
        resources['../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs'](),
        resources['../../node_modules/pdfjs-dist/wasm/jbig2_nowasm_fallback.js'](),
      ])
      if (signal.aborted) return
      GlobalWorkerOptions.workerSrc = workerSrc
      const eventBus = new EventBus()
      const linkService = new PDFLinkService({ eventBus })
      linkService.externalLinkEnabled = false
      viewer.current = new PDFViewer({
        container: stage, eventBus, linkService, abortSignal: signal, enablePermissions: true,
        annotationMode: AnnotationMode.ENABLE,
      })
      const scale = () => {
        if (stage.clientWidth <= 0 || !viewer.current) return
        viewer.current.currentScaleValue = zoomRef.current === null ? 'page-width' : String(zoomRef.current / 100)
        initialScaleApplied.current = true
      }
      eventBus.on('pagesinit', scale, { signal })
      const resize = new ResizeObserver(() => {
        if ((zoomRef.current === null || !initialScaleApplied.current) && viewer.current?.pdfDocument) scale()
      })
      resize.observe(stage)
      signal.addEventListener('abort', () => resize.disconnect(), { once: true })
      // Keep wasmUrl pointing at the emitted JS fallbacks for dynamic import(), while the
      // binary factory serves .wasm, .bcmap, and font bytes through PdfResources.
      const wasmUrl = new URL('.', new URL(fallbackSrc, stage.ownerDocument.baseURI)).href
      loading = getDocument({
        url,
        cMapUrl: 'cmaps/',
        cMapPacked: true,
        standardFontDataUrl: 'standard_fonts/',
        wasmUrl,
        useWorkerFetch: false,
        BinaryDataFactory: PdfResources,
      })
      const document = await loading.promise
      const permissions = await document.getPermissions()
      if (signal.aborted) return
      if (permissions && !(permissions instanceof Set ? permissions.has(PermissionFlag.COPY) : Array.isArray(permissions) ? permissions.includes(PermissionFlag.COPY) : true)) {
        onFailure(url, true)
        return
      }
      linkService.setViewer(viewer.current)
      linkService.setDocument(document)
      viewer.current.setDocument(document)
      stage.ownerDocument.addEventListener('selectionchange', updateSelection, { signal })
      await viewer.current.pagesPromise
    })().catch(() => {
      if (!signal.aborted) onFailure(url, false)
    })
    return () => {
      viewer.current?.setDocument(null)
      viewer.current = null
      abort.abort()
      void loading?.destroy().catch(() => {})
    }
  }, [url, setSelection, onFailure])

  useEffect(() => {
    if (!viewer.current?.pdfDocument) return
    const stage = container.current
    if (!stage || stage.clientWidth <= 0) {
      initialScaleApplied.current = false
      return
    }
    viewer.current.currentScaleValue = zoom === null ? 'page-width' : String(zoom / 100)
    initialScaleApplied.current = true
  }, [zoom])

  return h('div', { className: 'dsb-pv-selectable-pdf' }, h('div', { ref: container }, h('div', { className: 'pdfViewer' })))
}
