import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve, viewScope } from '../../../../ds-bot/src/deep-view/core-lite.js'
import { compileMobileDeepViewFence, fenceAddress, fenceDraftKey, fenceInputs, postFenceAddress, postFenceAnchor, resolveMobileDeepViewFence, type StreamingDeepViewCache } from './deep-view-fence.ts'
import { createStreamingStore } from './streaming-store.ts'

const partial = 'root = Stack([qty, Metric("Total", qty * 10), extra])\nqty = Slider("Units", 1, 10, 2, 1)\n'
const complete = partial + 'extra = Slider("Tax", 0, 10, 3, 1)'

test('the first usable control survives a later binding, final compilation and compatible revisions', () => {
  const owner = {}
  const early = compileMobileDeepViewFence(partial, true, owner)
  assert.ok(early)
  const inputs = fenceInputs(early.view, new Map())
  assert.equal(inputs.values.get('qty'), 2)
  const edits = inputs.update(prev => new Map(prev).set('qty', 4))
  assert.deepEqual([...edits.keys()], ['qty'])
  for (const [source, streaming] of [[complete, true], [complete, false], [complete.replace('10, 2', '10, 7'), false]] as const) {
    const card = compileMobileDeepViewFence(source, streaming, owner)
    assert.ok(card)
    const { values } = fenceInputs(card.view, edits)
    assert.equal(values.get('extra'), 3)
    assert.equal(values.get('qty'), 4)
    const root = card.view as { children: { value: unknown }[] }
    assert.equal(resolve(root.children[1].value, viewScope(root, Object.fromEntries(values))), 40)
  }
  const changed = compileMobileDeepViewFence(complete.replace('1, 10, 2', '1, 3, 2'), false, {})
  assert.ok(changed)
  assert.equal(fenceInputs(changed.view, edits).values.get('qty'), 2)
  assert.equal(fenceInputs(early.view, new Map()).values.get('qty'), 2)
})

test('incomplete Lang can preview but never passes final validation, JSON waits for a valid tree', () => {
  const owner = {}
  assert.ok(compileMobileDeepViewFence(partial, true, owner))
  assert.equal(compileMobileDeepViewFence(partial, false, owner), null)
  for (const source of ['', '{"view":', '{"type":"unsupported"}', 'root = Unknown()']) {
    assert.equal(compileMobileDeepViewFence(source, false, owner), null)
  }
  assert.equal(compileMobileDeepViewFence('{"view":', true, owner), null)
  const view = { type: 'text', text: 'OK' }
  assert.deepEqual(compileMobileDeepViewFence(JSON.stringify(view), false, owner)?.view, view)
  assert.equal(compileMobileDeepViewFence(JSON.stringify({ title: 'KPI', view }), true, owner)?.title, 'KPI')
})

test('post drafts use a distinct key for each row and body', () => {
  const first = postFenceAddress('post-5', 0)
  assert.ok(first)
  assert.notEqual(first, postFenceAddress('post-5', 1))
  assert.notEqual(first, postFenceAddress('post-6', 0))
  assert.notEqual(first, fenceAddress({ turn: 5, step: 0, fenceBlock: 0 }))
  assert.equal(postFenceAddress(undefined, 0), undefined)
  assert.equal(postFenceAddress('', 0), undefined)
  assert.notEqual(fenceDraftKey('group-part-1', first), fenceDraftKey('group-part-2', first))
  assert.equal(fenceDraftKey(undefined, first), undefined)
  assert.equal(fenceDraftKey('group-part-1', undefined), undefined)
})
test('a stacked group post keeps its draft when a later reply moves its row key', () => {
  const identity = { messageId: 'line:41', relayIndex: 0 }
  const older = postFenceAddress(postFenceAnchor(identity) ?? 'post-100', 0)
  const newer = postFenceAddress(postFenceAnchor(identity) ?? 'post-200', 0)
  assert.ok(older)
  assert.equal(older, newer)
  assert.equal(older, postFenceAddress('line:41', 0))
  assert.equal(fenceDraftKey('group-1', older), fenceDraftKey('group-1', newer))
  // The row key alone still moves with the last reply's time, which is why the anchor exists.
  assert.notEqual(postFenceAddress('post-100', 0), postFenceAddress('post-200', 0))
  assert.notEqual(fenceDraftKey('group-1', older), fenceDraftKey('group-2', older))
})

