// Desktop-only lazy wrapper for image-lightbox.js (~7.5 KB): only downloads when zoomed or context-menu opened.
// Stays mounted after first open so `open: false` runs focus restoration cleanly.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../image-lightbox.js'),
  'image-lightbox',
)

const LazyImageLightbox = createRetryableLazy(loadMod, m => m.ImageLightbox)
const LazyImageContextMenu = createRetryableLazy(loadMod, m => m.ImageContextMenu)

export function ImageLightbox(props) {
  const everOpenRef = useRef(false)
  if (props?.open) everOpenRef.current = true
  if (!everOpenRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyImageLightbox, props))
}

export function ImageContextMenu(props) {
  if (!props?.menu || !props?.src) return null
  return h(Suspense, { fallback: null }, h(LazyImageContextMenu, props))
}
