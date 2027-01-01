// Desktop-only lazy wrapper for math-katex.js: only loads KaTeX helpers when a rendered
// message actually contains math. Style loader registration is deferred until the chunk loads
// so standalone transcript bundles never pull `katex.min.css` into their module graph.
import { createElement as h, memo, useEffect, useState } from 'react'
import { createChunkLoader } from '../retryable-lazy.js'

let pendingStyleLoader = null
let loadedMod = null

const loadMod = createChunkLoader(
  ({ importBusted }) => Promise.resolve(importBusted() ?? import('../math-katex.js')).then((mod) => {
    loadedMod = mod
    if (pendingStyleLoader !== null) mod.registerMathStyleLoader(pendingStyleLoader)
    return mod
  }),
  'math-katex',
)
// A missing optional chunk should leave TeX readable. Retry on the next mount.
let pending
let attempt = 0
const loadMath = () => pending ??= loadMod(attempt++).catch(() => (pending = null))

export const MathExpression = memo(function MathExpression(props) {
  const [mod, setMod] = useState(loadedMod)
  useEffect(() => {
    if (!mod) void loadMath().then(setMod)
  }, [mod])
  if (mod) return h(mod.MathExpression, props)
  const { tex, display = false } = props
  return display
    ? h('pre', { className: 'dsb-math-block dsb-math-fallback', 'data-math-display': '', 'data-tex': tex }, h('code', null, tex))
    : h('code', { className: 'dsb-math-inline dsb-math-fallback', 'data-math-inline': '', 'data-tex': tex }, tex)
})

export function registerMathStyleLoader(fn) {
  pendingStyleLoader = typeof fn === 'function' ? fn : null
  loadedMod?.registerMathStyleLoader(pendingStyleLoader)
}
export const isKatexLoaded = () => loadedMod?.isKatexLoaded?.() ?? false
export const ensureKatex = () => loadMath().then(m => m?.ensureKatex() ?? null)
export const renderKatexSync = (tex, display = false) => loadedMod?.renderKatexSync?.(tex, display) ?? null
