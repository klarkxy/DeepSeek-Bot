// The streaming turn's text, kept outside React state on two separate channels:
//
// - the text channel (subscribeText / getBlocks) carries the token stream itself.
//   Only StreamingRow subscribes to it, so 500 token pushes redraw one bubble and
//   never the chat list or the tail rows around it. Because the store is external,
//   a row remounted after virtualization reads the whole accumulated text back.
//   Rapid token pushes are coalesced per animation frame (with a ~33 ms timer
//   fallback when rAF is absent or paused) while first non-empty text, start, end,
//   clear, and hello flush immediately.
// - the active channel (subscribeActive / getActive) is one boolean: does any
//   attempt hold non-empty text. It flips only empty↔non-empty, so ChatView — which
//   needs it only to place the streaming seam row and the empty state — renders at
//   most twice per turn regardless of the token rate.

const FALLBACK_FLUSH_MS = 33

export interface StreamingFrame {
  sessionId?: string
  attemptId?: string
  turn?: number
  step?: number
  fenceBlock?: number
  phase?: string
  text?: string
}

type StreamingBlock = Pick<StreamingFrame, 'turn' | 'step' | 'fenceBlock'> & { key: string; text: string }
const EMPTY_BLOCKS: readonly StreamingBlock[] = []

export interface StreamingStore {
  feed(event: string, data?: StreamingFrame): void
  subscribeText(listener: () => void): () => void
  subscribeActive(listener: () => void): () => void
  getBlocks(): readonly StreamingBlock[]
  getSnapshot(): string
  getActive(): boolean
  clear(): void
}

interface StreamingStoreHooks {
  onIdle?: () => void
}

