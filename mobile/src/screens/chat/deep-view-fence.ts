import { checkShownView, compileDeepUiLang, inputDefault, viewInputs } from '../../../../ds-bot/src/deep-view/core-lite.js'

type Address = { id?: string; messageId?: string; turn?: number; step?: number; block?: number; fenceBlock?: number }

export function postFenceAddress(rowKey: string | undefined, bodyIndex: number): string | undefined {
  return rowKey ? JSON.stringify(['post', rowKey, bodyIndex]) : undefined
}

type PostIdentity = { id?: string; messageId?: string; messageIds?: string[]; callId?: string; relayIndex?: number }

// A group post stacks a Bot's consecutive messages, so its row key follows the last
// message's time and moves when one more reply lands. Anchor the draft to the post's own
// identity instead, so an edited control keeps its value across that rebuild.
export function postFenceAnchor(item: PostIdentity): string | undefined {
  if (typeof item.messageId === 'string' && item.messageId !== '') return item.messageId
  const listed = Array.isArray(item.messageIds) ? item.messageIds.find(line => typeof line === 'string' && line !== '') : undefined
  if (listed !== undefined) return listed
  if (typeof item.callId === 'string' && item.callId !== '') return `call:${item.callId}#${Number.isInteger(item.relayIndex) ? item.relayIndex : 0}`
  return item.id
}

export function fenceDraftKey(sessionId: string | undefined, fenceKey: string | undefined): string | undefined {
  return sessionId && fenceKey ? `fence:${JSON.stringify([sessionId, fenceKey])}` : undefined
}

export function fenceAddress(item: Address, rowKey?: string): string | undefined {
  if (Number.isInteger(item.turn) && Number.isInteger(item.step)) {
    if (item.fenceBlock !== undefined && Number.isSafeInteger(item.fenceBlock) && item.fenceBlock >= 0) {
      return JSON.stringify(['assistant', item.turn, item.step, item.fenceBlock])
    }
    // Unindexed live streams concatenate all text blocks into one row without a rowKey,
    // so leave them preview-only until saved rather than fabricating block 0 and dropping
    // or misattaching edits when a multi-block assistant reply lands.
    if (rowKey) {
      const block = item.block ?? Number(rowKey.match(/#(\d+)$/)?.[1] ?? 0)
      return JSON.stringify([item.turn, item.step, block])
    }
    return undefined
  }
  // Group `kind:'bot'` rows have no turn/step and fall back to positional `bot-<time>#n`
  // rowKeys that shift across loadMore pagination; anchor them to messageId/id first.
  if (typeof item.messageId === 'string' && item.messageId !== '') return JSON.stringify(['bot-msg', item.messageId])
  if (typeof item.id === 'string' && item.id !== '') return JSON.stringify(['bot-id', item.id])
  return rowKey
}

export function compileMobileDeepViewFence(raw: string, streaming: boolean, owner: object) {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{')) {
    try {
      const payload = JSON.parse(trimmed)
      const checked = Object.hasOwn(payload, 'view') ? checkShownView(payload.title, payload.view) : checkShownView(undefined, payload)
      return 'error' in checked ? null : checked
    } catch {
      return null
    }
  }
  const compiled = compileDeepUiLang(raw, !streaming, owner)
  return compiled.state === 'invalid' ? null : compiled.shown ?? null
}

export type StreamingDeepViewCache = {
  code: string
  shown: NonNullable<ReturnType<typeof compileMobileDeepViewFence>>
}

// Keep the last valid preview mounted while streaming extends its prefix so a
// transient syntax gap never unmounts an active slider gesture or tab state.
export function resolveMobileDeepViewFence(
  raw: string,
  streaming: boolean,
  owner: object,
  lastGood: { current: StreamingDeepViewCache | undefined },
) {
  const current = compileMobileDeepViewFence(raw, streaming, owner)
  if (current !== null) {
    lastGood.current = { code: raw, shown: current }
    return current
  }
  if (lastGood.current !== undefined && !raw.startsWith(lastGood.current.code)) {
    lastGood.current = undefined
  }
  return streaming ? (lastGood.current?.shown ?? null) : null
}

// Keep only edits. New defaults and formula bindings can arrive after the
// first usable control. Reject edits for a repurposed id or changed value domain,
// while leaving display-only label edits intact.
export type FenceEdits = Map<string, { signature: string; value: unknown }>
export function fenceInputs(root: unknown, edits: FenceEdits) {
  const values = new Map<string, unknown>()
  const signatures = new Map<string, string>()
  for (const node of viewInputs(root)) {
    const { id, type, min, max, step, unit, options, multi, allowCustom, maxLength, readOnly } = node
    const signature = JSON.stringify([type, min, max, step, unit, options, multi, allowCustom, maxLength, readOnly])
    const saved = edits.get(id)
    signatures.set(id, signature)
    values.set(id, saved?.signature === signature ? saved.value : inputDefault(node))
  }
  return {
    values,
    update(change: (prev: Map<string, unknown>) => Map<string, unknown>) {
      const next = new Map(edits)
      for (const [id, value] of change(values)) {
        const signature = signatures.get(id)
        if (signature !== undefined && !Object.is(values.get(id), value)) next.set(id, { signature, value })
      }
      return next
    },
  }
}
