import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { combineHookResults } from '../src/host/agent-plugins/combine.js'
import { createHookRuntime, isModelBotSession, STOP_CONTINUATION_CAP } from '../src/host/agent-plugins/runtime.js'
import { HOOK_STDOUT_MAX, invokeHook, parseHookStdout } from '../src/host/agent-plugins/spawn.js'
import { toolProfileAfter, toolProfileFor } from '../src/host/agent-plugins/tool-profile.js'

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function writeHook(root, name, source) {
  mkdirSync(root, { recursive: true })
  const path = join(root, name)
  writeFileSync(path, source)
  return path
}

const node = process.execPath

function rtFor(sessionId, extra = {}) {
  return {
    isBotSession: id => id === sessionId,
    isLocalAgentSession: extra.local === true ? () => true : () => false,
    selfOf: () => extra.botId ?? 'bot-1',
    workDirOf: () => extra.cwd ?? '/work',
    teamFolder: () => extra.cwd ?? '/work',
    ...extra,
  }
}

test('parseHookStdout accepts empty or one object and rejects anything else', () => {
  assert.deepEqual(parseHookStdout(''), { kind: 'empty' })
  assert.deepEqual(parseHookStdout('   \n'), { kind: 'empty' })
  assert.deepEqual(parseHookStdout('{"decision":"allow"}'), { kind: 'object', value: { decision: 'allow' } })
  assert.throws(() => parseHookStdout('[]'), /JSON object/)
  assert.throws(() => parseHookStdout('not-json'), /JSON object/)
  assert.throws(() => parseHookStdout('{"a":1} extra'), /exactly one JSON object/)
})

test('invokeHook passes JSON on stdin and PLUGIN_ROOT / PLUGIN_DATA in the child env', async () => {
  const root = tempDir('dsb-ap-spawn-')
  const data = join(root, 'data')
  mkdirSync(data, { recursive: true })
  const script = writeHook(root, 'echo.mjs', `
import { readFileSync } from 'node:fs'
const input = JSON.parse(readFileSync(0, 'utf8'))
if (process.env.PLUGIN_ROOT !== ${JSON.stringify(root)}) process.exit(3)
if (process.env.PLUGIN_DATA !== ${JSON.stringify(data)}) process.exit(4)
if (input.hook_event_name !== 'SessionStart') process.exit(5)
process.stdout.write(JSON.stringify({ additional_context: 'from-hook' }))
`)
  const result = await invokeHook(
    { command: node, args: [script] },
    { hook_event_name: 'SessionStart', session_id: 's1', cwd: '/work' },
    { pluginRoot: root, pluginData: data },
  )
  assert.equal(result.kind, 'object')
  assert.equal(result.value.additional_context, 'from-hook')
  rmSync(root, { recursive: true, force: true })
})

test('nonzero hook exit is a failure, not a decision', async () => {
  const root = tempDir('dsb-ap-nz-')
  const script = writeHook(root, 'fail.mjs', 'process.exit(2)\n')
  await assert.rejects(
    () => invokeHook({ command: node, args: [script] }, { hook_event_name: 'Stop' }, { pluginRoot: root, pluginData: root }),
    error => error.code === 'nonzero-exit' && error.exitCode === 2,
  )
  rmSync(root, { recursive: true, force: true })
})

test('hook timeout and stdout size limits fail closed', async () => {
  const root = tempDir('dsb-ap-lim-')
  const slow = writeHook(root, 'slow.mjs', 'await new Promise(resolve => setTimeout(resolve, 400))\n')
  await assert.rejects(
    () => invokeHook({ command: node, args: [slow] }, {}, { pluginRoot: root, pluginData: root, timeoutMs: 40 }),
    error => error.code === 'timeout',
  )
  const huge = writeHook(root, 'huge.mjs', `process.stdout.write('{"x":"' + 'a'.repeat(${HOOK_STDOUT_MAX}) + '"}')\n`)
  await assert.rejects(
    () => invokeHook({ command: node, args: [huge] }, {}, { pluginRoot: root, pluginData: root, stdoutMax: 64 }),
    error => error.code === 'output-limit',
  )
  rmSync(root, { recursive: true, force: true })
})

test('combine results: deny wins over allow and additional_context is aggregated', () => {
  assert.deepEqual(
    combineHookResults('PreToolUse', [
      { kind: 'object', value: { decision: 'allow' } },
      { kind: 'object', value: { decision: 'deny', reason: 'blocked' } },
      { kind: 'empty' },
      { kind: 'failure' },
    ]),
    { decision: 'deny', reasons: ['blocked'], reason: 'blocked' },
  )
  assert.deepEqual(
    combineHookResults('PreToolUse', [{ kind: 'object', value: { decision: 'allow' } }]),
    { decision: 'allow' },
  )
  assert.deepEqual(
    combineHookResults('SessionStart', [
      { kind: 'object', value: { additional_context: 'a' } },
      { kind: 'object', value: { additional_context: 'b' } },
    ]),
    { additional_context: ['a', 'b'] },
  )
  assert.deepEqual(
    combineHookResults('UserPromptSubmit', [
      { kind: 'object', value: { additional_context: 'ctx' } },
      { kind: 'object', value: { decision: 'deny', reason: 'nope' } },
    ]),
    { decision: 'deny', reasons: ['nope'], reason: 'nope' },
  )
  assert.deepEqual(
    combineHookResults('PostToolUse', [{ kind: 'object', value: { additional_context: 'after' } }]),
    { additional_context: ['after'] },
  )
  assert.deepEqual(
    combineHookResults('Stop', [{ kind: 'object', value: { decision: 'continue', reason: 'more' } }]),
    { decision: 'continue', reasons: ['more'], reason: 'more' },
  )
})

