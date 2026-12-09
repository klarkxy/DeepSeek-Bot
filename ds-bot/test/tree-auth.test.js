import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { remoteAccessError } from '../src/host/phone.js'
import {
  createEncryptedRootVault,
  issueMemberCertificate,
  issueTreeInvite,
  parseAndVerifyTreeInvite,
  signRootCommand,
  unlockRootSigner,
  verifyMemberCertificate,
  verifyRootCommand,
} from '../src/host/tree/tree-identity.js'
import { fakeContext } from './fake-ctx.js'

function openHostRuntime(t, label) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-tree-${label}-`))
  const home = join(dir, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } },
    rooms: {},
  }))
  const ctx = fakeContext()
  ctx.workspaceRegistry = {
    get: () => undefined,
    list: () => [],
    resolveByPath: async () => undefined,
    create: async path => ({ id: 'ws-1', path }),
    archiveSession: async () => {},
  }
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
  t.after(async () => {
    await ctx.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  const call = async (endpoint, payload = {}) => {
    const res = await route.fetch(new Request('http://127.0.0.1/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return await res.json()
  }
  return { dir, home, rt, ctx, call }
}

test('encrypted root key vault is non-exportable, rejects wrong passphrase/tampering, and signs invitations and certificates', () => {
  const secret = 'super-secret-wrapping-passphrase-2026'
  const vault = createEncryptedRootVault(secret)
  assert.equal(vault.nonExportable, true)
  assert.equal(Object.isFrozen(vault), true)
  assert.equal('privateKey' in vault, false)

  assert.throws(() => unlockRootSigner(vault, 'wrong-wrapping-passphrase-1234'), /invalid wrapping secret/)
  const tampered = { ...vault, tag: vault.iv }
  assert.throws(() => unlockRootSigner(tampered, secret), /tampered vault|invalid wrapping/)

  const signer = unlockRootSigner(vault, secret)
  assert.equal(Object.isFrozen(signer), true)
  assert.equal('privateKey' in signer, false)
  assert.equal('export' in signer, false)

  const invite = issueTreeInvite(signer, { parentPath: ['root', 'r_mid'], ttlMs: 60_000, now: 1_000_000 })
  const verifiedInvite = parseAndVerifyTreeInvite(invite.uri, { now: 1_030_000 })
  assert.equal(verifiedInvite.rootId, vault.rootId)
  assert.deepEqual(verifiedInvite.parentPath, ['root', 'r_mid'])
  assert.throws(() => parseAndVerifyTreeInvite(invite.code, { now: 1_060_001 }), /expired/)

  // Member cert verification & parent binding
  const fakeMachinePub = vault.publicKey // 32-byte raw pubkey base64url
  const cert = issueMemberCertificate(signer, {
    machinePublicKey: fakeMachinePub,
    parentRouteId: 'r_mid',
    routeId: 'r_leaf',
    seq: 1,
  })
  assert.equal(verifyMemberCertificate(cert, { expectedRootPublicKey: vault.publicKey, expectedParentRouteId: 'r_mid' }), true)
  assert.throws(() => verifyMemberCertificate(cert, { expectedRootPublicKey: vault.publicKey, expectedParentRouteId: 'root' }), /parentRouteId/)

  // Monotonic seq & timestamp window on signed root commands
  const cmd1 = signRootCommand(signer, { targetMachineId: 'mach_1', seq: 1, endpoint: 'state', payload: {}, timestamp: 5_000_000 })
  assert.equal(verifyRootCommand(cmd1, { pinnedRootPublicKey: vault.publicKey, selfMachineId: 'mach_1', lastSeq: 0, now: 5_010_000 }).seq, 1)
  assert.throws(() => verifyRootCommand(cmd1, { pinnedRootPublicKey: vault.publicKey, selfMachineId: 'mach_1', lastSeq: 1, now: 5_010_000 }), /Replayed/)
  assert.throws(() => verifyRootCommand(cmd1, { pinnedRootPublicKey: vault.publicKey, selfMachineId: 'mach_2', lastSeq: 0, now: 5_010_000 }), /targetMachineId/)
  assert.throws(() => verifyRootCommand(cmd1, { pinnedRootPublicKey: vault.publicKey, selfMachineId: 'mach_1', lastSeq: 0, now: 6_000_000 }), /outside the allowed replay window/)
})

test('ROOT_ALLOWED device policy permits full Bot/secret-write management while blocking secret decryption, OS dialogs, and local API tokens', () => {
  const rootDevice = { kind: 'root', id: 'root-1' }
  const allowed = [
    'state', 'send', 'create-bot', 'update-bot', 'delete-bot', 'create-room',
    'approval-answer', 'answer-question', 'secret-set', 'secret-update', 'secret-delete',
    'secret-store', 'engine-settings-describe', 'engine-settings-mutate',
    'workspace-read', 'workspace-write', 'tree-status', 'tree-remove-child', 'tree-unbind',
  ]
  for (const ep of allowed) {
    assert.equal(remoteAccessError(rootDevice, ep), undefined, `root must be allowed to call ${ep}`)
  }

  const denied = [
    'secret-decrypt',
    'folder-pick',
    'chatgpt-sign-in',
    'workspace-open',
    'engine-settings-open-file',
    'engine-plugins-open-ui-dir',
    'connector-import',
    'api-token-create',
    'phone-pair',
    'cloud-auth-status',
    'tree-init-root',
    'tree-invite',
    'tree-join',
  ]
  for (const ep of denied) {
    const err = remoteAccessError(rootDevice, ep)
    assert.equal(err?.code, 'bot/refused', `root must be refused on ${ep}`)
  }
})

test('two-host E2E adoption lifecycle: one-time invite -> local join -> cert issue -> signed RPC -> secret write without plaintext leak -> local leave invalidates root', async (t) => {
  const rootHost = openHostRuntime(t, 'root')
  const leafHost = openHostRuntime(t, 'leaf')

  // 1. Root issues a one-time invitation (auto-initializing 0600 tree.json & tree-root.key)
  const inviteRes = await rootHost.call('tree-invite', { parentPath: ['root'] })
  assert.equal(inviteRes.ok, true)
  const invite = inviteRes.value
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(rootHost.home, 'tree.json')).mode & 0o777, 0o600)
    assert.equal(statSync(join(rootHost.home, 'tree-root.key')).mode & 0o777, 0o600)
  }

  // Root cannot join another root (even a separate root's invite)
  const otherRoot = openHostRuntime(t, 'other-root')
  const otherInvite = (await otherRoot.call('tree-invite', {})).value
  assert.equal((await rootHost.call('tree-join', { code: otherInvite.code })).error?.code, 'bot/refused')

  // 2. Leaf local owner confirms join locally and pins root public key
  const joinRes = await leafHost.call('tree-join', { uri: invite.uri })
  assert.equal(joinRes.ok, true)
  assert.equal(joinRes.value.status.mode, 'adopted')

  // Adopted node cannot issue invites, become a root, or join a second root without leaving first
  assert.equal((await leafHost.call('tree-invite', {})).error?.code, 'bot/refused')
  assert.equal((await leafHost.call('tree-init-root', {})).error?.code, 'bot/refused')
  assert.equal((await leafHost.call('tree-join', { code: otherInvite.code })).error?.code, 'bot/refused')

  // 3. Root issues member certificate once; reusing the same one-time invite is rejected
  const certRes = await rootHost.call('tree-complete-join', {
    inviteId: joinRes.value.joinRequest.inviteId,
    machinePublicKey: joinRes.value.joinRequest.machinePublicKey,
    machineSignPublicKey: joinRes.value.joinRequest.machineSignPublicKey,
    label: 'Tokyo VPS',
  })
  assert.equal(certRes.ok, true)
  const cert = certRes.value
  const replayInvite = await rootHost.call('tree-complete-join', {
    inviteId: joinRes.value.joinRequest.inviteId,
    machinePublicKey: joinRes.value.joinRequest.machinePublicKey,
  })
  assert.equal(replayInvite.error?.code, 'bot/refused')

  // Leaf stores its verified member certificate
  const leafAccept = await leafHost.call('tree-complete-join', { cert })
  assert.equal(leafAccept.ok, true)
  assert.equal(leafAccept.value.routeId, cert.routeId)

  // 4. Root executes signed management commands on Leaf (create-bot, secret-set, secret-store without plaintext)
  const createCmd = rootHost.rt.treeStore.signCommandForTarget({
    targetMachineId: cert.machineId,
    endpoint: 'set-prefs',
    payload: { enterToSend: false },
  })
  const created = await leafHost.call('tree-command', { envelope: createCmd })
  assert.equal(created.ok, true, JSON.stringify(created))

  // Replay of createCmd (same seq) is deterministically rejected
  const replayed = await leafHost.call('tree-command', { envelope: createCmd })
  assert.equal(replayed.error?.code, 'bot/refused')

  // Root writes a secret on Leaf, then queries secret-store: plaintext is never returned, and secret-decrypt is refused
  const writeSecCmd = rootHost.rt.treeStore.signCommandForTarget({
    targetMachineId: cert.machineId,
    endpoint: 'secret-set',
    payload: { name: 'PROD_DB_TOKEN', value: 'ultra-secret-db-token-999', description: 'Prod DB' },
  })
  const secSaved = await leafHost.call('tree-command', { envelope: writeSecCmd })
  assert.equal(secSaved.ok, true, JSON.stringify(secSaved))
  assert.equal(JSON.stringify(secSaved.value).includes('ultra-secret-db-token-999'), false)

  const listSecCmd = rootHost.rt.treeStore.signCommandForTarget({
    targetMachineId: cert.machineId,
    endpoint: 'secret-store',
    payload: {},
  })
  const secStore = await leafHost.call('tree-command', { envelope: listSecCmd })
  assert.equal(secStore.ok, true)
  assert.equal(JSON.stringify(secStore.value).includes('ultra-secret-db-token-999'), false, 'secret plaintext must never cross remote link')

  const forbiddenCmd = rootHost.rt.treeStore.signCommandForTarget({
    targetMachineId: cert.machineId,
    endpoint: 'secret-decrypt',
    payload: { passphrase: 'test' },
  })
  assert.equal((await leafHost.call('tree-command', { envelope: forbiddenCmd })).error?.code, 'bot/refused')

  // 5. Local owner unbinds via `tree-leave`; subsequent commands from old root are rejected
  const left = await leafHost.call('tree-leave', {})
  assert.equal(left.ok, true)
  assert.equal(left.value.mode, 'standalone')

  const postLeaveCmd = rootHost.rt.treeStore.signCommandForTarget({
    targetMachineId: cert.machineId,
    endpoint: 'state',
    payload: {},
  })
  assert.equal((await leafHost.call('tree-command', { envelope: postLeaveCmd })).error?.code, 'bot/refused')
})
