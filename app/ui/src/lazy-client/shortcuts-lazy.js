// Desktop-only lazy wrapper for shortcuts.js (~5.5 KB): keeps global shortcut matching
// eager via shortcuts-core.js and downloads ShortcutsDialog only when opened.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export {
  getLiveShortcutContext,
  isMacPlatform,
  matchGlobalShortcut,
  resolveActiveModal,
  setLiveShortcutContext,
} from '../shortcuts-core.js'

const loadMod = createChunkLoader(
  () => import('../shortcuts.js'),
  /\/shortcuts(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyShortcutsDialog = createRetryableLazy(loadMod, m => m.ShortcutsDialog)

export function ShortcutsDialog(props) {
  const everOpenRef = useRef(false)
  if (props?.open) everOpenRef.current = true
  if (!everOpenRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyShortcutsDialog, props))
}
