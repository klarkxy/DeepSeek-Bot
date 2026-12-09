import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI_BIN = join(HERE, '..', 'bin', 'ds-bot-cli.mjs')

async function runCli(args, env = {}) {
  return await new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd: tmpdir(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.once('error', rejectRun)
    child.once('exit', (status) => resolveRun({ status: status ?? 1, stdout, stderr }))
  })
}

async function waitUntil(fn, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await new Promise(r => setTimeout(r, 30))
  }
  throw new Error('waitUntil timed out')
}

function bootInProcessHost(t, label, bots) {
  const dshHome = mkdtempSync(join(tmpdir(), `dsb-tree-cli-${label}-`))
  const botHome = join(dshHome, 'bot')
  mkdirSync(botHome, { recursive: true })
  writeFileSync(join(botHome, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: Object.keys(bots).slice(0, 1),
    bots,
    rooms: {
      opsroom: { id: 'opsroom', name: 'OpsRoom', named: true, members: Object.keys(bots) },
    },
  }))
  const ctx = fakeContext()
  const effects = []
  const origEffect = ctx.effect
  ctx.effect = (fn, tag) => {
    const cleanup = fn()
    if (typeof cleanup === 'function') effects.push(cleanup)
    return origEffect(fn, tag)
  }
  let route = null
  const origReg = ctx.connection.fetch.register
  ctx.connection.fetch.register = (entry) => {
    if (entry.path === '/api/bot') route = entry
    return origReg(entry)
  }
  const rt = createRuntime(ctx, {
    home: botHome,
    github: false,
    hostCapabilities: { kind: 'serve', browser: 'none', ownFrontend: false, directLinkDefault: false },
  })
  rt.treeStore.setHostName(label)
  const call = async (endpoint, payload = {}) => {
    const res = await route.fetch(new Request('http://127.0.0.1/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return await res.json()
  }
  t.after(async () => {
    for (const c of effects.splice(0)) {
      try { await c() } catch {}
    }
    await ctx.dispose()
    rmSync(dshHome, { recursive: true, force: true })
  })
  return { dshHome, botHome, rt, call }
}

test('E2E ds-bot tree invite|join|list|remove|leave and global --host <path> CLI routing', async (t) => {
  const rootHost = bootInProcessHost(t, 'RootDesktop', {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
  })
  const leafHost = bootInProcessHost(t, 'LeafServer', {
    builder: { id: 'builder', sessionId: 'builder', name: 'RemoteBuilder', role: 'DevOps', instructions: '', createdAt: 2 },
  })

  await waitUntil(() => existsSync(join(rootHost.botHome, 'tree-local.json')))
  await waitUntil(() => existsSync(join(leafHost.botHome, 'tree-local.json')))

  const listened = (await rootHost.call('tree-listen', { host: '127.0.0.1', port: 0 })).value

  // 1. ds-bot tree invite --home <root>
  const inviteCli = await runCli(['tree', 'invite', '--home', rootHost.dshHome, '--json'])
  assert.equal(inviteCli.status, 0, inviteCli.stderr)
  const invite = JSON.parse(inviteCli.stdout)
  assert.ok(invite.uri.startsWith('dsbot-tree://invite?code='))

  // 2. ds-bot tree join <uri> --home <leaf>
  const joinCli = await runCli(['tree', 'join', invite.uri, '--home', leafHost.dshHome, '--json'])
  assert.equal(joinCli.status, 0, joinCli.stderr)
  const joined = JSON.parse(joinCli.stdout)
  assert.equal(joined.status.mode, 'adopted')

  // Complete cert exchange & connect Leaf -> Root
  const cert = (await rootHost.call('tree-complete-join', {
    inviteId: joined.joinRequest.inviteId,
    machinePublicKey: joined.joinRequest.machinePublicKey,
    machineSignPublicKey: joined.joinRequest.machineSignPublicKey,
    routeId: 'r_leaf_cli',
  })).value
  await leafHost.call('tree-complete-join', { cert })
  await leafHost.call('tree-connect', { url: listened.url })

  // 3. ds-bot tree list --home <root> --json
  await waitUntil(async () => {
    const r = await runCli(['tree', 'list', '--home', rootHost.dshHome, '--json'])
    if (r.status !== 0) return false
    const data = JSON.parse(r.stdout)
    return data.topology?.hosts?.some(h => h.routeId === 'r_leaf_cli' && h.online && h.hostName === 'LeafServer')
  })

  // 4. Cross-node `ds-bot bots --host root/r_leaf_cli`, `groups --host`, and `health --host`
  const botsCli = await runCli(['bots', '--home', rootHost.dshHome, '--host', 'root/r_leaf_cli', '--json'])
  assert.equal(botsCli.status, 0, botsCli.stderr)
  const botsOut = JSON.parse(botsCli.stdout)
  assert.equal(botsOut.bots.some(b => b.id === 'builder' && b.name === 'RemoteBuilder'), true)

  const groupsCli = await runCli(['groups', '--home', rootHost.dshHome, '--host', 'root/r_leaf_cli', '--json'])
  assert.equal(groupsCli.status, 0, groupsCli.stderr)
  assert.equal(JSON.parse(groupsCli.stdout).groups.some(g => g.name === 'OpsRoom'), true)

  const healthCli = await runCli(['health', '--home', rootHost.dshHome, '--host', 'root/r_leaf_cli', '--json'])
  assert.equal(healthCli.status, 0, healthCli.stderr)
  assert.equal(JSON.parse(healthCli.stdout).ok, true)

  // 5. ds-bot tree remove r_leaf_cli --home <root>
  const rmCli = await runCli(['tree', 'remove', 'r_leaf_cli', '--home', rootHost.dshHome, '--json'])
  assert.equal(rmCli.status, 0, rmCli.stderr)
  assert.equal(JSON.parse(rmCli.stdout).revokedRouteId, 'r_leaf_cli')

  // 6. ds-bot tree leave --home <leaf>
  const leaveCli = await runCli(['tree', 'leave', '--home', leafHost.dshHome, '--json'])
  assert.equal(leaveCli.status, 0, leaveCli.stderr)
  assert.equal(JSON.parse(leaveCli.stdout).mode, 'standalone')
})
