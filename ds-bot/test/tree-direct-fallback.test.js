import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { startRelayServer } from '../../link/server/server.ts'
import { createHostSwitcherController } from '../../app/ui/src/host-switcher-model.js'
import { FEED_ROUTE, install as installFeed } from '../src/host/feed.js'
import { SESSION_ROUTE, install as installSessionFollow } from '../src/host/session-follow.js'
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

  // Verify HostSwitcher topology badge flips Leaf-GPU to `direct`
  const switcher = createHostSwitcherController({
    callLocal: async (ep) => {
      if (ep === 'tree-topology') return rootTransport.decryptRootTopology()
      return {}
    },
    pollIntervalMs: 0,
  })
  const snap = await switcher.refresh()
  const leafEntry = snap.hosts.find(h => h.hostPath === 'root/r_mid/r_leaf')
  assert.ok(leafEntry)
  assert.equal(leafEntry.hostName, 'Leaf-GPU')
  assert.equal(leafEntry.online, true)
  assert.equal(leafEntry.transport, 'direct')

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

test('Cold-start concurrent RPC single-flight, sliding seq window, and immediate recovery across target node restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-concurrency-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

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

  // Out-of-order seq verification: seq=2 arriving before seq=1 both pass, while exact replay fails
  const leafMachineId = leafRt.treeStore.publicStatus().machineId
  const envSeq1 = rootStore.signCommandForTarget({ targetMachineId: leafMachineId, endpoint: 'state', payload: {} })
  const envSeq2 = rootStore.signCommandForTarget({ targetMachineId: leafMachineId, endpoint: 'state', payload: {} })
  assert.equal(envSeq2.seq, envSeq1.seq + 1)
  const res2 = await leafRt.executeSignedRootCommand(envSeq2)
  assert.equal(res2.hostName, 'Leaf')
  const res1 = await leafRt.executeSignedRootCommand(envSeq1)
  assert.equal(res1.hostName, 'Leaf')
  await assert.rejects(() => leafRt.executeSignedRootCommand(envSeq2), /Replayed or stale root command seq/)

  const rootTransport = createTreeNodeTransport({ treeStore: rootStore, directUpgrade: false })
  const midTransport = createTreeNodeTransport({
    treeStore: midRt.treeStore,
    getLocalSummary: () => ({ hostName: 'Mid', bots: [], rooms: [] }),
    onRootRpc: async (m, p) => (m === 'tree.command' ? await midRt.executeSignedRootCommand(p?.envelope) : null),
  })
  let leafTransport = createTreeNodeTransport({
    treeStore: leafRt.treeStore,
    getLocalSummary: () => ({ hostName: 'Leaf', bots: Object.values(leafRt.state.bots), rooms: [] }),
    onRootRpc: async (m, p) => (m === 'tree.command' ? await leafRt.executeSignedRootCommand(p?.envelope) : null),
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

  // 1. Cold-start concurrent RPC fan-out shares single handshake cleanly
  const [c1, c2, st] = await Promise.all([
    rootTransport.callRemoteAsRoot('root/r_mid/r_leaf', 'create-bot', { id: 'conc-1', name: 'Conc 1' }),
    rootTransport.callRemoteAsRoot('root/r_mid/r_leaf', 'create-bot', { id: 'conc-2', name: 'Conc 2' }),
    rootTransport.callRemoteAsRoot('root/r_mid/r_leaf', 'state', {}),
  ])
  assert.equal(c1.bot.id, 'conc-1')
  assert.equal(c2.bot.id, 'conc-2')
  assert.equal(st.hostName, 'Leaf')

  // 2. Restart Leaf transport process: Root must invalidate stale tunnel and succeed on next RPC immediately
  await leafTransport.stop()
  leafTransport = createTreeNodeTransport({
    treeStore: leafRt.treeStore,
    getLocalSummary: () => ({ hostName: 'Leaf', bots: Object.values(leafRt.state.bots), rooms: [] }),
    onRootRpc: async (m, p) => (m === 'tree.command' ? await leafRt.executeSignedRootCommand(p?.envelope) : null),
  })
  await leafTransport.connectEdge(midListen.url).ready
  await waitFor(() => rootTransport.decryptRootTopology().hosts?.some(h => h.pathKey === 'root/r_mid/r_leaf' && h.online))

  const afterRestart = await rootTransport.callRemoteAsRoot('root/r_mid/r_leaf', 'create-bot', {
    id: 'after-restart',
    name: 'After Restart',
  })
  assert.equal(afterRestart.bot.id, 'after-restart')
})

test('Security hardening: offline grandchild revocation sync, forged summary MITM rejection, pinned Root signKey check, leaveLocal active teardown, and candidate URL sanitization', async (t) => {
  const { sanitizeDirectCandidatesOnRoot } = await import('../src/host/tree/tree-direct-upgrade.js')
  const { encryptSubtreeSummaryForRoot, isValidTreeRoutePath } = await import('../src/host/tree/tree-transport.js')

  // 1. Candidate URL validation on Root
  const cleaned = sanitizeDirectCandidatesOnRoot([
    'ws://100.64.1.9:19400/v1/tree-direct',
    'wss://node.example.com:8443/v1/tree-direct?evil=1#frag',
    'http://100.64.1.9:19400/v1/tree-direct',
    'ws://user:pass@100.64.1.9:19400/v1/tree-direct',
    'ws://0.0.0.0:19400/v1/tree-direct',
    'ws://169.254.169.254:80/v1/tree-direct',
    'ws://100.64.1.9:19400/admin',
    'ws://127.0.0.1:19400/v1/tree-direct',
  ], { allowLoopback: false })
  assert.deepEqual(cleaned, [
    'ws://100.64.1.9:19400/v1/tree-direct',
    'wss://node.example.com:8443/v1/tree-direct',
  ])

  // 2. Loop-free vertical path check rejects loops, sibling paths, and wrong-direction edges
  assert.equal(isValidTreeRoutePath(['root', 'r_mid', 'r_leaf'], 'parent'), true)
  assert.equal(isValidTreeRoutePath(['r_leaf', 'r_mid', 'root'], 'child'), true)
  assert.equal(isValidTreeRoutePath(['root', 'r_mid', 'r_mid'], 'parent'), false)
  assert.equal(isValidTreeRoutePath(['r_sib1', 'r_mid', 'r_sib2'], 'child'), false)
  assert.equal(isValidTreeRoutePath(['root', 'r_mid', 'r_leaf'], 'child'), false)

  // 3. Forged encryptedSummary MITM rejection + offline grandchild revocation sync + leaveLocal teardown
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-sec-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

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

  const rootTransport = createTreeNodeTransport({ treeStore: rootStore, directUpgrade: false })
  let midTransport = createTreeNodeTransport({
    treeStore: midRt.treeStore,
    getLocalSummary: () => ({ hostName: 'Mid', bots: [], rooms: [] }),
  })
  const leafTransport = createTreeNodeTransport({
    treeStore: leafRt.treeStore,
    getLocalSummary: () => ({ hostName: 'Leaf', bots: [], rooms: [] }),
  })
  t.after(async () => {
    await leafTransport.stop()
    await midTransport.stop()
    await rootTransport.stop()
  })

  const rootListen = await rootTransport.listen({ host: '127.0.0.1', port: 0 })
  const midEdge = midTransport.connectEdge(rootListen.url)
  await midEdge.ready

  // Pinned Root signPublicKey check: if a rogue peer claims isRoot with Mid's rootNoise machineId
  // but signs with a fresh attacker Ed25519 key, Mid rejects with 1008!
  const midListen = await midTransport.listen({ host: '127.0.0.1', port: 0 })
  const rogueWs = new WebSocket(midListen.url)
  const rogueCloseCode = await new Promise((resolveCode) => {
    const rogueStore = createTreeStore({ home: join(dir, 'rogue'), hostName: 'Rogue' })
    rogueStore.initRoot()
    const rootId = rootStore.nodeNoiseIdentity()
    const rogueId = rogueStore.nodeNoiseIdentity()
    rogueWs.on('open', () => {
      rogueWs.send(JSON.stringify({
        v: 1,
        type: 'node/hello',
        protocolVersion: 1,
        dialerNonce: 'rogue_nonce_1234567890',
        dialer: {
          isRoot: true,
          routeId: 'root',
          machineId: rootId.machineId,
          signPublicKey: rogueId.signPublicKey,
          memberCert: null,
        },
      }))
    })
    rogueWs.on('message', (raw) => {
      const msg = JSON.parse(raw.toString())
      if (msg.type === 'node/challenge') {
        const sig = rogueId.challengeSigner.signChallenge({
          protocolVersion: 1,
          nonce: msg.nonce,
          machineId: rootId.machineId,
          routeId: 'root',
        })
        rogueWs.send(JSON.stringify({ v: 1, type: 'node/auth', signature: sig }))
      }
    })
    rogueWs.on('close', code => resolveCode(code))
  })
  assert.equal(rogueCloseCode, 1008, 'Spoofed Root with non-pinned Ed25519 signPublicKey must be rejected with 1008')

  // Compromised Mid authenticates over a raw socket and injects a forged r_leaf encryptedSummary
  // substituting Mid's own machinePublicKey plus a fabricated r_unissued routeId:
  await midTransport.stop()
  const midId = midRt.treeStore.nodeNoiseIdentity()
  const forgedLeafSummary = encryptSubtreeSummaryForRoot(midId.rootNoisePublicKey, {
    routeId: 'r_leaf',
    machineId: midId.machineId,
    machinePublicKey: midId.publicKey,
    hostName: 'Forged-MITM-Leaf',
    bots: [],
    rooms: [],
  })
  const forgedMidWs = new WebSocket(rootListen.url)
  t.after(() => { try { forgedMidWs.close() } catch {} })
  await new Promise((resolveAuth, rejectAuth) => {
    forgedMidWs.on('open', () => {
      forgedMidWs.send(JSON.stringify({
        v: 1,
        type: 'node/hello',
        protocolVersion: 1,
        dialerNonce: 'mid_forged_nonce_0123456789',
        dialer: {
          isRoot: false,
          routeId: midId.routeId,
          machineId: midId.machineId,
          signPublicKey: midId.signPublicKey,
          memberCert: midId.memberCert,
        },
      }))
    })
    forgedMidWs.on('message', (raw) => {
      const msg = JSON.parse(raw.toString())
      if (msg.type === 'node/challenge') {
        const sig = midId.challengeSigner.signChallenge({
          protocolVersion: 1,
          nonce: msg.nonce,
          machineId: midId.machineId,
          routeId: midId.routeId,
        })
        forgedMidWs.send(JSON.stringify({ v: 1, type: 'node/auth', signature: sig }))
      } else if (msg.type === 'node/welcome') {
        forgedMidWs.send(JSON.stringify({
          v: 1,
          type: 'node/register',
          routeId: 'r_mid',
          online: true,
          encryptedSummary: '',
          children: [
            { routeId: 'r_leaf', online: true, encryptedSummary: forgedLeafSummary, children: [] },
            { routeId: 'r_unissued', online: true, encryptedSummary: forgedLeafSummary, children: [] },
          ],
        }))
        resolveAuth()
      }
    })
    forgedMidWs.on('error', rejectAuth)
  })
  await waitFor(() => rootTransport.decryptRootTopology().hosts.some(h => h.routeId === 'r_leaf'))
  const forgedTopo = rootTransport.decryptRootTopology()
  assert.equal(forgedTopo.hosts.some(h => h.routeId === 'r_unissued'), false, 'Unissued child routeId must be dropped')
  const leafAfterForge = forgedTopo.hosts.find(h => h.routeId === 'r_leaf')
  assert.equal(leafAfterForge.hostName, undefined, 'Forged MITM summary must be discarded')
  assert.equal(leafAfterForge.machinePublicKey, undefined, 'Compromised parent machinePublicKey must never replace Leaf pinned cert key')
  forgedMidWs.close()

  // Offline grandchild revocation sync: stop Mid & Leaf, revoke r_leaf on Root while Mid is offline,
  // then bring Mid back online -> Mid receives synced revocation and rejects Leaf with 1008!
  await leafTransport.disconnectActiveTreeSessions()
  await midTransport.stop()

  rootTransport.revokeSubtree('r_leaf')

  midTransport = createTreeNodeTransport({
    treeStore: midRt.treeStore,
    getLocalSummary: () => ({ hostName: 'Mid', bots: [], rooms: [] }),
  })
  const midListen2 = await midTransport.listen({ host: '127.0.0.1', port: 0 })
  await midTransport.connectEdge(rootListen.url).ready
  await waitFor(() => midRt.treeStore.isRouteRevoked('r_leaf') === true)

  const leafReconnect = leafTransport.connectEdge(midListen2.url, { autoReconnect: false })
  await assert.rejects(() => leafReconnect.ready, /1008/)

  // leaveLocal active teardown: hook onLeave -> disconnectActiveTreeSessions drops Mid from Root immediately
  midRt.treeStore.onLeave(() => { void midTransport.disconnectActiveTreeSessions() })
  midRt.treeStore.leaveLocal()
  await waitFor(() => !rootTransport.decryptRootTopology().hosts.some(h => h.routeId === 'r_mid' && h.online))
})

test('Root SSE ?host=<hostPath> proxying (feed & session-follow) and encrypted summary badge counts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-sse-proxy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const rootRt = createMockNodeRuntime(join(dir, 'root'), 'Root-Host')
  const childRt = createMockNodeRuntime(join(dir, 'child'), 'Child-GPU')
  rootRt.treeStore.initRoot()

  const inv = rootRt.treeStore.createInvite({ parentPath: ['root'], parentRouteId: 'root' })
  const joinReq = childRt.treeStore.joinWithInvite(inv.uri)
  childRt.treeStore.acceptMemberCertificate(rootRt.treeStore.issueCertificateForJoin({
    ...joinReq.joinRequest,
    routeId: 'r_child',
  }))

  let childRevision = 7
  let childPending = 3
  let childRunning = 2
  childRt.registerChannelRoutes('sse-mock', {
    hello: {
      handler: async () => ({ revision: childRevision, seq: 11, writing: [] }),
    },
    'session-page': {
      handler: async ({ body }) => ({
        sessionId: body.sessionId,
        cursor: 5,
        records: [{ event: { seq: 5, role: 'assistant', text: `hello from ${body.sessionId}` } }],
      }),
    },
  })

  const rootTransport = createTreeNodeTransport({
    treeStore: rootRt.treeStore,
    getLocalSummary: () => ({
      hostName: 'Root-Host',
      botCount: 1,
      roomCount: 0,
      pendingCount: 1,
      runningCount: 0,
      bots: [{ id: 'main', name: 'Main' }],
      rooms: [],
    }),
  })
  const childTransport = createTreeNodeTransport({
    treeStore: childRt.treeStore,
    getLocalSummary: () => ({
      hostName: 'Child-GPU',
      botCount: 4,
      roomCount: 2,
      pendingCount: childPending,
      runningCount: childRunning,
      bots: [{ id: 'main', name: 'Remote Main' }],
      rooms: [],
    }),
    onRootRpc: async (m, payload) => (m === 'tree.command' ? await childRt.executeSignedRootCommand(payload?.envelope) : null),
  })
  t.after(async () => {
    await childTransport.stop()
    await rootTransport.stop()
  })

  const rootListen = await rootTransport.listen({ host: '127.0.0.1', port: 0 })
  await childTransport.connectEdge(rootListen.url).ready

  await waitFor(() => rootTransport.decryptRootTopology().hosts?.some(h => h.routeId === 'r_child' && h.pendingCount === 3))
  const topo = rootTransport.decryptRootTopology()
  assert.equal(topo.localHost.hostName, 'Root-Host')
  assert.equal(topo.localHost.pendingCount, 1)
  const childSummary = topo.hosts.find(h => h.routeId === 'r_child')
  assert.equal(childSummary.botCount, 4)
  assert.equal(childSummary.roomCount, 2)
  assert.equal(childSummary.pendingCount, 3)
  assert.equal(childSummary.runningCount, 2)

  function mountHttpHandlers(rt, tree) {
    const fetchHandlers = new Map()
    const cleanups = []
    const hostRt = {
      ...rt,
      tree,
      revision: 1,
      writing: new Map(),
      live: new Map(),
      load: async () => {},
      refresh: async () => {},
      loadSecrets: async () => {},
      onSaved: () => () => {},
      onInboxChanged: () => () => {},
      ctx: {
        effect(fn) {
          const stop = fn()
          if (typeof stop === 'function') cleanups.push(stop)
        },
        on: () => () => {},
        connection: {
          fetch: {
            register(spec) {
              fetchHandlers.set(spec.path, spec.fetch)
              return () => fetchHandlers.delete(spec.path)
            },
          },
        },
      },
    }
    installFeed(hostRt)
    installSessionFollow(hostRt)
    return {
      fetchHandlers,
      dispose: () => { for (const fn of cleanups) fn() },
    }
  }

  const rootHttp = mountHttpHandlers(rootRt, rootTransport)
  const childHttp = mountHttpHandlers(childRt, childTransport)
  t.after(() => {
    childHttp.dispose()
    rootHttp.dispose()
  })

  const rootFeedFetch = rootHttp.fetchHandlers.get(FEED_ROUTE)
  const rootSessionFetch = rootHttp.fetchHandlers.get(SESSION_ROUTE)
  const childFeedFetch = childHttp.fetchHandlers.get(FEED_ROUTE)
  const childSessionFetch = childHttp.fetchHandlers.get(SESSION_ROUTE)

  // 1. Malformed host path rejected with 400 bot/invalid
  const badFeed = await rootFeedFetch(new Request('http://localhost/api/bot/feed?host=root/../etc'))
  assert.equal(badFeed.status, 400)
  assert.equal((await badFeed.json()).error.code, 'bot/invalid')

  const badSess = await rootSessionFetch(new Request('http://localhost/api/bot/session?id=main&host=bad:id'))
  assert.equal(badSess.status, 400)
  assert.equal((await badSess.json()).error.code, 'bot/invalid')

  // 2. Non-root node rejects ?host=<remote> with 403 bot/refused
  const refusedFeed = await childFeedFetch(new Request('http://localhost/api/bot/feed?host=root/r_other'))
  assert.equal(refusedFeed.status, 403)
  assert.equal((await refusedFeed.json()).error.code, 'bot/refused')

  const refusedSess = await childSessionFetch(new Request('http://localhost/api/bot/session?id=main&host=root/r_other'))
  assert.equal(refusedSess.status, 403)
  assert.equal((await refusedSess.json()).error.code, 'bot/refused')

  // 3. Root proxies bare-ID feed and session-follow SSE streams over encrypted tree transport
  const feedAbort = new AbortController()
  const okFeed = await rootFeedFetch(new Request('http://localhost/api/bot/feed?host=root/r_child', { signal: feedAbort.signal }))
  assert.equal(okFeed.status, 200)
  const feedReader = okFeed.body.getReader()
  const firstFeedChunk = new TextDecoder().decode((await feedReader.read()).value)
  assert.match(firstFeedChunk, /event: hello/)
  assert.match(firstFeedChunk, /"revision":7/)
  feedAbort.abort()
  await feedReader.cancel().catch(() => {})

  const sessAbort = new AbortController()
  const okSess = await rootSessionFetch(new Request('http://localhost/api/bot/session?id=main&host=root/r_child', { signal: sessAbort.signal }))
  assert.equal(okSess.status, 200)
  const sessReader = okSess.body.getReader()
  const firstSessChunk = new TextDecoder().decode((await sessReader.read()).value)
  assert.match(firstSessChunk, /event: frame/)
  assert.match(firstSessChunk, /"type":"snapshot"/)
  assert.match(firstSessChunk, /hello from main/)
  sessAbort.abort()
  await sessReader.cancel().catch(() => {})
})
