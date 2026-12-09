import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { startRelayServer } from '../../link/server/server.ts'
import { createHostRegistry } from '../../app/ui/src/host-registry.js'
import { createTreeStore, install as installTreeStore } from '../src/host/tree-store.js'
import { createDirectTicketBook } from '../src/host/tree/tree-direct-upgrade.js'
import { createTreeNodeTransport } from '../src/host/tree/tree-transport.js'

async function getClosedPort() {
  return await new Promise((resolvePort, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(err => (err ? reject(err) : resolvePort(port)))
    })
    srv.on('error', reject)
  })
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for condition')
}

function createMockNodeRuntime(home, hostName) {
  const routes = new Map()
  const bots = {
    [`${hostName}-bot`]: { id: `${hostName}-bot`, name: `${hostName} Bot`, role: 'Worker' },
  }
  let createdCount = 0
  const rt = {
    home,
    state: { bots, rooms: {} },
    hostCapabilities: { kind: 'serve', browser: { backend: 'none' } },
    registerChannelRoutes(_group, map) {
      for (const [k, v] of Object.entries(map)) routes.set(k, v)
    },
    async channelCall(endpoint, body = {}) {
      if (endpoint === 'state') {
        return { ok: true, value: { hostName, bots: Object.values(bots), rooms: [], createdCount } }
      }
      if (endpoint === 'create-bot') {
        createdCount += 1
        const id = body.id || `bot-${createdCount}`
        bots[id] = { id, name: body.name || id, role: body.role || '' }
        return { ok: true, value: { bot: bots[id], createdCount } }
      }
      const route = routes.get(endpoint)
      if (!route) return { ok: false, error: { code: 'bot/not-found', message: `No route ${endpoint}` } }
      try {
        const value = await route.handler({ body })
        return { ok: true, value }
      } catch (err) {
        return { ok: false, error: { code: err?.code ?? 'bot/refused', message: err?.message ?? String(err) } }
      }
    },
  }
  installTreeStore(rt)
  return rt
}

