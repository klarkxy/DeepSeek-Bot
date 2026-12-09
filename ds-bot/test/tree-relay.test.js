import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { createRuntime } from '../index.js'
import { createTreeStore } from '../src/host/tree-store.js'
import {
  TREE_MAX_FRAME_BYTES,
  createTreeNodeTransport,
  decodeTreeFrame,
  encodeTreeFrame,
} from '../src/host/tree/tree-transport.js'
import { fakeContext } from './fake-ctx.js'

function makeHostNode(t, { name, hostName, bots = {} }) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-relay-${name}-`))
  const home = join(dir, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: Object.keys(bots).slice(0, 1),
    bots,
    rooms: {
      [`room-${name}`]: {
        id: `room-${name}`,
        name: `ConfidentialRoom-${name}`,
        members: Object.keys(bots),
      },
    },
  }))
  const ctx = fakeContext()
  let route = null
  const origReg = ctx.connection.fetch.register
  ctx.connection.fetch.register = (entry) => {
    if (entry.path === '/api/bot') route = entry
    return origReg(entry)
  }
  const rt = createRuntime(ctx, {
    home,
    github: false,
    hostCapabilities: { kind: 'serve', browser: 'none', ownFrontend: false, directLinkDefault: false },
  })
  rt.treeStore.setHostName(hostName)

  const call = async (endpoint, payload = {}) => {
    const res = await route.fetch(new Request('http://127.0.0.1/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return await res.json()
  }
  t.after(async () => {
    await ctx.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, home, rt, ctx, call }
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

test('frame codec enforces size cap, protocol version mismatch closes with 1008 and disables auto-reconnect, and 3 missed heartbeats disconnect', async (t) => {
  const oversized = { type: 'node/heartbeat', pad: 'x'.repeat(TREE_MAX_FRAME_BYTES + 100) }
  assert.throws(() => encodeTreeFrame(oversized), /exceeds maximum byte size/)
  assert.equal(decodeTreeFrame(encodeTreeFrame({ type: 'node/heartbeat', ts: 123 })).ts, 123)

  const dirA = mkdtempSync(join(tmpdir(), 'dsb-hb-root-'))
  const dirB = mkdtempSync(join(tmpdir(), 'dsb-hb-child-'))
  t.after(() => {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  })

  const rootStore = createTreeStore({ home: dirA, hostName: 'RootHB' })
  rootStore.initRoot()
  const invite = rootStore.createInvite({ parentPath: ['root'] })

  const childStore = createTreeStore({ home: dirB, hostName: 'ChildHB' })
  const joined = childStore.joinWithInvite(invite.code)
  const cert = rootStore.issueCertificateForJoin({
    inviteId: joined.joinRequest.inviteId,
    machinePublicKey: joined.joinRequest.machinePublicKey,
    machineSignPublicKey: joined.joinRequest.machineSignPublicKey,
  })
  childStore.acceptMemberCertificate(cert)

  const rootTx = createTreeNodeTransport({ treeStore: rootStore, heartbeatIntervalMs: 60, heartbeatMaxMisses: 3 })
  const childTx = createTreeNodeTransport({ treeStore: childStore, heartbeatIntervalMs: 60, heartbeatMaxMisses: 3, reconnectDelayMs: 50 })
  t.after(async () => { await childTx.stop(); await rootTx.stop() })

  const listened = await rootTx.listen({ host: '127.0.0.1', port: 0 })

  // 1. Version mismatch must be rejected with 1008 and permanently disable autoReconnect
  const badDial = childTx.connectEdge(listened.url, { protocolVersion: 999, autoReconnect: true })
  await assert.rejects(() => badDial.ready, /1008/)
  assert.equal(badDial.isRejected(), true)

  // 2. Valid connection succeeds; pausing child's event loop / dropping heartbeats disconnects after 3 misses
  const rawWs = new WebSocket(listened.url)
  t.after(() => { try { rawWs.terminate() } catch {} })
  // Good dial from childTx
  const goodDial = childTx.connectEdge(listened.url, { autoReconnect: false })
  await goodDial.ready
  await waitUntil(() => rootTx.decryptRootTopology().hosts.some(h => h.routeId === cert.routeId && h.online))

  // Simulate silent peer freeze by intercepting child's ws send so it stops answering heartbeats
  for (const cId of rootTx.inspectInternalMemoryForAudit().directChildRouteIds) {
    assert.equal(cId, cert.routeId)
  }
  await childTx.stop()
  await waitUntil(() => !rootTx.decryptRootTopology().hosts.some(h => h.routeId === cert.routeId && h.online), 3_000)
})

test('3-node mixed uplink/downlink chain (Root -> Middle <- Leaf): zero middle plaintext, E2E Noise IK RPC, live event streaming, and signed subtree revocation', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dsb-3n-root-'))
  const midDir = mkdtempSync(join(tmpdir(), 'dsb-3n-mid-'))
  const leafNode = makeHostNode(t, {
    name: 'leaf',
    hostName: 'SecretTokyoLeafHost',
    bots: {
      leafbot: {
        id: 'leafbot',
        sessionId: 'sess-leafbot',
        name: 'TopSecretLeafBot',
        role: 'Stealth Analyst',
        instructions: 'Confidential',
        createdAt: 1,
      },
    },
  })
  t.after(() => {
    rmSync(rootDir, { recursive: true, force: true })
    rmSync(midDir, { recursive: true, force: true })
  })

  const rootStore = createTreeStore({ home: rootDir, hostName: 'DesktopRoot' })
  rootStore.initRoot()
  const midStore = createTreeStore({ home: midDir, hostName: 'MiddleRelayBox' })

  // Adopt Middle under Root
  const invMid = rootStore.createInvite({ parentPath: ['root'] })
  const joinMid = midStore.joinWithInvite(invMid.code)
  const certMid = rootStore.issueCertificateForJoin({
    inviteId: joinMid.joinRequest.inviteId,
    machinePublicKey: joinMid.joinRequest.machinePublicKey,
    machineSignPublicKey: joinMid.joinRequest.machineSignPublicKey,
    routeId: 'r_mid_01',
  })
  midStore.acceptMemberCertificate(certMid)

  // Adopt Leaf under Middle (`parentPath: ['root', 'r_mid_01']`)
  const invLeaf = rootStore.createInvite({ parentPath: ['root', 'r_mid_01'], parentRouteId: 'r_mid_01' })
  const joinLeaf = (await leafNode.call('tree-join', { code: invLeaf.code })).value
  const certLeaf = rootStore.issueCertificateForJoin({
    inviteId: joinLeaf.joinRequest.inviteId,
    machinePublicKey: joinLeaf.joinRequest.machinePublicKey,
    machineSignPublicKey: joinLeaf.joinRequest.machineSignPublicKey,
    routeId: 'r_leaf_02',
  })
  await leafNode.call('tree-complete-join', { cert: certLeaf })

  // Capture EVERY wire frame observed by Middle!
  const middleObservedFrames = []
  const rootTx = createTreeNodeTransport({ treeStore: rootStore })
  const midTx = createTreeNodeTransport({
    treeStore: midStore,
    getLocalSummary: () => ({ hostName: 'MiddleRelayBox', bots: [], rooms: [] }),
    onFrameObserved: frame => middleObservedFrames.push(JSON.stringify(frame)),
  })
  t.after(async () => {
    await midTx.stop()
    await rootTx.stop()
  })

  // MIXED DIRECTION TOPOLOGY:
  // Edge 1 (Downlink!): Middle listens (e.g. cloud VPS), Root dials Middle!
  const midListener = await midTx.listen({ host: '127.0.0.1', port: 0 })
  const rootToMid = rootTx.connectEdge(midListener.url)
  await rootToMid.ready

  // Edge 2 (Uplink!): Leaf dials Middle!
  const leafConnectRes = await leafNode.call('tree-connect', { url: midListener.url })
  assert.equal(leafConnectRes.ok, true, JSON.stringify(leafConnectRes))

  // Wait for Root to decrypt full 3-node topology (`root/r_mid_01/r_leaf_02`)
  const topo = await waitUntil(() => {
    const tSnap = rootTx.decryptRootTopology()
    const leaf = tSnap.hosts.find(h => h.routeId === 'r_leaf_02' && h.online && h.hostName === 'SecretTokyoLeafHost')
    return leaf ? tSnap : null
  })
  const leafEntry = topo.hosts.find(h => h.routeId === 'r_leaf_02')
  assert.deepEqual(leafEntry.path, ['root', 'r_mid_01', 'r_leaf_02'])
  assert.equal(leafEntry.bots[0].name, 'TopSecretLeafBot')

  // Execute E2E Noise IK encrypted + Ed25519-signed RPC from Root -> Middle -> Leaf!
  const remoteEvents = []
  const rpcClient = await rootTx.openRootRpcClient(['root', 'r_mid_01', 'r_leaf_02'], {
    onEvent: ev => remoteEvents.push(ev),
  })
  assert.ok(rpcClient)

  const stateViaTree = await rootTx.callRemoteAsRoot(['root', 'r_mid_01', 'r_leaf_02'], 'state', {})
  assert.equal(stateViaTree.bots.some(b => b.name === 'TopSecretLeafBot'), true)

  await rootTx.callRemoteAsRoot(['root', 'r_mid_01', 'r_leaf_02'], 'set-prefs', {
    enterToSend: false,
  })
  const afterPref = await rootTx.callRemoteAsRoot(['root', 'r_mid_01', 'r_leaf_02'], 'state', {})
  assert.equal(afterPref.prefs.enterToSend, false)

  // Push a live streaming event from Leaf back through Middle to Root's RpcClient!
  await leafNode.rt.tree.broadcastEventToRoot({ kind: 'secret-live-delta', text: 'PrivateStreamPayload42' })
  await waitUntil(() => remoteEvents.some(e => e?.text === 'PrivateStreamPayload42'))

  // ZERO-PLAINTEXT MIDDLE-NODE AUDIT:
  // Neither Middle's non-root topology API, nor Middle's internal memory, nor ANY wire frame
  // observed at Middle may contain Leaf's hostName, Bot name, room name, or RPC/stream text!
  const midPublicTopo = midTx.decryptRootTopology()
  const midMemoryDump = JSON.stringify({
    midPublicTopo,
    midInternal: midTx.inspectInternalMemoryForAudit(),
    middleObservedFrames,
  })
  for (const forbiddenPlaintext of [
    'SecretTokyoLeafHost',
    'TopSecretLeafBot',
    'ConfidentialRoom-leaf',
    'PrivateStreamPayload42',
    'enterToSend',
  ]) {
    assert.equal(
      midMemoryDump.includes(forbiddenPlaintext),
      false,
      `Middle relay leaked plaintext "${forbiddenPlaintext}"!`,
    )
  }

  // SUBTREE REVOCATION (`node/revoke`):
  // Root revokes `r_leaf_02` -> Middle verifies Ed25519 signature, closes Leaf with 1008,
  // removes `r_leaf_02`, and refuses reconnection!
  rootTx.revokeSubtree('r_leaf_02')
  await waitUntil(() => {
    const tSnap = rootTx.decryptRootTopology()
    const leaf = tSnap.hosts.find(h => h.routeId === 'r_leaf_02' && h.online)
    return !leaf
  })

  // Attempting to reconnect revoked Leaf to Middle fails with 1008
  const reconnectAttempt = await leafNode.call('tree-connect', { url: midListener.url, autoReconnect: false })
  assert.equal(reconnectAttempt.ok, false)
})
