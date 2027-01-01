// Lazy-loaded KaTeX runtime and MathExpression component.
// Kept separate from `math-render.js` so desktop cold-start builds lazy-alias it via
// `math-katex-lazy.js` and never pay for KaTeX helpers until a message contains math.
import { createElement as h, memo, useEffect, useMemo, useState } from 'react'

let katexApi = null
let katexLoadPromise = null
let styleLoader = null
const KATEX_CACHE_MAX = 512
const katexHtmlCache = new Map()

export function registerMathStyleLoader(fn) {
  styleLoader = typeof fn === 'function' ? fn : null
}

export function isKatexLoaded() {
  return katexApi !== null
}

export function ensureKatex() {
  if (katexApi !== null) return Promise.resolve(katexApi)
  if (katexLoadPromise !== null) return katexLoadPromise
  katexLoadPromise = Promise.all([
    import('katex'),
    Promise.resolve(styleLoader?.()).catch(() => undefined),
  ])
    .then(([mod]) => {
      const api = typeof mod?.renderToString === 'function'
        ? mod
        : (typeof mod?.default?.renderToString === 'function' ? mod.default : null)
      katexApi = api
      return katexApi
    })
    .catch(() => {
      katexLoadPromise = null
      return null
    })
  return katexLoadPromise
}

export function renderKatexSync(tex, display = false) {
  if (katexApi === null || typeof tex !== 'string') return null
  const key = `${display ? '1' : '0'}:${tex}`
  if (katexHtmlCache.has(key)) {
    const cached = katexHtmlCache.get(key)
    katexHtmlCache.delete(key)
    katexHtmlCache.set(key, cached)
    return cached
  }
  try {
    const html = katexApi.renderToString(tex, {
      displayMode: display,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      maxExpand: 1000,
    })
    katexHtmlCache.set(key, html)
    if (katexHtmlCache.size > KATEX_CACHE_MAX) {
      const oldest = katexHtmlCache.keys().next().value
      if (oldest !== undefined) katexHtmlCache.delete(oldest)
    }
    return html
  } catch {
    return null
  }
}

/**
 * Renders inline or display math with lazy-loaded KaTeX (falls back gracefully to TeX text until loaded).
 */
export const MathExpression = memo(function MathExpression({ tex, display = false }) {
  const [ready, setReady] = useState(() => isKatexLoaded())
  const loaded = ready || isKatexLoaded()
  const html = useMemo(() => (loaded ? renderKatexSync(tex, display) : null), [tex, display, loaded])

  useEffect(() => {
    if (loaded) return undefined
    if (katexApi !== null) {
      setReady(true)
      return undefined
    }
    let alive = true
    void ensureKatex().then((api) => {
      if (alive && api !== null) setReady(true)
    })
    return () => { alive = false }
  }, [loaded])

  if (html !== null) {
    if (display) {
      return h('div', {
        className: 'dsb-math-block',
        'data-math-display': '',
        'data-tex': tex,
        dangerouslySetInnerHTML: { __html: html },
      })
    }
    return h('span', {
      className: 'dsb-math-inline',
      'data-math-inline': '',
      'data-tex': tex,
      dangerouslySetInnerHTML: { __html: html },
    })
  }

  return display
    ? h('pre', { className: 'dsb-math-block dsb-math-fallback', 'data-math-display': '', 'data-tex': tex }, h('code', null, tex))
    : h('code', { className: 'dsb-math-inline dsb-math-fallback', 'data-math-inline': '', 'data-tex': tex }, tex)
})
