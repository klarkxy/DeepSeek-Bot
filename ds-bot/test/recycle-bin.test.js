import assert from 'node:assert/strict'
import { chmodSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { classifyCommand, install, literalAbsolute, parsePatchOperations, rootedDeleteEntry, splitPatchDeletes, validateOps } from '../src/host/recycle-bin.js'

import { constants } from 'node:os'
import * as bashTool from '@deepseek-ai/dsh-tool-bash'
import * as pwshTool from '@deepseek-ai/dsh-tool-pwsh'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

function assertShellOutput(plugin, value) {
  let schema
  plugin.apply({
    shell: {}, get() {}, inject() {},
    systemPrompt: { section() {}, getSectionOrder() {} },
    tools: { register(tool) { schema = tool.output.schema } },
  })
  assert.ok(schema)
  assert.deepEqual(validateJsonSchemaValue(schema, value), [])
}

function harness({ enabled = true, bot = true, extras = [], home, sessionFolder, approval, sandboxPolicy, readOnly, inScheduledCheck, outcome = 'allowed-once', localAgent = false, extraDirsOfSession, readSessionHeader, resolveAgent, isLocalAgentSession, platform, guarded, pastOwners, taskOwners, state } = {}) {
  if (home === undefined) home = mkdtempSync(join(tmpdir(), 'ds-bot-trash-'))
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const listeners = []
  const sections = []
  const services = new Map()
  services.set('approval', approval ?? { request: async () => outcome })
  if (sandboxPolicy !== undefined) services.set('sandboxPolicy', sandboxPolicy)
  let disposeAgent
  const ctx = {
    on(name, listener) {
      if (name === 'tools/execute') listeners.push(listener)
      if (name === 'agent/disposed') disposeAgent = listener
    },
    effect(run) { run() },
    systemPrompt: { section(spec) { sections.push(spec) } },
    get(name) { return services.get(name) },
  }
  const asked = []
  const rt = {
    ctx,
    config: { recycleBin: enabled },
    home,
    guarded,
    pastOwners,
    ...(taskOwners !== undefined ? { taskOwners } : {}),
    state,
    isBotSession: id => bot === true && id === 'sess',
    isLocalAgentSession: isLocalAgentSession ?? (() => localAgent === true),
    sessionFolder: sessionFolder ?? (() => workspace),
    extraDirsOfSession: extraDirsOfSession ?? (() => extras),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(inScheduledCheck !== undefined ? { inScheduledCheck } : {}),
    ...(readSessionHeader !== undefined ? { readSessionHeader } : {}),
    ...(resolveAgent !== undefined ? { resolveAgent } : {}),
    requestActionApproval: async (request, evidence, options) => {
      asked.push({ request, evidence, options })
      return typeof outcome === 'function' ? outcome() : outcome
    },
  }
  install(rt, { platform })
  return {
    home,
    workspace,
    asked,
    sections,
    run: listeners[0],
    services,
    disposeAgent,
    stop: () => {
      try {
        rmSync(realpathSync(home), { recursive: true, force: true, maxRetries: 5 })
      } catch {
        // already gone
      }
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

function execOf(name, workspace, args, headerCwd = workspace) {
  return {
    name,
    arguments: args,
    agent: { id: 'sess', session: { id: 'sess', header: { cwd: headerCwd } } },
  }
}

function trashPayloads(home) {
  const root = join(home, 'trash')
  if (!existsSync(root)) return []
  const found = []
  for (const stamp of readdirSync(root)) {
    const payload = join(root, stamp, 'payload')
    if (!existsSync(payload)) continue
    for (const name of readdirSync(payload)) {
      found.push({
        path: join(payload, name),
        entry: JSON.parse(readFileSync(join(root, stamp, 'entry.json'), 'utf8')),
      })
    }
  }
  return found
}

test('classifyCommand moves an explicit rm and refuses what it cannot read', () => {
  assert.equal(classifyCommand('rm notes.txt').action, 'trash')
  assert.equal(classifyCommand('sudo rm -rf -- notes.txt').action, 'trash')
  assert.equal(classifyCommand("bash -c 'rm notes.txt'").action, 'trash')
  assert.equal(classifyCommand('echo hi').action, 'passthrough')
  assert.equal(classifyCommand('git rm --cached notes.txt').action, 'passthrough')
  assert.equal(classifyCommand('rm *.txt').action, 'refuse')
  assert.equal(classifyCommand('rm notes.txt && echo hi').action, 'refuse')
  assert.equal(classifyCommand('find . -delete').action, 'refuse')
  assert.equal(classifyCommand('git clean -fd').action, 'refuse')
  assert.equal(classifyCommand('git rm notes.txt').action, 'refuse')
  assert.equal(classifyCommand('python -c "import os; os.remove(\'notes.txt\')"').action, 'refuse')
  assert.equal(classifyCommand('Remove-Item -LiteralPath notes.txt', { tool: 'pwsh' }).action, 'trash')
})

test('splitPatchDeletes keeps every section except Delete File', () => {
  const split = splitPatchDeletes('*** Begin Patch\n*** Update File: keep.txt\n@@\n-a\n+b\n*** Delete File: notes.txt\n*** End Patch')
  assert.deepEqual(split.deletes, ['notes.txt'])
  assert.equal(split.hasOtherOps, true)
  assert.equal(split.input.includes('Delete File'), false)
  assert.equal(split.input.includes('Update File: keep.txt'), true)
  const only = splitPatchDeletes('*** Begin Patch\n*** Delete File: notes.txt\n*** End Patch')
  assert.equal(only.hasOtherOps, false)
})

test('splitPatchDeletes never reads a hunk line quoting a Delete File header', () => {
  const input = '*** Begin Patch\n*** Update File: docs.md\n@@\n example intro\n *** Delete File: foo.txt\n+new line\n*** End Patch'
  const split = splitPatchDeletes(input)
  assert.deepEqual(split.deletes, [])
  assert.equal(split.input, input)
  const added = '*** Begin Patch\n*** Add File: sample.txt\n+*** Delete File: foo.txt\n*** End Patch'
  assert.deepEqual(splitPatchDeletes(added).deletes, [])
  const removed = '*** Begin Patch\n*** Update File: sample.txt\n@@\n-*** Delete File: foo.txt\n*** End Patch'
  assert.deepEqual(splitPatchDeletes(removed).deletes, [])
})

test('classifyCommand keeps quoted names and refuses deletes hidden in groups, loops, or env wrappers', () => {
  assert.equal(classifyCommand('(rm notes.txt)').action, 'trash')
  assert.equal(classifyCommand('{ rm notes.txt; }').action, 'trash')
  assert.equal(classifyCommand('( (rm notes.txt) )').action, 'trash')
  assert.equal(classifyCommand('! rm notes.txt').action, 'refuse')
  assert.equal(classifyCommand('! (rm notes.txt)').action, 'refuse')
  assert.equal(classifyCommand('if rm a.txt; then rm b.txt; fi').action, 'refuse')
  const quoted = classifyCommand('rm -rf -- "backup (2026)"')
  assert.equal(quoted.action, 'trash')
  assert.deepEqual(quoted.ops[0].paths, ['backup (2026)'])
  assert.deepEqual(classifyCommand("rm -rf -- 'backup (2026)'").ops[0].paths, ['backup (2026)'])
  assert.deepEqual(classifyCommand('rm file{1}.txt').ops[0].paths, ['file{1}.txt'])
  assert.equal(classifyCommand('# cleanup\nrm -rf notes.txt').action, 'trash')
  assert.equal(classifyCommand('echo start\nrm notes.txt').action, 'refuse')
  assert.equal(classifyCommand('if [ -f a.txt ]; then rm a.txt; fi').action, 'refuse')
  assert.equal(classifyCommand('if [ -f x ]; then (rm x); fi').action, 'refuse')
  assert.equal(classifyCommand('case x in x) rm x ;; esac').action, 'refuse')
  assert.equal(classifyCommand('fn() { rm x; }; fn').action, 'refuse')
  assert.equal(classifyCommand('for f in a.txt b.txt; do rm "$f"; done').action, 'refuse')
  assert.equal(classifyCommand('for f in a.txt b.txt; do rm a.txt; done').action, 'refuse')
  assert.equal(classifyCommand('for f in x; do (rm x); done').action, 'refuse')
  assert.equal(classifyCommand('while read f; do rm "$f"; done < list.txt').action, 'refuse')
  assert.equal(classifyCommand('for f in a.txt; do "$f"; done').action, 'refuse')
  assert.equal(classifyCommand('for f in a.txt; do echo "$f"; done').action, 'passthrough')
  assert.equal(classifyCommand('while [ -f a.txt ]; do echo hi; done').action, 'passthrough')
  assert.equal(classifyCommand('env -C sub rm notes.txt').action, 'refuse')
  assert.equal(classifyCommand('env --chdir sub rm notes.txt').action, 'refuse')
  assert.equal(classifyCommand('env -S "rm -rf notes.txt"').action, 'refuse')
  assert.equal(classifyCommand('env --split-string "rm notes.txt"').action, 'refuse')
  assert.equal(classifyCommand('env -C sub echo hi').action, 'passthrough')
  assert.equal(classifyCommand('env FOO=1 rm notes.txt').action, 'trash')
  assert.equal(classifyCommand('if (Test-Path x) { Remove-Item x }', { tool: 'pwsh' }).action, 'refuse')
  assert.equal(classifyCommand('{ Remove-Item -LiteralPath notes.txt }', { tool: 'pwsh' }).action, 'trash')
})

test('a patch without an envelope is not trashed when parsePatch is unavailable', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  let called = false
  const missingBegin = await env.run(execOf('apply_patch', env.workspace, {
    input: '*** Delete File: notes.txt\n*** End Patch',
  }), async () => {
    called = true
    return { isError: true, error: { message: 'Invalid patch' }, content: [{ type: 'text', text: 'Error: Invalid patch' }] }
  })
  assert.equal(called, true)
  assert.equal(missingBegin.isError, true)
  assert.equal(existsSync(file), true)
  assert.deepEqual(trashPayloads(env.home), [])
  const valid = '*** Begin Patch\n*** Delete File: notes.txt\n*** End Patch'
  assert.equal(parsePatchOperations(valid, null), undefined)
  assert.equal(parsePatchOperations(`\n${valid}\n`, null), undefined)
  assert.equal(parsePatchOperations('*** Begin Patch   \n*** Delete File: notes.txt\n*** End Patch', null), undefined)
  assert.equal(parsePatchOperations('*** Begin Patch\n*** Delete File: notes.txt', null), null)
  assert.equal(parsePatchOperations('*** Delete File: notes.txt\n*** End Patch', null), null)
  assert.equal(parsePatchOperations('*** Begin Patch\n*** End Patch', null), null)
  assert.equal(parsePatchOperations('*** Begin Patch\n   \n*** End Patch', null), null)
})

test('a malformed apply_patch input is left for apply_patch to reject', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  let called = false
  const result = await env.run(execOf('apply_patch', env.workspace, {
    input: '*** Begin Patch\n*** Delete File: notes.txt',
  }), async () => {
    called = true
    return { isError: true, error: { message: 'Invalid patch' }, content: [{ type: 'text', text: 'Error: Invalid patch' }] }
  })
  assert.equal(called, true)
  assert.equal(result.isError, true)
  assert.equal(existsSync(file), true)
  assert.deepEqual(trashPayloads(env.home), [])
})

test('a mixed apply_patch is refused without moving files or passing through', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const input = '*** Begin Patch\n*** Update File: keep.txt\n@@\n-a\n+b\n*** Delete File: notes.txt\n*** End Patch'
  const result = await env.run(execOf('apply_patch', env.workspace, { input }), async () => assert.fail('patch was delegated'))
  assert.equal(result.isError, true)
  assert.match(result.error.message, /separate patch/)
  assert.equal(readFileSync(file, 'utf8'), 'hello')
  assert.deepEqual(trashPayloads(env.home), [])
})

test('an enabled recycle bin does not move anything in a read-only window', async t => {
  for (const ro of [
    { readOnly: () => 'Another DS Bot window holds the team' },
    { inScheduledCheck: () => true },
    { sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) } },
  ]) {
    const env = harness(ro)
    t.after(env.stop)
    const file = join(env.workspace, 'notes.txt')
    writeFileSync(file, 'hello')
    for (const [name, args] of [
      ['bash', { command: 'rm notes.txt' }],
      ['apply_patch', { input: '*** Begin Patch\n*** Delete File: notes.txt\n*** End Patch' }],
    ]) {
      for (const sandbox_permissions of [undefined, 'danger-full-access']) {
        let called = false
        const result = await env.run(execOf(name, env.workspace, { ...args, sandbox_permissions }), async () => { called = true })
        assert.equal(called, false)
        assert.equal(result.isError, true)
        assert.equal(readFileSync(file, 'utf8'), 'hello')
      }
    }
    assert.deepEqual(trashPayloads(env.home), [])
    rmSync(file, { force: true })
  }
})

test('an enabled recycle bin resolves relative deletes against the live session folder', async t => {
  const env = harness()
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  mkdirSync(sub)
  const file = join(sub, 'notes.txt')
  writeFileSync(file, 'hello')
  // session.header.cwd still names the original workspace while the live
  // session folder moved into the subfolder.
  const sessionFolder = () => sub
  const dynamic = harness({ home: env.home, sessionFolder })
  const result = await dynamic.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
})

