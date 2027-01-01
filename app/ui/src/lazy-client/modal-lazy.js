// Desktop-only lazy wrapper for modal-primitive.js: only downloads when a Modal opens.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../modal-primitive.js'),
  'modal-primitive',
)
const LazyModal = createRetryableLazy(loadMod, m => m.Modal)

export function Modal(props) {
  if (!props?.open) return null
  return h(Suspense, { fallback: null }, h(LazyModal, props))
}