test('3-node chain: 0ms relay first-packet, zero-plaintext sealed tunnel/answer, background direct Noise IK upgrade, and Mid bypass', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-direct-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const rootStore = createTreeStore({ home: join(dir, 'root'), hostName: 'Root-Mac' })
  const midRt = createMockNodeRuntime(join(dir, 'mid'), 'Mid-VPS')
  const leafRt = createMockNodeRuntime(join(dir, 'leaf'), 'Leaf-GPU')
  rootStore.initRoot()

  // Root -> Mid -> Leaf adoption
  const invMid = rootStore.createInvite({ parentPath: ['root'], parentRouteId: 'root' })
  const joinMid = midRt.treeStore.joinWithInvite(invMid.uri)
  const certMid = rootStore.issueCertificateForJoin({ ...joinMid.joinRequest, routeId: 'r_mid', label: 'Mid-VPS' })
  midRt.treeStore.acceptMemberCertificate(certMid)

  const invLeaf = rootStore.createInvite({ parentPath: ['root', 'r_mid'], parentRouteId: 'r_mid' })
  const joinLeaf = leafRt.treeStore.joinWithInvite(invLeaf.uri)
  const certLeaf = rootStore.issueCertificateForJoin({ ...joinLeaf.joinRequest, routeId: 'r_leaf', label: 'Leaf-GPU' })
  leafRt.treeStore.acceptMemberCertificate(certLeaf)

  const midObservedFrames = []
  const rootTransport = createTreeNodeTransport({
    treeStore: rootStore,
    directUpgrade: true,
    directProbeTimeoutMs: 2_500,
    directCooldownMs: 5_000,
  })
  const midTransport = createTreeNodeTransport({
    treeStore: midRt.treeStore,
    getLocalSummary: () => ({ hostName: 'Mid-VPS', bots: Object.values(midRt.state.bots), rooms: [] }),
    onRootRpc: async (m, p) => (m === 'tree.command' ? await midRt.executeSignedRootCommand(p?.envelope) : null),
    onFrameObserved: frame => midObservedFrames.push(frame),
  })
  const leafTransport = createTreeNodeTransport({
    treeStore: leafRt.treeStore,
    getLocalSummary: () => ({ hostName: 'Leaf-GPU', bots: Object.values(leafRt.state.bots), rooms: [] }),
    onRootRpc: async (m, p) => (m === 'tree.command' ? await leafRt.executeSignedRootCommand(p?.envelope) : null),
  })
  t.after(async () => {
    await leafTransport.stop()
    await midTransport.stop()
    await rootTransport.stop()
  })

  const midListen = await midTransport.listen({ host: '127.0.0.1', port: 0 })
  const leafListen = await leafTransport.listen({ host: '127.0.0.1', port: 0 })

  // Root connects downlink to Mid; Leaf connects uplink to Mid (and also listens on leafListen.port for direct upgrade!)
  await rootTransport.connectEdge(midListen.url).ready
  await leafTransport.connectEdge(midListen.url).ready

  await waitFor(() => {
    const topo = rootTransport.decryptRootTopology()
    return topo.hosts?.some(h => h.pathKey === 'root/r_mid/r_leaf' && h.online && h.machineId)
  })

  // 1. First RPC runs immediately over tree relay without waiting for direct probe, while kicking off background upgrade!
  const firstState = await rootTransport.callRemoteAsRoot(['root', 'r_mid', 'r_leaf'], 'state', {})
  assert.equal(firstState.hostName, 'Leaf-GPU')

  // Wait for background direct upgrade to complete
  await waitFor(() => {
    const topo = rootTransport.decryptRootTopology()
    const leafHost = topo.hosts.find(h => h.pathKey === 'root/r_mid/r_leaf')
    return leafHost?.transport === 'direct'
  })

  // Verify HostRegistry sidebar badge flips to `● direct`
  const registry = createHostRegistry({
    localTransport: {
      call: async (ep) => {
        if (ep === 'tree-topology') return rootTransport.decryptRootTopology()
        return { hostName: 'Root-Mac', bots: [], rooms: [], sections: [] }
      },
    },
  })
  const merged = await registry.call('state', {})
  const leafSection = merged.sections.find(s => s.id === 'tree-host:root/r_mid/r_leaf')
  assert.ok(leafSection)
  assert.match(leafSection.name, /Leaf-GPU · ● direct/)

  // 2. Audit every frame Mid observed: tunnel/answer must contain ZERO plaintext IP, port, or ticket!
  const tunnelAnswers = midObservedFrames.filter(f => f.type === 'tunnel/answer')
  assert.equal(tunnelAnswers.length, 1, 'Mid should forward exactly one tunnel/answer without duplicate send')
  const rawAnswerJson = JSON.stringify(tunnelAnswers[0])
  assert.equal(rawAnswerJson.includes(String(leafListen.port)), false, 'Mid must never see Leaf direct port in plaintext')
  assert.equal(rawAnswerJson.includes('127.0.0.1'), false, 'Mid must never see Leaf candidate IP in plaintext')
  assert.equal(rawAnswerJson.includes('ticket'), false, 'Mid must never see direct ticket field in plaintext')

  // Replay or forgery check: if Mid replays the captured tunnel/offer to Leaf, Leaf drops it silently!
  const capturedOffer = midObservedFrames.find(f => f.type === 'tunnel/offer')
  assert.ok(capturedOffer)
  const answerCountBeforeReplay = midObservedFrames.filter(f => f.type === 'tunnel/answer').length
  midTransport.sendTunnelFrame(capturedOffer)
  await new Promise(r => setTimeout(r, 80))
  assert.equal(
    midObservedFrames.filter(f => f.type === 'tunnel/answer').length,
    answerCountBeforeReplay,
    'Replayed tunnel/offer from intermediate node must be rejected',
  )

  // 3. Subsequent RPCs bypass Mid completely (0 new route/frame packets through Mid!)
  const routeFramesBeforeDirect = midObservedFrames.filter(f => f.type === 'route/frame').length
  const created = await rootTransport.callRemoteAsRoot(['root', 'r_mid', 'r_leaf'], 'create-bot', {
    id: 'direct-bot',
    name: 'Direct Bot',
  })
  assert.equal(created.bot.name, 'Direct Bot')
  const routeFramesAfterDirect = midObservedFrames.filter(f => f.type === 'route/frame').length
  assert.equal(routeFramesAfterDirect, routeFramesBeforeDirect, 'Direct upgraded RPC must completely bypass Mid relay')
})