test('tool_profile maps mcp, shell, file, and web tools by defined operation', () => {
  assert.deepEqual(
    toolProfileFor('mcp__demo__echo', { text: 'hi' }),
    { name: 'mcp', input: { name: 'echo', arguments: { text: 'hi' } } },
  )
  assert.deepEqual(
    toolProfileFor('bash', { command: 'ls' }),
    { name: 'shell', input: { command: 'ls' } },
  )
  assert.deepEqual(
    toolProfileFor('read', { file_path: '/tmp/a.txt' }, { cwd: '/work' }),
    { name: 'file.read', input: { path: '/tmp/a.txt' } },
  )
  assert.deepEqual(
    toolProfileFor('write', { path: 'out.txt' }, { cwd: '/work' }),
    { name: 'file.modify', input: { operations: [{ kind: 'write', path: '/work/out.txt' }] } },
  )
  assert.deepEqual(
    toolProfileFor('edit', { file_path: '/tmp/a.txt' }),
    { name: 'file.modify', input: { operations: [{ kind: 'edit', path: '/tmp/a.txt' }] } },
  )
  assert.deepEqual(
    toolProfileFor('web_fetch', { url: 'https://example.com/' }),
    { name: 'web.fetch', input: { url: 'https://example.com/' } },
  )
  assert.deepEqual(
    toolProfileFor('web_search', { query: 'agent plugins' }),
    { name: 'web.search', input: { queries: ['agent plugins'] } },
  )
  assert.equal(toolProfileFor('apply_patch', { patch: 'x' }), undefined)
  const after = toolProfileAfter('bash', { command: 'ls' }, { output: 'ok', exit_code: 0 })
  assert.equal(after.result.exit_code, 0)
  assert.equal(after.result.output, 'ok')
})

test('portable hooks fire on all five events for model Bots and skip local CLI/ACP Bots', async () => {
  const pluginData = tempDir('dsb-ap-rt-')
  const seen = []
  const record = {
    name: 'hooks-plugin',
    root: pluginData,
    pluginData,
    hooks: {
      SessionStart: [{ command: 'node', args: ['s'] }],
      UserPromptSubmit: [{ command: 'node', args: ['u'] }],
      PreToolUse: [{ command: 'node', args: ['pre'] }],
      PostToolUse: [{ command: 'node', args: ['post'] }],
      Stop: [{ command: 'node', args: ['stop'] }],
    },
  }
  const runtime = createHookRuntime({
    packagesOf: () => [record],
    enabledOf: () => true,
    invoke: async (handler, input) => {
      seen.push({ event: input.hook_event_name, input })
      if (input.hook_event_name === 'SessionStart') return { kind: 'object', value: { additional_context: 'start' } }
      if (input.hook_event_name === 'UserPromptSubmit') return { kind: 'object', value: { additional_context: 'prompt' } }
      if (input.hook_event_name === 'PreToolUse') return { kind: 'object', value: { decision: 'allow' } }
      if (input.hook_event_name === 'PostToolUse') return { kind: 'object', value: { additional_context: 'after' } }
      if (input.hook_event_name === 'Stop') return { kind: 'empty' }
      return { kind: 'empty' }
    },
  })
  const sessionId = 'sess-1'
  const rt = rtFor(sessionId)
  const agent = { session: { id: sessionId }, followup() {} }
  await runtime.onCreated({ agent, rt })
  const messages = [{ id: 'u1', source: { kind: 'user' }, content: 'hello' }]
  let nextCalled = false
  const preStep = await runtime.onPreStep({
    agent,
    messages,
    next: async () => {
      nextCalled = true
      return { kind: 'enter', messages }
    },
    rt,
  })
  assert.equal(nextCalled, true)
  assert.ok(preStep.messages.some(message => message.source?.kind === 'ds-bot-agent-plugin'))

  let toolNext = 0
  const pre = await runtime.onPreToolUse({
    exec: { agent: { id: sessionId, session: { id: sessionId } }, name: 'bash', arguments: { command: 'ls' }, callId: 'c1' },
    next: async () => {
      toolNext += 1
      return { kind: 'allow' }
    },
    rt,
  })
  assert.equal(pre.kind, 'allow')
  assert.equal(toolNext, 1)
  await runtime.onPostToolUse({
    exec: { agent: { id: sessionId, session: { id: sessionId } }, name: 'bash', arguments: { command: 'ls' }, callId: 'c1' },
    result: { output: 'ok', exit_code: 0 },
    next: async () => ({ ok: true }),
    rt,
  })
  await runtime.onTurnStopping({ agent, rt })
  assert.deepEqual(seen.map(item => item.event), [
    'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop',
  ])
  assert.equal(seen.find(item => item.event === 'PreToolUse').input.tool_profile.name, 'shell')

  const localRt = rtFor(sessionId, { local: true })
  const localSeen = []
  const localRuntime = createHookRuntime({
    packagesOf: () => [record],
    enabledOf: () => true,
    invoke: async (handler, input) => { localSeen.push(input.hook_event_name); return { kind: 'empty' } },
  })
  let localNext = 0
  await localRuntime.onPreToolUse({
    exec: { agent: { id: sessionId }, name: 'bash', arguments: { command: 'ls' } },
    next: async () => { localNext += 1; return { kind: 'allow' } },
    rt: localRt,
  })
  assert.equal(localNext, 1)
  assert.deepEqual(localSeen, [])
  assert.equal(isModelBotSession(localRt, sessionId), false)
  rmSync(pluginData, { recursive: true, force: true })
})

