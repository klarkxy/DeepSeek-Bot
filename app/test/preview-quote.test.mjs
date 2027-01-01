import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { pdfPreviewSelection, previewQuoteFile, previewQuoteSource } from '../ui/src/preview-quote.js'

test('preview quotes travel as a plain-text attachment with source and location', async () => {
  const { file, text } = previewQuoteFile({
    text: '  selected line\nsecond line  ',
    source: 'reports/Quarterly results.docx',
    location: 'Pages 2–3',
  })
  assert.equal(file.type, 'text/plain')
  assert.match(file.name, /\.txt$/)
  assert.equal(file.name, 'Quarterly results - Pages 2–3.txt')
  assert.equal(text, 'Source: reports/Quarterly results.docx (Pages 2–3)\n\nselected line\nsecond line')
  assert.equal(await file.text(), text)
})

test('empty selections are not attached', () => {
  assert.equal(previewQuoteFile({ text: ' \n', source: 'report.pdf' }), null)
})

test('source and location stay on one metadata line without changing selected line breaks', async () => {
  const { file, text } = previewQuoteFile({
    source: 'reports/Q4\r\nsummary\u0000\u202e.pdf',
    location: 'Page\t2\rAppendix\u001b\nA\u200b',
    text: 'first line\nsecond line',
  })
  assert.equal(text, 'Source: reports/Q4 summary.pdf (Page 2 Appendix A)\n\nfirst line\nsecond line')
  assert.equal(await file.text(), text)
  assert.equal(previewQuoteFile({ text: 'excerpt', source: '\r\n' }), null)
  assert.equal(previewQuoteFile({ text: 'excerpt', source: '\u0000\u200b\u202e' }), null)
})

test('metadata sanitizer preserves legitimate join controls (ZWNJ/ZWJ) while stripping other format controls', () => {
  const withZwnj = previewQuoteFile({ source: 'گزارش\u200cگیری.pdf', location: 'بخش\u200b\u200cاول', text: 'excerpt' })
  const withoutZwnj = previewQuoteFile({ source: 'گزارشگیری.pdf', location: 'بخشاول', text: 'excerpt' })
  assert.notEqual(withZwnj.text, withoutZwnj.text, 'filenames differing only by ZWNJ must not collide')
  assert.equal(withZwnj.text, 'Source: گزارش\u200cگیری.pdf (بخش\u200cاول)\n\nexcerpt')
  const withZwj = previewQuoteFile({ source: 'team-\u200dnotes.pdf', text: 'excerpt' })
  assert.equal(withZwj.text, 'Source: team-\u200dnotes.pdf\n\nexcerpt')
})

test('vite config routes PDF.js WASM fallback scripts on both POSIX and Windows separators', () => {
  const viteConfig = readFileSync(new URL('../vite.config.js', import.meta.url), 'utf8')
  const match = viteConfig.match(/asset\.originalFileNames\.some\(name =>\s*(\/[^\r\n]+\/)\.test\(name\)\)/)
  assert.ok(match, 'expected pdfjs-dist wasm fallback regex in app/vite.config.js')
  const re = new RegExp(match[1].slice(1, -1))
  assert.equal(re.test('node_modules/pdfjs-dist/wasm/jbig2_nowasm_fallback.js'), true)
  assert.equal(re.test('node_modules\\pdfjs-dist\\wasm\\openjpeg_nowasm_fallback.js'), true)
  assert.equal(re.test('pdfjs-dist/wasm/jbig2.wasm'), false)
})

test('web quote names use the hostname and keep location out of the filename path', () => {
  const { file } = previewQuoteFile({ text: 'excerpt', source: 'https://example.test/docs', location: 'One/Two' })
  assert.equal(file.name, 'example.test - One-Two.txt')
})

test('an outside-workspace preview quotes by file name, never by the host path', () => {
  const outside = { name: 'q4.docx', path: '/var/demo/finance/q4.docx', outsideWorkspace: true }
  assert.equal(previewQuoteSource(outside), 'q4.docx')
  const { text } = previewQuoteFile({ text: 'excerpt', source: previewQuoteSource(outside), location: 'Page 1' })
  assert.equal(text, 'Source: q4.docx (Page 1)\n\nexcerpt')
  assert.ok(!text.includes('/var/demo'), 'the host path must not reach the attachment')
  assert.equal(previewQuoteSource({ name: 'report.pdf', path: 'reports/report.pdf' }), 'reports/report.pdf')
  assert.equal(previewQuoteSource({ name: 'report.pdf' }), 'report.pdf')
})

test('the app page CSP lets the PDF worker compile its WebAssembly image decoders', () => {
  const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8')
  const scriptSrc = html.match(/\bscript-src\s+([^;"]+)/)?.[1].trim().split(/\s+/) ?? []
  assert.ok(scriptSrc.includes("'self'"))
  assert.ok(scriptSrc.includes("'wasm-unsafe-eval'"), 'script-src must allow WebAssembly compilation')
  assert.ok(!scriptSrc.includes("'unsafe-eval'"), 'only WebAssembly compilation is allowed, not eval')
})

test('PDF selections resolve the page range and reject a range crossing out of the preview', () => {
  const layer = pageNumber => ({ childNodes: [{}], closest: () => ({ dataset: { pageNumber } }) })
  const first = layer('2')
  const last = layer('3')
  const viewer = {}
  const stage = {
    contains: item => item === first || item === last || item === viewer,
    querySelectorAll: () => [first, last],
  }
  const select = (endContainer, zeroOffset = false) => ({
    rangeCount: 1,
    toString: () => 'excerpt',
    getRangeAt: () => ({
      startContainer: viewer, endContainer,
      intersectsNode: () => true,
      comparePoint: (node, offset) => zeroOffset && node === last && offset === 1 ? 1 : 0,
      cloneRange: () => {
        let start
        let end
        return {
          setStart: node => { start = node },
          setEnd: node => { end = node },
          toString: () => zeroOffset && start === last && end === undefined ? '' : 'excerpt',
        }
      },
    }),
  })
  assert.deepEqual(pdfPreviewSelection(stage, select(last), 'blob:pdf'), {
    text: 'excerpt', first: 2, last: 3, url: 'blob:pdf',
  })
  assert.deepEqual(pdfPreviewSelection(stage, select(last, true), 'blob:pdf'), {
    text: 'excerpt', first: 2, last: 2, url: 'blob:pdf',
  })
  assert.equal(pdfPreviewSelection(stage, select(layer('4')), 'blob:pdf'), null)
})