export function createStreamingStore(sessionId: string, hooks?: StreamingStoreHooks): StreamingStore {
  // Each attempt holds its own indexed text blocks so concurrent attempts and multi-block
  // assistant replies stay addressable while rendering as separate bubbles.
  const attempts = new Map<string, { turn?: number; step?: number; blocks: Map<number | undefined, StreamingBlock> }>()
  const textListeners = new Set<() => void>()
  const activeListeners = new Set<() => void>()
  let blocks = EMPTY_BLOCKS
  let text = ''
  let active = false
  let pendingFlush = false
  let rafId: number | undefined
  let timerId: ReturnType<typeof setTimeout> | undefined

  const cancelScheduledFlush = (): boolean => {
    const hadPending = pendingFlush
    pendingFlush = false
    if (rafId !== undefined) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      rafId = undefined
    }
    if (timerId !== undefined) {
      clearTimeout(timerId)
      timerId = undefined
    }
    return hadPending
  }

  const notifyActive = () => {
    for (const listener of activeListeners) listener()
  }

  const notifyText = () => {
    for (const listener of textListeners) listener()
  }

  const flushTextNow = () => {
    cancelScheduledFlush()
    notifyText()
  }

  const scheduleTextFlush = () => {
    if (textListeners.size === 0 || pendingFlush) return
    pendingFlush = true
    const runFromRaf = () => {
      rafId = undefined
      if (!pendingFlush) return
      flushTextNow()
    }
    const runFromTimer = () => {
      timerId = undefined
      if (!pendingFlush) return
      flushTextNow()
    }
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(runFromRaf)
    }
    const handle = setTimeout(runFromTimer, FALLBACK_FLUSH_MS)
    if (typeof handle === 'object' && handle !== null && typeof (handle as { unref?: () => void }).unref === 'function') {
      ;(handle as { unref: () => void }).unref()
    }
    timerId = handle
  }

  const checkIdle = () => {
    if (attempts.size === 0 && blocks.length === 0 && !active && textListeners.size === 0 && activeListeners.size === 0) {
      cancelScheduledFlush()
      hooks?.onIdle?.()
    }
  }

  const collectBlocks = (): readonly StreamingBlock[] => {
    const list: StreamingBlock[] = []
    for (const attempt of attempts.values()) {
      const attemptBlocks: StreamingBlock[] = []
      for (const block of attempt.blocks.values()) {
        if (block.text !== '') attemptBlocks.push(block)
      }
      if (attemptBlocks.length > 1) {
        // Match host persistence (parts.js) by ordering indexed blocks ascending, with unindexed blocks last.
        attemptBlocks.sort((a, b) => {
          const ai = a.fenceBlock ?? Number.POSITIVE_INFINITY
          const bi = b.fenceBlock ?? Number.POSITIVE_INFINITY
          return ai - bi
        })
      }
      for (const block of attemptBlocks) list.push(block)
    }
    return list.length === 0 ? EMPTY_BLOCKS : list
  }

  const joinBlocks = (list: readonly StreamingBlock[]): string => {
    if (list.length === 0) return ''
    if (list.length === 1) return list[0]!.text
    return list.map(block => block.text).join('\n\n')
  }

  const resetAll = () => {
    const hadPending = cancelScheduledFlush()
    const hadBlocks = blocks.length > 0
    attempts.clear()
    blocks = EMPTY_BLOCKS
    text = ''
    if (active) {
      active = false
      notifyActive()
    }
    if (hadBlocks || hadPending) notifyText()
    checkIdle()
  }

  return {
    feed(event, data) {
      if (event === 'hello') {
        // A reconnect replays the stream from scratch: drop every partial attempt.
        resetAll()
        return
      }
      if (event !== 'stream' || data?.sessionId !== sessionId || typeof data.attemptId !== 'string') return
      const attemptId = data.attemptId
      const isStart = data.phase === 'start'
      const isEnd = data.phase === 'end'
      if (isStart) {
        attempts.set(attemptId, {
          ...(Number.isInteger(data.turn) ? { turn: data.turn } : {}),
          ...(Number.isInteger(data.step) ? { step: data.step } : {}),
          blocks: new Map(),
        })
      } else if (typeof data.text === 'string') {
        if (data.text === '') return
        let attempt = attempts.get(attemptId)
        if (attempt === undefined) {
          attempt = {
            ...(Number.isInteger(data.turn) ? { turn: data.turn } : {}),
            ...(Number.isInteger(data.step) ? { step: data.step } : {}),
            blocks: new Map(),
          }
          attempts.set(attemptId, attempt)
        } else {
          let addrUpdated = false
          if (attempt.turn === undefined && Number.isInteger(data.turn)) {
            attempt.turn = data.turn
            addrUpdated = true
          }
          if (attempt.step === undefined && Number.isInteger(data.step)) {
            attempt.step = data.step
            addrUpdated = true
          }
          if (addrUpdated) {
            for (const [key, existing] of attempt.blocks.entries()) {
              attempt.blocks.set(key, { ...existing, turn: attempt.turn, step: attempt.step })
            }
          }
        }
        const fenceBlock = data.fenceBlock !== undefined && Number.isSafeInteger(data.fenceBlock) && data.fenceBlock >= 0
          ? data.fenceBlock : undefined
        const previous = attempt.blocks.get(fenceBlock)
        attempt.blocks.set(fenceBlock, {
          key: previous?.key ?? JSON.stringify([attemptId, fenceBlock]),
          turn: attempt.turn,
          step: attempt.step,
          fenceBlock,
          text: (previous?.text ?? '') + data.text,
        })
      } else if (isEnd) {
        attempts.delete(attemptId)
      } else {
        return
      }

      const nextBlocks = collectBlocks()
      const changed = nextBlocks.length !== blocks.length || nextBlocks.some((block, i) => block !== blocks[i])
      if (changed) {
        blocks = nextBlocks
        text = joinBlocks(nextBlocks)
      }

      if (blocks.length > 0) {
        if (!active) {
          active = true
          notifyActive()
          // First non-empty text flushes immediately so the bubble appears with zero frame delay.
          flushTextNow()
        } else if (isStart || isEnd) {
          const hadPending = cancelScheduledFlush()
          if (changed || hadPending) notifyText()
        } else if (changed) {
          scheduleTextFlush()
        }
      } else {
        const hadPending = cancelScheduledFlush()
        if (active) {
          active = false
          notifyActive()
          if (changed || hadPending) notifyText()
        } else if (hadPending) {
          notifyText()
        }
        if (isEnd) checkIdle()
      }
    },
    subscribeText(listener) {
      textListeners.add(listener)
      return () => {
        textListeners.delete(listener)
        if (textListeners.size === 0) cancelScheduledFlush()
        checkIdle()
      }
    },
    subscribeActive(listener) {
      activeListeners.add(listener)
      return () => {
        activeListeners.delete(listener)
        checkIdle()
      }
    },
    getBlocks: () => blocks,
    getSnapshot: () => text,
    getActive: () => active,
    clear() {
      resetAll()
    },
  }
}