test('Direct ticket security: single-use redemption, expiry, and unknown ticket rejection (1008)', async (t) => {
  let fakeNow = 1_000_000
  const book = createDirectTicketBook({ ttlMs: 5_000, nowFn: () => fakeNow })
  const t1 = book.issue({ offerId: 'off-1', rootMachineId: 'd-root' })
  assert.ok(t1.ticket.length >= 32)
  assert.ok(book.redeem(t1.ticket), 'First redemption within TTL succeeds')
  assert.equal(book.redeem(t1.ticket), null, 'Second redemption of single-use ticket must fail')

  const t2 = book.issue({ offerId: 'off-2', rootMachineId: 'd-root' })
  fakeNow += 6_000
  assert.equal(book.redeem(t2.ticket), null, 'Expired ticket must fail')

  // Live /v1/tree-direct WebSocket endpoint rejects forged/replayed ticket with 1008
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-ticket-ws-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rootStore = createTreeStore({ home: join(dir, 'root'), hostName: 'Root' })
  const leafRt = createMockNodeRuntime(join(dir, 'leaf'), 'Leaf')
  rootStore.initRoot()
  const inv = rootStore.createInvite({ parentPath: ['root'], parentRouteId: 'root' })
  const joinReq = leafRt.treeStore.joinWithInvite(inv.uri)
  const cert = rootStore.issueCertificateForJoin({ ...joinReq.joinRequest, routeId: 'r_leaf' })
  leafRt.treeStore.acceptMemberCertificate(cert)

  const leafTransport = createTreeNodeTransport({ treeStore: leafRt.treeStore })
  t.after(() => leafTransport.stop())
  const listenInfo = await leafTransport.listen({ host: '127.0.0.1', port: 0 })
  const directWsUrl = `ws://127.0.0.1:${listenInfo.port}/v1/tree-direct?ticket=forged_ticket_value`

  const closeCode = await new Promise((resolveCode) => {
    const ws = new WebSocket(directWsUrl)
    ws.on('close', code => resolveCode(code))
    ws.on('error', () => {})
  })
  assert.equal(closeCode, 1008)
})