test('an enabled recycle bin still accepts absolute deletes of the workspace after the session moved into a subfolder', async t => {
  const env = harness()
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  mkdirSync(sub)
  const top = join(env.workspace, 'top.txt')
  writeFileSync(top, 'hello')
  const sessionFolder = () => sub
  const dynamic = harness({ home: env.home, sessionFolder })
  const result = await dynamic.run(execOf('bash', env.workspace, { command: `rm ${top.replace(/\\/g, '/')}` }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(top), false)
})

test('an enabled recycle bin refuses a relative delete through terminal_send', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const relative = await env.run(execOf('terminal_send', env.workspace, { text: 'rm notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(relative.isError, true)
  assert.equal(relative.value, undefined)
  assert.equal(existsSync(file), true)
  assert.match(relative.error.message, /current directory/)
  const absolute = await env.run(execOf('terminal_send', env.workspace, { text: `rm ${file.replace(/\\/g, '/')}` }), async () => { throw new Error('ran') })
  assert.equal(absolute.isError, true)
  assert.equal(existsSync(file), true)
})

test('a turned-off recycle bin still deletes through the tool', async t => {
  const env = harness({ enabled: false })
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  let called = false
  const result = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => {
    called = true
    rmSync(file)
    return { isError: false, value: { removed: true } }
  })
  assert.equal(called, true)
  assert.equal(result.value.removed, true)
  assert.equal(existsSync(file), false)
  assert.deepEqual(trashPayloads(env.home), [])
})

test('an enabled recycle bin moves an rm into the trash and does not run the tool', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  let called = false
  const result = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
  const [kept] = trashPayloads(env.home)
  assert.equal(readFileSync(kept.path, 'utf8'), 'hello')
  assert.equal(kept.entry.from, file)
  assert.equal(kept.entry.tool, 'bash')
})

test('an enabled recycle bin moves a directory for rm -r and refuses rm of a directory', async t => {
  const env = harness()
  t.after(env.stop)
  const dir = join(env.workspace, 'logs')
  mkdirSync(dir)
  writeFileSync(join(dir, 'today.txt'), 'x')
  const refused = await env.run(execOf('bash', env.workspace, { command: 'rm logs' }), async () => { throw new Error('ran') })
  assert.equal(refused.isError, true)
  assert.equal(existsSync(join(dir, 'today.txt')), true)
  const moved = await env.run(execOf('bash', env.workspace, { command: 'rm -r logs' }), async () => { throw new Error('ran') })
  assert.equal(moved.isError, false)
  assert.equal(existsSync(dir), false)
  const [kept] = trashPayloads(env.home)
  assert.equal(readFileSync(join(kept.path, 'today.txt'), 'utf8'), 'x')
})

test('an enabled recycle bin refuses a delete outside the working folder', async t => {
  const env = harness()
  t.after(env.stop)
  const outside = join(env.home, 'outside.txt')
  writeFileSync(outside, 'keep')
  let called = false
  const result = await env.run(execOf('bash', env.workspace, { command: `rm ${outside}` }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(result.isError, true)
  assert.equal(existsSync(outside), true)
  assert.equal(readFileSync(outside, 'utf8'), 'keep')
})

test('an enabled recycle bin refuses a wildcard and a mixed command', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const wildcard = await env.run(execOf('bash', env.workspace, { command: 'rm *.txt' }), async () => { throw new Error('ran') })
  assert.equal(wildcard.isError, true)
  assert.equal(existsSync(file), true)
  const mixed = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt && echo hi' }), async () => { throw new Error('ran') })
  assert.equal(mixed.isError, true)
  assert.equal(existsSync(file), true)
})

test('an enabled recycle bin moves a PowerShell Remove-Item', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await env.run(execOf('pwsh', env.workspace, { command: 'Remove-Item -LiteralPath notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
})

test('an enabled recycle bin rejects mixed patches without rewriting the arguments', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const call = execOf('apply_patch', env.workspace, {
    input: '*** Begin Patch\n*** Update File: keep.txt\n@@\n-a\n+b\n*** Delete File: notes.txt\n*** End Patch',
  })
  const result = await env.run(call, async () => assert.fail('patch was delegated'))
  const seen = call.arguments.input
  assert.equal(existsSync(file), true)
  assert.equal(seen.includes('Delete File'), true)
  assert.equal(seen.includes('Update File: keep.txt'), true)
  assert.equal(result.content.at(-1).text.includes('recycle bin'), true)
  assert.deepEqual(trashPayloads(env.home), [])
})

test('a delete-only apply_patch does not call the tool once the file is in the trash', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  let called = false
  const result = await env.run(execOf('apply_patch', env.workspace, {
    input: '*** Begin Patch\n*** Delete File: notes.txt\n*** End Patch',
  }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
})

test('an enabled recycle bin leaves a command that does not delete on the tool', async t => {
  const env = harness()
  t.after(env.stop)
  let called = false
  await env.run(execOf('bash', env.workspace, { command: 'echo hi' }), async () => { called = true; return { isError: false } })
  assert.equal(called, true)
  await env.run(execOf('write', env.workspace, { file_path: 'notes.txt' }), async () => { called = 'write'; return { isError: false } })
  assert.equal(called, 'write')
})

test('a session that is not a Bot still deletes when the recycle bin is on', async t => {
  const env = harness({ bot: false })
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  let called = false
  await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => {
    called = true
    rmSync(file)
    return { isError: false }
  })
  assert.equal(called, true)
  assert.equal(existsSync(file), false)
  assert.deepEqual(trashPayloads(env.home), [])
})

test('an enabled recycle bin refuses a second delete when the trash root is reached through a symlink', async t => {
  const realHome = mkdtempSync(join(tmpdir(), 'ds-bot-trash-'))
  const linkDir = mkdtempSync(join(tmpdir(), 'ds-bot-trash-link-'))
  const home = join(linkDir, 'home')
  symlinkSync(realHome, home, 'junction')
  assert.notEqual(home, realpathSync(home))
  const env = harness({ home })
  t.after(() => {
    env.stop()
    rmSync(linkDir, { recursive: true, force: true, maxRetries: 5 })
  })
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const moved = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(moved.isError, false)
  const [kept] = trashPayloads(env.home)
  assert.equal(readFileSync(kept.path, 'utf8'), 'hello')
  const realPayload = realpathSync(kept.path).replace(/\\/g, '/')
  const again = await env.run(execOf('bash', env.workspace, { command: `rm ${realPayload}` }), async () => { throw new Error('ran') })
  assert.equal(again.isError, true)
  assert.match(String(again.content?.[0]?.text ?? ''), /already in the recycle bin/)
  assert.equal(existsSync(realPayload), true)
  assert.equal(readFileSync(realPayload, 'utf8'), 'hello')
})

test('an enabled recycle bin does not treat a tool workdir or cwd as an allowed root', async t => {
  const env = harness()
  t.after(env.stop)
  const secret = join(env.home, 'secret.txt')
  writeFileSync(secret, 'keep')
  for (const args of [
    { command: 'rm secret.txt', workdir: env.home },
    { command: 'rm secret.txt', cwd: env.home },
    { command: `rm ${secret}`, workdir: env.home },
  ]) {
    const result = await env.run(execOf('bash', env.workspace, args), async () => { throw new Error('ran') })
    assert.equal(result.isError, true, JSON.stringify(args))
    assert.equal(existsSync(secret), true)
    assert.equal(readFileSync(secret, 'utf8'), 'keep')
  }
  assert.deepEqual(trashPayloads(env.home), [])
})

test('an enabled recycle bin still moves a relative rm from a workdir inside the working folder', async t => {
  const env = harness()
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  mkdirSync(sub)
  const file = join(sub, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt', workdir: sub }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
})

test('an enabled recycle bin moves a delete from an extra folder after the user approves it', async t => {
  const extra = mkdtempSync(join(tmpdir(), 'ds-bot-extra-'))
  t.after(() => rmSync(extra, { recursive: true, force: true, maxRetries: 5 }))
  const env = harness({ extras: [extra] })
  t.after(env.stop)
  const file = join(extra, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await env.run(execOf('bash', env.workspace, { command: `rm ${file.replace(/\\/g, '/')}` }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
  assert.equal(env.asked.length, 1)
  assert.deepEqual(env.asked[0].evidence.paths, [file])
  assert.deepEqual(env.asked[0].options, { allowFullAccess: true })
})

test('an enabled recycle bin does not move a delete from an extra folder the user rejects', async t => {
  const extra = mkdtempSync(join(tmpdir(), 'ds-bot-extra-'))
  t.after(() => rmSync(extra, { recursive: true, force: true, maxRetries: 5 }))
  const env = harness({ extras: [extra], outcome: 'rejected' })
  t.after(env.stop)
  const file = join(extra, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await env.run(execOf('bash', env.workspace, { command: `rm ${file.replace(/\\/g, '/')}` }), async () => { throw new Error('ran') })
  assert.equal(result.isError, true)
  assert.equal(existsSync(file), true)
  assert.deepEqual(trashPayloads(env.home), [])
})

test('an enabled recycle bin falls back to the session header cwd when there is no session folder', async t => {
  const env = harness({ sessionFolder: () => undefined })
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
})

test('splitPatchDeletes strips an indented Delete File and keeps an indented Add File', () => {
  const indentedDelete = '*** Begin Patch\n*** Add File: keep.txt\n+hello\n  *** Delete File: notes.txt\n*** End Patch'
  const deleted = splitPatchDeletes(indentedDelete)
  assert.deepEqual(deleted.deletes, ['notes.txt'])
  assert.equal(deleted.stripped, 1)
  assert.equal(deleted.hasOtherOps, true)
  assert.equal(deleted.input.includes('*** Delete File:'), false)
  assert.equal(deleted.input.includes('*** Add File: keep.txt'), true)
  const indentedAdd = '*** Begin Patch\n  *** Add File: keep.txt\n+hello\n*** Delete File: notes.txt\n*** End Patch'
  const added = splitPatchDeletes(indentedAdd)
  assert.equal(added.hasOtherOps, true)
  assert.deepEqual(added.deletes, ['notes.txt'])
  assert.equal(added.stripped, added.deletes.length)
  assert.equal(added.input.includes('Add File: keep.txt'), true)
  const disagreed = splitPatchDeletes('*** Begin Patch\n*** Delete File: a.txt\n*** End Patch', [
    { kind: 'delete', path: 'a.txt' },
    { kind: 'delete', path: 'b.txt' },
  ])
  assert.equal(disagreed.stripped, 1)
  assert.deepEqual(disagreed.deletes, ['a.txt', 'b.txt'])
  assert.notEqual(disagreed.stripped, disagreed.deletes.length)
})

test('indented headers do not allow a mixed apply_patch', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const input = '*** Begin Patch\n*** Add File: keep.txt\n+hello\n  *** Delete File: notes.txt\n*** End Patch'
  const call = execOf('apply_patch', env.workspace, { input })
  const mixed = await env.run(call, async () => assert.fail('patch was delegated'))
  assert.equal(mixed.isError, true)
  assert.equal(existsSync(file), true)
  assert.equal(call.arguments.input.includes('*** Delete File:'), true)
  assert.equal(call.arguments.input.includes('Add File: keep.txt'), true)
  const onlyAdd = '*** Begin Patch\n  *** Add File: keep.txt\n+hello\n*** End Patch'
  let called = false
  const kept = execOf('apply_patch', env.workspace, { input: onlyAdd })
  await env.run(kept, async () => { called = true; return { isError: false, content: [{ type: 'text', text: 'patched' }] } })
  assert.equal(called, true, 'an indented Add File is still applied')
  assert.equal(kept.arguments.input.includes('Add File: keep.txt'), true)
  assert.equal(existsSync(file), true)
})

test('a comment line and a quoted parenthesis name move the real file', async t => {
  const env = harness()
  t.after(env.stop)
  const notes = join(env.workspace, 'notes.txt')
  writeFileSync(notes, 'hello')
  let called = false
  const commented = await env.run(execOf('bash', env.workspace, { command: '# cleanup\nrm -rf notes.txt' }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(commented.isError, false)
  assert.equal(existsSync(notes), false)
  writeFileSync(notes, 'hello')
  const mixed = await env.run(execOf('bash', env.workspace, { command: 'echo start\nrm notes.txt' }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(mixed.isError, true)
  assert.equal(existsSync(notes), true)
  const real = join(env.workspace, 'backup (2026)')
  const decoy = join(env.workspace, 'backup (2026')
  writeFileSync(real, 'real')
  writeFileSync(decoy, 'decoy')
  const quoted = await env.run(execOf('bash', env.workspace, { command: 'rm -rf -- "backup (2026)"' }), async () => { throw new Error('ran') })
  assert.equal(quoted.isError, false)
  assert.equal(existsSync(real), false)
  assert.equal(readFileSync(decoy, 'utf8'), 'decoy')
})

test('env -C and env -S around a delete are refused in place', async t => {
  const env = harness()
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  mkdirSync(sub)
  const parent = join(env.workspace, 'notes.txt')
  const child = join(sub, 'notes.txt')
  writeFileSync(parent, 'parent')
  writeFileSync(child, 'child')
  const chdir = await env.run(execOf('bash', env.workspace, { command: 'env -C sub rm notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(chdir.isError, true)
  assert.equal(readFileSync(parent, 'utf8'), 'parent')
  assert.equal(readFileSync(child, 'utf8'), 'child')
  const split = await env.run(execOf('bash', env.workspace, { command: 'env -S "rm -rf notes.txt"' }), async () => { throw new Error('ran') })
  assert.equal(split.isError, true)
  assert.equal(readFileSync(parent, 'utf8'), 'parent')
  assert.deepEqual(trashPayloads(env.home), [])
})

test('a read-only loop still runs, and a repeated or nested delete is moved once', async t => {
  const env = harness()
  t.after(env.stop)
  let called = false
  await env.run(execOf('bash', env.workspace, { command: 'for f in a.txt; do echo "$f"; done' }), async () => { called = true; return { isError: false } })
  assert.equal(called, true)
  const dup = join(env.workspace, 'dup.txt')
  writeFileSync(dup, 'x')
  const repeated = await env.run(execOf('bash', env.workspace, { command: 'rm -f dup.txt dup.txt' }), async () => { throw new Error('ran') })
  assert.equal(repeated.isError, false)
  assert.equal(existsSync(dup), false)
  assert.equal(trashPayloads(env.home).length, 1)
  const parent = join(env.workspace, 'parent')
  mkdirSync(parent)
  writeFileSync(join(parent, 'child'), 'x')
  const nested = await env.run(execOf('bash', env.workspace, { command: 'rm -rf parent parent/child' }), async () => { throw new Error('ran') })
  assert.equal(nested.isError, false)
  assert.equal(existsSync(parent), false)
  mkdirSync(parent)
  writeFileSync(join(parent, 'child'), 'x')
  const withoutForce = await env.run(execOf('bash', env.workspace, { command: 'rm -r parent parent/child' }), async () => { throw new Error('ran') })
  assert.equal(withoutForce.isError, false)
  assert.equal(existsSync(parent), false)
  writeFileSync(dup, 'x')
  const bare = await env.run(execOf('bash', env.workspace, { command: 'rm dup.txt dup.txt' }), async () => { throw new Error('ran') })
  assert.equal(bare.isError, true)
})

test('approval lists only paths outside the primary root and allows full access', async t => {
  const extra = mkdtempSync(join(tmpdir(), 'ds-bot-extra-'))
  t.after(() => rmSync(extra, { recursive: true, force: true, maxRetries: 5 }))
  const env = harness({ extras: [extra] })
  t.after(env.stop)
  const inside = join(env.workspace, 'in.txt')
  const outside = join(extra, 'out.txt')
  writeFileSync(inside, 'in')
  writeFileSync(outside, 'out')
  const command = `rm ${inside.replace(/\\/g, '/')} ${outside.replace(/\\/g, '/')}`
  const result = await env.run(execOf('bash', env.workspace, { command }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(inside), false)
  assert.equal(existsSync(outside), false)
  assert.equal(env.asked.length, 1)
  assert.deepEqual(env.asked[0].evidence.paths, [outside])
  assert.equal(env.asked[0].request.reason.includes(inside), false)
  assert.equal(env.asked[0].request.reason.includes(outside), true)
  assert.deepEqual(env.asked[0].options, { allowFullAccess: true })
})

test('a stale session header cwd is not the primary root when the workspace or a local agent folder is', async t => {
  let root
  const env = harness({ sandboxPolicy: { resolve: () => ({ workspaceRoot: root }) } })
  t.after(env.stop)
  root = env.workspace
  const team = join(env.home, 'team')
  mkdirSync(team)
  const old = join(team, 'old.txt')
  const notes = join(env.workspace, 'notes.txt')
  writeFileSync(old, 'old')
  writeFileSync(notes, 'hello')
  const moved = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }, team), async () => { throw new Error('ran') })
  assert.equal(moved.isError, false)
  assert.equal(env.asked.length, 0)
  assert.equal(existsSync(notes), false)
  const refused = await env.run(execOf('bash', env.workspace, { command: `rm ${old.replace(/\\/g, '/')}` }, team), async () => { throw new Error('ran') })
  assert.equal(refused.isError, true)
  assert.equal(readFileSync(old, 'utf8'), 'old')
  const local = harness({ home: env.home, localAgent: true })
  writeFileSync(notes, 'hello')
  const localMoved = await local.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }, team), async () => { throw new Error('ran') })
  assert.equal(localMoved.isError, false)
  assert.equal(local.asked.length, 0)
  const localRefused = await local.run(execOf('bash', env.workspace, { command: `rm ${old.replace(/\\/g, '/')}` }, team), async () => { throw new Error('ran') })
  assert.equal(localRefused.isError, true)
  assert.equal(readFileSync(old, 'utf8'), 'old')
})

test('classifyCommand keeps Windows paths, PowerShell switches, and nested deletes', () => {
  const win = classifyCommand('Remove-Item C:\\work\\sub\\notes.txt', { tool: 'pwsh' })
  assert.equal(win.action, 'trash')
  assert.deepEqual(win.ops[0].paths, ['C:\\work\\sub\\notes.txt'])
  assert.deepEqual(classifyCommand('Remove-Item "sub\\notes.txt"', { tool: 'pwsh' }).ops[0].paths, ['sub\\notes.txt'])
  assert.deepEqual(classifyCommand('del sub\\notes.txt', { tool: 'cmd' }).ops[0].paths, ['sub\\notes.txt'])
  assert.deepEqual(classifyCommand('rm -- "sub\\notes.txt"').ops[0].paths, ['sub\\notes.txt'])
  assert.deepEqual(classifyCommand('rm -- sub\\notes.txt').ops[0].paths, ['subnotes.txt'])
  assert.equal(classifyCommand('rm -- "sub\\$name"').action, 'refuse')
  const commented = classifyCommand('<# note #> Remove-Item notes.txt', { tool: 'pwsh' })
  assert.equal(commented.action, 'trash')
  assert.deepEqual(commented.ops[0].paths, ['notes.txt'])
  const verbose = classifyCommand('Remove-Item -Verbose a.txt b.txt', { tool: 'pwsh' })
  assert.equal(verbose.action, 'trash')
  assert.deepEqual(verbose.ops[0].paths, ['a.txt', 'b.txt'])
  assert.deepEqual(classifyCommand('Remove-Item -vb a.txt', { tool: 'pwsh' }).ops[0].paths, ['a.txt'])
  assert.deepEqual(classifyCommand('Remove-Item -Debug a.txt', { tool: 'pwsh' }).ops[0].paths, ['a.txt'])
  assert.deepEqual(classifyCommand('Remove-Item -db b.txt', { tool: 'pwsh' }).ops[0].paths, ['b.txt'])
  assert.deepEqual(classifyCommand('Remove-Item -ErrorAction Stop a.txt', { tool: 'pwsh' }).ops[0].paths, ['a.txt'])
  assert.equal(classifyCommand('bash -c "rm -rf $PWD/notes.txt"').action, 'refuse')
  assert.equal(classifyCommand('pwsh -Command "$p = \'notes.txt\'; Remove-Item $p"').action, 'refuse')
  assert.equal(classifyCommand('node -e "fs.rmSync(\\`notes.txt\\`)"').action, 'refuse')
  assert.equal(classifyCommand('perl -e "unlink $f"').action, 'refuse')
  assert.equal(classifyCommand('php -r "unlink($f);"').action, 'refuse')
  assert.equal(classifyCommand('srm "$PWD/notes.txt"').action, 'refuse')
  assert.equal(classifyCommand('wipe "$PWD/notes.txt"').action, 'refuse')
  assert.equal(classifyCommand('echo "$(rm notes.txt)"').action, 'refuse')
  assert.equal(classifyCommand('`rm notes.txt`').action, 'refuse')
  assert.equal(classifyCommand('$PYTHON -m pytest').action, 'refuse')
  assert.equal(classifyCommand('node -e "console.log(1)"').action, 'passthrough')
  assert.equal(classifyCommand('echo "$HOME"').action, 'passthrough')
})

test('classifyCommand refuses a delete hidden by quotes inside a substitution', () => {
  const nested = classifyCommand('echo "$(bash -c "rm -rf notes.txt")"')
  assert.equal(nested.action, 'refuse')
  assert.match(nested.reason, /command substitution contains a delete/)
  const spaced = classifyCommand('echo "$(rm -rf "sub dir/notes.txt")"')
  assert.equal(spaced.action, 'refuse')
  assert.match(spaced.reason, /command substitution contains a delete/)
  const quotedParen = classifyCommand('echo "$(echo \')\' && rm notes.txt)"')
  assert.equal(quotedParen.action, 'refuse')
  assert.match(quotedParen.reason, /command substitution contains a delete/)
  const powershell = classifyCommand('Write-Output "$(Remove-Item "sub dir\\notes.txt")"', { tool: 'pwsh' })
  assert.equal(powershell.action, 'refuse')
  assert.match(powershell.reason, /command substitution contains a delete/)
  const backtick = classifyCommand('echo "`rm -rf "notes.txt"`"')
  assert.equal(backtick.action, 'refuse')
  assert.match(backtick.reason, /command substitution contains a delete/)
  assert.equal(classifyCommand('echo "$(echo "hi")"').action, 'passthrough')
  assert.equal(classifyCommand('echo "$(echo \'hi\')"').action, 'passthrough')
  const openParen = classifyCommand('echo "$(echo hi"')
  assert.equal(openParen.action, 'refuse')
  assert.match(openParen.reason, /not closed/)
  const openTick = classifyCommand('echo "`rm notes.txt"')
  assert.equal(openTick.action, 'refuse')
  assert.match(openTick.reason, /not closed/)
})

test('classifyCommand reads case, comments, and nested quotes inside a substitution', () => {
  assert.equal(classifyCommand('echo "$(echo "$(echo ")")")"').action, 'passthrough')
  const caseDelete = classifyCommand('echo "$(case x in *) rm -rf notes.txt ;; esac)"')
  assert.equal(caseDelete.action, 'refuse')
  assert.match(caseDelete.reason, /command substitution contains a delete/)
  const caseLater = classifyCommand('echo "$(case x in a) echo esac ;; *) rm notes.txt ;; esac)"')
  assert.equal(caseLater.action, 'refuse')
  assert.match(caseLater.reason, /command substitution contains a delete/)
  const caseGroup = classifyCommand('echo "$(case x in (a) rm -rf notes.txt ;; esac)"')
  assert.equal(caseGroup.action, 'refuse')
  assert.match(caseGroup.reason, /command substitution contains a delete/)
  assert.equal(classifyCommand('echo "$(case x in *) echo hi ;; esac)"').action, 'passthrough')
  assert.equal(classifyCommand('echo "$(case x in (a) echo hi ;; esac)"').action, 'passthrough')
  const openCase = classifyCommand('echo "$(case x in *) rm -rf notes.txt ;;)"')
  assert.equal(openCase.action, 'refuse')
  assert.match(openCase.reason, /not closed/)
  const caseComment = classifyCommand('echo "$(case x in # )\n*) rm -rf notes.txt ;; esac)"')
  assert.equal(caseComment.action, 'refuse')
  assert.match(caseComment.reason, /command substitution contains a delete/)
  const line = classifyCommand('echo "$(# )\nrm -rf notes.txt)"')
  assert.equal(line.action, 'refuse')
  assert.match(line.reason, /command substitution contains a delete/)
  assert.equal(classifyCommand('echo "$(echo foo#bar)"').action, 'passthrough')
  const block = classifyCommand('echo "$(<# ) #> Remove-Item notes.txt)"', { tool: 'pwsh' })
  assert.equal(block.action, 'refuse')
  assert.match(block.reason, /command substitution contains a delete/)
  const openBlock = classifyCommand('echo "$(<# Remove-Item notes.txt)"', { tool: 'pwsh' })
  assert.equal(openBlock.action, 'refuse')
  assert.match(openBlock.reason, /not closed/)
})

test('classifyCommand reads case after a compound prefix and ANSI-C quotes', () => {
  const thenCase = classifyCommand('echo "$(if true; then case x in *) rm -rf notes.txt ;; esac; fi)"')
  assert.equal(thenCase.action, 'refuse')
  assert.match(thenCase.reason, /command substitution contains a delete/)
  const groupCase = classifyCommand('echo "$({ case x in *) rm -rf notes.txt ;; esac; })"')
  assert.equal(groupCase.action, 'refuse')
  assert.match(groupCase.reason, /command substitution contains a delete/)
  const elseCase = classifyCommand('echo "$(if false; then echo hi; else case x in *) rm -rf notes.txt ;; esac; fi)"')
  assert.equal(elseCase.action, 'refuse')
  assert.match(elseCase.reason, /command substitution contains a delete/)
  const doCase = classifyCommand('echo "$(while true; do case x in *) rm -rf notes.txt ;; esac; break; done)"')
  assert.equal(doCase.action, 'refuse')
  assert.match(doCase.reason, /command substitution contains a delete/)
  const esacPattern = classifyCommand('echo "$(case esac in (esac) rm -rf notes.txt ;; esac)"')
  assert.equal(esacPattern.action, 'refuse')
  assert.match(esacPattern.reason, /command substitution contains a delete/)
  assert.equal(classifyCommand('echo "$(if true; then case x in *) echo hi ;; esac; fi)"').action, 'passthrough')
  assert.equal(classifyCommand('echo "$({ case x in *) echo hi ;; esac; })"').action, 'passthrough')
  assert.equal(classifyCommand('echo "$(case x in a|esac) echo hi ;; esac)"').action, 'passthrough')
  assert.equal(classifyCommand('echo "$(case x in *) echo hi ;; esac>/dev/null)"').action, 'passthrough')
  const ansiInner = classifyCommand("echo \"$(echo $'\\')' && rm -rf notes.txt)\"")
  assert.equal(ansiInner.action, 'refuse')
  assert.match(ansiInner.reason, /command substitution contains a delete/)
  const ansiOuter = classifyCommand("echo $'\\'' && rm -rf notes.txt # '")
  assert.equal(ansiOuter.action, 'refuse')
  assert.match(ansiOuter.reason, /mixed with other commands/)
})

test('classifyCommand keeps quote context and unescapes backticks in a substitution', () => {
  const escapedTick = classifyCommand("echo `echo '\\`' && rm -rf notes.txt`")
  assert.equal(escapedTick.action, 'refuse')
  assert.match(escapedTick.reason, /command substitution contains a delete/)
  const escapedTickDouble = classifyCommand('echo `echo "\\`" && rm -rf notes.txt`')
  assert.equal(escapedTickDouble.action, 'refuse')
  assert.match(escapedTickDouble.reason, /command substitution contains a delete/)
  const spliced = classifyCommand("echo '`'" + '"$(echo \'`\'; rm notes.txt)"')
  assert.equal(spliced.action, 'refuse')
  assert.match(spliced.reason, /command substitution contains a delete/)
  assert.equal(classifyCommand("echo '$('" + '"$HOME"').action, 'passthrough')
  const unescaped = classifyCommand('echo `echo "a\\\\\\" && rm -rf notes.txt #"`')
  assert.equal(unescaped.action, 'refuse')
  assert.match(unescaped.reason, /command substitution contains a delete/)
  assert.equal(classifyCommand('echo `echo hi`').action, 'passthrough')
})

test('classifyCommand decodes ANSI-C quotes and localized double quotes', () => {
  const ansiScript = classifyCommand("bash -c $'rm -rf notes.txt'")
  assert.equal(ansiScript.action, 'trash')
  assert.deepEqual(ansiScript.ops[0].paths, ['notes.txt'])
  const ansiVerb = classifyCommand("$'rm' notes.txt")
  assert.equal(ansiVerb.action, 'trash')
  assert.deepEqual(ansiVerb.ops[0].paths, ['notes.txt'])
  const localized = classifyCommand('$"rm" notes.txt')
  assert.equal(localized.action, 'trash')
  assert.deepEqual(localized.ops[0].paths, ['notes.txt'])
  const apostrophe = classifyCommand("rm $'it\\'s.txt'")
  assert.equal(apostrophe.action, 'trash')
  assert.deepEqual(apostrophe.ops[0].paths, ["it's.txt"])
  assert.equal(classifyCommand("find . $'-delete'").action, 'refuse')
  assert.match(classifyCommand("find . $'-delete'").reason, /find -delete/)
  const newline = classifyCommand("bash -c $'echo hi\\nrm -rf notes.txt'")
  assert.equal(newline.action, 'refuse')
  assert.match(newline.reason, /mixed with other commands/)
  const python = classifyCommand("python3 -c $'import os\\nos.remove(\\'notes.txt\\')'")
  assert.equal(python.action, 'refuse')
  assert.match(python.reason, /interpreter command that deletes files/)
  assert.equal(classifyCommand("echo $'\\0'").action, 'refuse')
  assert.match(classifyCommand("echo $'\\0'").reason, /not be read literally/)
  assert.equal(classifyCommand("rm $'\\x80file'").action, 'refuse')
  const openAnsi = classifyCommand("echo $'rm notes.txt")
  assert.equal(openAnsi.action, 'refuse')
  assert.match(openAnsi.reason, /not closed/)
})

test('classifyCommand checks substitutions in redirections, unquoted $(...), and ${...}', () => {
  assert.equal(classifyCommand('cat <<<"$(rm -rf notes.txt)"').action, 'refuse')
  assert.match(classifyCommand('cat <<<"$(rm -rf notes.txt)"').reason, /command substitution contains a delete/)
  assert.equal(classifyCommand('echo hi >"$(rm -rf notes.txt && echo /dev/null)"').action, 'refuse')
  assert.equal(classifyCommand('echo hi >`rm -rf notes.txt`').action, 'refuse')
  const powershell = classifyCommand('Write-Output hi > "$(Remove-Item notes.txt)"', { tool: 'pwsh' })
  assert.equal(powershell.action, 'refuse')
  assert.match(powershell.reason, /command substitution contains a delete/)
  const redirectThenDelete = classifyCommand('>out.txt; rm notes.txt')
  assert.equal(redirectThenDelete.action, 'refuse')
  assert.match(redirectThenDelete.reason, /mixed with other commands/)
  const bareRedirect = classifyCommand('>$(rm -rf notes.txt)')
  assert.equal(bareRedirect.action, 'refuse')
  assert.match(bareRedirect.reason, /command substitution contains a delete/)
  const node = classifyCommand('node -e $(echo \'fs.unlinkSync("notes.txt")\')')
  assert.equal(node.action, 'refuse')
  assert.match(node.reason, /interpreter command that deletes files/)
  const brace = classifyCommand("bash -c $(echo '{rm,-rf,notes.txt}')")
  assert.equal(brace.action, 'refuse')
  assert.match(brace.reason, /not literal/)
  const pwsh = classifyCommand('pwsh -Command $(Write-Output "Remove-Item notes.txt")')
  assert.equal(pwsh.action, 'refuse')
  assert.match(pwsh.reason, /not literal/)
  const open = classifyCommand('echo $(echo hi')
  assert.equal(open.action, 'refuse')
  assert.match(open.reason, /not closed/)
  assert.equal(classifyCommand('for a in 1; do echo $(( $a + 1 )); done').action, 'passthrough')
  assert.equal(classifyCommand('for a in 1; do echo "$(( $a + 1 ))"; done').action, 'passthrough')
  assert.equal(classifyCommand('echo $(( $(rm notes.txt) + 1 ))').action, 'refuse')
  const paramClose = classifyCommand('echo "$(echo ${x:-)}; rm -rf notes.txt)"')
  assert.equal(paramClose.action, 'refuse')
  assert.match(paramClose.reason, /command substitution contains a delete/)
  const paramQuote = classifyCommand('echo "${x:-"\'"}" && rm -rf notes.txt')
  assert.equal(paramQuote.action, 'refuse')
  assert.match(paramQuote.reason, /mixed with other commands/)
  const paramNested = classifyCommand('echo "$(echo "${x:-")"}"; rm -rf notes.txt)"')
  assert.equal(paramNested.action, 'refuse')
  assert.match(paramNested.reason, /command substitution contains a delete/)
  const openParam = classifyCommand('echo "${x"')
  assert.equal(openParam.action, 'refuse')
  assert.match(openParam.reason, /not closed/)
  assert.equal(classifyCommand('echo "$(echo ${x})"').action, 'passthrough')
  assert.equal(classifyCommand('bash -c "echo $(date)"').action, 'passthrough')
})

test('classifyCommand closes ANSI-C control escapes, arithmetic, and quoted parameters', () => {
  const ansiQuote = classifyCommand("echo $'\\c' && rm -rf 'notes.txt'")
  assert.equal(ansiQuote.action, 'refuse')
  assert.match(ansiQuote.reason, /mixed with other commands/)
  const ansiComment = classifyCommand("echo $'\\c' && rm -rf notes.txt # '")
  assert.equal(ansiComment.action, 'refuse')
  assert.match(ansiComment.reason, /mixed with other commands/)
  const ansiSlash = classifyCommand("echo $'\\c\\\\' && rm -rf 'notes.txt'")
  assert.equal(ansiSlash.action, 'refuse')
  assert.match(ansiSlash.reason, /mixed with other commands/)
  const openSingle = classifyCommand("echo 'hi && rm -rf notes.txt")
  assert.equal(openSingle.action, 'refuse')
  assert.match(openSingle.reason, /not closed/)

  const arithSub = classifyCommand('echo $((rm -rf notes.txt); echo hi)')
  assert.equal(arithSub.action, 'refuse')
  assert.match(arithSub.reason, /command substitution contains a delete/)
  const arithSubQuoted = classifyCommand('echo "$((rm -rf notes.txt); echo hi)"')
  assert.equal(arithSubQuoted.action, 'refuse')
  assert.match(arithSubQuoted.reason, /command substitution contains a delete/)
  const arithSpace = classifyCommand('echo $((rm -rf notes.txt) )')
  assert.equal(arithSpace.action, 'refuse')
  assert.match(arithSpace.reason, /command substitution contains a delete/)
  assert.equal(classifyCommand('echo "$(( case + in ))"').action, 'passthrough')
  assert.equal(classifyCommand('echo $(( 1 + (2 * 3) ))').action, 'passthrough')
  const arithCase = classifyCommand('echo "$(( case + in ))" && rm -rf notes.txt # " ( esac ))""')
  assert.equal(arithCase.action, 'refuse')
  assert.match(arithCase.reason, /mixed with other commands/)
  const arithParam = classifyCommand('echo $((' + " ${x:-'$(rm -rf notes.txt)'} + 0 ))")
  assert.equal(arithParam.action, 'refuse')
  assert.match(arithParam.reason, /command substitution contains a delete/)
  assert.equal(classifyCommand('echo $(( ${x:-\'}\'} + 1 ))').action, 'passthrough')

  const paramCmd = classifyCommand('echo "${x:-\'$(rm -rf notes.txt)\'}"')
  assert.equal(paramCmd.action, 'refuse')
  assert.match(paramCmd.reason, /command substitution contains a delete/)
  const paramEarly = classifyCommand("echo \"${x:-'}\" && rm -rf notes.txt # '}\"")
  assert.equal(paramEarly.action, 'refuse')
  assert.match(paramEarly.reason, /mixed with other commands/)
  const paramNested = classifyCommand("echo \"$(echo \"${x:-'}\" && rm -rf notes.txt # '}\")\"")
  assert.equal(paramNested.action, 'refuse')
  assert.match(paramNested.reason, /not closed|command substitution contains a delete|mixed with other commands/)
  const paramNestedRun = classifyCommand("echo \"$(echo \"${x:-'}\"; rm -rf notes.txt)\"")
  assert.equal(paramNestedRun.action, 'refuse')
  assert.match(paramNestedRun.reason, /command substitution contains a delete/)
  assert.equal(classifyCommand('echo "${x:-don\'t}"').action, 'passthrough')
  const paramPattern = classifyCommand('echo "${x#\'$(rm -rf notes.txt)\'}"')
  assert.equal(paramPattern.action, 'refuse')
  assert.match(paramPattern.reason, /not be read literally|command substitution contains a delete/)
  assert.equal(classifyCommand('echo "${x#pre}"').action, 'passthrough')
  assert.equal(classifyCommand('echo "${x/a/b}"').action, 'passthrough')
  const paramSlash = classifyCommand('echo "${x/\'a\'/b}"')
  assert.equal(paramSlash.action, 'refuse')
  assert.match(paramSlash.reason, /not be read literally/)
  const subscript = classifyCommand('echo "${arr[\'$(rm -rf notes.txt)\']}"')
  assert.equal(subscript.action, 'refuse')
  assert.match(subscript.reason, /command substitution contains a delete/)
  const bareSubscript = classifyCommand("echo ${arr['$(rm -rf notes.txt)']}")
  assert.equal(bareSubscript.action, 'refuse')
  assert.match(bareSubscript.reason, /command substitution contains a delete/)
  assert.equal(classifyCommand("echo ${x:-$'it\\'s'}").action, 'passthrough')
  const ansiParam = classifyCommand("echo ${x:-$'\\''} && rm -rf notes.txt")
  assert.equal(ansiParam.action, 'refuse')
  assert.match(ansiParam.reason, /mixed with other commands/)
  const quotedAnsi = classifyCommand('echo "${x:-$\'$(rm -rf notes.txt)\'}"')
  assert.equal(quotedAnsi.action, 'refuse')
  assert.match(quotedAnsi.reason, /command substitution contains a delete/)
  const paramArith = classifyCommand('echo "${x:-$((rm -rf notes.txt); echo hi)}"')
  assert.equal(paramArith.action, 'refuse')
  assert.match(paramArith.reason, /command substitution contains a delete/)
  assert.equal(classifyCommand("echo ${x:-'$(rm -rf notes.txt)'}").action, 'passthrough')
})

test('classifyCommand rejects arithmetic quotes, assignment subscripts, and no-fork parameters', () => {
  const refused = [
    "echo $(( '$(rm -rf notes.txt)' + 0 ))",
    'echo "$(( \'$(rm -rf notes.txt)\' + 0 ))"',
    "echo $(( a['0$(rm -rf notes.txt)'] ))",
    "echo $(( $'\\x24(rm -rf notes.txt)' ))",
    "echo $(( '`rm -rf notes.txt`' + 0 ))",
    "(( a['0$(rm -rf notes.txt)'] ))",
    "a['0$(rm -rf notes.txt)']=1",
    "a['0$(rm -rf notes.txt)']+=1",
    "a[$'\\x24(rm -rf notes.txt)']=1",
    'echo ${ rm -rf notes.txt; }',
    'echo ${|rm -rf notes.txt;}',
    'echo ${| { rm -rf notes.txt; }; }',
    'echo ${ { rm -rf notes.txt; }; }',
    "echo ${ # not closed yet\nrm -rf notes.txt; }",
    "echo ${x:'0$(rm -rf notes.txt)':1}",
    "echo ${x:'0$(rm -rf notes.txt)'}",
    "echo ${arr[${x:-'$(rm -rf notes.txt)'}]}",
    "echo ${x:$'\\x24(rm -rf notes.txt)':1}",
    "do (( '$(rm -rf notes.txt)' + 0 ))",
    "if (( '$(rm -rf notes.txt)' + 0 )); then echo hi; fi",
    "time (( '$(rm -rf notes.txt)' + 0 ))",
  ]
  for (const command of refused) {
    const decision = classifyCommand(command)
    assert.equal(decision.action, 'refuse', command)
    assert.match(decision.reason, /command substitution contains a delete|not be read literally|delete inside a loop/)
  }
  const loop = classifyCommand("for (( i = 0; i < '$(rm -rf notes.txt)'; i ++ )); do echo $i; done")
  assert.equal(loop.action, 'refuse')
  assert.match(loop.reason, /delete inside a loop/)
  const body = classifyCommand("for i in 1; do (( '$(rm -rf notes.txt)' + 0 )); done")
  assert.equal(body.action, 'refuse')
  assert.match(body.reason, /delete inside a loop/)

  assert.equal(classifyCommand('echo $(( 1 + 2 ))').action, 'passthrough')
  assert.equal(classifyCommand("echo $(( '1' + 2 ))").action, 'passthrough')
  assert.equal(classifyCommand('(( 1 + 2 ))').action, 'passthrough')
  assert.equal(classifyCommand('for (( i = 0; i < 2; i ++ )); do echo $i; done').action, 'passthrough')
  assert.equal(classifyCommand('a[0]=1').action, 'passthrough')
  assert.equal(classifyCommand('echo foo[bar').action, 'passthrough')
  assert.equal(classifyCommand('echo foo[bar]').action, 'passthrough')
  assert.equal(classifyCommand("echo a['$(rm -rf notes.txt)']").action, 'passthrough')
  assert.equal(classifyCommand('echo ${x:0:1}').action, 'passthrough')
  assert.equal(classifyCommand("echo ${x:'1':1}").action, 'passthrough')
  assert.equal(classifyCommand('echo ${ echo hi; }').action, 'passthrough')
  assert.equal(classifyCommand('echo ${| echo hi; }').action, 'passthrough')
  assert.equal(classifyCommand('echo ${arr[${x:-hello}]}').action, 'passthrough')
  assert.equal(classifyCommand('echo ${ echo hi').action, 'refuse')
  assert.match(classifyCommand('echo ${ echo hi').reason, /not closed/)
})

test('classifyCommand keeps arithmetic and assignments out of the command name, and closes ${} only in command position', () => {
  const allowed = [
    'while (( $n > 0 )); do echo "$n"; n=$((n - 1)); done',
    'for x in 1 2; do (( sum += $x )); done',
    'for k in a b; do arr[$k]=1; done',
    'for x in a b; do out+=$x; done',
    'FOO+=1 echo hi',
    'a[0]=1 echo hi',
    'a[0]+=1 echo hi',
    'echo ${ ( { echo hi; } ); }',
    'echo "${ ( { echo hi; } ); }"',
    'echo ${| ( { echo hi; } ); }',
    'echo ${ echo a}b; }',
    'echo "${ echo a}b; }"',
    'echo ${ echo }; }',
    'echo "${ echo }; }"',
    'echo ${ while true; do echo hi; done }',
    'echo ${ if true; then echo hi; fi }',
    'echo ${ (case x in a) echo hi ;; esac); }',
    'echo "${ (case x in a) echo hi ;; esac); }"',
    'echo ${ case "{" in a) echo hi ;; {) echo brace ;; esac; }',
    'echo ${ case "}" in a) echo hi ;; }) echo yes ;; esac; }',
    'echo ${ case x in a) { echo hi; } ;; esac; }',
    'bash -c \'while (( $n > 0 )); do echo "$n"; done\'',
    'bash -c \'(( $(echo hi) ))\'',
    'bash -c \'for k in a b; do arr[$k]=1; done\'',
  ]
  for (const command of allowed) {
    assert.equal(classifyCommand(command).action, 'passthrough', command)
  }

  const prefixed = classifyCommand('FOO+=1 rm -rf notes.txt')
  assert.equal(prefixed.action, 'trash')
  assert.deepEqual(prefixed.ops[0].paths, ['notes.txt'])
  const arrayPrefix = classifyCommand('a[0]=1 rm -rf notes.txt')
  assert.equal(arrayPrefix.action, 'trash')
  assert.deepEqual(arrayPrefix.ops[0].paths, ['notes.txt'])
  const arrayAppend = classifyCommand('a[0]+=1 rm -rf notes.txt')
  assert.equal(arrayAppend.action, 'trash')
  assert.deepEqual(arrayAppend.ops[0].paths, ['notes.txt'])
  assert.equal(classifyCommand('env FOO+=1 rm notes.txt').action, 'trash')

  const inside = [
    'echo "${ echo a}b; rm -rf notes.txt; }"',
    'echo "${ echo }; rm -rf notes.txt; }"',
    'echo ${ ( { rm -rf notes.txt; } ); }',
    'echo ${| ( { rm -rf notes.txt; } ); }',
    'echo ${ (case x in a) rm -rf notes.txt ;; esac); }',
    'echo ${ case x in a) rm -rf notes.txt ;; {) echo brace ;; esac; }',
    'echo ${ case x in a) { rm -rf notes.txt; } ;; esac; }',
    'FOO+=$(rm -rf notes.txt)',
    'a[$(rm -rf notes.txt)]=1',
    'a[0]=$(rm -rf notes.txt)',
    '(( $(rm -rf notes.txt) ))',
    'bash -c \'(( $(rm -rf notes.txt) ))\'',
  ]
  for (const command of inside) {
    const decision = classifyCommand(command)
    assert.equal(decision.action, 'refuse', command)
    assert.match(decision.reason, /command substitution contains a delete/, command)
  }
  const beside = classifyCommand('echo "${ ( { echo hi; } ); }" && rm -rf notes.txt && echo "}"')
  assert.equal(beside.action, 'refuse')
  assert.match(beside.reason, /mixed with other commands/)
  const caseBeside = classifyCommand('echo "${ (case x in a) echo hi ;; esac); }" && rm -rf notes.txt')
  assert.equal(caseBeside.action, 'refuse')
  assert.match(caseBeside.reason, /mixed with other commands/)

  const loops = [
    'for x in 1 2; do (( sum += $(rm -rf notes.txt) )); done',
    'for k in a b; do arr[$(rm -rf notes.txt)]=1; done',
    'for x in a b; do out+=$(rm -rf notes.txt); done',
    'while (( $(rm -rf notes.txt) )); do echo hi; done',
  ]
  for (const command of loops) {
    const decision = classifyCommand(command)
    assert.equal(decision.action, 'refuse', command)
    assert.match(decision.reason, /delete inside a loop/, command)
  }
})

test('vault_shell and terminal tools use PowerShell on Windows, and bash stays bash', async t => {
  const win = harness({ platform: 'win32' })
  t.after(win.stop)
  const slash = join(win.workspace, 'sub\\notes.txt')
  if (process.platform === 'win32') mkdirSync(join(win.workspace, 'sub'))
  const decoy = join(win.workspace, 'subnotes.txt')
  const noted = join(win.workspace, 'notes.txt')
  writeFileSync(slash, 'slash')
  writeFileSync(decoy, 'decoy')
  writeFileSync(noted, 'note')
  let called = false
  const moved = await win.run(execOf('vault_shell', win.workspace, { command: 'Remove-Item sub\\notes.txt' }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(moved.isError, false)
  assert.equal(existsSync(slash), false)
  assert.equal(readFileSync(decoy, 'utf8'), 'decoy')
  called = false
  const terminal = await win.run(execOf('terminal_send', win.workspace, { text: '<# note #> Remove-Item notes.txt' }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(terminal.isError, true)
  assert.equal(existsSync(noted), true)
  called = false
  const opened = await win.run(execOf('terminal_open', win.workspace, { command: '<# note #> Remove-Item notes.txt' }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(opened.isError, true)
  assert.match(String(opened.error?.message ?? opened.content?.[0]?.text ?? ''), /cannot carry a delete command/)
  assert.equal(existsSync(noted), true)
  called = false
  await win.run(execOf('bash', win.workspace, { command: '<# note #> Remove-Item notes.txt' }), async () => { called = true; return { isError: false } })
  assert.equal(called, true)
  assert.equal(existsSync(noted), true)
  called = false
  const bashSlash = await win.run(execOf('bash', win.workspace, { command: 'rm -- sub\\notes.txt' }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(bashSlash.isError, false)
  assert.equal(existsSync(decoy), false)
  const posix = harness({ platform: 'linux', home: win.home })
  const posixNoted = join(posix.workspace, 'posix-notes.txt')
  writeFileSync(posixNoted, 'posix')
  called = false
  await posix.run(execOf('vault_shell', posix.workspace, { command: '<# note #> Remove-Item posix-notes.txt' }), async () => { called = true; return { isError: false } })
  assert.equal(called, true)
  assert.equal(existsSync(posixNoted), true)
  called = false
  await posix.run(execOf('terminal_send', posix.workspace, { text: '<# note #> Remove-Item posix-notes.txt' }), async () => { called = true; return { isError: false } })
  assert.equal(called, true)
  assert.equal(existsSync(posixNoted), true)
})

test('pwsh keeps a backslash path and does not swallow a switch argument', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'sub\\notes.txt')
  if (process.platform === 'win32') mkdirSync(join(env.workspace, 'sub'))
  const decoy = join(env.workspace, 'subnotes.txt')
  const first = join(env.workspace, 'a.txt')
  const second = join(env.workspace, 'b.txt')
  writeFileSync(file, 'slash')
  writeFileSync(decoy, 'decoy')
  writeFileSync(first, 'a')
  writeFileSync(second, 'b')
  const slash = await env.run(execOf('pwsh', env.workspace, { command: 'Remove-Item "sub\\notes.txt"' }), async () => { throw new Error('ran') })
  assert.equal(slash.isError, false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(decoy, 'utf8'), 'decoy')
  const block = await env.run(execOf('pwsh', env.workspace, { command: '<# note #> Remove-Item subnotes.txt' }), async () => { throw new Error('ran') })
  assert.equal(block.isError, false)
  assert.equal(existsSync(decoy), false)
  const verbose = await env.run(execOf('pwsh', env.workspace, { command: 'Remove-Item -Verbose a.txt b.txt' }), async () => { throw new Error('ran') })
  assert.equal(verbose.isError, false)
  assert.equal(existsSync(first), false)
  assert.equal(existsSync(second), false)
})

test('a subagent delete belongs to the Bot at the root of its parent chain', async t => {
  const extra = mkdtempSync(join(tmpdir(), 'ds-bot-extra-'))
  t.after(() => rmSync(extra, { recursive: true, force: true, maxRetries: 5 }))
  const seen = []
  const env = harness({
    extraDirsOfSession: (id) => {
      seen.push(id)
      return id === 'sess' ? [extra] : []
    },
    readSessionHeader: async (id) => {
      if (id === 'mid') return { origin: 'subagent', parentSession: 'sess', cwd: env.workspace }
      return undefined
    },
  })
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const direct = {
    name: 'bash',
    arguments: { command: 'rm notes.txt' },
    agent: { id: 'child', session: { id: 'child', header: { cwd: env.workspace, origin: 'subagent', parentSession: 'sess' } } },
  }
  let called = false
  const moved = await env.run(direct, async () => { called = true })
  assert.equal(called, false)
  assert.equal(moved.isError, false)
  assert.equal(existsSync(file), false)
  const prompt = env.sections[0].text({ agent: direct.agent })
  assert.equal(typeof prompt, 'string')
  assert.equal(prompt.includes('Recycle bin'), true)
  writeFileSync(file, 'hello')
  const nested = {
    name: 'bash',
    arguments: { command: 'rm notes.txt' },
    agent: { id: 'leaf', session: { id: 'leaf', header: { cwd: env.workspace, origin: 'subagent', parentSession: 'mid' } } },
  }
  const nestedMoved = await env.run(nested, async () => { throw new Error('ran') })
  assert.equal(nestedMoved.isError, false)
  assert.equal(existsSync(file), false)
  const outside = join(extra, 'out.txt')
  writeFileSync(outside, 'out')
  seen.length = 0
  const approved = await env.run({
    ...nested,
    arguments: { command: `rm ${outside.replace(/\\/g, '/')}` },
  }, async () => { throw new Error('ran') })
  assert.equal(approved.isError, false)
  assert.equal(existsSync(outside), false)
  assert.equal(seen.includes('sess'), true)
  assert.equal(seen.includes('leaf'), false)
  const stranger = harness({ home: env.home })
  writeFileSync(file, 'hello')
  let strangerCalled = false
  await stranger.run({
    name: 'bash',
    arguments: { command: 'rm notes.txt' },
    agent: { id: 'other', session: { id: 'other', header: { cwd: env.workspace, origin: 'subagent', parentSession: 'nope' } } },
  }, async () => { strangerCalled = true; return { isError: false } })
  assert.equal(strangerCalled, true)
  assert.equal(existsSync(file), true)
})

test('a nested subagent is resolved through resolveAgent when no header reader is installed', async t => {
  const env = harness({
    resolveAgent: async (id) => {
      if (id === 'mid') return { session: { id: 'mid', header: { origin: 'subagent', parentSession: 'sess', cwd: env.workspace } } }
      return undefined
    },
  })
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await env.run({
    name: 'bash',
    arguments: { command: 'rm notes.txt' },
    agent: { id: 'leaf', session: { id: 'leaf', header: { cwd: env.workspace, origin: 'subagent', parentSession: 'mid' } } },
  }, async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(file), false)
})

test('a relative or home shell workdir resolves from the session folder', async t => {
  const env = harness()
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  mkdirSync(sub)
  const file = join(sub, 'notes.txt')
  const decoy = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  writeFileSync(decoy, 'decoy')
  const relative = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt', workdir: 'sub' }), async () => { throw new Error('ran') })
  assert.equal(relative.isError, false)
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(decoy, 'utf8'), 'decoy')
  const homeDir = mkdtempSync(join(tmpdir(), 'ds-bot-recycle-tilde-'))
  t.after(() => rmSync(homeDir, { recursive: true, force: true, maxRetries: 5 }))
  for (const name of ['HOME', 'USERPROFILE']) {
    const previous = process.env[name]
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
    process.env[name] = homeDir
  }
  const homeFile = join(homeDir, 'notes.txt')
  writeFileSync(homeFile, 'home')
  const tilde = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt', workdir: '~' }), async () => { throw new Error('ran') })
  assert.equal(tilde.isError, true)
  assert.match(String(tilde.content?.[0]?.text ?? ''), /outside the working folders/)
  assert.equal(readFileSync(homeFile, 'utf8'), 'home')
  const top = join(env.workspace, 'top.txt')
  const nested = join(sub, 'top.txt')
  writeFileSync(top, 'top')
  writeFileSync(nested, 'nested')
  const patch = await env.run(execOf('apply_patch', env.workspace, {
    input: '*** Begin Patch\n*** Delete File: top.txt\n*** End Patch',
    workdir: 'sub',
  }), async () => { throw new Error('ran') })
  assert.equal(patch.isError, false)
  assert.equal(existsSync(top), false)
  assert.equal(readFileSync(nested, 'utf8'), 'nested')
})

test('a local agent folder stays the primary root when the sandbox workspace is the team directory', async t => {
  const env = harness()
  t.after(env.stop)
  const team = join(env.home, 'team')
  const folder = join(env.home, 'bot-folder')
  mkdirSync(team)
  mkdirSync(folder)
  const local = harness({
    home: env.home,
    localAgent: true,
    sessionFolder: () => folder,
    sandboxPolicy: { resolve: () => ({ workspaceRoot: team }) },
  })
  const mine = join(folder, 'mine.txt')
  const shared = join(team, 'shared.txt')
  writeFileSync(mine, 'mine')
  writeFileSync(shared, 'shared')
  const moved = await local.run(execOf('bash', folder, { command: 'rm mine.txt' }, team), async () => { throw new Error('ran') })
  assert.equal(moved.isError, false)
  assert.equal(local.asked.length, 0)
  assert.equal(existsSync(mine), false)
  const refused = await local.run(execOf('bash', folder, { command: `rm ${shared.replace(/\\/g, '/')}` }, team), async () => { throw new Error('ran') })
  assert.equal(refused.isError, true)
  assert.equal(readFileSync(shared, 'utf8'), 'shared')
  assert.equal(local.asked.length, 0)
})

test('an extra-folder delete still asks when the primary root is missing', async t => {
  const extra = mkdtempSync(join(tmpdir(), 'ds-bot-extra-'))
  t.after(() => rmSync(extra, { recursive: true, force: true, maxRetries: 5 }))
  const env = harness()
  t.after(env.stop)
  const missing = join(env.home, 'gone')
  const open = harness({
    home: env.home,
    extras: [extra],
    sessionFolder: () => missing,
  })
  const file = join(extra, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await open.run(execOf('bash', missing, { command: `rm ${file.replace(/\\/g, '/')}` }, missing), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(open.asked.length, 1)
  assert.deepEqual(open.asked[0].evidence.paths, [file])
  assert.equal(existsSync(file), false)
})

test('apply_patch refuses a same-path rewrite and rolls back an incomplete delete batch', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const input = '*** Begin Patch\n*** Delete File: notes.txt\n*** Add File: notes.txt\n+new\n*** End Patch'
  const mixed = await env.run(execOf('apply_patch', env.workspace, { input }), async () => assert.fail('patch was delegated'))
  assert.equal(mixed.isError, true)
  assert.match(mixed.error.message, /separate patch/)
  assert.equal(readFileSync(file, 'utf8'), 'hello')
  const parent = join(env.workspace, 'parent')
  mkdirSync(parent)
  writeFileSync(join(parent, 'child.txt'), 'child')
  const directory = '*** Begin Patch\n*** Delete File: parent/child.txt\n*** Delete File: parent\n*** End Patch'
  const failed = await env.run(execOf('apply_patch', env.workspace, { input: directory }), async () => assert.fail('patch was delegated'))
  assert.equal(failed.isError, true)
  assert.match(failed.error.message, /Is a directory/)
  assert.equal(existsSync(parent), true)
  assert.equal(readFileSync(join(parent, 'child.txt'), 'utf8'), 'child')
  const duplicate = '*** Begin Patch\n*** Delete File: notes.txt\n*** Delete File: notes.txt\n*** End Patch'
  const rolledBack = await env.run(execOf('apply_patch', env.workspace, { input: duplicate }), async () => assert.fail('patch was delegated'))
  assert.equal(rolledBack.isError, true)
  assert.match(rolledBack.error.message, /ENOENT/)
  assert.equal(readFileSync(file, 'utf8'), 'hello')
  assert.deepEqual(trashPayloads(env.home), [])
})

function deleteExec(tool, workspace, path) {
  return tool === 'apply_patch'
    ? execOf(tool, workspace, { input: `*** Begin Patch\n*** Delete File: ${path}\n*** End Patch` })
    : execOf(tool, workspace, { command: `rm -- '${path.replace(/\\/g, '/')}'` })
}

test('patch and shell deletes use trusted roots and respect protected paths', async t => {
  let folder
  let guardedPath
  const env = harness({ sessionFolder: () => folder, guarded: async path => path === guardedPath })
  t.after(env.stop)
  folder = join(env.home, 'other-folder')
  mkdirSync(folder)
  writeFileSync(join(folder, 'notes.txt'), 'outside')
  writeFileSync(join(env.workspace, 'protected.txt'), 'protected')
  guardedPath = realpathSync(join(env.workspace, 'protected.txt'))
  for (const tool of ['apply_patch', 'bash']) {
    const outside = await env.run(deleteExec(tool, env.workspace, 'notes.txt'), async () => assert.fail('delegated'))
    assert.match(outside.error.message, /outside the working folders/)
    const guarded = await env.run(deleteExec(tool, env.workspace, guardedPath), async () => assert.fail('delegated'))
    assert.match(guarded.error.message, /protected location/)
  }
  assert.equal(env.asked.length, 0)
  assert.equal(readFileSync(join(folder, 'notes.txt'), 'utf8'), 'outside')
  assert.equal(readFileSync(guardedPath, 'utf8'), 'protected')
  assert.deepEqual(trashPayloads(env.home), [])
})

test('archived and switching owners cannot use extra folders', async t => {
  for (const status of [{ pastOwners: new Set(['sess']) }, { state: { switching: { sess: true } } }]) {
    const env = harness({ ...status, extraDirsOfSession: () => assert.fail('looked up extras for inactive owner') })
    t.after(env.stop)
    const file = join(env.home, 'notes.txt')
    writeFileSync(file, 'untouched')
    const result = await env.run(deleteExec('apply_patch', env.workspace, file), async () => assert.fail('delegated'))
    assert.match(result.error.message, /outside the working folders/)
    assert.equal(readFileSync(file, 'utf8'), 'untouched')
  }
})

test('patch and shell deletes revalidate permissions and canonical targets after approval', async t => {
  for (const tool of ['apply_patch', 'bash']) {
    for (const change of ['none', 'denied', 'read-only', 'roots', 'target']) {
      let readOnly
      let extras
      let onApproval
      const env = harness({
        readOnly: () => readOnly,
        extraDirsOfSession: () => extras,
        outcome: () => onApproval(),
      })
      t.after(env.stop)
      const first = join(env.home, 'first')
      const second = join(env.home, 'second')
      const alias = join(env.home, 'alias')
      for (const folder of [first, second]) {
        mkdirSync(folder)
        writeFileSync(join(folder, 'notes.txt'), folder)
      }
      symlinkSync(first, alias, 'junction')
      extras = [first, second]
      onApproval = () => {
        if (change === 'denied') return 'rejected'
        if (change === 'read-only') readOnly = 'read-only'
        if (change === 'roots') extras = [second]
        if (change === 'target') {
          rmSync(alias, { recursive: true })
          symlinkSync(second, alias, 'junction')
        }
        return 'allowed-once'
      }
      const result = await env.run(deleteExec(tool, env.workspace, join(alias, 'notes.txt')), async () => assert.fail('delegated'))
      assert.equal(env.asked.length, 1)
      assert.equal(result.isError, change !== 'none', `${tool}, ${change}: ${result.error?.message}`)
      assert.equal(existsSync(join(first, 'notes.txt')), change !== 'none')
      assert.equal(readFileSync(join(second, 'notes.txt'), 'utf8'), second)
      const payloads = trashPayloads(env.home)
      if (change === 'none') assert.equal(payloads[0].entry.from, join(alias, 'notes.txt'))
      else assert.deepEqual(payloads, [])
    }
  }
})

test('here-documents belong to their command and are not top-level shell input', () => {
  const inert = "cat <<'TEXT'\nrm notes.txt\n' (\nTEXT"
  assert.equal(classifyCommand(inert).action, 'passthrough')
  assert.match(classifyCommand(`${inert}\nrm notes.txt`).reason, /mixed with other commands/)
  assert.equal(classifyCommand('cat <<A | sh <<-B\nplain text\nA\n\techo hello\n\tB').action, 'passthrough')
  assert.equal(classifyCommand('echo "$(cat <<EOF\nquote " and parenthesis )\nEOF\n)"').action, 'passthrough')
  const cases = [
    ["python3 <<'PY'\nimport os\nos.remove('notes.txt')\nPY", /interpreter/],
    ["sh <<-E'ND'\n\trm notes.txt\n\tEND", /nested shell here-document/],
    ["cat <<EOF\n'$(rm notes.txt)'\nEOF", /command substitution/],
    ["cat <<EOF\nplain text", /here-document was not closed/],
  ]
  for (const [command, reason] of cases) {
    const decision = classifyCommand(command)
    assert.equal(decision.action, 'refuse', command)
    assert.match(decision.reason, reason)
  }
})

test('wrapper options and attached shell commands keep their actual command position', () => {
  for (const command of ['command -v rm', 'command -pV rm', 'sudo --user rm echo hello']) {
    assert.equal(classifyCommand(command).action, 'passthrough', command)
  }
  for (const command of [
    'exec -a label rm notes.txt', 'sudo --user nobody --group=staff rm notes.txt',
    'sudo -unobody -- rm notes.txt', "sh -c'rm notes.txt'", "bash -lc'rm notes.txt'", 'cmd /c"del notes.txt"',
  ]) {
    assert.deepEqual(classifyCommand(command).ops?.[0]?.paths, ['notes.txt'], command)
  }
  for (const command of ['sudo --chdir sub rm notes.txt', 'sudo -Dsub rm notes.txt', 'sudo --unknown echo hello']) {
    assert.equal(classifyCommand(command).action, 'refuse', command)
  }
  assert.equal(classifyCommand("sh -c'rm' ignored").action, 'trash')
})

test('indirect command tails and evaluated expressions are checked recursively', () => {
  for (const command of [
    'xargs -n 1 echo rm', 'find . -exec echo rm {} +',
  ]) {
    assert.equal(classifyCommand(command).action, 'passthrough', command)
  }
  for (const command of [
    "eval 'echo hello'", 'eval', 'source script.sh', "shopt -s expand_aliases; alias d='rm victim'; eval d",
    "xargs -I{} sh -c 'rm notes.txt'", 'xargs --max-args=1 env rm notes.txt',
    'xargs python3 --version', 'find . -execdir env rm {} +', 'find . -exec nohup rm {} \\;',
    "find . -exec sh -c 'echo hello' \\;", "eval 'rm notes.txt'", 'eval "$expression"',
    'cmd=rm; $cmd notes.txt', '$(echo rm) notes.txt', "bash -c 'cmd=rm; $cmd notes.txt'",
  ]) {
    assert.equal(classifyCommand(command).action, 'refuse', command)
  }
  assert.equal(classifyCommand("Invoke-Expression -Command 'Write-Output hello'", { tool: 'pwsh' }).action, 'refuse')
  assert.equal(classifyCommand("iex 'Remove-Item notes.txt'", { tool: 'pwsh' }).action, 'refuse')
  assert.equal(classifyCommand('Invoke-Expression $expression', { tool: 'pwsh' }).action, 'refuse')
})

test('interactive rm options are not simulated and Bash preserves Unicode filename whitespace', () => {
  for (const flag of ['-i', '-I', '-ri', '--interactive', '--interactive=never']) {
    assert.match(classifyCommand(`rm ${flag} notes.txt`).reason, /interactive/)
  }
  const name = 'two\u00a0words.txt'
  assert.deepEqual(classifyCommand(`rm ${name}`).ops?.[0]?.paths, [name])
  assert.deepEqual(classifyCommand('rm backup}\u00a0copy.txt').ops?.[0]?.paths, ['backup}\u00a0copy.txt'])
  assert.equal(classifyCommand('rm\u00a0notes.txt').action, 'passthrough')
})

test('pending terminal capacity never evicts a live prefix and failed sends release reservations', async t => {
  const env = harness({ platform: 'linux' })
  t.after(env.stop)
  const send = (sessionId, next, text = 'r', submit = false) => env.run(
    execOf('terminal_send', env.workspace, { sessionId, text, submit }), next,
  )
  const ok = async () => ({ isError: false })
  const blocked = async () => assert.fail('unexpected terminal send')
  await send('failed', async () => ({ isError: true }))
  await send('threw', async () => { throw new Error('synthetic failure') })
  for (let i = 0; i < 256; i++) assert.equal((await send(String(i), ok)).isError, false)
  assert.match((await send('overflow', blocked)).error.message, /Too many terminals/)
  assert.equal((await send('0', blocked, 'm notes.txt', true)).isError, true)
  await env.run(execOf('terminal_close', env.workspace, { sessionId: '0' }), ok)
  assert.equal((await send('overflow', ok)).isError, false)
})

test('terminal capacity reclaims only ended PTYs and disposed owners', async t => {
  const env = harness({ platform: 'linux' })
  t.after(env.stop)
  const owner = execOf('terminal_send', env.workspace, {}).agent
  const send = (sessionId, text = 'r', submit = false) => env.run(
    { ...execOf('terminal_send', env.workspace, { sessionId, text, submit }), agent: owner },
    async () => ({ isError: false }),
  )
  const sessions = Array.from({ length: 256 }, (_, i) => ({ sessionId: String(i), status: { kind: 'running' } }))
  for (const session of sessions) assert.equal((await send(session.sessionId)).isError, false)
  env.services.set('terminals', { list: agent => agent === owner ? sessions : [] })
  assert.equal((await send('overflow')).isError, true)
  sessions[1].status.kind = 'exited'
  assert.equal((await send('replacement')).isError, false)
  assert.equal((await send('0', 'm notes.txt', true)).isError, true)
  env.services.delete('terminals')
  env.disposeAgent({ agent: { ...owner } })
  assert.equal((await send('overflow')).isError, true)
  env.disposeAgent({ agent: owner })
  assert.equal((await send('overflow')).isError, false)
})

test('terminal sends refuse deletes in pending input without consuming the pending text', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'note')
  const path = file.replace(/\\/g, '/')
  const send = (args, next) => env.run(execOf('terminal_send', env.workspace, { sessionId: 'one', ...args }), next)
  const ok = async () => ({ isError: false })
  const refused = async () => assert.fail('forwarded a terminal delete')
  const direct = await send({ text: `rm '${path}'`, submit: false }, refused)
  assert.match(direct.error.message, /pending terminal input/)
  assert.equal(direct.value, undefined)
  assert.equal((await send({ text: 'r', submit: false }, ok)).isError, false)
  assert.equal((await send({ sessionId: 'two', text: `m '${path}'` }, ok)).isError, false)
  for (const submit of [false, true]) {
    const segmented = await send({ text: `m '${path}'`, submit }, refused)
    assert.match(segmented.error.message, /clear pending terminal input/i)
  }
  assert.equal(existsSync(file), true)
  assert.equal((await env.run(execOf('terminal_signal', env.workspace, { sessionId: 'one', signal: 'SIGINT' }), ok)).isError, false)
  assert.equal((await send({ text: '', submit: true }, ok)).isError, false)
  assert.equal((await send({ text: `rm '${path}'` }, refused)).isError, true)
  assert.equal(existsSync(file), true)
})

test('nested shells skip + options and still classify a -c delete', async t => {
  const plusE = classifyCommand("bash +e -c 'rm important.txt'")
  assert.equal(plusE.action, 'trash')
  assert.deepEqual(plusE.ops[0].paths, ['important.txt'])
  const plusO = classifyCommand("bash +o errexit -c 'rm important.txt'")
  assert.equal(plusO.action, 'trash')
  assert.deepEqual(plusO.ops[0].paths, ['important.txt'])
  const plusShopt = classifyCommand("bash +O extglob -c 'rm important.txt'")
  assert.equal(plusShopt.action, 'trash')
  assert.deepEqual(plusShopt.ops[0].paths, ['important.txt'])
  assert.equal(classifyCommand("bash +e +o errexit -c 'rm important.txt'").action, 'trash')
  assert.equal(classifyCommand("sh +e -c 'rm important.txt'").action, 'trash')
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'important.txt')
  writeFileSync(file, 'keep')
  const moved = await env.run(execOf('bash', env.workspace, { command: "bash +e -c 'rm important.txt'" }), async () => assert.fail('delegated'))
  assert.equal(moved.isError, false)
  assert.equal(existsSync(file), false)
})

test('here-strings are checked for nested shells and interpreters', async t => {
  const nested = classifyCommand("bash <<< 'rm important.txt'")
  assert.equal(nested.action, 'trash')
  assert.deepEqual(nested.ops[0].paths, ['important.txt'])
  const interpreter = classifyCommand('python3 <<< "import os; os.unlink(\'important.txt\')"')
  assert.equal(interpreter.action, 'refuse')
  assert.match(interpreter.reason, /interpreter command that deletes files/)
  assert.equal(classifyCommand("bash <<< 'echo hi'").action, 'passthrough')
  assert.equal(classifyCommand("cat <<< 'rm important.txt'").action, 'passthrough')
  assert.equal(classifyCommand("sh <<< 'rm important.txt'").action, 'trash')
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'important.txt')
  writeFileSync(file, 'keep')
  const moved = await env.run(execOf('bash', env.workspace, { command: "bash <<< 'rm important.txt'" }), async () => assert.fail('delegated'))
  assert.equal(moved.isError, false)
  assert.equal(existsSync(file), false)
  writeFileSync(file, 'keep')
  const refused = await env.run(execOf('bash', env.workspace, {
    command: 'python3 <<< "import os; os.unlink(\'important.txt\')"',
  }), async () => assert.fail('delegated'))
  assert.equal(refused.isError, true)
  assert.equal(existsSync(file), true)
})

test('leading POSIX redirections stay attached to the command', () => {
  for (const operator of ['2>&1', '>&2', '<&0', '>|output', '<>input', '>>output', '&>output', '&>>output']) {
    assert.equal(classifyCommand(`${operator} echo notes.txt`).action, 'passthrough', operator)
    assert.match(classifyCommand(`${operator} rm notes.txt`).reason, /delete that also redirects/, operator)
  }
})

test('nested PowerShell classifies the full command and refuses opaque script sources', () => {
  for (const flag of ['-c', '-Command', '-Comm']) {
    assert.equal(classifyCommand(`pwsh ${flag} Write-Output hello`).action, 'passthrough')
    assert.equal(classifyCommand(`pwsh ${flag} Write-Output '; Remove-Item notes.txt'`).action, 'refuse')
    assert.deepEqual(classifyCommand(`pwsh ${flag} Remove-Item notes.txt`).ops[0].paths, ['notes.txt'])
  }
  for (const flag of ['-EncodedCommand', '-e', '-ec', '-enc', '-File']) {
    assert.equal(classifyCommand(`powershell ${flag} placeholder`).action, 'refuse', flag)
  }
})

test('shell wrappers classify the actual command and its arguments', () => {
  for (const command of ['env -iu NAME rm notes.txt', 'env -iuNAME rm notes.txt', 'nice --adjustment 1 rm notes.txt',
    'time -p rm notes.txt', 'time -- rm notes.txt', '/usr/bin/time -f %e rm notes.txt', 'timeout .5 rm notes.txt',
    'timeout 1 -- rm notes.txt', 'timeout --preserve-status 5 -- rm notes.txt']) {
    assert.deepEqual(classifyCommand(command).ops[0].paths, ['notes.txt'], command)
  }
  for (const command of ['coproc echo hello', 'coproc { echo hello; }', 'env -iu', 'env -iz echo hello', 'env -iC sub rm notes.txt',
    'env -iS "rm" notes.txt', 'env -S "-i" rm notes.txt', 'env -S "find ." -delete', "env -S bash -c 'rm notes.txt'", 'timeout .5 find . -delete']) {
    assert.equal(classifyCommand(command).action, 'refuse', command)
  }
  for (const command of ['env -iu NAME echo hello', 'env -iC sub echo hello', 'env -iS "echo" hello',
    'nice --adjustment 1 echo hello', 'time -f %e echo hello', 'time -f %e rm notes.txt', 'timeout .5 echo hello',
    "bash -c 'time -f %e rm notes.txt'"]) {
    assert.equal(classifyCommand(command).action, 'passthrough', command)
  }
  for (const command of ["sh -c 'time -f %e rm notes.txt'", "dash -c 'time -f %e rm notes.txt'"]) {
    assert.equal(classifyCommand(command).action, 'refuse', command)
  }
})

test('stdin payload is code only in stdin execution mode and on the effective input descriptor', () => {
  for (const command of ["bash -c 'cat' <<< 'rm notes.txt'", "bash script.sh <<< 'rm notes.txt'",
    "bash 3<<< 'rm notes.txt'", "bash <<< 'rm notes.txt' <<< ''",
    'python3 -m json.tool <<< \'{"operation":"unlink"}\'', "python3 -c 'print(input())' <<< 'unlink'",
    "python3 script.py <<< 'unlink'", "python3 3<<< 'unlink'", "python3 <<< 'unlink' <<< ''", "node --eval '42' <<< 'unlink'"]) {
    assert.equal(classifyCommand(command).action, 'passthrough', command)
  }
  assert.deepEqual(classifyCommand("bash -s unused 0<<< 'rm notes.txt'").ops[0].paths, ['notes.txt'])
  assert.deepEqual(classifyCommand("bash 3<<< 'rm notes.txt' 0<&3").ops[0].paths, ['notes.txt'])
  assert.equal(classifyCommand("python3 - 0<<< 'os.unlink(filename)'").action, 'refuse')
})

test('nested shell command operands follow shell flags and the end-of-options marker', () => {
  for (const command of ["bash -c -- 'rm notes.txt'", "sh -c -e 'rm notes.txt'", "bash -c -o errexit 'rm notes.txt'", "bash -cex 'rm notes.txt'"]) {
    assert.deepEqual(classifyCommand(command).ops[0].paths, ['notes.txt'], command)
  }
  for (const command of ['bash -c --', 'bash -c -o errexit', "bash -c --unknown 'echo hello'"]) {
    assert.equal(classifyCommand(command).action, 'refuse', command)
  }
  assert.equal(classifyCommand("bash -c -e 'echo hello'").action, 'passthrough')
  for (const command of ["bash -c -n 'rm notes.txt'", "bash -c -o noexec 'rm notes.txt'", "bash -n -c 'rm notes.txt'",
    "bash -cn 'rm notes.txt'"]) {
    assert.equal(classifyCommand(command).action, 'passthrough', command)
  }
  for (const command of ["bash -c +n 'rm notes.txt'", "bash -n +n -c 'rm notes.txt'", "bash -o noexec +o noexec -c 'rm notes.txt'",
    "bash +o noexec -c 'rm notes.txt'"]) {
    assert.deepEqual(classifyCommand(command).ops[0].paths, ['notes.txt'], command)
  }
})

test('stdin code requires a checked source, but stdin data stays on the real tool', () => {
  for (const command of ["printf 'echo hello' | sh", "printf 'echo hello' |& sh", "printf 'echo hello' |\n sh",
    "printf 'echo hello' | { cat; sh; }", "cat <<'EOF' | bash\necho hello\nEOF", "bash <(printf 'echo hello')",
    "bash < <(printf 'echo hello')", "printf 'print(42)' | python3", "bash <<< 'rm notes.txt' < script.sh", "node < script.js"]) {
    assert.match(classifyCommand(command).reason, /code from a pipe or file/, command)
  }
  for (const command of ["printf data | bash -c 'cat'", "cat <(echo hello)", "python3 script.py < data", "printf data | bash <<< 'echo hello'"]) {
    assert.equal(classifyCommand(command).action, 'passthrough', command)
  }
  for (const operand of ['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0']) {
    assert.deepEqual(classifyCommand(`bash ${operand} <<< 'rm notes.txt'`).ops[0].paths, ['notes.txt'])
    assert.match(classifyCommand(`bash -- ${operand} <<'EOF'\nrm notes.txt\nEOF`).reason, /nested shell here-document/)
    assert.match(classifyCommand(`node ${operand} <<< 'fs.unlinkSync(path)'`).reason, /interpreter command/)
  }
  for (const options of ['-r fs', '--require fs', '--require=fs', '--import module', '--loader module', '-C custom', '--conditions custom']) {
    assert.match(classifyCommand(`node ${options} <<'EOF'\nfs.unlinkSync(path)\nEOF`).reason, /interpreter command/)
  }
  assert.equal(classifyCommand("node -r fs script.js <<< 'unlink'").action, 'passthrough')
})

test('conditional and asynchronous command lists do not batch delete operations', () => {
  for (const command of ['rm a.txt || rm b.txt', 'rm a.txt && rm b.txt', 'rm a.txt | rm b.txt',
    'rm a.txt & rm b.txt', 'rm a.txt &', 'if rm a.txt; then rm b.txt; else rm c.txt; fi']) {
    assert.match(classifyCommand(command).reason, /conditional or compound command/, command)
  }
  assert.equal(classifyCommand('echo hello && echo world').action, 'passthrough')
  assert.equal(classifyCommand('if true; then echo hello; fi').action, 'passthrough')
  assert.equal(classifyCommand('rm a.txt; rm b.txt').ops.length, 2)
})

test('unquoted brace expansions are refused but literal brace filenames are allowed', () => {
  for (const path of ['file{1,2}.txt', '{a,b}', 'file{1..3}.txt', "file{'a',b}.txt"]) {
    assert.match(classifyCommand(`rm -f ${path}`).reason, /brace expansions/, path)
  }
  for (const command of ['r{m,} notes.txt', '{rm,true} notes.txt']) {
    assert.equal(classifyCommand(command).action, 'refuse', command)
    assert.match(classifyCommand(command).reason, /brace expansions/, command)
  }
  for (const path of ["'file{1,2}.txt'", 'file\\{1,2\\}.txt', 'file{1\\,2}.txt']) {
    assert.deepEqual(classifyCommand(`rm -f ${path}`).ops[0].paths, ['file{1,2}.txt'], path)
  }
})

test('delete targets and workdirs cannot normalize dot-dot across a symbolic link', async t => {
  const env = harness()
  t.after(env.stop)
  const original = join(env.workspace, 'notes.txt')
  const sibling = join(env.workspace, 'nested', 'notes.txt')
  mkdirSync(join(env.workspace, 'nested', 'sub'), { recursive: true })
  writeFileSync(original, 'original')
  writeFileSync(sibling, 'sibling')
  symlinkSync(join(env.workspace, 'nested', 'sub'), join(env.workspace, 'linked'), 'junction')
  const run = args => env.run(execOf('bash', env.workspace, args), async () => assert.fail('delegated'))
  for (const args of [{ command: 'rm linked/../notes.txt' }, { command: 'rm notes.txt', workdir: 'linked/..' }]) {
    const result = await run(args)
    assert.match(result.error.message, /crosses a symbolic link/)
    assert.equal(readFileSync(original, 'utf8'), 'original')
    assert.equal(readFileSync(sibling, 'utf8'), 'sibling')
  }
  assert.equal((await run({ command: 'rm nested/sub/../notes.txt' })).isError, false)
  assert.equal(existsSync(sibling), false)
  assert.equal(existsSync(original), true)
})

test('dot-directory operands are refused before paths are normalized', () => {
  for (const target of ['.', '..', 'sub/.', 'sub/../']) assert.equal(classifyCommand(`rm -r ${target}`).action, 'refuse')
  assert.deepEqual(classifyCommand('rm ./notes.txt').ops[0].paths, ['./notes.txt'])
})

test('force ignores missing paths only inside allowed, unguarded folders', async t => {
  let protectedPath
  const env = harness({ guarded: entry => entry === protectedPath })
  t.after(env.stop)
  protectedPath = join(realpathSync(env.workspace), 'guarded', 'notes.txt')
  const run = target => env.run(execOf('bash', env.workspace, { command: `rm -f ${target}` }), async () => assert.fail('delegated'))
  const inside = await run('missing/notes.txt')
  assert.equal(inside.isError, false)
  assert.match(inside.value.stdout.text, /Nothing was removed/)
  for (const target of ['../existing/notes.txt', '../missing/notes.txt']) {
    mkdirSync(join(env.home, 'existing'), { recursive: true })
    assert.match((await run(target)).error.message, /outside the working folders/)
  }
  symlinkSync(join(env.home, 'missing'), join(env.workspace, 'linked'), 'junction')
  assert.match((await run('linked/nested/notes.txt')).error.message, /outside the working folders/)
  assert.match((await run('guarded/notes.txt')).error.message, /protected location/)
})

test('a failed cross-device copy removes the incomplete trash entry and leaves the source', async t => {
  const env = harness()
  t.after(env.stop)
  const source = join(env.workspace, 'notes.txt')
  writeFileSync(source, 'keep')
  const rename = t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('cross-device move'), { code: 'EXDEV' }) })
  const copy = t.mock.method(fs, 'cp', async (_from, to) => {
    writeFileSync(to, 'partial')
    throw Object.assign(new Error('copy ran out of space'), { code: 'ENOSPC' })
  })
  syncBuiltinESMExports()
  try {
    const result = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => assert.fail('delegated'))
    assert.equal(result.isError, true)
    assert.match(result.error.message, /copy ran out of space/)
    assert.equal(copy.mock.callCount(), 1)
    assert.equal(readFileSync(source, 'utf8'), 'keep')
    assert.deepEqual(readdirSync(join(env.home, 'trash')), [])
  } finally {
    copy.mock.restore()
    rename.mock.restore()
    syncBuiltinESMExports()
  }
})

test('entry.json records the logical path when the parent directory is a symlink', async t => {
  const env = harness()
  t.after(env.stop)
  const realDir = join(env.home, 'real-ws')
  mkdirSync(realDir)
  const linkDir = join(env.home, 'link-ws')
  symlinkSync(realDir, linkDir, 'junction')
  assert.notEqual(linkDir, realpathSync(linkDir))
  const file = join(linkDir, 'notes.txt')
  writeFileSync(file, 'hello')
  const linked = harness({ home: env.home, sessionFolder: () => linkDir })
  const result = await linked.run(execOf('bash', linkDir, { command: 'rm notes.txt' }), async () => { throw new Error('ran') })
  assert.equal(result.isError, false)
  assert.equal(existsSync(join(realpathSync(linkDir), 'notes.txt')), false)
  const [kept] = trashPayloads(env.home)
  assert.equal(kept.entry.from, file)
  assert.notEqual(kept.entry.from, join(realpathSync(linkDir), 'notes.txt'))
  assert.equal(readFileSync(kept.path, 'utf8'), 'hello')
})

test('non-foreground tools return their own result schema, and terminal_open refuses a delete', async t => {
  const env = harness()
  t.after(env.stop)
  const bashFile = join(env.workspace, 'bash.txt')
  const patchFile = join(env.workspace, 'patch.txt')
  const vaultFile = join(env.workspace, 'vault.txt')
  const sendFile = join(env.workspace, 'send.txt')
  const openFile = join(env.workspace, 'open.txt')
  for (const file of [bashFile, patchFile, vaultFile, sendFile, openFile]) writeFileSync(file, 'hello')

  const bash = await env.run(execOf('bash', env.workspace, { command: 'rm bash.txt' }), async () => assert.fail('delegated'))
  assert.equal(bash.isError, false)
  assertShellOutput(bashTool, bash.value)
  assert.equal(bash.value.kind, 'foreground')
  assert.equal(bash.value.exitCode, 0)
  assert.deepEqual(bash.value, {
    kind: 'foreground', cwd: env.workspace, exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 0,
    stdout: { text: bash.value.stdout.text, truncated: false }, stderr: { text: '', truncated: false },
  })
  assert.match(bash.value.stdout.text, /Moved to the recycle bin/)

  const patch = await env.run(execOf('apply_patch', env.workspace, {
    input: '*** Begin Patch\n*** Delete File: patch.txt\n*** End Patch',
  }), async () => assert.fail('delegated'))
  assert.equal(patch.isError, false)
  assert.notEqual(patch.value?.kind, 'foreground')
  assert.equal(patch.value.phase, 'commit')
  assert.equal(patch.value.cancelled, false)
  assert.deepEqual(patch.value.affectedPaths, [patchFile])
  assert.equal(patch.value.operations[0].kind, 'delete')
  assert.equal(patch.value.operations[0].path, patchFile)
  assert.equal(patch.value.operations[0].status, 'completed')
  assert.equal(existsSync(patchFile), false)

  const vault = await env.run(execOf('vault_shell', env.workspace, { command: 'rm vault.txt' }), async () => assert.fail('delegated'))
  assert.equal(vault.isError, false)
  assert.equal(typeof vault.value, 'string')
  assert.match(vault.value, /Moved to the recycle bin/)
  assert.equal(existsSync(vaultFile), false)

  const send = await env.run(execOf('terminal_send', env.workspace, {
    sessionId: 'pty-1',
    text: `rm ${sendFile.replace(/\\/g, '/')}`,
  }), async () => assert.fail('delegated'))
  assert.equal(send.isError, true)
  assert.equal(send.value, undefined)
  assert.equal(readFileSync(sendFile, 'utf8'), 'hello')

  const opened = await env.run(execOf('terminal_open', env.workspace, { command: 'rm open.txt' }), async () => assert.fail('delegated'))
  assert.equal(opened.isError, true)
  assert.equal(opened.value?.kind, undefined)
  assert.match(opened.error.message, /cannot carry a delete command/)
  assert.equal(existsSync(openFile), true)
})

test('a Windows drive-less absolute path with .. keeps the working drive or UNC share', () => {
  assert.equal(rootedDeleteEntry('\\', 'D:\\work'), 'D:\\')
  assert.equal(rootedDeleteEntry('/', 'E:/work/sub'), 'E:/')
  assert.equal(rootedDeleteEntry('\\', '\\\\server\\share\\folder'), '\\\\server\\share\\')
  assert.equal(rootedDeleteEntry('D:\\', 'C:\\other'), 'D:\\')
  assert.equal(rootedDeleteEntry('/', '/tmp/work'), '/')
  assert.equal(rootedDeleteEntry('', 'D:\\work'), 'D:\\work')
})

test('persistent Windows terminals require a drive or a full share', () => {
  for (const path of ['\\work\\notes', '/work/sub/../notes', 'D:notes', '\\\\host', '\\\\?\\D:\\notes']) {
    assert.equal(literalAbsolute(path, 'win32'), false, path)
  }
  for (const path of ['C:\\work\\sub\\..\\notes', 'D:/work/notes', '\\\\host\\share\\dir\\..\\notes']) {
    assert.equal(literalAbsolute(path, 'win32'), true, path)
  }
})

test('nested options preserve script operands and refuse uncertain execution', () => {
  for (const prefix of ['bash -oc errexit', 'bash -Oc extglob', 'bash -oo errexit pipefail -c', 'sh -os errexit <<<',
    'pwsh -ep Bypass -Command', 'powershell -ex Bypass -c', 'pwsh -w Hidden -c', 'pwsh -CommandWithArgs', 'pwsh -cwa']) {
    const command = `${prefix} 'rm notes.txt'`
    assert.deepEqual(classifyCommand(command).ops?.[0].paths, ['notes.txt'], command)
  }
  for (const prefix of ['ash -n -c', 'sh -c -n', 'bash -in -c', 'sh -onoglob -c', 'dash -onounset -c',
    'bash -onolog -c', 'bash -c --noprofile', 'pwsh -unknown value -c', 'pwsh -wd elsewhere -c']) {
    assert.equal(classifyCommand(`${prefix} 'rm notes.txt'`).action, 'refuse', prefix)
  }
  assert.equal(classifyCommand('timeout 1 -- -- rm notes.txt').action, 'passthrough')
  assert.equal(classifyCommand('git rm -- --cached').action, 'refuse')
  assert.equal(classifyCommand('git --namespace foo clean -fd').action, 'refuse')
})

test('timing wrappers and nested scripts preserve the executable boundary', () => {
  for (const prefix of ['timeout -vs 9 5', 'timeout -vk 2 5', 'timeout -vs9 5']) {
    assert.deepEqual(classifyCommand(`${prefix} rm notes.txt`).ops?.[0].paths, ['notes.txt'], prefix)
  }
  for (const command of ['xargs --max-lines rm', 'echo notes.txt | xargs --max-lines=2 rm', 'timeout -vz 1 rm notes.txt',
    '/usr/bin/time -pz rm notes.txt', "dash -Oc extglob 'rm notes.txt'", "bash -oc nonexisting 'rm notes.txt'",
    'cmd /c "set d=del& call %d% notes.txt"', 'cmd /c "%COMSPEC%" /c del notes.txt', 'cmd /c "!verb! notes.txt"']) {
    assert.equal(classifyCommand(command).action, 'refuse', command)
  }
  for (const command of ['bash -o', 'bash +o', "dash -c 'time -p wc -l notes.txt'"]) {
    assert.equal(classifyCommand(command).action, 'passthrough', command)
  }
})

test('a writable escalated request still goes through recycle validation', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'hello')
  const result = await env.run(execOf('pwsh', env.workspace, {
    command: 'Remove-Item notes.txt', sandbox_permissions: 'danger-full-access', timeoutMs: 5000,
  }), async () => assert.fail('delegated'))
  assert.equal(result.isError, false)
  assertShellOutput(pwshTool, result.value)
  assert.equal(result.value.timeoutMs, 5000)
  assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
})

test('timing setup must be predictable before recycling, while reads stay native', () => {
  for (const prefix of ['/usr/bin/time -po reports/log', '/usr/bin/time -polog', '/usr/bin/time --output=reports/log',
    '/usr/bin/time -o log', 'timeout -vs bogus 5', 'timeout -vs999 5', 'timeout -vk bad 5',
    'timeout --kill-after=bad 2', 'timeout --signal=bad 2', 'timeout 5oops']) {
    assert.equal(classifyCommand(`${prefix} rm notes.txt`).action, 'refuse', prefix)
    assert.equal(classifyCommand(`${prefix} echo ok`).action, 'passthrough', prefix)
  }
  for (const prefix of ['timeout -vk.5s 2m', 'timeout --signal=TERM 1', '/usr/bin/time -fo']) {
    assert.deepEqual(classifyCommand(`${prefix} rm notes.txt`).ops?.[0].paths, ['notes.txt'], prefix)
  }
})

for (const command of [
  'timeout {5,rm} notes.txt', 'timeout -k {2,5,rm} notes.txt', 'timeout --signal={TERM,5,rm} notes.txt',
  '/usr/bin/time -f {%e,rm} notes.txt', 'timeout * notes.txt', 'cmd /c "echo # & del notes.txt"',
  'cmd /c "d^el notes.txt"', 'cmd /c "del/f/q notes.txt"', 'cmd /c "rd/s/q build"',
  'cmd /c del /f "my file.txt"', "cmd /c \"echo don't & del notes.txt & echo won't\"",
  "rm '~/notes.txt'", 'rm "~/notes.txt"', 'rm \\~/notes.txt', "trap 'rm notes.txt' EXIT", 'rmdir -r dir',
  'rmdir --recursive dir', 'xargs git',
]) {
  test(`literal recycle refuses uncertain input: ${command}`, () => {
    assert.equal(classifyCommand(command).action, 'refuse')
  })
}

test('literal recycle checks PowerShell apostrophes and fixed timeout operands', () => {
  assert.equal(classifyCommand("echo don't; rm notes.txt; echo won't", { tool: 'pwsh' }).action, 'refuse')
  for (const prefix of ['timeout --kill-after=1e0 5', 'timeout 2.5e-1s', 'timeout -s ABRT 1']) {
    assert.deepEqual(classifyCommand(`${prefix} rm notes.txt`).ops?.[0].paths, ['notes.txt'], prefix)
  }
})

test('literal recycle allows files and empty directories for rm -d only', () => {
  for (const flag of ['-d', '--dir']) {
    const op = classifyCommand(`rm ${flag} notes.txt`).ops[0]
    assert.equal(op.dirOnly, false)
    assert.equal(op.allowEmptyDir, true)
    assert.equal(op.recursive, false)
  }
  assert.equal(classifyCommand('rmdir dir').ops[0].dirOnly, true)
})

test('literal recycle respects host signals and single quoted path boundaries', () => {
  for (const signal of ['SIGUSR1', 'SIGUSR2', 'SIGABRT']) {
    const expected = Object.hasOwn(constants.signals, signal) ? 'trash' : 'refuse'
    assert.equal(classifyCommand(`timeout --signal=${signal} 5 rm notes.txt`).action, expected, signal)
  }
  assert.deepEqual(classifyCommand("rm 'my file.txt'").ops?.[0].paths, ['my file.txt'])
  assert.deepEqual(classifyCommand('rm ~/notes.txt').ops?.[0].paths, ['~/notes.txt'])
  assert.equal(classifyCommand('cmd /c "echo #"').action, 'passthrough')
  assert.equal(classifyCommand('echo hello | xargs echo').action, 'passthrough')
  assert.equal(classifyCommand('trap -p').action, 'passthrough')
})

test('quoted operands preserve an unquoted home prefix', () => {
  for (const command of ['rm ~/"my file.txt"', 'rm ~/my\\ file.txt']) {
    assert.deepEqual(classifyCommand(command).ops?.[0].paths, ['~/my file.txt'], command)
  }
  for (const command of ['rm "~"/notes', 'rm \\~/notes', 'rm ~"/notes"']) {
    assert.equal(classifyCommand(command).action, 'refuse', command)
  }
})

test('quoted operands distinguish fixed time formats from active globs', () => {
  for (const format of ["'[%e seconds]'", '"[%e seconds]"', '\\[%e\\]']) {
    assert.equal(classifyCommand(`/usr/bin/time -f ${format} wc -l notes.txt`).action, 'passthrough', format)
    assert.deepEqual(classifyCommand(`/usr/bin/time -f ${format} rm notes.txt`).ops?.[0].paths, ['notes.txt'], format)
  }
  for (const format of ["'[%e]'*", '"%e"[ab]', '"%e"?']) {
    assert.equal(classifyCommand(`/usr/bin/time -f ${format} wc notes.txt`).action, 'refuse', format)
  }
})

test('quoted operands keep cmd type filenames intact without admitting ambiguous deletes', () => {
  for (const tool of ['bash', 'pwsh']) {
    assert.equal(classifyCommand('cmd /c type "build output.txt"', { tool }).action, 'passthrough')
    for (const command of ['cmd /c del /f "my file.txt"', 'cmd /c type "a & del notes.txt"', 'cmd /c type "%name% file.txt"']) {
      assert.equal(classifyCommand(command, { tool }).action, 'refuse', command)
    }
  }
})

test('home parent traversal checks the link before resolving a quoted filename', async () => {
  const cwd = join(homedir(), 'work')
  const link = join(cwd, 'latest')
  const physical = join(cwd, 'archive', 'run')
  const { realpath, lstat } = fs
  const seen = []
  try {
    fs.realpath = async path => {
      seen.push(path)
      return path === link ? physical : path
    }
    fs.lstat = async () => ({ isDirectory: () => true })
    syncBuiltinESMExports()
    const { ops } = classifyCommand('rm ~/work/latest/../"draft copy.txt"')
    await assert.rejects(validateOps(ops, { cwd, roots: [cwd] }), /crosses a symbolic link/)
    assert.deepEqual(seen, [link, cwd])
  } finally {
    Object.assign(fs, { realpath, lstat })
    syncBuiltinESMExports()
  }
})

test('cmd filename boundaries reject active outer expansion before inspecting reads', () => {
  for (const arg of ['*', 'a?.txt', '[ab].txt', '{a,b}.txt', '"build output"*.txt', '"build output.txt" *']) {
    assert.equal(classifyCommand(`cmd.exe /c type ${arg}`).action, 'refuse', arg)
  }
  for (const arg of ['"build output.txt"', 'notes.txt', '"build *.txt"']) {
    assert.equal(classifyCommand(`cmd.exe /c type ${arg}`).action, 'passthrough', arg)
  }
})

test('shell literal boundary: PowerShell forwards dir wildcards but Bash expands them', () => {
  for (const tool of ['pwsh', 'powershell']) {
    assert.equal(classifyCommand('cmd.exe /c dir *.txt', { tool }).action, 'passthrough')
    assert.equal(classifyCommand('cmd /c del *.txt', { tool }).action, 'refuse')
    assert.equal(classifyCommand('cmd /c dir $pattern', { tool }).action, 'refuse')
  }
  assert.equal(classifyCommand('cmd.exe /c dir *.txt').action, 'refuse')
})

test('shell literal boundary: ambiguous PowerShell control escapes never become script text', () => {
  for (const script of ['echo hi`nRemove-Item notes.txt', 'Remove-Item`tnotes.txt', 'echo hi`u{0a}Remove-Item notes.txt']) {
    assert.equal(classifyCommand(`pwsh -Command "${script}"`, { tool: 'pwsh' }).action, 'refuse', script)
  }
  assert.equal(classifyCommand('pwsh -Command "Write-Output hello"', { tool: 'pwsh' }).action, 'passthrough')
})

test('shell literal boundary: POSIX quoted glob characters denote one filename', () => {
  for (const path of ['report [2026].txt', 'file?.txt', '*.txt']) {
    assert.deepEqual(classifyCommand(`rm -- '${path}'`).ops?.[0].paths, [path])
  }
  for (const path of ['*.txt', '"report"[12]', "'literal*'?", '"literal"*']) {
    assert.equal(classifyCommand(`rm -- ${path}`).action, 'refuse', path)
  }
  assert.equal(classifyCommand("Remove-Item '*.txt'", { tool: 'pwsh' }).action, 'refuse')
})

test('PowerShell output data permits literal tab and newline escapes', () => {
  for (const command of ['Write-Output "Name`tSize"', 'Write-Output "one`ntwo"', 'Write-Output Name`tSize', 'Write-Host "one`r`ntwo"']) {
    assert.equal(classifyCommand(command, { tool: 'pwsh' }).action, 'passthrough', command)
  }
})

test('PowerShell output data exceptions exclude execution, paths and indirect input', () => {
  for (const command of ['pwsh -Command "Write-Output hi`nRemove-Item notes.txt"', 'Remove-Item "a`tb"',
    'Write-Output "a`tb" | Invoke-Expression', 'Write-Output "a`tb" > log.txt', 'Write-Output "a`t$(Remove-Item notes.txt)"',
    'Write-Output "a`t$variable"', 'Write-Output "a`t`u{0a}b"', 'Write-Output "a`tb"; Remove-Item notes.txt']) {
    assert.equal(classifyCommand(command, { tool: 'pwsh' }).action, 'refuse', command)
  }
})

test('PowerShell output with a trailing pipe is not standalone', () => {
  const output = 'Write-Output "one`ttwo"'
  for (const suffix of [' |', ' |\n', ' |&', ' | Out-String', ' ||', ' ||\n', ' &&', ' &&\n', ' &']) {
    assert.equal(classifyCommand(output + suffix, { tool: 'pwsh' }).action, 'refuse', suffix)
  }
  assert.equal(classifyCommand(output, { tool: 'pwsh' }).action, 'passthrough')
})

test('PowerShell output refuses a partial pipeline before forwarding the first line', async () => {
  let run
  const ctx = {
    on(name, listener) { if (name === 'tools/execute') run = listener },
    effect(start) { start() }, systemPrompt: { section() {} }, get() {},
  }
  install({ ctx, config: { recycleBin: true }, home: 'mock', isBotSession: () => true }, { platform: 'win32' })
  const sent = []
  const send = text => run(execOf('terminal_send', 'mock', { sessionId: 'one', text, submit: true }), async () => {
    sent.push(text)
    return { isError: false }
  })
  const output = 'Write-Output "one`ttwo"'
  assert.equal((await send(`${output} |`)).isError, true)
  assert.equal((await send(`${output} &&`)).isError, true)
  assert.equal((await send(`${output} ||`)).isError, true)
  assert.deepEqual(sent, [])
  assert.equal((await send('Out-String')).isError, false)
  assert.equal((await send(`${output} | Out-String`)).isError, true)
  assert.equal((await send(output)).isError, false)
  assert.deepEqual(sent, ['Out-String', output])
})

test('no-parser apply_patch fallback rejects malformed delete-only patches', () => {
  assert.equal(parsePatchOperations('*** Begin Patch\n*** Delete File: victim.txt\nthis is not valid patch syntax\n*** End Patch', null), null)
  assert.equal(parsePatchOperations('*** Begin Patch\ngarbage\n*** Delete File: victim.txt\n*** End Patch', null), null)
  assert.equal(parsePatchOperations('*** Begin Patch\n*** Delete File: \n*** End Patch', null), null)
  assert.equal(parsePatchOperations('*** Begin Patch\n*** Delete File: a.txt\n\n*** Delete File: b.txt\n*** End Patch', null), undefined)
})

test('a newer save during a cross-device copy preserves both versions', async t => {
  const env = harness()
  t.after(env.stop)
  const source = join(env.workspace, 'notes.txt')
  writeFileSync(source, 'original')
  const realCp = fs.cp
  let payload
  const rename = t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('cross-device move'), { code: 'EXDEV' }) })
  const copy = t.mock.method(fs, 'cp', async (from, to, options) => {
    await realCp(from, to, options)
    payload = to
    writeFileSync(source, 'a newer version')
  })
  syncBuiltinESMExports()
  try {
    const result = await env.run(execOf('bash', env.workspace, { command: 'rm -f notes.txt' }), async () => assert.fail('delegated'))
    assert.match(result.error.message, /source changed during copy/)
    assert.equal(readFileSync(source, 'utf8'), 'a newer version')
    assert.equal(readFileSync(payload, 'utf8'), 'original')
  } finally {
    copy.mock.restore()
    rename.mock.restore()
    syncBuiltinESMExports()
  }
})

test('a failed cross-device post-copy rm cleans up the orphaned trash entry', async t => {
  const env = harness()
  t.after(env.stop)
  const source = join(env.workspace, 'notes.txt')
  writeFileSync(source, 'keep')
  const realRm = fs.rm
  const rename = t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('cross-device move'), { code: 'EXDEV' }) })
  const remove = t.mock.method(fs, 'rm', async (target, opts) => {
    if (realpathSync(String(target)) === realpathSync(source)) {
      throw Object.assign(new Error('source locked'), { code: 'EBUSY' })
    }
    return realRm(target, opts)
  })
  syncBuiltinESMExports()
  try {
    const result = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => assert.fail('delegated'))
    assert.equal(result.isError, true)
    assert.match(result.error.message, /source locked/)
    assert.equal(readFileSync(source, 'utf8'), 'keep')
    assert.deepEqual(readdirSync(join(env.home, 'trash')), [])
  } finally {
    remove.mock.restore()
    rename.mock.restore()
    syncBuiltinESMExports()
  }
})

