import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withFeedItem } from './feed-merge.ts'
import { keysOf } from './rows.ts'
import type { ChatItem } from './items.tsx'

const bot = (seq: number, block?: number, text = 'text'): ChatItem => ({ kind: 'bot', seq, block, text } as ChatItem)

test('blocks that share one seq are kept, one bubble each', () => {
  const first = withFeedItem([], bot(7, 0, 'A'))
  const both = withFeedItem(first, bot(7, 1, 'B'))
  assert.deepEqual(both.map(item => item.text), ['A', 'B'])
  assert.equal(both.length, 2)
})

test('the same seq and block arrives once', () => {
  const first = withFeedItem([], bot(7, 0, 'A'))
  const again = withFeedItem(first, bot(7, 0, 'A'))
  assert.equal(again, first)
})

test('a refreshed page holds its blocks without block numbers, so later blocks still arrive', () => {
  const page = [bot(7, undefined, 'A'), bot(7, undefined, 'B')]
  assert.equal(withFeedItem(page, bot(7, 1, 'B')), page)
  assert.equal(withFeedItem(page, bot(7, 2, 'C')).length, 3)
})

test('row keys of the blocks already shown do not move when a later block arrives', () => {
  const shown = withFeedItem([], bot(7, 0, 'A'))
  const before = keysOf(shown)
  const after = keysOf(withFeedItem(shown, bot(7, 1, 'B')))
  assert.deepEqual(after.slice(0, before.length), before)
})

test('rows without a seq keep appending, as before', () => {
  const one = { kind: 'view', id: 'v1', time: 1 } as ChatItem
  const two = { kind: 'view', id: 'v2', time: 2 } as ChatItem
  assert.equal(withFeedItem([one], two).length, 2)
  assert.equal(withFeedItem([one], one).length, 2)
})

test('out-of-order numbered blocks for the same seq are preserved in ascending block order and deduplicated', () => {
  const after1 = withFeedItem([], bot(7, 1, 'B'))
  const after0 = withFeedItem(after1, bot(7, 0, 'A'))
  assert.deepEqual(after0.map(item => [item.block, item.text]), [[0, 'A'], [1, 'B']])
  assert.equal(withFeedItem(after0, bot(7, 0, 'A')), after0)
  assert.equal(withFeedItem(after0, bot(7, 1, 'B')), after0)
})