test('Direct probe timeout, cooldown suppression, and mid-session disconnect fallback to tree relay without duplicate execution', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-fallback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let fakeNow = Date.now()
  const rootStore = createTreeStore({ home: join(dir, 'root'), hostName: 'Root' })
  const midRt = createMockNodeRuntime(join(dir, 'mid'), 'Mid')
  const leafRt = createMockNodeRuntime(join(dir, 'leaf'), 'Leaf')
  rootStore.initRoot()

  const invMid = rootStore.createInvite({ parentPath: ['root'], parentRouteId: 'root' })
  const joinMid = midRt.treeStore.joinWithInvite(invMid.uri)
  midRt.treeStore.acceptMemberCertificate(rootStore.issueCertificateForJoin({ ...joinMid.joinRequest, routeId: 'r_mid' }))

  const invLeaf = rootStore.createInvite({ parentPath: ['root', 'r_mid'], parentRouteId: 'r_mid' })
  const joinLeaf = leafRt.treeStore.joinWithInvite(invLeaf.uri)
  leafRt.treeStore.acceptMemberCertificate(rootStore.issueCertificateForJoin({ ...joinLeaf.joinRequest, routeId: 'r_leaf' }))

  const closedPort = await getClosedPort()
  let offerCount = 0

  const rootTransport = createTreeNodeTransport({
    treeStore: rootStore,
    directUpgrade: false, // trigger explicitly first to test unreachable candidate timeout & cooldown
    directProbeTimeoutMs: 400,
    directCooldownMs: 30_000,
    nowFn: () => fakeNow,
  })
  const midTransport = createTreeNodeTransport({
    treeStore: midRt.treeStore,
    getLocalSummary: () => ({ hostName: 'Mid', bots: [], rooms: [] }),
    onRootRpc: async (m, p) => (m === 'tree.command' ? await midRt.executeSignedRootCommand(p?.envelope) : null),
    onFrameObserved: (f) => { if (f.type === 'tunnel/offer') offerCount += 1 },
  })
  // Leaf initially has NO open listener and advertises an unreachable candidate port
  const leafTransport = createTreeNodeTransport({
    treeStore: leafRt.treeStore,
    getLocalSummary: () => ({ hostName: 'Leaf', bots: [], rooms: [] }),
    onRootRpc: async (m, p) => (m === 'tree.command' ? await leafRt.executeSignedRootCommand(p?.envelope) : null),
    extraDirectCandidates: [`ws://127.0.0.1:${closedPort}/v1/tree-direct`],
    includeNetworkInterfaces: false,
    nowFn: () => fakeNow,
  })
  t.after(async () => {
    await leafTransport.stop()
    await midTransport.stop()
    await rootTransport.stop()
  })

  const midListen = await midTransport.listen({ host: '127.0.0.1', port: 0 })
  await rootTransport.connectEdge(midListen.url).ready
  await leafTransport.connectEdge(midListen.url).ready

  await waitFor(() => rootTransport.decryptRootTopology().hosts?.some(h => h.pathKey === 'root/r_mid/r_leaf' && h.machineId))

  // 1. Unreachable direct candidate fails cleanly and enters cooldown
  const failedAttempt = await rootTransport.upgradeToDirect('root/r_mid/r_leaf')
  assert.equal(failedAttempt.upgraded, false)
  assert.equal(failedAttempt.transport, 'relay')
  assert.equal(offerCount, 1)

  // Calling upgradeToDirect again during cooldown does NOT emit another tunnel/offer!
  const duringCooldown = await rootTransport.upgradeToDirect('root/r_mid/r_leaf')
  assert.equal(duringCooldown.upgraded, false)
  assert.equal(duringCooldown.reason, 'cooldown')
  assert.equal(offerCount, 1, 'Cooldown must suppress tunnel/offer oscillation')

  // Relay RPC continues working seamlessly while in cooldown
  const relayRes = await rootTransport.callRemoteAsRoot('root/r_mid/r_leaf', 'state', {})
  assert.equal(relayRes.hostName, 'Leaf')

  // 2. Advance clock past cooldown, open a real direct listener on Leaf, and upgrade to direct
  fakeNow += 31_000
  const leafDirect = await leafTransport.listen({ host: '127.0.0.1', port: 0 })
  leafTransport.setExtraDirectCandidates([`ws://127.0.0.1:${leafDirect.port}/v1/tree-direct`])

  const upgraded = await rootTransport.upgradeToDirect('root/r_mid/r_leaf')
  assert.equal(upgraded.upgraded, true)
  assert.equal(rootTransport.directConnectionState('root/r_mid/r_leaf').transport, 'direct')

  // Verify direct call works
  const directCreate = await rootTransport.callRemoteAsRoot('root/r_mid/r_leaf', 'create-bot', { id: 'b1', name: 'B1' })
  assert.equal(directCreate.createdCount, 1)

  // 3. Sever the direct listener on Leaf! Root must fall back to tree relay, enter cooldown, and execute RPC once
  // (Restarting listen on a dummy port closes the old server, or we replace Leaf's direct listener with closedPort)
  leafTransport.setExtraDirectCandidates([`ws://127.0.0.1:${closedPort}/v1/tree-direct`])
  // Force-close Leaf's HTTP server by re-listening on 0 then closing or letting active direct socket drop:
  await leafTransport.listen({ host: '127.0.0.1', port: 0 })

  await waitFor(() => rootTransport.directConnectionState('root/r_mid/r_leaf').transport === 'relay')
  assert.ok(rootTransport.directConnectionState('root/r_mid/r_leaf').cooldownUntil > fakeNow)

  const afterFallback = await rootTransport.callRemoteAsRoot('root/r_mid/r_leaf', 'create-bot', { id: 'b2', name: 'B2' })
  assert.equal(afterFallback.createdCount, 2, 'Fallback RPC over tree relay must succeed exactly once')
})

