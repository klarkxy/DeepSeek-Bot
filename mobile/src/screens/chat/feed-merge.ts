import type { ChatItem } from './items.tsx'

// A Bot message can carry several blocks that share one seq, and the feed numbers each
// block: each one is its own bubble. A saved page lists the same rows in the same order
// without block numbers, so compare against both explicit seen block numbers and positional
// unnumbered rows. Out-of-order numbered blocks (e.g. block 1 before block 0) are kept and
// inserted in ascending block order instead of being dropped.
export function withFeedItem(items: ChatItem[], item: ChatItem): ChatItem[] {
  if (item.seq === undefined) return [...items, item]
  const block = item.block ?? 0
  const explicitBlocks = new Set<number>()
  let unnumberedCount = 0
  let insertAt = -1
  for (let i = 0; i < items.length; i += 1) {
    const existing = items[i]!
    if (existing.seq !== item.seq) continue
    if (existing.block !== undefined) {
      explicitBlocks.add(existing.block)
      if (item.block !== undefined && insertAt === -1 && existing.block > item.block) {
        insertAt = i
      }
    } else {
      unnumberedCount += 1
    }
  }
  if (explicitBlocks.has(block) || block < unnumberedCount) return items
  if (insertAt !== -1) {
    return [...items.slice(0, insertAt), item, ...items.slice(insertAt)]
  }
  return [...items, item]
}