test('a slider edit in a stacked group post survives the next reply', () => {
  const card = compileMobileDeepViewFence(complete, false, {})
  assert.ok(card)
  const keyOf = (time: number) => fenceDraftKey('group-1', postFenceAddress(postFenceAnchor({ messageId: 'line:41' }) ?? `post-${time}`, 0))
  const edits = fenceInputs(card.view, new Map()).update(prev => new Map(prev).set('qty', 4))
  const store = new Map([[keyOf(100), edits]])
  const later = fenceInputs(card.view, store.get(keyOf(200)) ?? new Map())
  assert.equal(later.values.get('qty'), 4)
})
test('a post falls back through its own identity, then to the row key', () => {
  assert.equal(postFenceAnchor({}), undefined)
  assert.equal(postFenceAnchor({ messageId: '', messageIds: ['line:7', 'line:9'] }), 'line:7')
  assert.equal(postFenceAnchor({ callId: 'call-3', relayIndex: 2 }), 'call:call-3#2')
  assert.equal(postFenceAnchor({ callId: 'call-3' }), 'call:call-3#0')
  assert.equal(postFenceAnchor({ id: 'post-x' }), 'post-x')
  assert.notEqual(postFenceAddress('line:41', 0), postFenceAddress('line:41', 1))
  assert.notEqual(postFenceAddress('line:41', 0), postFenceAddress('line:42', 0))
})

test('each indexed stream block recovers only its own edits after replay and save', () => {
  const stream = createStreamingStore('s')
  const address = { turn: 1, step: 2 }
  const start = { sessionId: 's', attemptId: 'a', phase: 'start', ...address }
  const delta = { sessionId: 's', attemptId: 'a' }
  const frame = (fenceBlock: number, text: string) => stream.feed('stream', { ...delta, text, fenceBlock })
  const drafts = new Map()
  const keyOf = (address: Parameters<typeof fenceAddress>[0], rowKey?: string) =>
    fenceDraftKey('s', fenceAddress(address, rowKey))
  stream.feed('stream', { ...delta, sessionId: 'other', text: 'foreign', fenceBlock: 3 })
  assert.deepEqual(stream.getBlocks(), [])
  stream.feed('stream', start)
  assert.deepEqual(stream.getBlocks(), [])
  frame(1, complete)
  frame(3, partial)
  const [first, second] = stream.getBlocks()
  assert.equal(first.text, complete)
  assert.equal(second.text, partial)
  const key = keyOf(second)
  assert.ok(key)
  assert.equal(key, keyOf({ ...address, fenceBlock: 3, block: 1 }, 'bot-5#1'))
  assert.notEqual(key, keyOf({ ...address, fenceBlock: 1, block: 0 }, 'bot-5'))
  assert.notEqual(key, keyOf({ ...address, fenceBlock: 3, turn: 2 }))
  assert.notEqual(key, keyOf({ ...address, fenceBlock: 3, step: 3 }))
  const early = compileMobileDeepViewFence(second.text, true, {})
  assert.ok(early)
  drafts.set(key, fenceInputs(early.view, new Map()).update(prev => new Map(prev).set('qty', 4)))
  frame(3, complete.slice(partial.length))
  assert.equal(keyOf(stream.getBlocks()[1]), key)
  stream.feed('hello')
  assert.deepEqual(stream.getBlocks(), [])
  stream.feed('stream', start)
  frame(1, complete)
  frame(3, complete)
  assert.equal(keyOf(stream.getBlocks()[1]), key)
  const saved = compileMobileDeepViewFence(complete, false, {})
  assert.ok(saved)
  assert.equal(fenceInputs(saved.view, drafts.get(keyOf({ ...address, fenceBlock: 3, block: 1 }, 'bot-5#1'))).values.get('qty'), 4)
  assert.equal(fenceInputs(saved.view, drafts.get(keyOf(first)) ?? new Map()).values.get('qty'), 2)
  stream.feed('stream', { ...delta, phase: 'end' })
  assert.deepEqual(stream.getBlocks(), [])
  stream.clear()
  assert.deepEqual(stream.getBlocks(), [])
})