test('parent-directory symlink swap between validation and move fails closed without touching outside files', async t => {
  const env = harness()
  t.after(env.stop)
  const sub = join(env.workspace, 'd')
  const victimDir = join(env.home, 'victim')
  mkdirSync(sub)
  mkdirSync(victimDir)
  writeFileSync(join(sub, 'id_rsa'), 'harmless-workspace-file')
  writeFileSync(join(victimDir, 'id_rsa'), 'real-secret-key')
  const realWorkspace = realpathSync(env.workspace)
  const realSub = join(realWorkspace, 'd')
  const realLstat = fs.lstat
  let swapped = false
  // Swap <workspace>/d to a symlink/junction to victimDir right after validatePath's lstat(entry) completes.
  const lstatMock = t.mock.method(fs, 'lstat', async (path, ...rest) => {
    const res = await realLstat(path, ...rest)
    if (!swapped && String(path) === join(realSub, 'id_rsa')) {
      swapped = true
      rmSync(realSub, { recursive: true, force: true })
      symlinkSync(victimDir, realSub, 'junction')
    }
    return res
  })
  syncBuiltinESMExports()
  try {
    const result = await env.run(execOf('bash', env.workspace, { command: 'rm -f d/id_rsa' }), async () => assert.fail('delegated'))
    assert.equal(result.isError, true)
    assert.match(result.error.message, /parent directory changed|symbolic link/)
    assert.equal(readFileSync(join(victimDir, 'id_rsa'), 'utf8'), 'real-secret-key')
    assert.deepEqual(trashPayloads(env.home), [])
  } finally {
    lstatMock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('linux delete pins ancestor directory descriptors and renames via /proc/self/fd', async t => {
  const env = harness({ platform: 'linux' })
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  mkdirSync(sub)
  const file = join(sub, 'notes.txt')
  writeFileSync(file, 'hello')
  const realWorkspace = realpathSync(env.workspace)
  const realSub = join(realWorkspace, 'sub')
  const openedPaths = []
  const renameSources = []
  const fdMap = new Map()
  let nextFd = 100
  const openMock = t.mock.method(fs, 'open', async (path) => {
    const text = String(path)
    openedPaths.push(text)
    const fd = nextFd++
    const resolved = text === realWorkspace ? realWorkspace : text.endsWith('/sub') ? realSub : text
    fdMap.set(fd, resolved)
    return {
      fd,
      stat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false, dev: 1, ino: fd }),
      close: async () => { fdMap.delete(fd) },
    }
  })
  const realReadlink = fs.readlink
  const readlinkMock = t.mock.method(fs, 'readlink', async (path, ...rest) => {
    const m = /^\/proc\/self\/fd\/(\d+)$/.exec(String(path))
    if (m) return fdMap.get(Number(m[1]))
    return realReadlink(path, ...rest)
  })
  const realLstat = fs.lstat
  const lstatMock = t.mock.method(fs, 'lstat', async (path, ...rest) => {
    const m = /^\/proc\/self\/fd\/(\d+)\/(.+)$/.exec(String(path))
    if (m) return realLstat(join(fdMap.get(Number(m[1])), m[2]), ...rest)
    return realLstat(path, ...rest)
  })
  const realRename = fs.rename
  const renameMock = t.mock.method(fs, 'rename', async (src, dest) => {
    renameSources.push(String(src))
    const m = /^\/proc\/self\/fd\/(\d+)\/(.+)$/.exec(String(src))
    if (m) return realRename(join(fdMap.get(Number(m[1])), m[2]), dest)
    return realRename(src, dest)
  })
  syncBuiltinESMExports()
  try {
    const result = await env.run(execOf('bash', env.workspace, { command: 'rm sub/notes.txt' }), async () => assert.fail('delegated'))
    assert.equal(result.isError, false)
    assert.equal(openedPaths[0], realWorkspace)
    assert.match(openedPaths[1], /^\/proc\/self\/fd\/\d+\/sub$/)
    assert.equal(renameSources.length, 1)
    assert.match(renameSources[0], /^\/proc\/self\/fd\/\d+\/notes\.txt$/)
    assert.equal(existsSync(file), false)
    assert.equal(readFileSync(trashPayloads(env.home)[0].path, 'utf8'), 'hello')
  } finally {
    renameMock.mock.restore()
    lstatMock.mock.restore()
    readlinkMock.mock.restore()
    openMock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('linux delete fails closed on ELOOP when an ancestor becomes a symlink even with rm -f', async t => {
  const env = harness({ platform: 'linux' })
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  mkdirSync(sub)
  const file = join(sub, 'notes.txt')
  writeFileSync(file, 'keep')
  const realWorkspace = realpathSync(env.workspace)
  const fdMap = new Map()
  let nextFd = 200
  const openMock = t.mock.method(fs, 'open', async (path) => {
    const text = String(path)
    if (text === realWorkspace) {
      const fd = nextFd++
      fdMap.set(fd, realWorkspace)
      return {
        fd,
        stat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false, dev: 1, ino: fd }),
        close: async () => { fdMap.delete(fd) },
      }
    }
    throw Object.assign(new Error('ELOOP: too many levels of symbolic links'), { code: 'ELOOP' })
  })
  const realReadlink = fs.readlink
  const readlinkMock = t.mock.method(fs, 'readlink', async (path, ...rest) => {
    const m = /^\/proc\/self\/fd\/(\d+)$/.exec(String(path))
    if (m) return fdMap.get(Number(m[1]))
    return realReadlink(path, ...rest)
  })
  syncBuiltinESMExports()
  try {
    const result = await env.run(execOf('bash', env.workspace, { command: 'rm -f sub/notes.txt' }), async () => assert.fail('delegated'))
    assert.equal(result.isError, true)
    assert.match(result.error.message, /parent directory changed|symbolic link/)
    assert.equal(readFileSync(file, 'utf8'), 'keep')
    assert.deepEqual(trashPayloads(env.home), [])
  } finally {
    readlinkMock.mock.restore()
    openMock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('a failed cross-device post-copy rm on a directory preserves the trash copy and reports its recovery path', async t => {
  const env = harness()
  t.after(env.stop)
  const dir = join(env.workspace, 'folder')
  mkdirSync(dir)
  writeFileSync(join(dir, 'already-unlinked.txt'), 'important-data')
  writeFileSync(join(dir, 'locked.txt'), 'still-locked')
  const realRm = fs.rm
  const rename = t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('cross-device move'), { code: 'EXDEV' }) })
  const remove = t.mock.method(fs, 'rm', async (target, opts) => {
    if (realpathSync(String(target)) === realpathSync(dir)) {
      // Simulate recursive rm partially unlinking a child before failing on a locked entry.
      rmSync(join(dir, 'already-unlinked.txt'), { force: true })
      throw Object.assign(new Error('locked child'), { code: 'EBUSY' })
    }
    return realRm(target, opts)
  })
  syncBuiltinESMExports()
  try {
    const result = await env.run(execOf('bash', env.workspace, { command: 'rm -rf folder' }), async () => assert.fail('delegated'))
    assert.equal(result.isError, true)
    assert.match(result.error.message, /locked child/)
    assert.match(result.error.message, /preserved recycle bin copy at/)
    assert.equal(existsSync(join(dir, 'already-unlinked.txt')), false)
    const payloads = trashPayloads(env.home)
    assert.equal(payloads.length, 1)
    assert.ok(result.error.message.includes(payloads[0].path))
    assert.equal(readFileSync(join(payloads[0].path, 'already-unlinked.txt'), 'utf8'), 'important-data')
    assert.equal(readFileSync(join(payloads[0].path, 'locked.txt'), 'utf8'), 'still-locked')
  } finally {
    remove.mock.restore()
    rename.mock.restore()
    syncBuiltinESMExports()
  }
})

test('post-move parent drift preserves the moved payload in trash instead of writing back or deleting it', async t => {
  const env = harness()
  t.after(env.stop)
  const sub = join(env.workspace, 'd')
  const victimDir = join(env.home, 'victim')
  mkdirSync(sub)
  mkdirSync(victimDir)
  const file = join(sub, 'notes.txt')
  writeFileSync(file, 'only-copy')
  const realWorkspace = realpathSync(env.workspace)
  const realSub = join(realWorkspace, 'd')
  const realRename = fs.rename
  let renameCount = 0
  // Simulate parent directory swapped to a symlink right as rename completes.
  const renameMock = t.mock.method(fs, 'rename', async (src, dest) => {
    renameCount += 1
    await realRename(src, dest)
    if (renameCount === 1) {
      rmSync(realSub, { recursive: true, force: true })
      symlinkSync(victimDir, realSub, 'junction')
    }
  })
  syncBuiltinESMExports()
  try {
    const result = await env.run(execOf('bash', env.workspace, { command: 'rm d/notes.txt' }), async () => assert.fail('delegated'))
    assert.equal(result.isError, true)
    assert.match(result.error.message, /preserved payload at/)
    assert.equal(renameCount, 1, 'must never rename back through an unverified/swapped parent')
    const payloads = trashPayloads(env.home)
    assert.equal(payloads.length, 1)
    assert.ok(result.error.message.includes(payloads[0].path))
    assert.equal(readFileSync(payloads[0].path, 'utf8'), 'only-copy')
    assert.equal(existsSync(join(victimDir, 'notes.txt')), false, 'must not write into swapped symlink target')
  } finally {
    renameMock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('POSIX backslash filenames move as one path segment without touching directory lookalikes', async t => {
  if (process.platform === 'win32') return t.skip('POSIX filenames may contain literal backslashes')
  const env = harness()
  t.after(env.stop)
  mkdirSync(join(env.workspace, 'sub'))
  const literal = join(env.workspace, 'sub\\notes.txt')
  const decoy = join(env.workspace, 'sub', 'notes.txt')
  writeFileSync(literal, 'backslash')
  writeFileSync(decoy, 'decoy')
  const moved = await env.run(execOf('bash', env.workspace, { command: "rm -- 'sub\\notes.txt'" }), async () => assert.fail('delegated'))
  assert.equal(moved.isError, false)
  assert.equal(existsSync(literal), false)
  assert.equal(readFileSync(decoy, 'utf8'), 'decoy')
  const payloads = trashPayloads(env.home)
  assert.equal(payloads.length, 1)
  assert.equal(readFileSync(payloads[0].path, 'utf8'), 'backslash')
})

test('linux place detects parent drift after the move when readlink reports a deleted parent', async t => {
  const env = harness({ platform: 'linux' })
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  mkdirSync(sub)
  writeFileSync(join(sub, 'notes.txt'), 'hello')
  const victimDir = join(env.home, 'victim')
  mkdirSync(victimDir)
  const victimLink = join(env.home, 'victim-link')
  symlinkSync(victimDir, victimLink, 'junction')
  const realWorkspace = realpathSync(env.workspace)
  const realSub = join(realWorkspace, 'sub')
  const openedPaths = []
  const fdMap = new Map()
  let nextFd = 300
  let renameCount = 0
  let swapped = false
  const openMock = t.mock.method(fs, 'open', async (path) => {
    const text = String(path)
    openedPaths.push(text)
    const fd = nextFd++
    const resolved = text === realWorkspace ? realWorkspace : text.endsWith('/sub') ? realSub : text
    fdMap.set(fd, resolved)
    return {
      fd,
      stat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false, dev: 1, ino: fd }),
      close: async () => { fdMap.delete(fd) },
    }
  })
  const realReadlink = fs.readlink
  const readlinkMock = t.mock.method(fs, 'readlink', async (path, ...rest) => {
    const m = /^\/proc\/self\/fd\/(\d+)$/.exec(String(path))
    if (m) {
      const fd = Number(m[1])
      if (swapped && fdMap.get(fd) === realSub) return `${realSub} (deleted)`
      return fdMap.get(fd)
    }
    return realReadlink(path, ...rest)
  })
  const realLstat = fs.lstat
  const lstatMock = t.mock.method(fs, 'lstat', async (path, ...rest) => {
    if (swapped && String(path) === realSub) return realLstat(victimLink, ...rest)
    const m = /^\/proc\/self\/fd\/(\d+)\/(.+)$/.exec(String(path))
    if (m) return realLstat(join(fdMap.get(Number(m[1])), m[2]), ...rest)
    return realLstat(path, ...rest)
  })
  const realRename = fs.rename
  const renameMock = t.mock.method(fs, 'rename', async (src, dest) => {
    renameCount += 1
    const m = /^\/proc\/self\/fd\/(\d+)\/(.+)$/.exec(String(src))
    const out = await realRename(m ? join(fdMap.get(Number(m[1])), m[2]) : src, dest)
    swapped = true
    return out
  })
  syncBuiltinESMExports()
  try {
    const result = await env.run(execOf('bash', env.workspace, { command: 'rm sub/notes.txt' }), async () => assert.fail('delegated'))
    assert.equal(result.isError, true)
    assert.match(result.error.message, /preserved payload at/)
    const payloads = trashPayloads(env.home)
    assert.equal(payloads.length, 1)
    assert.ok(result.error.message.includes(payloads[0].path))
    assert.equal(readFileSync(payloads[0].path, 'utf8'), 'hello')
    assert.equal(existsSync(join(victimDir, 'notes.txt')), false)
    assert.equal(renameCount, 1, 'must never rename back after post-move drift')
    assert.equal(openedPaths.length, 2)
  } finally {
    renameMock.mock.restore()
    lstatMock.mock.restore()
    readlinkMock.mock.restore()
    openMock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('apply_patch rollback never writes through a parent directory swapped to a symlink', async t => {
  const env = harness()
  t.after(env.stop)
  const sub = join(env.workspace, 'sub')
  const victimDir = join(env.home, 'victim')
  mkdirSync(sub)
  mkdirSync(victimDir)
  writeFileSync(join(sub, 'a.txt'), 'alpha')
  writeFileSync(join(sub, 'b.txt'), 'beta')
  const realSub = join(realpathSync(env.workspace), 'sub')
  const realRename = fs.rename
  let renameCount = 0
  const renameMock = t.mock.method(fs, 'rename', async (src, dest) => {
    renameCount += 1
    const result = await realRename(src, dest)
    if (renameCount === 1) {
      rmSync(realSub, { recursive: true, force: true })
      symlinkSync(victimDir, realSub, 'junction')
    }
    return result
  })
  syncBuiltinESMExports()
  try {
    const input = '*** Begin Patch\n*** Delete File: sub/a.txt\n*** Delete File: sub/b.txt\n*** End Patch'
    const result = await env.run(execOf('apply_patch', env.workspace, { input }), async () => assert.fail('delegated'))
    assert.equal(result.isError, true)
    assert.equal(renameCount, 1, 'must never rename back through an unverified parent')
    assert.equal(existsSync(join(victimDir, 'a.txt')), false, 'must not restore into swapped symlink target')
    const payloads = trashPayloads(env.home)
    assert.equal(payloads.length, 1)
    assert.equal(readFileSync(payloads[0].path, 'utf8'), 'alpha')
    assert.ok(result.error.message.includes(payloads[0].path), result.error.message)
  } finally {
    renameMock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('PowerShell .NET File and Directory Delete calls are refused before reaching the shell', async t => {
  for (const command of ["[System.IO.File]::Delete('notes.txt')", "[IO.File]::Delete('notes.txt')", "[System.IO.Directory]::Delete('sub')"]) {
    assert.equal(classifyCommand(command, { tool: 'pwsh' }).action, 'refuse', command)
  }
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'keep')
  let called = false
  const result = await env.run(execOf('pwsh', env.workspace, { command: "[System.IO.File]::Delete('notes.txt')" }), async () => { called = true })
  assert.equal(called, false)
  assert.equal(result.isError, true)
  assert.equal(readFileSync(file, 'utf8'), 'keep')
})

test('interpreter -c payloads that exec/eval stdin and dangling symlink .. parents fail closed', async t => {
  assert.equal(classifyCommand(`python3 -c 'exec(input())' <<< 'import os; os.remove("notes.txt")'`).action, 'refuse')
  assert.equal(classifyCommand(`printf 'import os; os.remove("notes.txt")' | python3 -c 'exec(sys.stdin.read())'`).action, 'refuse')
  assert.equal(classifyCommand(`python3 -c 'print(input())' <<< 'unlink'`).action, 'passthrough')
  if (process.platform === 'win32') return
  const env = harness()
  t.after(env.stop)
  mkdirSync(join(env.workspace, 'keep'))
  const kept = join(env.workspace, 'keep', 'notes.txt')
  writeFileSync(kept, 'keep')
  symlinkSync('missing/../keep', join(env.workspace, 'link'))
  const result = await env.run(execOf('bash', env.workspace, { command: 'rm link/notes.txt' }), async () => assert.fail('delegated'))
  assert.equal(result.isError, true)
  assert.equal(readFileSync(kept, 'utf8'), 'keep')
})

test('PowerShell compact script blocks, piped/redirected cmd, .NET Delete edge cases, and piped JS regex .exec()', async t => {
  // Compact PowerShell script blocks without space after `{` must never passthrough.
  for (const command of [
    '& {Remove-Item foo.txt}',
    'if (Test-Path foo.txt) {Remove-Item foo.txt}',
    'try {Remove-Item foo.txt} catch {}',
    'Get-ChildItem *.txt | ForEach-Object {Remove-Item $_.FullName}',
  ]) {
    assert.notEqual(classifyCommand(command, { tool: 'pwsh' }).action, 'passthrough', command)
  }

  // Piped or redirected cmd without /c or /k must fail closed; bare cmd still passes through.
  for (const [command, tool] of [
    ['"del foo.txt" | cmd', 'pwsh'],
    ['echo del foo.txt | cmd /q', 'bash'],
    ['cmd < delete.cmd', 'bash'],
    ['cmd < delete.cmd', 'pwsh'],
  ]) {
    assert.equal(classifyCommand(command, { tool }).action, 'refuse', command)
  }
  assert.equal(classifyCommand('cmd', { tool: 'pwsh' }).action, 'passthrough')

  // Ordinary filenames and literal search terms containing File.Delete must not be blocked,
  // while actual .NET static and instance Delete() calls are refused.
  assert.equal(classifyCommand("Select-String -Path app.cs -SimpleMatch 'File.Delete'", { tool: 'pwsh' }).action, 'passthrough')
  assert.equal(classifyCommand('Get-Content File.Delete.md', { tool: 'pwsh' }).action, 'passthrough')
  assert.equal(classifyCommand('Remove-Item File.Delete.md', { tool: 'pwsh' }).action, 'trash')
  assert.equal(classifyCommand('(Get-Item a.txt).Delete()', { tool: 'pwsh' }).action, 'refuse')
  assert.equal(classifyCommand('$item.Delete()', { tool: 'pwsh' }).action, 'refuse')

  // Piped Node regex .exec() passes through while child_process/eval stay refused.
  assert.equal(
    classifyCommand(`printf 'hello 42' | node -e 'console.log(/\\d+/.exec(require("fs").readFileSync(0, "utf8"))[0])'`).action,
    'passthrough',
  )
  assert.equal(
    classifyCommand(`printf 'hello 42' | node -e 'console.log(new RegExp("\\\\d+").exec(require("fs").readFileSync(0, "utf8"))[0])'`).action,
    'passthrough',
  )
  assert.equal(
    classifyCommand(`printf 'rm a' | node -e 'require("child_process").exec(require("fs").readFileSync(0, "utf8"))'`).action,
    'refuse',
  )
  assert.equal(
    classifyCommand(`printf '1+1' | node -e 'eval(require("fs").readFileSync(0, "utf8"))'`).action,
    'refuse',
  )

  // rmdir --ignore-fail-on-non-empty preserves ENOENT failure; unlink rejects flags and multiple paths.
  const env = harness()
  t.after(env.stop)
  const missingDir = await env.run(execOf('bash', env.workspace, { command: 'rmdir --ignore-fail-on-non-empty nonexistent_dir' }), async () => assert.fail('delegated'))
  assert.equal(missingDir.isError, true)
  assert.match(missingDir.error.message, /No such file or directory/)

  const nonEmpty = join(env.workspace, 'nonempty')
  mkdirSync(nonEmpty)
  writeFileSync(join(nonEmpty, 'keep.txt'), 'stay')
  const ignoredNonEmpty = await env.run(execOf('bash', env.workspace, { command: 'rmdir --ignore-fail-on-non-empty nonempty' }), async () => assert.fail('delegated'))
  assert.equal(ignoredNonEmpty.isError, false)
  assert.equal(existsSync(join(nonEmpty, 'keep.txt')), true)

  for (const badUnlink of ['unlink -f a.txt', 'unlink -r dir', 'unlink --ignore-fail-on-non-empty a.txt', 'unlink a.txt b.txt']) {
    assert.equal(classifyCommand(badUnlink).action, 'refuse', badUnlink)
  }
})

test('EXDEV apply_patch rollback cleans up trash dir and succeeds under a symlinked Bot home', async t => {
  const realBase = mkdtempSync(join(tmpdir(), 'ds-bot-rb-symhome-'))
  const realHome = join(realBase, 'real-home')
  const linkHome = join(realBase, 'link-home')
  mkdirSync(realHome)
  symlinkSync(realHome, linkHome, 'junction')
  const env = harness({ home: linkHome })
  t.after(() => {
    env.stop()
    rmSync(realBase, { recursive: true, force: true })
  })
  writeFileSync(join(env.workspace, 'a.txt'), 'alpha')
  // Duplicate Delete File causes the second move to fail with ENOENT and roll back the first move.
  const input = '*** Begin Patch\n*** Delete File: a.txt\n*** Delete File: a.txt\n*** End Patch'

  // 1) Normal rename rollback under symlinked home restores a.txt and leaves trash empty.
  const res1 = await env.run(execOf('apply_patch', env.workspace, { input }), async () => assert.fail('delegated'))
  assert.equal(res1.isError, true)
  assert.equal(readFileSync(join(env.workspace, 'a.txt'), 'utf8'), 'alpha')
  assert.deepEqual(trashPayloads(realHome), [])
  assert.deepEqual(existsSync(join(realHome, 'trash')) ? readdirSync(join(realHome, 'trash')) : [], [])

  // 2) Cross-device (EXDEV) rollback restores a.txt via exclusive copy and removes the trash entry directory.
  const renameMock = t.mock.method(fs, 'rename', async () => {
    throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
  })
  const linkMock = t.mock.method(fs, 'link', async () => {
    throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
  })
  syncBuiltinESMExports()
  try {
    const res2 = await env.run(execOf('apply_patch', env.workspace, { input }), async () => assert.fail('delegated'))
    assert.equal(res2.isError, true)
    assert.equal(readFileSync(join(env.workspace, 'a.txt'), 'utf8'), 'alpha')
    assert.deepEqual(trashPayloads(realHome), [])
    assert.deepEqual(readdirSync(join(realHome, 'trash')), [], 'EXDEV rollback must clean up trashDir')
  } finally {
    linkMock.mock.restore()
    renameMock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('EXDEV post-copy ENOENT under rm -f still surfaces the preserved recycle bin copy', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'vanishing.txt')
  writeFileSync(file, 'important')
  const realRm = fs.rm
  const renameMock = t.mock.method(fs, 'rename', async () => {
    throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
  })
  const rmMock = t.mock.method(fs, 'rm', async (path, opts) => {
    if (String(path).endsWith('vanishing.txt')) {
      await realRm(path, { force: true })
      throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
    }
    return realRm(path, opts)
  })
  syncBuiltinESMExports()
  try {
    const res = await env.run(execOf('bash', env.workspace, { command: 'rm -f vanishing.txt' }), async () => assert.fail('delegated'))
    assert.equal(res.isError, true)
    assert.match(res.error.message, /preserved recycle bin copy at/)
    const payloads = trashPayloads(env.home)
    assert.equal(payloads.length, 1)
    assert.ok(res.error.message.includes(payloads[0].path))
  } finally {
    rmMock.mock.restore()
    renameMock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('leaf-only atomic replacement during move restores the replacement file instead of stranding it in trash', async t => {
  const env = harness()
  t.after(env.stop)
  const file = join(env.workspace, 'notes.txt')
  writeFileSync(file, 'old version')
  const realRename = fs.rename
  let replaced = false
  const renameMock = t.mock.method(fs, 'rename', async (src, dest) => {
    if (!replaced && String(src).endsWith('notes.txt')) {
      replaced = true
      // Simulate an editor atomically replacing notes.txt with a new inode right before rename.
      const tmp = join(env.workspace, 'notes.txt.tmp')
      writeFileSync(tmp, 'new editor save')
      await realRename(tmp, file)
    }
    return realRename(src, dest)
  })
  syncBuiltinESMExports()
  try {
    const res = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => assert.fail('delegated'))
    assert.equal(res.isError, true)
    assert.match(res.error.message, /changed during the move and was restored/)
    assert.equal(readFileSync(file, 'utf8'), 'new editor save')
    assert.deepEqual(trashPayloads(env.home), [])
  } finally {
    renameMock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('leaf-only replacement recovery preserves a newer save created after the absence check (same-FS, EXDEV, and dir)', async t => {
  // 1) Same-FS atomic hard-link refuses to overwrite version C saved after lstat absence check.
  {
    const env = harness()
    t.after(env.stop)
    const file = join(env.workspace, 'notes.txt')
    writeFileSync(file, 'version A')
    const realRename = fs.rename
    const realLink = fs.link
    let replaced = false
    let racedC = false
    const renameMock = t.mock.method(fs, 'rename', async (src, dest) => {
      if (!replaced && String(src).endsWith('notes.txt')) {
        replaced = true
        const tmp = join(env.workspace, 'notes.txt.tmp')
        writeFileSync(tmp, 'version B')
        await realRename(tmp, file)
      }
      return realRename(src, dest)
    })
    const linkMock = t.mock.method(fs, 'link', async (src, dst) => {
      if (!racedC && String(dst).endsWith('notes.txt')) {
        racedC = true
        // Simulate version C landing after restoreFile's absence check.
        writeFileSync(file, 'version C')
      }
      return realLink(src, dst)
    })
    syncBuiltinESMExports()
    try {
      const res = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => assert.fail('delegated'))
      assert.equal(res.isError, true)
      assert.equal(racedC, true)
      assert.match(res.error.message, /preserved payload at/)
      assert.equal(readFileSync(file, 'utf8'), 'version C', 'newer save C must survive recovery unchanged')
      const payloads = trashPayloads(env.home)
      assert.equal(payloads.length, 1, 'trash payload B must be preserved')
      assert.equal(readFileSync(payloads[0].path, 'utf8'), 'version B')
      assert.ok(res.error.message.includes(payloads[0].path))
    } finally {
      linkMock.mock.restore()
      renameMock.mock.restore()
      syncBuiltinESMExports()
    }
  }

  // 2) Cross-device fallback uses COPYFILE_EXCL and refuses to overwrite version C.
  {
    const env = harness()
    t.after(env.stop)
    const file = join(env.workspace, 'notes.txt')
    writeFileSync(file, 'version A')
    const realRename = fs.rename
    const realCopyFile = fs.copyFile
    let replaced = false
    let racedC = false
    let sawExclFlag = false
    const renameMock = t.mock.method(fs, 'rename', async (src, dest) => {
      if (!replaced && String(src).endsWith('notes.txt')) {
        replaced = true
        const tmp = join(env.workspace, 'notes.txt.tmp')
        writeFileSync(tmp, 'version B')
        await realRename(tmp, file)
      }
      return realRename(src, dest)
    })
    const linkMock = t.mock.method(fs, 'link', async () => {
      throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
    })
    const copyFileMock = t.mock.method(fs, 'copyFile', async (src, dst, mode) => {
      if (!racedC && String(dst).endsWith('notes.txt')) {
        racedC = true
        sawExclFlag = (Number(mode) & fsConstants.COPYFILE_EXCL) !== 0
        writeFileSync(file, 'version C')
      }
      return realCopyFile(src, dst, mode)
    })
    syncBuiltinESMExports()
    try {
      const res = await env.run(execOf('bash', env.workspace, { command: 'rm notes.txt' }), async () => assert.fail('delegated'))
      assert.equal(res.isError, true)
      assert.equal(racedC, true)
      assert.equal(sawExclFlag, true, 'EXDEV file restore must pass COPYFILE_EXCL')
      assert.match(res.error.message, /preserved payload at/)
      assert.equal(readFileSync(file, 'utf8'), 'version C', 'newer save C must survive EXDEV recovery unchanged')
      const payloads = trashPayloads(env.home)
      assert.equal(payloads.length, 1, 'trash payload B must be preserved')
      assert.equal(readFileSync(payloads[0].path, 'utf8'), 'version B')
      assert.ok(res.error.message.includes(payloads[0].path))
    } finally {
      copyFileMock.mock.restore()
      linkMock.mock.restore()
      renameMock.mock.restore()
      syncBuiltinESMExports()
    }
  }

  // 3) Replaced directory fails closed without multi-step reconstruction, leaving
  // the entire intact directory in trash and never touching a competing entry.
  {
    const env = harness()
    t.after(env.stop)
    const dir = join(env.workspace, 'box')
    mkdirSync(dir)
    writeFileSync(join(dir, 'item.txt'), 'dir A')
    const realRename = fs.rename
    const realMkdir = fs.mkdir
    let replaced = false
    let attemptedRestoreMkdir = false
    const renameMock = t.mock.method(fs, 'rename', async (src, dest) => {
      if (!replaced && String(src).endsWith('box')) {
        replaced = true
        const oldBox = join(env.workspace, 'box.old')
        const newBox = join(env.workspace, 'box.new')
        mkdirSync(join(newBox, 'nested'), { recursive: true })
        writeFileSync(join(newBox, 'item.txt'), 'dir B')
        writeFileSync(join(newBox, 'nested', 'child.txt'), 'nested B')
        await realRename(dir, oldBox)
        await realRename(newBox, dir)
      }
      return realRename(src, dest)
    })
    const mkdirMock = t.mock.method(fs, 'mkdir', async (target, opts) => {
      if (String(target) === dir) attemptedRestoreMkdir = true
      return realMkdir(target, opts)
    })
    syncBuiltinESMExports()
    try {
      const res = await env.run(execOf('bash', env.workspace, { command: 'rm -rf box' }), async () => assert.fail('delegated'))
      assert.equal(res.isError, true)
      assert.equal(attemptedRestoreMkdir, false, 'directory recovery must not reconstruct via mkdir in workspace')
      assert.match(res.error.message, /preserved payload at/)
      assert.equal(existsSync(dir), false)
      const payloads = trashPayloads(env.home)
      assert.equal(payloads.length, 1, 'entire directory payload B must stay intact in trash')
      assert.equal(readFileSync(join(payloads[0].path, 'item.txt'), 'utf8'), 'dir B')
      assert.equal(readFileSync(join(payloads[0].path, 'nested', 'child.txt'), 'utf8'), 'nested B')
      assert.ok(res.error.message.includes(payloads[0].path))
    } finally {
      mkdirMock.mock.restore()
      renameMock.mock.restore()
      syncBuiltinESMExports()
    }
  }
})

test('bash unquoted heredoc matches raw delimiter before backslash-newline continuations', () => {
  const bypass = [
    'cat <<EOF > a.txt',
    'foo \\',
    'EOF',
    'rm secret.txt',
    'cat <<EOF > b.txt',
    'bar',
    'EOF',
  ].join('\n')
  assert.equal(classifyCommand(bypass).action, 'refuse')

  const stripTabBypass = [
    'cat <<-EOF > a.txt',
    '\tfoo \\',
    '\tEOF',
    'rm secret.txt',
  ].join('\n')
  assert.equal(classifyCommand(stripTabBypass).action, 'refuse')

  const subshellBypass = [
    'echo "$(cat <<EOF',
    'foo \\',
    'EOF',
    'rm secret.txt)"',
  ].join('\n')
  assert.equal(classifyCommand(subshellBypass).action, 'refuse')

  // Unquoted heredoc bodies still expand backslash-newline continuations for $(...).
  assert.equal(classifyCommand('cat <<EOF\n$\\\n(rm secret.txt)\nEOF').action, 'refuse')
  assert.equal(classifyCommand('cat <<EOF\n\\\\\n$(rm secret.txt)\nEOF').action, 'refuse')
  // Plain unquoted heredoc with trailing backslash before EOF has no delete.
  assert.equal(classifyCommand('cat <<EOF\nfoo \\\nEOF').action, 'passthrough')
})

test('PowerShell here-strings parse single/double-quoted forms without quote desync', () => {
  const singleBypass = [
    "Write-Output @'",
    'hello',
    "'@",
    'Remove-Item secret.txt',
    "Write-Output 'ok'",
  ].join('\n')
  assert.equal(classifyCommand(singleBypass, { tool: 'pwsh' }).action, 'refuse')

  const assignBypass = [
    "$s=@'",
    'hello',
    "'@",
    'Remove-Item secret.txt',
  ].join('\n')
  assert.equal(classifyCommand(assignBypass, { tool: 'pwsh' }).action, 'refuse')

  const sameLineSemi = "Write-Output @'\nhello\n'@; Remove-Item secret.txt"
  assert.equal(classifyCommand(sameLineSemi, { tool: 'pwsh' }).action, 'refuse')

  const doubleBypass = [
    'Write-Output @"',
    'hello',
    '"@',
    'Remove-Item secret.txt',
    'Write-Output "ok"',
  ].join('\n')
  assert.equal(classifyCommand(doubleBypass, { tool: 'pwsh' }).action, 'refuse')

  const doubleSub = 'Write-Output @"\nhello $(Remove-Item secret.txt)\n"@'
  assert.equal(classifyCommand(doubleSub, { tool: 'pwsh' }).action, 'refuse')
  assert.match(classifyCommand(doubleSub, { tool: 'pwsh' }).reason, /command substitution contains a delete/)

  // Unterminated here-strings fail closed.
  assert.equal(classifyCommand("Write-Output @'\nhello\n", { tool: 'pwsh' }).action, 'refuse')
  assert.equal(classifyCommand('Write-Output @"\nhello\n', { tool: 'pwsh' }).action, 'refuse')
  assert.equal(classifyCommand("Write-Output @'\n  '@\nRemove-Item secret.txt", { tool: 'pwsh' }).action, 'refuse')

  // Here-string inside $(...) containing ) does not close the outer subexpression prematurely.
  const nestedInSub = 'Write-Output "$(Write-Output @\'\n)\n\'@; Remove-Item secret.txt)"'
  assert.equal(classifyCommand(nestedInSub, { tool: 'pwsh' }).action, 'refuse')

  // Odd backtick before newline inside @"..."@ escapes the newline so column-0 `"@`
  // on the next line does NOT close the here-string; even `` before newline DOES close it.
  const oddBacktickBypass = [
    'Set-Content a.txt @"',
    'line1`',
    '"@',
    '"@',
    'Remove-Item secret.txt',
    '# "',
  ].join('\n')
  assert.equal(classifyCommand(oddBacktickBypass, { tool: 'pwsh' }).action, 'refuse')

  const oddBacktickInSub = `Write-Output "$(${oddBacktickBypass})"`
  assert.equal(classifyCommand(oddBacktickInSub, { tool: 'pwsh' }).action, 'refuse')

  const evenBacktickClose = [
    'Set-Content a.txt @"',
    'line1``',
    '"@',
    'Remove-Item secret.txt',
  ].join('\n')
  assert.equal(classifyCommand(evenBacktickClose, { tool: 'pwsh' }).action, 'refuse')

  // Safe here-strings pass through, including literal $(...) inside single-quoted @'...'@.
  assert.equal(classifyCommand("Write-Output @'\nhello\n'@", { tool: 'pwsh' }).action, 'passthrough')
  assert.equal(classifyCommand("Write-Output @'\n$(Remove-Item secret.txt)\n'@", { tool: 'pwsh' }).action, 'passthrough')
  assert.equal(classifyCommand('Write-Output @"\nhello $(Write-Output ok)\n"@', { tool: 'pwsh' }).action, 'passthrough')
  assert.equal(classifyCommand('Write-Output @"\nline1`\n"@\n"@', { tool: 'pwsh' }).action, 'passthrough')
  assert.equal(classifyCommand("Write-Output @'\n'@", { tool: 'pwsh' }).action, 'passthrough')
})

test('nested powershell positional command and pwsh positional script operands are classified safely', () => {
  const posCmd = classifyCommand('powershell "Remove-Item secret.txt"')
  assert.equal(posCmd.action, 'trash')
  assert.deepEqual(posCmd.ops[0].paths, ['secret.txt'])

  const posNoProfile = classifyCommand('powershell -NoProfile rm secret.txt')
  assert.equal(posNoProfile.action, 'trash')
  assert.deepEqual(posNoProfile.ops[0].paths, ['secret.txt'])

  const posDeletePs1 = classifyCommand('powershell "Remove-Item foo.ps1"')
  assert.equal(posDeletePs1.action, 'trash')
  assert.deepEqual(posDeletePs1.ops[0].paths, ['foo.ps1'])

  assert.equal(classifyCommand('powershell "Write-Output hi; Remove-Item secret.txt"').action, 'refuse')
  assert.equal(classifyCommand('powershell Write-Output hello').action, 'passthrough')

  // Slash-prefixed PowerShell switches (/c, /ec, /file, /NoProfile) behave like `-` flags.
  const slashCmd = classifyCommand('powershell /c "Remove-Item secret.txt"')
  assert.equal(slashCmd.action, 'trash')
  assert.deepEqual(slashCmd.ops[0].paths, ['secret.txt'])

  const slashNoProfile = classifyCommand('powershell /NoProfile rm secret.txt')
  assert.equal(slashNoProfile.action, 'trash')
  assert.deepEqual(slashNoProfile.ops[0].paths, ['secret.txt'])

  const pwshSlashCmd = classifyCommand('pwsh -NoProfile /c "Remove-Item secret.txt"')
  assert.equal(pwshSlashCmd.action, 'trash')
  assert.deepEqual(pwshSlashCmd.ops[0].paths, ['secret.txt'])

  for (const scriptCmd of [
    'powershell ./delete.ps1',
    'powershell -NoProfile script.ps1',
    'powershell /ec UmVtb3ZlLUl0ZW0gc2VjcmV0LnR4dA==',
    'powershell /file evil.ps1',
    'powershell /ep /c "Remove-Item secret.txt"',
    'pwsh script.ps1',
    'pwsh -NoProfile ./delete.ps1',
    'pwsh /ec UmVtb3ZlLUl0ZW0gc2VjcmV0LnR4dA==',
    'pwsh /file evil.ps1',
  ]) {
    assert.equal(classifyCommand(scriptCmd).action, 'refuse', scriptCmd)
  }
})

test('background task sessions in rt.taskOwners receive recycle-bin prompt, interception, and task-scoped extraDirs', async t => {
  const chatExtra = mkdtempSync(join(tmpdir(), 'ds-bot-rb-chat-extra-'))
  const taskExtra = mkdtempSync(join(tmpdir(), 'ds-bot-rb-task-extra-'))
  const seenExtraSessionIds = []
  const env = harness({
    taskOwners: new Map([['task-sess', { botId: 'bot-1', taskId: 't1', roomId: 'room-1' }]]),
    extraDirsOfSession: (id) => {
      seenExtraSessionIds.push(id)
      return id === 'task-sess' ? [taskExtra] : [chatExtra]
    },
  })
  t.after(() => {
    env.stop()
    rmSync(chatExtra, { recursive: true, force: true })
    rmSync(taskExtra, { recursive: true, force: true })
  })

  // Prompt applies to the task session and direct subagents of the task session.
  const promptSection = env.sections[0]
  assert.match(promptSection.text({ agent: { id: 'task-sess', session: { id: 'task-sess' } } }), /Recycle bin/)
  assert.match(promptSection.text({
    agent: { id: 'sub-task', session: { id: 'sub-task', header: { origin: 'subagent', parentSession: 'task-sess' } } },
  }), /Recycle bin/)

  // Task session delete inside workspace is intercepted even without being in isBotSession.
  const workFile = join(env.workspace, 'task-note.txt')
  writeFileSync(workFile, 'from task')
  const workRes = await env.run({
    name: 'bash',
    arguments: { command: 'rm task-note.txt' },
    agent: { id: 'task-sess', session: { id: 'task-sess', header: { cwd: env.workspace } } },
  }, async () => assert.fail('task delete was delegated'))
  assert.equal(workRes.isError, false, workRes.error?.message)
  assert.equal(existsSync(workFile), false)

  // Group task session whose header points to parent chat 'sess' still resolves
  // extraDirs via 'task-sess' (not 'sess'), blocking access to chat-only extra dirs.
  const chatFile = join(chatExtra, 'private.txt')
  writeFileSync(chatFile, 'stay')
  const blocked = await env.run({
    name: 'bash',
    arguments: { command: `rm "${chatFile}"` },
    agent: {
      id: 'task-sess',
      session: { id: 'task-sess', header: { cwd: env.workspace, origin: 'subagent', parentSession: 'sess' } },
    },
  }, async () => assert.fail('chat-extra delete was delegated'))
  assert.equal(blocked.isError, true)
  assert.match(blocked.error.message, /outside the working folders/)
  assert.equal(existsSync(chatFile), true)
  assert.ok(seenExtraSessionIds.every(id => id === 'task-sess'), `expected task-sess only, saw ${seenExtraSessionIds.join(',')}`)
})

test('apply_patch rollback restores a Windows NTFS junction without elevation', async t => {
  if (process.platform !== 'win32') return
  const env = harness()
  t.after(env.stop)
  const targetDir = join(env.workspace, 'real-dir')
  const junction = join(env.workspace, 'dir-link')
  mkdirSync(targetDir)
  writeFileSync(join(targetDir, 'keep.txt'), 'stay')
  symlinkSync(targetDir, junction, 'junction')

  const input = '*** Begin Patch\n*** Delete File: dir-link\n*** Delete File: dir-link\n*** End Patch'
  const res = await env.run(execOf('apply_patch', env.workspace, { input }), async () => assert.fail('delegated'))
  assert.equal(res.isError, true)
  assert.doesNotMatch(res.error.message, /could not be restored safely/)
  assert.equal(lstatSync(junction).isSymbolicLink(), true, 'junction must be restored as a link')
  assert.equal(readFileSync(join(junction, 'keep.txt'), 'utf8'), 'stay')
  assert.equal(realpathSync(junction), realpathSync(targetDir))
  assert.deepEqual(trashPayloads(env.home), [])

  // Dangling junction with special characters & Unicode also rolls back cleanly without admin.
  const danglingTarget = join(env.workspace, 'gone [target]')
  const danglingJunction = join(env.workspace, 'dangling [1] & 链接')
  mkdirSync(danglingTarget)
  symlinkSync(danglingTarget, danglingJunction, 'junction')
  rmSync(danglingTarget, { recursive: true, force: true })
  const input2 = '*** Begin Patch\n*** Delete File: dangling [1] & 链接\n*** Delete File: dangling [1] & 链接\n*** End Patch'
  const res2 = await env.run(execOf('apply_patch', env.workspace, { input: input2 }), async () => assert.fail('delegated'))
  assert.equal(res2.isError, true)
  assert.doesNotMatch(res2.error.message, /could not be restored safely/)
  assert.equal(lstatSync(danglingJunction).isSymbolicLink(), true)
  assert.equal(readlinkSync(danglingJunction).toLowerCase(), `${realpathSync(env.workspace).toLowerCase()}\\gone [target]`)
  assert.deepEqual(trashPayloads(env.home), [])
})

test('multi-target apply_patch refuses before moving an unreadable foreign-owned file on POSIX', async t => {
  const env = harness({ platform: 'linux' })
  t.after(env.stop)
  const a = join(env.workspace, 'foreign.txt')
  const b = join(env.workspace, 'other.txt')
  writeFileSync(a, 'secret')
  writeFileSync(b, 'other')

  const realLstat = fs.lstat
  const realAccess = fs.access
  const origGeteuid = process.geteuid
  const hadGeteuid = Object.prototype.hasOwnProperty.call(process, 'geteuid')
  Object.defineProperty(process, 'geteuid', { value: () => 1000, configurable: true, writable: true })
  const lstatMock = t.mock.method(fs, 'lstat', async (target, ...rest) => {
    const info = await realLstat(target, ...rest)
    if (String(target) === realpathSync(a)) {
      return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: 2000 })
    }
    return info
  })
  const accessMock = t.mock.method(fs, 'access', async (target, mode) => {
    if (String(target) === realpathSync(a)) {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    }
    return realAccess(target, mode)
  })
  syncBuiltinESMExports()
  try {
    const input = '*** Begin Patch\n*** Delete File: foreign.txt\n*** Delete File: other.txt\n*** End Patch'
    const res = await env.run(execOf('apply_patch', env.workspace, { input }), async () => assert.fail('delegated'))
    assert.equal(res.isError, true)
    assert.match(res.error.message, /cannot safely roll back/)
    assert.equal(existsSync(a), true, 'foreign file must not be moved')
    assert.equal(existsSync(b), true, 'second file must not be moved')
    assert.deepEqual(trashPayloads(env.home), [])
  } finally {
    accessMock.mock.restore()
    lstatMock.mock.restore()
    syncBuiltinESMExports()
    if (hadGeteuid) Object.defineProperty(process, 'geteuid', { value: origGeteuid, configurable: true, writable: true })
    else delete process.geteuid
  }
})

test('named file delete works in a write+execute-only (0300) directory on Linux', async t => {
  if (process.platform !== 'linux' || process.getuid?.() === 0) return
  const env = harness()
  t.after(env.stop)
  const drop = join(env.workspace, 'drop')
  const target = join(drop, 'report.txt')
  mkdirSync(drop)
  writeFileSync(target, 'drop-content')
  chmodSync(drop, 0o300)
  t.after(() => { try { chmodSync(drop, 0o700) } catch {} })
  const res = await env.run(execOf('bash', env.workspace, { command: 'rm drop/report.txt' }), async () => assert.fail('delegated'))
  assert.equal(res.isError, false, res.error?.message)
  chmodSync(drop, 0o700)
  assert.equal(existsSync(target), false)
  const payloads = trashPayloads(env.home)
  assert.equal(payloads.length, 1)
  assert.equal(readFileSync(payloads[0].path, 'utf8'), 'drop-content')
})

test('group stdin defaults yield to inner pipes and command-local redirects', () => {
  for (const command of [
    "(echo 'rm victim.txt' | bash) <<< 'echo ok'",
    "{ echo 'rm victim.txt' | bash; } <<< 'echo ok'",
    "if true; then echo 'rm victim.txt' | bash; fi <<< 'echo ok'",
    "(echo 'rm victim.txt' | (bash)) <<< 'echo ok'",
    "(echo 'rm victim.txt' | bash -c 'sh') <<< 'echo ok'",
  ]) assert.equal(classifyCommand(command).action, 'refuse', command)
  for (const command of [
    "(echo 'rm victim.txt' | bash <<< 'echo ok') <<< 'echo other'",
    "echo 'rm victim.txt' | (bash) <<< 'echo ok'",
  ]) assert.equal(classifyCommand(command).action, 'passthrough', command)
})

test('literal nested deletes do not depend on unused stdin', () => {
  assert.deepEqual(classifyCommand("bash -c 'rm notes.txt' </dev/null").ops[0].paths, ['notes.txt'])
  assert.equal(classifyCommand("bash -c 'sh' <<< 'rm notes.txt'").action, 'refuse')
})

test('compound stdin redirections, piped keyword blocks, exec fd-0 redirects, and nested shell -c with stdin cannot bypass recycle bin', () => {
  for (const command of [
    "(bash) <<< 'rm victim.txt'",
    "{ sh; } <<'EOF'\nrm victim.txt\nEOF",
    "(python3) <<< \"import os; os.remove('victim.txt')\"",
    "if true; then bash; fi <<< 'rm victim.txt'",
    "echo 'rm victim.txt' | if true; then bash; fi",
    "echo 'rm victim.txt' | case x in x) bash ;; esac",
    "exec 0<<<'rm victim.txt'; bash",
    "exec 0<<<'rm victim.txt'; for i in 1; do bash; done",
    "bash -c 'sh' <<< 'rm victim.txt'",
    "bash -c 'exec sh' <<< 'rm victim.txt'",
    "echo 'rm victim.txt' | bash -c 'sh'",
    "bash -c 'python3' <<< \"import os; os.remove('victim.txt')\"",
  ]) {
    assert.equal(classifyCommand(command).action, 'refuse', command)
  }
  for (const command of [
    "(bash) <<< 'echo ok'",
    "{ sh; } <<'EOF'\necho ok\nEOF",
    "echo ok | if true; then cat; fi",
    "bash -c 'cat' <<< 'rm victim.txt'",
    "exec 3>/dev/null; echo ok",
  ]) {
    assert.equal(classifyCommand(command).action, 'passthrough', command)
  }
})

test('PowerShell call operator & (expr) and dynamic targets are refused while literal calls classify accurately', () => {
  for (const command of [
    '& ("Re" + "move-Item") victim.txt',
    '& ("r" + "m") victim.txt',
    '& (Get-Command rm) victim.txt',
    '&("rm") victim.txt',
    '& $cmd victim.txt',
    '& "$cmd" victim.txt',
  ]) {
    assert.equal(classifyCommand(command, { tool: 'pwsh' }).action, 'refuse', command)
  }
  assert.equal(classifyCommand("& 'Remove-Item' notes.txt", { tool: 'pwsh' }).action, 'trash')
  assert.equal(classifyCommand("& 'Write-Output' hi", { tool: 'pwsh' }).action, 'passthrough')
  assert.equal(classifyCommand('& { Write-Output hi }', { tool: 'pwsh' }).action, 'passthrough')
})

test('top-level nested bash subshells, arithmetic << inside substitutions, and PowerShell bare-word apostrophes parse accurately', () => {
  // Top-level nested bash subshells are not unclosed arithmetic commands.
  assert.equal(classifyCommand('((echo a) && echo b)').action, 'passthrough')
  assert.equal(classifyCommand('((cd sub && npm test) && echo ok)').action, 'passthrough')
  assert.equal(classifyCommand('((rm victim.txt) && echo b)').action, 'refuse')

  // Bitwise left-shift << inside $((...)) and ((...)) must not be misread as heredoc inside $(...) or ${ ... }.
  for (const command of [
    'echo $(echo $((1 << EOF)); rm secret.txt\nEOF\n)',
    'echo "$(echo $((1 << EOF)); rm secret.txt\nEOF\n)"',
    'echo $( ((1 << EOF)); rm secret.txt\nEOF\n)',
    'echo ${ echo $((1 << EOF)); rm secret.txt\nEOF\n; }',
  ]) {
    assert.equal(classifyCommand(command).action, 'refuse', command)
  }
  assert.equal(classifyCommand('echo $(echo $((1 << 2)))').action, 'passthrough')

  // PowerShell bare-word apostrophe inside $(...) does not swallow subsequent Remove-Item.
  assert.equal(classifyCommand('Write-Output "$(Write-Output it\'s; Remove-Item secret.txt)"', { tool: 'pwsh' }).action, 'refuse')
  assert.equal(classifyCommand('Write-Output "$(Write-Output it\'s)"', { tool: 'pwsh' }).action, 'passthrough')
})

test('DELETE_SNIPPET catches named/promise/os.system inline deletes and bash rejects PowerShell-abbreviated rm flags', () => {
  for (const command of [
    'node -e "import { rm } from \'node:fs/promises\'; await rm(\'target.txt\')"',
    'node -e "require(\'fs\').promises.rm(\'target.txt\')"',
    'node -e "const { rm } = require(\'node:fs/promises\'); rm(\'target.txt\')"',
    'python3 -c "from os import remove; remove(\'target.txt\')"',
    'python3 -c "from shutil import rmtree; rmtree(\'dir\')"',
    'python3 -c "import os; os.system(\'rm target.txt\')"',
  ]) {
    assert.equal(classifyCommand(command).action, 'refuse', command)
  }

  // In bash, PowerShell-style abbreviated flags are invalid rm flags and must be refused, not trashed.
  assert.equal(classifyCommand('rm -force notes.txt', { tool: 'bash' }).action, 'refuse')
  assert.equal(classifyCommand('rm -rec dir', { tool: 'bash' }).action, 'refuse')
  // In PowerShell, rm alias with -Force still routes to trash.
  assert.equal(classifyCommand('rm -Force notes.txt', { tool: 'pwsh' }).action, 'trash')
})

test('terminal_open inspects args and concurrent terminal_send calls serialize per terminal', async t => {
  const env = harness({ platform: 'linux' })
  t.after(env.stop)
  const victim = join(env.workspace, 'important.txt')
  writeFileSync(victim, 'stay')

  // 1. terminal_open with args carrying a delete command is refused without delegating.
  for (const args of [
    { command: 'bash', args: ['-c', 'rm important.txt'] },
    { command: 'rm', args: ['important.txt'] },
    { args: ['-c', 'rm important.txt'] },
    { command: 'bash', args: '-c "rm important.txt"' },
  ]) {
    let called = false
    const res = await env.run(execOf('terminal_open', env.workspace, args), async () => { called = true; return { isError: false } })
    assert.equal(called, false, JSON.stringify(args))
    assert.equal(res.isError, true, JSON.stringify(args))
  }
  // Benign terminal_open with args delegates normally.
  let benignCalled = false
  const benignRes = await env.run(execOf('terminal_open', env.workspace, { command: 'bash', args: ['-l'] }), async () => {
    benignCalled = true
    return { isError: false }
  })
  assert.equal(benignCalled, true)
  assert.equal(benignRes.isError, false)

  // 2. Concurrent terminal_send calls for the same terminal session serialize so split `r` + `m important.txt` is caught.
  let releaseFirst
  const firstEntered = new Promise(resolveEntered => {
    releaseFirst = resolveEntered
  })
  let resolveNext
  const firstNextGate = new Promise(r => { resolveNext = r })
  let secondDelegated = false
  const p1 = env.run(
    execOf('terminal_send', env.workspace, { sessionId: 'term-lock-1', text: 'r', submit: false }),
    async () => {
      releaseFirst()
      await firstNextGate
      return { isError: false }
    },
  )
  await firstEntered
  const p2 = env.run(
    execOf('terminal_send', env.workspace, { sessionId: 'term-lock-1', text: 'm important.txt', submit: true }),
    async () => {
      secondDelegated = true
      return { isError: false }
    },
  )
  // Yield briefly to prove p2 waits on the per-terminal lock instead of racing ahead.
  await new Promise(r => setTimeout(r, 25))
  assert.equal(secondDelegated, false, 'second terminal_send must wait for first lock')
  resolveNext()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.isError, false)
  assert.equal(r2.isError, true)
  assert.equal(secondDelegated, false, 'combined split rm command must not be delegated')
  assert.equal(existsSync(victim), true)
})