test('PreToolUse deny blocks the tool; allow still calls next so DS Bot checks run', async () => {
  const pluginData = tempDir('dsb-ap-deny-')
  const record = {
    name: 'deny-plugin',
    root: pluginData,
    pluginData,
    hooks: { PreToolUse: [{ command: 'node', args: [] }] },
  }
  const denyRuntime = createHookRuntime({
    packagesOf: () => [record],
    enabledOf: () => true,
    invoke: async () => ({ kind: 'object', value: { decision: 'deny', reason: 'nope' } }),
  })
  let next = 0
  const denied = await denyRuntime.onPreToolUse({
    exec: { agent: { id: 's' }, name: 'bash', arguments: { command: 'rm' }, callId: '1' },
    next: async () => { next += 1; return { kind: 'allow' } },
    rt: rtFor('s'),
  })
  assert.deepEqual(denied, { kind: 'deny', reason: 'nope' })
  assert.equal(next, 0)

  const allowRuntime = createHookRuntime({
    packagesOf: () => [record],
    enabledOf: () => true,
    invoke: async () => ({ kind: 'object', value: { decision: 'allow' } }),
  })
  const allowed = await allowRuntime.onPreToolUse({
    exec: { agent: { id: 's' }, name: 'bash', arguments: { command: 'ls' }, callId: '2' },
    next: async () => { next += 1; return { kind: 'allow', from: 'host' } },
    rt: rtFor('s'),
  })
  assert.equal(next, 1)
  assert.equal(allowed.from, 'host')
  rmSync(pluginData, { recursive: true, force: true })
})

test('Stop continuations stop after the cap', async () => {
  const pluginData = tempDir('dsb-ap-stop-')
  const followups = []
  const record = {
    name: 'stop-plugin',
    root: pluginData,
    pluginData,
    hooks: { Stop: [{ command: 'node', args: [] }] },
  }
  const runtime = createHookRuntime({
    packagesOf: () => [record],
    enabledOf: () => true,
    continuationCap: STOP_CONTINUATION_CAP,
    invoke: async () => ({ kind: 'object', value: { decision: 'continue', reason: 'again' } }),
  })
  const sessionId = 's-stop'
  const agent = { session: { id: sessionId }, followup: (message) => followups.push(message) }
  const rt = rtFor(sessionId)
  for (let i = 0; i < STOP_CONTINUATION_CAP + 3; i += 1) {
    await runtime.onTurnStopping({ agent, rt })
  }
  assert.equal(followups.length, STOP_CONTINUATION_CAP)
  rmSync(pluginData, { recursive: true, force: true })
})

test('invokeHook uses a fresh process each call', async () => {
  let spawns = 0
  const fake = new EventEmitter()
  fake.stdout = new EventEmitter()
  fake.stderr = new EventEmitter()
  fake.stdin = { on() {}, end() { queueMicrotask(() => { fake.emit('close', 0) }) } }
  fake.kill = () => {}
  await invokeHook(
    { command: 'node', args: [] },
    { hook_event_name: 'Stop', session_id: 's', cwd: '/w', continuation_active: false },
    {
      pluginRoot: '/p',
      pluginData: '/d',
      spawnImpl: () => {
        spawns += 1
        const child = new EventEmitter()
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.stdin = { on() {}, end() { queueMicrotask(() => child.emit('close', 0)) } }
        child.kill = () => {}
        return child
      },
    },
  )
  await invokeHook(
    { command: 'node', args: [] },
    { hook_event_name: 'Stop', session_id: 's', cwd: '/w', continuation_active: false },
    {
      pluginRoot: '/p',
      pluginData: '/d',
      spawnImpl: () => {
        spawns += 1
        const child = new EventEmitter()
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.stdin = { on() {}, end() { queueMicrotask(() => child.emit('close', 0)) } }
        child.kill = () => {}
        return child
      },
    },
  )
  assert.equal(spawns, 2)
  void fake
})