// Chats replace one another on the phone, so the accumulation lives in shared stores
// keyed by session: the next chat screen keeps feeding every open stream, and returning
// to a chat reads the whole text received meanwhile. Idle entries with zero listeners
// are pruned on end/clear/hello/unsubscribe so visited sessions never accumulate forever.
const stores = new Map<string, StreamingStore>()

function acquireBackingStore(sessionId: string): StreamingStore {
  let store = stores.get(sessionId)
  if (store === undefined) {
    const created: StreamingStore = createStreamingStore(sessionId, {
      onIdle: () => {
        if (stores.get(sessionId) === created) stores.delete(sessionId)
      },
    })
    stores.set(sessionId, created)
    store = created
  }
  return store
}

// Returns a lightweight session-keyed facade that dynamically resolves the active
// backing store for `sessionId`. Even if `hello`/`end` evicts an idle backing store
// between React render (`useMemo`) and commit (`useSyncExternalStore` subscribe) and
// a later frame allocates a new backing store, subscribing through the facade always
// attaches to the live backing store and never leaves a screen orphaned.
export function streamingStoreFor(sessionId: string): StreamingStore {
  return {
    feed(event, data) {
      if (event === 'hello') {
        stores.get(sessionId)?.feed(event, data)
        return
      }
      if (event !== 'stream' || data?.sessionId !== sessionId || typeof data.attemptId !== 'string') return
      if (!stores.has(sessionId)) {
        if (data.phase === 'end') return
        if (data.phase !== 'start' && (typeof data.text !== 'string' || data.text === '')) return
      }
      acquireBackingStore(sessionId).feed(event, data)
    },
    subscribeText(listener) {
      return acquireBackingStore(sessionId).subscribeText(listener)
    },
    subscribeActive(listener) {
      return acquireBackingStore(sessionId).subscribeActive(listener)
    },
    getBlocks() {
      return stores.get(sessionId)?.getBlocks() ?? EMPTY_BLOCKS
    },
    getSnapshot() {
      return stores.get(sessionId)?.getSnapshot() ?? ''
    },
    getActive() {
      return stores.get(sessionId)?.getActive() ?? false
    },
    clear() {
      stores.get(sessionId)?.clear()
    },
  }
}

export function feedStreamingStores(event: string, data?: StreamingFrame): void {
  if (event === 'hello') {
    for (const store of [...stores.values()]) store.feed('hello')
    return
  }
  if (event !== 'stream') return
  const sessionId = data?.sessionId
  if (typeof sessionId !== 'string' || typeof data?.attemptId !== 'string') return
  if (!stores.has(sessionId)) {
    if (data.phase === 'end') return
    if (data.phase !== 'start' && (typeof data.text !== 'string' || data.text === '')) return
  }
  acquireBackingStore(sessionId).feed(event, data)
}

export function streamingStoreCount(): number {
  return stores.size
}

export function hasStreamingStore(sessionId: string): boolean {
  return stores.has(sessionId)
}