test('Symmetric-NAT third-party Relay edge: two nodes connect outbound to unmodified link/server startRelayServer()', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-link-relay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // Start unmodified link/server RelayServer
  const relayServer = await startRelayServer({ host: '127.0.0.1', port: 0 })
  t.after(() => relayServer.close())

  const rootStore = createTreeStore({ home: join(dir, 'root'), hostName: 'NAT-Root' })
  const leafRt = createMockNodeRuntime(join(dir, 'leaf'), 'NAT-Leaf')
  rootStore.initRoot()

  const inv = rootStore.createInvite({ parentPath: ['root'], parentRouteId: 'root' })
  const joinReq = leafRt.treeStore.joinWithInvite(inv.uri)
  const cert = rootStore.issueCertificateForJoin({ ...joinReq.joinRequest, routeId: 'r_nat_leaf', label: 'NAT-Leaf' })
  leafRt.treeStore.acceptMemberCertificate(cert)

  const rootTransport = createTreeNodeTransport({
    treeStore: rootStore,
    directUpgrade: false,
    reconnectDelayMs: 150,
  })
  const leafTransport = createTreeNodeTransport({
    treeStore: leafRt.treeStore,
    getLocalSummary: () => ({ hostName: 'NAT-Leaf', bots: Object.values(leafRt.state.bots), rooms: [] }),
    onRootRpc: async (m, p) => (m === 'tree.command' ? await leafRt.executeSignedRootCommand(p?.envelope) : null),
    reconnectDelayMs: 150,
  })
  t.after(async () => {
    await leafTransport.stop()
    await rootTransport.stop()
  })

  // Neither Root nor Leaf calls .listen()! Both dial outbound to relayServer.url!
  const sharedAccessToken = 'tree-relay-shared-token-0123456789abcdef'
  const rootRelayListener = await rootTransport.listenRelayEdge({
    relayUrl: relayServer.url,
    accessToken: sharedAccessToken,
  })

  const leafDialer = leafTransport.connectRelayEdge({
    relayUrl: relayServer.url,
    accessToken: sharedAccessToken,
    targetMachineId: rootRelayListener.hostDeviceId,
    targetPublicKey: rootRelayListener.hostPublicKey,
  })
  const readyInfo = await leafDialer.ready
  assert.equal(readyInfo.logicalRole, 'parent')
  assert.equal(readyInfo.peerRouteId, 'root')

  await waitFor(() => {
    const topo = rootTransport.decryptRootTopology()
    return topo.hosts?.some(h => h.routeId === 'r_nat_leaf' && h.online && h.hostName === 'NAT-Leaf')
  })

  // Full E2E Noise IK RPC works identically over the link/server Relay edge!
  const remoteBot = await rootTransport.callRemoteAsRoot(['root', 'r_nat_leaf'], 'create-bot', {
    id: 'nat-bot',
    name: 'Symmetric NAT Bot',
  })
  assert.equal(remoteBot.bot.name, 'Symmetric NAT Bot')

  // Revoking subtree over the link/server Relay edge delivers 1008 and permanently stops auto-reconnect
  rootTransport.revokeSubtree('r_nat_leaf')
  await waitFor(() => leafDialer.isRejected() === true)
  assert.equal(rootTransport.decryptRootTopology().hosts.length, 0)
})