test('unindexed or unaddressed streams never fabricate an editable block zero', () => {
  const stream = createStreamingStore('s')
  const address = { turn: 1, step: 2 }
  const start = { sessionId: 's', attemptId: 'a', phase: 'start', ...address }
  stream.feed('stream', start)
  stream.feed('stream', { sessionId: 's', attemptId: 'a', text: partial })
  assert.equal(fenceAddress(stream.getBlocks()[0]), undefined)
  stream.feed('stream', { sessionId: 's', attemptId: 'a', fenceBlock: -1, text: 'invalid index' })
  assert.equal(fenceAddress(stream.getBlocks()[0]), undefined)
  stream.feed('stream', { sessionId: 's', attemptId: 'missing-start', fenceBlock: 0, text: partial })
  assert.equal(fenceAddress(stream.getBlocks()[1]), undefined)
  assert.notEqual(fenceAddress(address, 'bot-5'), fenceAddress(address, 'bot-5#1'))
  assert.equal(fenceAddress({}, 'bot-6'), 'bot-6')
  assert.equal(fenceAddress({}), undefined)
})

test('group bot rows anchor drafts to stable messageId or id instead of shifting pagination rowKey', () => {
  const byMsgA = fenceAddress({ messageId: 'line:88', id: 'row-88' }, 'bot-100#0')
  const byMsgB = fenceAddress({ messageId: 'line:88', id: 'row-88' }, 'bot-100#2')
  assert.ok(byMsgA)
  assert.equal(byMsgA, byMsgB)
  assert.notEqual(byMsgA, postFenceAddress('line:88', 0))

  const byIdA = fenceAddress({ id: '99' }, 'bot-100#0')
  const byIdB = fenceAddress({ id: '99' }, 'bot-100#3')
  assert.ok(byIdA)
  assert.equal(byIdA, byIdB)
  assert.notEqual(byIdA, byMsgA)

  // Unindexed DM streams with turn/step still stay preview-only (never fall through to id).
  assert.equal(fenceAddress({ turn: 1, step: 2, id: 'live-1' }), undefined)
})

test('streaming Deep View fence retains lastGood preview on transient syntax gaps while prefix grows', () => {
  const owner = {}
  const cache: { current: StreamingDeepViewCache | undefined } = { current: undefined }
  const good = resolveMobileDeepViewFence(partial, true, owner, cache)
  assert.ok(good)

  // Transient invalid chunk extending the prefix causes compileMobileDeepViewFence to return null,
  // while resolveMobileDeepViewFence keeps the last valid preview mounted.
  const brokenMidStream = `${partial}root = Unknown()\n`
  assert.equal(compileMobileDeepViewFence(brokenMidStream, true, {}), null)
  const retained = resolveMobileDeepViewFence(brokenMidStream, true, owner, cache)
  assert.equal(retained, good)

  // Settling on invalid source clears preview instead of showing stale cache.
  assert.equal(resolveMobileDeepViewFence(brokenMidStream, false, owner, cache), null)

  // Replacing with an unrelated prefix discards the previous cache.
  assert.equal(resolveMobileDeepViewFence('root = Unknown(', true, {}, cache), null)
  assert.equal(cache.current, undefined)
})

test('fenceInputs preserves edits across display-only label updates while resetting on domain changes', () => {
  const baseCard = compileMobileDeepViewFence(complete, false, {})
  assert.ok(baseCard)
  const edits = fenceInputs(baseCard.view, new Map()).update(prev => new Map(prev).set('qty', 6))

  const relabeled = compileMobileDeepViewFence(complete.replace('"Units"', '"Items"'), false, {})
  assert.ok(relabeled)
  assert.equal(fenceInputs(relabeled.view, edits).values.get('qty'), 6)

  const changedDomain = compileMobileDeepViewFence(complete.replace('1, 10, 2', '1, 5, 2'), false, {})
  assert.ok(changedDomain)
  assert.equal(fenceInputs(changedDomain.view, edits).values.get('qty'), 2)
})
