import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { clearDrafts, keepDrafts } from './draft-state.ts'

const store = () => new Map<string, unknown>([
  ['view:s:1/form', { name: 'x' }],
  ['view:s:2/form', { name: 'y' }],
  ['question:s:1/custom', 'c'],
])

test('answering a card drops only its own drafts', () => {
  const drafts = store()
  clearDrafts(drafts, 'view:s:1')
  assert.deepEqual([...drafts.keys()], ['view:s:2/form', 'question:s:1/custom'])
  clearDrafts(drafts, undefined)
  assert.equal(drafts.size, 2)
})

test('a request that stops waiting takes its typed input with it', () => {
  const drafts = store()
  keepDrafts(drafts, 'view:', ['view:s:2'])
  assert.deepEqual([...drafts.keys()], ['view:s:2/form', 'question:s:1/custom'])
  keepDrafts(drafts, 'view:', [''])
  assert.deepEqual([...drafts.keys()], ['question:s:1/custom'])
})

test('secret plaintext never enters the draft store', () => {
  const cards = readFileSync(new URL('./pending-cards.tsx', import.meta.url), 'utf8')
  const body = cards.slice(cards.indexOf('export function SecretBody'), cards.indexOf('export function secretTitle'))
  assert.doesNotMatch(body, /usePersistentState/)
  assert.doesNotMatch(body, /clearDrafts|keepDrafts|useDrafts/)
  assert.match(body, /useSensitiveWipe/)
  // The question body is the non-sensitive counterpart: its drafts are keyed per
  // session and question so group cards never share input.
  const question = cards.slice(cards.indexOf('export function QuestionBody'), cards.indexOf('export function SecretBody'))
  assert.match(question, /usePersistentState/)
  assert.match(question, /`question:\$\{sessionId\}:\$\{question.id\}`/)
})

test('past cards are told apart by their row, and no store outlives its chat', () => {
  const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
  assert.match(read('./items.tsx'), /draftId=\{rowKey\}/)
  assert.match(read('../Chat.tsx'), /<Item rowKey=\{row\.rawKey\}/)
  assert.match(read('../Chat.tsx'), /useMemo<Drafts>\(\(\) => new Map\(\), \[chatKey\]\)/)
  assert.doesNotMatch(read('./draft-state.ts'), /^const \w+ = new Map/m)
})

test('dual-mounted usePersistentState subscribers stay synced and never clobber handoff edits', async () => {
  const { runInNewContext } = await import('node:vm')
  const ts = (await import('typescript')).default
  const source = readFileSync(new URL('./draft-state.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText

  const activeDrafts = new Map<string, unknown>()
  const instances: Array<{ initialized: boolean; state: unknown; setter?: (next: unknown) => void; cleanup?: () => void }> = []
  let currentIdx = -1
  const reactStub = {
    createContext: () => ({ Provider: 'Provider' }),
    useContext: () => activeDrafts,
    useState: (init: () => unknown) => {
      const inst = instances[currentIdx]!
      if (!inst.initialized) {
        inst.initialized = true
        inst.state = typeof init === 'function' ? init() : init
      }
      const setState = (next: unknown) => {
        inst.state = typeof next === 'function' ? (next as (prev: unknown) => unknown)(inst.state) : next
      }
      inst.setter = setState
      return [inst.state, setState]
    },
    useEffect: (fn: () => void | (() => void)) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') instances[currentIdx]!.cleanup = cleanup
    },
    useCallback: (fn: unknown) => fn,
  }
  const mod: { exports: Record<string, any> } = { exports: {} }
  runInNewContext(code, {
    exports: mod.exports,
    module: mod,
    require: (id: string) => (id === 'react' ? reactStub : {}),
  })

  const mount = (key: string) => {
    const idx = instances.length
    instances.push({ initialized: false, state: undefined })
    currentIdx = idx
    const [, set] = mod.exports.usePersistentState(key, () => ({}))
    return {
      get value() { return instances[idx]!.state as Record<string, unknown> },
      set: set as (next: Record<string, unknown> | ((prev: Record<string, unknown>) => Record<string, unknown>)) => void,
      unmount: () => instances[idx]!.cleanup?.(),
    }
  }

  const key = 'fence:["s1",[8,3,1],0]'
  const streamingFence = mount(key)
  streamingFence.set(prev => ({ ...prev, qty: 3 }))
  assert.deepEqual(streamingFence.value, { qty: 3 })

  // Saved Item mounts while StreamingRow is still mounted (overlap window).
  const savedFence = mount(key)
  assert.deepEqual(savedFence.value, { qty: 3 })

  // User drags slider on StreamingRow during the overlap window -> savedFence updates immediately.
  streamingFence.set(prev => ({ ...prev, qty: 7 }))
  assert.deepEqual(savedFence.value, { qty: 7 })

  // StreamingRow unmounts on phase:'end'; subsequent edit on savedFence preserves qty: 7.
  streamingFence.unmount()
  savedFence.set(prev => ({ ...prev, rate: 2 }))
  assert.deepEqual(savedFence.value, { qty: 7, rate: 2 })
  assert.deepEqual(activeDrafts.get(key), { qty: 7, rate: 2 })

  // Retiring a request should not flash default values on its mounted card.
  const submitted = mount('view:s:1')
  submitted.set({ qty: 5 })
  const display = mount('display:s:row')
  display.set({ qty: 8 })
  mod.exports.keepDrafts(activeDrafts, 'view:', [])
  assert.equal(activeDrafts.has('view:s:1'), false)
  assert.deepEqual(submitted.value, { qty: 5 })
  assert.deepEqual(activeDrafts.get('display:s:row'), { qty: 8 })
  mod.exports.clearDrafts(activeDrafts, key)
  assert.equal(activeDrafts.has(key), false)
  assert.deepEqual(savedFence.value, { qty: 7, rate: 2 })
  submitted.unmount()
  display.unmount()
  savedFence.unmount()
})
