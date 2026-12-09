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

function bootInProcessHost(t, label, bots, { onSend } = {}) {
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
  if (typeof onSend === 'function') {
    const origChannelCall = rt.channelCall
    rt.channelCall = async (endpoint, payload, signal, meta) => {
      if (endpoint === 'send') {
        if (typeof payload?.sessionId !== 'string' || payload.sessionId === '') {
          return { ok: false, error: { code: 'bot/invalid', message: 'Nothing to send' } }
        }
        onSend(payload)
        return { ok: true, value: { queued: true, sessionId: payload.sessionId } }
      }
      return await origChannelCall(endpoint, payload, signal, meta)
    }
  }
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

test('E2E ds-bot tree full CLI ceremony (init|status|invite|join|complete-join|listen|connect|hosts|remove|unbind) and --host <name|path> send/health/bots/groups', async (t) => {
  const sentPayloads = []
  const rootHost = bootInProcessHost(t, 'RootDesktop', {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
  })
  const leafHost = bootInProcessHost(t, 'LeafServer', {
    builder: { id: 'builder', sessionId: 'builder', name: 'RemoteBuilder', role: 'DevOps', instructions: '', createdAt: 2 },
  }, { onSend: payload => sentPayloads.push(payload) })

  await waitUntil(() => existsSync(join(rootHost.botHome, 'tree-local.json')))
  await waitUntil(() => existsSync(join(leafHost.botHome, 'tree-local.json')))

  // 1. Complete 100% CLI ceremony: init -> listen -> invite -> join -> complete-join (root) -> complete-join (node) -> connect
  const initCli = await runCli(['tree', 'init', '--home', rootHost.dshHome, '--json'])
  assert.equal(initCli.status, 0, initCli.stderr)
  assert.equal(JSON.parse(initCli.stdout).mode, 'root')

  const listenCli = await runCli(['tree', 'listen', '--home', rootHost.dshHome, '--json'])
  assert.equal(listenCli.status, 0, listenCli.stderr)
  const listened = JSON.parse(listenCli.stdout)

  const inviteCli = await runCli(['tree', 'invite', '--home', rootHost.dshHome, '--json'])
  assert.equal(inviteCli.status, 0, inviteCli.stderr)
  const invite = JSON.parse(inviteCli.stdout)
  assert.ok(invite.uri.startsWith('dsbot-tree://invite?code='))

  const joinCli = await runCli(['tree', 'join', invite.uri, '--home', leafHost.dshHome, '--json'])
  assert.equal(joinCli.status, 0, joinCli.stderr)
  const joined = JSON.parse(joinCli.stdout)
  assert.equal(joined.status.mode, 'adopted')

  const issueCertCli = await runCli([
    'tree', 'complete-join',
    '--home', rootHost.dshHome,
    '--invite-id', joined.joinRequest.inviteId,
    '--public-key', joined.joinRequest.machinePublicKey,
    '--sign-key', joined.joinRequest.machineSignPublicKey,
    '--route', 'r_leaf_cli',
    '--json',
  ])
  assert.equal(issueCertCli.status, 0, issueCertCli.stderr)
  const certJson = issueCertCli.stdout.trim()

  const acceptCertCli = await runCli(['tree', 'complete-join', '--home', leafHost.dshHome, '--cert', certJson, '--json'])
  assert.equal(acceptCertCli.status, 0, acceptCertCli.stderr)
  assert.equal(JSON.parse(acceptCertCli.stdout).routeId, 'r_leaf_cli')

  const connectCli = await runCli(['tree', 'connect', listened.url, '--home', leafHost.dshHome, '--json'])
  assert.equal(connectCli.status, 0, connectCli.stderr)
  assert.equal(JSON.parse(connectCli.stdout).peerRouteId, 'root')

  // 2. ds-bot tree hosts --home <root> --json
  await waitUntil(async () => {
    const r = await runCli(['tree', 'hosts', '--home', rootHost.dshHome, '--json'])
    if (r.status !== 0) return false
    const data = JSON.parse(r.stdout)
    return data.topology?.hosts?.some(h => h.routeId === 'r_leaf_cli' && h.online && h.hostName === 'LeafServer')
  })

  // 3. Cross-node `--host` by BOTH path (`root/r_leaf_cli`) AND hostName (`LeafServer`), including `send --host`!
  const botsByName = await runCli(['bots', '--home', rootHost.dshHome, '--host', 'LeafServer', '--json'])
  assert.equal(botsByName.status, 0, botsByName.stderr)
  assert.equal(JSON.parse(botsByName.stdout).bots.some(b => b.id === 'builder' && b.name === 'RemoteBuilder'), true)

  const groupsCli = await runCli(['groups', '--home', rootHost.dshHome, '--host', 'root/r_leaf_cli', '--json'])
  assert.equal(groupsCli.status, 0, groupsCli.stderr)
  assert.equal(JSON.parse(groupsCli.stdout).groups.some(g => g.name === 'OpsRoom'), true)

  const healthByName = await runCli(['health', '--home', rootHost.dshHome, '--host', 'LeafServer', '--json'])
  assert.equal(healthByName.status, 0, healthByName.stderr)
  assert.equal(JSON.parse(healthByName.stdout).ok, true)

  const sendBotCli = await runCli(['send', '--home', rootHost.dshHome, '--host', 'LeafServer', '--bot', 'builder', '--text', 'Deploy release', '--json'])
  assert.equal(sendBotCli.status, 0, sendBotCli.stderr)
  const sendGroupCli = await runCli(['send', '--home', rootHost.dshHome, '--host', 'root/r_leaf_cli', '--group', 'opsroom', '--text', 'Rollout complete', '--json'])
  assert.equal(sendGroupCli.status, 0, sendGroupCli.stderr)
  assert.deepEqual(sentPayloads, [
    { sessionId: 'builder', text: 'Deploy release' },
    { sessionId: 'opsroom', text: 'Rollout complete' },
  ])

  // 4. ds-bot tree remove & unbind
  const rmCli = await runCli(['tree', 'remove', 'r_leaf_cli', '--home', rootHost.dshHome, '--json'])
  assert.equal(rmCli.status, 0, rmCli.stderr)
  assert.equal(JSON.parse(rmCli.stdout).revokedRouteId, 'r_leaf_cli')

  const unbindCli = await runCli(['tree', 'unbind', '--home', leafHost.dshHome, '--json'])
  assert.equal(unbindCli.status, 0, unbindCli.stderr)
  assert.equal(JSON.parse(unbindCli.stdout).mode, 'standalone')
})

test('Offline ds-bot tree CLI: cleans up stale dead-PID tree-local.json automatically and rejects offline join --connect', async (t) => {
  const offlineHome = mkdtempSync(join(tmpdir(), 'dsb-tree-cli-offline-'))
  t.after(() => rmSync(offlineHome, { recursive: true, force: true }))
  const botHome = join(offlineHome, 'bot')
  mkdirSync(botHome, { recursive: true })

  // Write a stale tree-local.json pointing to a non-existent PID and dead port
  writeFileSync(join(botHome, 'tree-local.json'), JSON.stringify({
    pid: 99999999,
    baseUrl: 'http://127.0.0.1:1',
    token: 'stale-dead-token',
  }))

  const statusCli = await runCli(['tree', 'status', '--home', offlineHome, '--json'])
  assert.equal(statusCli.status, 0, statusCli.stderr)
  assert.equal(JSON.parse(statusCli.stdout).mode, 'standalone')
  assert.equal(existsSync(join(botHome, 'tree-local.json')), false, 'stale dead-PID tree-local.json must be cleaned up')

  // Create an offline root in a second home to get a valid invite code
  const rootOffline = mkdtempSync(join(tmpdir(), 'dsb-tree-cli-offroot-'))
  t.after(() => rmSync(rootOffline, { recursive: true, force: true }))
  const invRes = await runCli(['tree', 'invite', '--home', rootOffline, '--json'])
  assert.equal(invRes.status, 0, invRes.stderr)
  const inv = JSON.parse(invRes.stdout)

  // Offline `tree join <code> --connect ws://127.0.0.1:1` must fail with non-zero exit code instead of silently ignoring --connect
  const badConnect = await runCli(['tree', 'join', inv.code, '--connect', 'ws://127.0.0.1:1', '--home', offlineHome])
  assert.equal(badConnect.status, 1)
  assert.match(badConnect.stderr, /--connect requires a running local host/)
})
