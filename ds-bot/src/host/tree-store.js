// Persistent host tree identity, root encrypted key vault, one-time invitation ledger,
// adoption state machine, and Ed25519-signed `root` management command executor.
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { deviceIdFor, generateKeyPair, toBase64Url } from '../../link.js'
import { remoteAccessError, remoteState } from './phone.js'
import {
  ROOT_CMD_REPLAY_WINDOW,
  createEncryptedRootVault,
  createNodeChallengeSigner,
  generateEd25519Identity,
  issueMemberCertificate,
  issueTreeInvite,
  parseAndVerifyTreeInvite,
  signNodeRevocation,
  signRootCommand,
  signTreeTunnelOffer,
  unlockRootSigner,
  verifyMemberCertificate,
  verifyNodeRevocation,
  verifyRootCommand,
  verifyTreeTunnelOffer,
} from './tree/tree-identity.js'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })

const TREE_FILE = 'tree.json'
const ROOT_WRAP_FILE = 'tree-root.key'

function writeAtomic0600(file, content) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, content, { mode: 0o600 })
  if (process.platform !== 'win32') {
    try { chmodSync(tmp, 0o600) } catch {}
  }
  renameSync(tmp, file)
  if (process.platform !== 'win32') {
    try { chmodSync(file, 0o600) } catch {}
  }
}

function loadOrCreateWrappingSecret(home, env = process.env) {
  if (typeof env?.DS_BOT_SECRETS_PASSPHRASE_FILE === 'string' && env.DS_BOT_SECRETS_PASSPHRASE_FILE.trim() !== '') {
    const fromFile = readFileSync(env.DS_BOT_SECRETS_PASSPHRASE_FILE.trim(), 'utf8').trim()
    if (fromFile.length >= 16) return fromFile
  }
  if (typeof env?.DS_BOT_SECRETS_PASSPHRASE === 'string' && env.DS_BOT_SECRETS_PASSPHRASE.trim().length >= 16) {
    return env.DS_BOT_SECRETS_PASSPHRASE.trim()
  }
  const keyFile = join(home, ROOT_WRAP_FILE)
  if (existsSync(keyFile)) {
    const existing = readFileSync(keyFile, 'utf8').trim()
    if (existing.length >= 16) return existing
  }
  const generated = toBase64Url(new Uint8Array(randomBytes(32)))
  writeAtomic0600(keyFile, `${generated}\n`)
  return generated
}

function sanitizeRemoteCommandValue(endpoint, value) {
  if (value === null || typeof value !== 'object') return value
  if (endpoint === 'state') {
    const filtered = remoteState(value, { browser: false })
    if (filtered && typeof filtered === 'object' && Object.hasOwn(filtered, 'api')) {
      const next = { ...filtered }
      delete next.api
      return next
    }
    return filtered
  }
  if (endpoint === 'folders' && Object.hasOwn(value, 'data')) {
    const next = { ...value }
    delete next.data
    return next
  }
  if (endpoint.startsWith('secret-')) {
    const clone = Array.isArray(value) ? [...value] : { ...value }
    if (!Array.isArray(clone)) {
      delete clone.plaintext
      delete clone.value
      delete clone.rawValue
    }
    return clone
  }
  return value
}

export function createTreeStore({ home, hostName = hostname(), env = process.env } = {}) {
  const filePath = join(home, TREE_FILE)
  let state = null
  let cachedRootSigner = null
  let cachedChallengeSigner = null
  const seenTunnelOfferIds = new Set()
  const leaveListeners = new Set()

  const ensureLoaded = () => {
    if (state !== null) return state
    if (existsSync(filePath)) {
      try {
        state = JSON.parse(readFileSync(filePath, 'utf8'))
      } catch {
        state = null
      }
    }
    if (!state || typeof state !== 'object') {
      const noiseKeys = generateKeyPair()
      const signKeys = generateEd25519Identity()
      state = {
        version: 1,
        mode: 'standalone', // 'standalone' | 'root' | 'adopted'
        hostName,
        machineId: deviceIdFor(noiseKeys.publicKey),
        machinePublicKey: noiseKeys.publicKey,
        machinePrivateKey: noiseKeys.privateKey,
        machineSignPublicKey: signKeys.publicKey,
        machineSignPkcs8: signKeys.pkcs8Base64Url,
        rootVault: null,
        nextCertSeq: 1,
        nextCmdSeq: 1,
        nextRevokeSeq: 1,
        issuedInvites: {}, // inviteId -> { ...envelope, consumedAt?: number }
        members: {}, // routeId -> { cert, label, parentRouteId, revokedAt?: number }
        revokedRouteIds: {}, // routeId -> revocation envelope
        adopted: null, // { rootId, rootPublicKey, rootNoisePublicKey, inviteId, parentPath, parentRouteId, parentEndpoint, cert, lastRootSeq, recentRootSeqs, lastRevokeSeq, adoptedAt }
      }
      save()
    }
    return state
  }

  const save = () => {
    if (!state) return
    writeAtomic0600(filePath, `${JSON.stringify(state, null, 2)}\n`)
  }

  const activeRootId = (s = ensureLoaded()) => {
    if (s.mode === 'root' && s.rootVault) return s.rootVault.rootId
    if (s.mode === 'adopted' && s.adopted) return s.adopted.rootId
    return null
  }

  const getChallengeSigner = () => {
    const s = ensureLoaded()
    if (!cachedChallengeSigner) {
      cachedChallengeSigner = createNodeChallengeSigner(s.machineSignPkcs8, s.machineSignPublicKey)
    }
    return cachedChallengeSigner
  }

  const getRootSigner = () => {
    const s = ensureLoaded()
    if (s.mode !== 'root' || !s.rootVault) {
      throw refused('This host is not a tree root')
    }
    if (!cachedRootSigner) {
      const secret = loadOrCreateWrappingSecret(home, env)
      cachedRootSigner = unlockRootSigner(s.rootVault, secret)
    }
    return cachedRootSigner
  }

  const publicStatus = () => {
    const s = ensureLoaded()
    return {
      mode: s.mode,
      hostName: s.hostName,
      machineId: s.machineId,
      machinePublicKey: s.machinePublicKey,
      machineSignPublicKey: s.machineSignPublicKey,
      ...(s.mode === 'root' && s.rootVault
        ? {
            rootId: s.rootVault.rootId,
            rootPublicKey: s.rootVault.publicKey,
            routeId: 'root',
            members: Object.values(s.members)
              .filter(m => !m.revokedAt)
              .map(m => ({
                routeId: m.cert.routeId,
                machineId: m.cert.machineId,
                parentRouteId: m.cert.parentRouteId,
                label: m.label || m.cert.machineId,
                seq: m.cert.seq,
              })),
          }
        : {}),
      ...(s.mode === 'adopted' && s.adopted
        ? {
            rootId: s.adopted.rootId,
            rootPublicKey: s.adopted.rootPublicKey,
            parentPath: s.adopted.parentPath,
            parentRouteId: s.adopted.parentRouteId,
            routeId: s.adopted.cert?.routeId ?? null,
            hasCertificate: Boolean(s.adopted.cert),
            lastRootSeq: s.adopted.lastRootSeq,
          }
        : {}),
    }
  }

  function initRoot() {
    const s = ensureLoaded()
    if (s.mode === 'adopted') {
      throw refused('Adopted tree nodes cannot become a tree root; unbind locally with tree leave first.')
    }
    if (s.mode === 'root' && s.rootVault) {
      return publicStatus()
    }
    const secret = loadOrCreateWrappingSecret(home, env)
    s.rootVault = createEncryptedRootVault(secret)
    s.mode = 'root'
    s.revokedRouteIds = {}
    cachedRootSigner = unlockRootSigner(s.rootVault, secret)
    save()
    return publicStatus()
  }

  function createInvite({ parentPath = ['root'], parentRouteId, parentEndpoint = '', ttlMs = 15 * 60_000, now = Date.now() } = {}) {
    const s = ensureLoaded()
    if (s.mode === 'adopted') {
      throw refused('Tree nodes cannot issue invitations; only the root host can sign invitations.')
    }
    if (s.mode !== 'root' || !s.rootVault) {
      initRoot()
    }
    const signer = getRootSigner()
    const resolvedParentRouteId = parentRouteId || parentPath[parentPath.length - 1] || 'root'
    const invite = issueTreeInvite(signer, {
      parentPath,
      parentRouteId: resolvedParentRouteId,
      parentEndpoint,
      rootNoisePublicKey: s.machinePublicKey,
      ttlMs,
      now,
    })
    s.issuedInvites[invite.inviteId] = {
      ...invite.envelope,
      consumedAt: null,
    }
    save()
    return invite
  }

  function joinWithInvite(inviteCodeOrUri, { now = Date.now() } = {}) {
    const s = ensureLoaded()
    if (s.mode === 'root') {
      throw refused('A tree root host cannot be adopted by another root.')
    }
    if (s.mode === 'adopted' && s.adopted) {
      throw refused('This host is already adopted by a root. Run tree leave locally before joining another root.')
    }
    let verified
    try {
      verified = parseAndVerifyTreeInvite(inviteCodeOrUri, { now })
    } catch (error) {
      throw invalid(error?.message ?? String(error))
    }
    if (verified.rootId === s.machineId) {
      throw refused('A host cannot adopt itself.')
    }
    s.mode = 'adopted'
    s.revokedRouteIds = {}
    s.adopted = {
      rootId: verified.rootId,
      rootPublicKey: verified.rootPublicKey,
      rootNoisePublicKey: verified.rootNoisePublicKey || '',
      inviteId: verified.inviteId,
      parentPath: verified.parentPath,
      parentRouteId: verified.parentRouteId,
      parentEndpoint: verified.parentEndpoint || '',
      cert: null,
      lastRootSeq: 0,
      recentRootSeqs: [],
      lastRevokeSeq: 0,
      adoptedAt: now,
    }
    save()
    return {
      status: publicStatus(),
      joinRequest: {
        inviteId: verified.inviteId,
        machineId: s.machineId,
        machinePublicKey: s.machinePublicKey,
        machineSignPublicKey: s.machineSignPublicKey,
        hostName: s.hostName,
      },
    }
  }

  function issueCertificateForJoin({ inviteId, machinePublicKey, machineSignPublicKey = '', label = '', routeId, now = Date.now() }) {
    const s = ensureLoaded()
    const signer = getRootSigner()
    const invite = s.issuedInvites?.[inviteId]
    if (!invite) {
      throw refused('Unknown tree invitation ID')
    }
    if (invite.consumedAt !== null && invite.consumedAt !== undefined) {
      throw refused('Tree invitation has already been used')
    }
    if (now > invite.expiresAt) {
      throw refused('Tree invitation has expired')
    }
    const seq = s.nextCertSeq
    s.nextCertSeq += 1
    const cert = issueMemberCertificate(signer, {
      machinePublicKey,
      machineSignPublicKey,
      parentRouteId: invite.parentRouteId,
      routeId,
      seq,
      now,
    })
    invite.consumedAt = now
    s.members[cert.routeId] = {
      cert,
      label: label || cert.machineId,
      parentRouteId: cert.parentRouteId,
      revokedAt: null,
    }
    save()
    return cert
  }

  function getIssuedMember(routeId) {
    const s = ensureLoaded()
    if (s.mode !== 'root') return null
    const entry = s.members?.[routeId]
    if (!entry || !entry.cert) return null
    return {
      cert: entry.cert,
      label: entry.label || entry.cert.machineId,
      parentRouteId: entry.parentRouteId || entry.cert.parentRouteId,
      revokedAt: entry.revokedAt ?? null,
    }
  }

  function acceptMemberCertificate(cert) {
    const s = ensureLoaded()
    if (s.mode !== 'adopted' || !s.adopted) {
      throw refused('This host has not joined a root')
    }
    try {
      verifyMemberCertificate(cert, {
        expectedRootPublicKey: s.adopted.rootPublicKey,
        expectedParentRouteId: s.adopted.parentRouteId,
      })
    } catch (error) {
      throw refused(error?.message ?? String(error))
    }
    if (cert.machineId !== s.machineId || cert.machinePublicKey !== s.machinePublicKey) {
      throw refused('Member certificate does not belong to this machine')
    }
    s.adopted.cert = cert
    save()
    return publicStatus()
  }

  function signCommandForTarget({ targetMachineId, endpoint, payload = {}, commandId, now = Date.now() }) {
    const s = ensureLoaded()
    const signer = getRootSigner()
    const seq = s.nextCmdSeq
    s.nextCmdSeq += 1
    save()
    return signRootCommand(signer, {
      targetMachineId,
      seq,
      endpoint,
      payload,
      commandId,
      timestamp: now,
    })
  }

  function createTunnelOffer({ targetRouteId, targetMachineId, ttlMs = 15_000, now = Date.now() }) {
    const s = ensureLoaded()
    const signer = getRootSigner()
    return signTreeTunnelOffer(signer, {
      rootMachineId: s.machineId,
      targetRouteId,
      targetMachineId,
      timestamp: now,
      expiresAt: now + ttlMs,
    })
  }

  function verifyIncomingTunnelOffer(envelope, { now = Date.now() } = {}) {
    const s = ensureLoaded()
    if (s.mode !== 'adopted' || !s.adopted || !s.adopted.cert?.routeId) {
      throw refused('This host is not an adopted tree node')
    }
    let verified
    try {
      verified = verifyTreeTunnelOffer(envelope, {
        pinnedRootPublicKey: s.adopted.rootPublicKey,
        expectedTargetRouteId: s.adopted.cert.routeId,
        expectedTargetMachineId: s.machineId,
        now,
      })
    } catch (error) {
      throw refused(error?.message ?? String(error))
    }
    if (seenTunnelOfferIds.has(verified.offerId)) {
      throw refused('Replayed tunnel offer')
    }
    seenTunnelOfferIds.add(verified.offerId)
    if (seenTunnelOfferIds.size > 256) {
      const oldest = seenTunnelOfferIds.values().next().value
      if (oldest !== undefined) seenTunnelOfferIds.delete(oldest)
    }
    return verified
  }

  function createRevocation({ routeId, now = Date.now() }) {
    const s = ensureLoaded()
    const signer = getRootSigner()
    const member = s.members[routeId]
    if (!member) throw invalid(`Unknown tree member routeId "${String(routeId)}"`)
    const seq = s.nextRevokeSeq
    s.nextRevokeSeq += 1
    const revocation = signNodeRevocation(signer, {
      revokedRouteId: routeId,
      revokedMachineId: member.cert.machineId,
      parentRouteId: member.parentRouteId,
      seq,
      timestamp: now,
    })
    member.revokedAt = now
    s.revokedRouteIds[routeId] = revocation
    save()
    return revocation
  }

  function applyRevocation(revocation) {
    const s = ensureLoaded()
    const pinnedPub = s.mode === 'root' && s.rootVault
      ? s.rootVault.publicKey
      : s.adopted?.rootPublicKey
    if (!pinnedPub) throw refused('Host is not part of a tree')
    let body
    try {
      body = verifyNodeRevocation(revocation, {
        pinnedRootPublicKey: pinnedPub,
        lastRevokeSeq: s.adopted?.lastRevokeSeq ?? 0,
        allowHistorical: true,
      })
    } catch (error) {
      throw refused(error?.message ?? String(error))
    }
    const existing = s.revokedRouteIds?.[body.revokedRouteId]
    if (existing && Number.isSafeInteger(existing.seq) && existing.seq >= body.seq) {
      return body
    }
    if (s.adopted) {
      s.adopted.lastRevokeSeq = Math.max(s.adopted.lastRevokeSeq ?? 0, body.seq)
    }
    s.revokedRouteIds[body.revokedRouteId] = revocation
    save()
    return body
  }

  function isRouteRevoked(routeId) {
    const s = ensureLoaded()
    const rev = s.revokedRouteIds?.[routeId]
    if (!rev) return false
    const currentRoot = activeRootId(s)
    if (!currentRoot) return false
    return !rev.rootId || rev.rootId === currentRoot
  }

  function listRevocations() {
    const s = ensureLoaded()
    const currentRoot = activeRootId(s)
    if (!currentRoot || !s.revokedRouteIds) return []
    return Object.values(s.revokedRouteIds)
      .filter(rev => rev && rev.rootId === currentRoot)
      .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  }

  function onLeave(listener) {
    if (typeof listener !== 'function') return () => {}
    leaveListeners.add(listener)
    return () => leaveListeners.delete(listener)
  }

  function leaveLocal() {
    const s = ensureLoaded()
    if (s.mode === 'root') {
      throw refused('This host owns the local root key and is not adopted by a remote root')
    }
    s.mode = 'standalone'
    s.adopted = null
    s.revokedRouteIds = {}
    seenTunnelOfferIds.clear()
    save()
    for (const cb of [...leaveListeners]) {
      try { cb() } catch {}
    }
    return publicStatus()
  }

  function verifyIncomingRootCommand(envelope, { now = Date.now() } = {}) {
    const s = ensureLoaded()
    if (s.mode !== 'adopted' || !s.adopted) {
      throw refused('This host is not adopted by any root')
    }
    const recent = Array.isArray(s.adopted.recentRootSeqs)
      ? s.adopted.recentRootSeqs
      : (s.adopted.lastRootSeq > 0 ? [s.adopted.lastRootSeq] : [])
    let verified
    try {
      verified = verifyRootCommand(envelope, {
        pinnedRootPublicKey: s.adopted.rootPublicKey,
        selfMachineId: s.machineId,
        lastSeq: s.adopted.lastRootSeq ?? 0,
        seenSeqs: recent,
        now,
      })
    } catch (error) {
      throw refused(error?.message ?? String(error))
    }
    const denied = remoteAccessError({ kind: 'root' }, verified.endpoint)
    if (denied !== undefined) {
      const err = new Error(denied.message)
      err.code = denied.code
      throw err
    }
    const nextMaxSeq = Math.max(s.adopted.lastRootSeq ?? 0, verified.seq)
    const floorSeq = Math.max(0, nextMaxSeq - ROOT_CMD_REPLAY_WINDOW)
    s.adopted.lastRootSeq = nextMaxSeq
    s.adopted.recentRootSeqs = [...recent.filter(seq => seq > floorSeq && seq !== verified.seq), verified.seq]
      .slice(-ROOT_CMD_REPLAY_WINDOW)
    save()
    return verified
  }

  function nodeNoiseIdentity() {
    const s = ensureLoaded()
    const isRoot = s.mode === 'root' && Boolean(s.rootVault)
    const rootSigner = isRoot ? getRootSigner() : null
    return {
      machineId: s.machineId,
      publicKey: s.machinePublicKey,
      privateKey: s.machinePrivateKey,
      signPublicKey: isRoot ? s.rootVault.publicKey : s.machineSignPublicKey,
      challengeSigner: isRoot
        ? Object.freeze({
            publicKey: s.rootVault.publicKey,
            signChallenge: payload => rootSigner.signChallenge(payload),
          })
        : getChallengeSigner(),
      pinnedRootPublicKey: isRoot
        ? s.rootVault.publicKey
        : (s.adopted?.rootPublicKey ?? null),
      rootNoisePublicKey: s.mode === 'root'
        ? s.machinePublicKey
        : (s.adopted?.rootNoisePublicKey ?? null),
      routeId: s.mode === 'root'
        ? 'root'
        : (s.adopted?.cert?.routeId ?? null),
      memberCert: s.adopted?.cert ?? null,
    }
  }

  function setHostName(nextName) {
    const s = ensureLoaded()
    if (typeof nextName === 'string' && nextName.trim() !== '') {
      s.hostName = nextName.trim()
      save()
    }
    return publicStatus()
  }

  return {
    publicStatus,
    setHostName,
    initRoot,
    createInvite,
    joinWithInvite,
    issueCertificateForJoin,
    getIssuedMember,
    acceptMemberCertificate,
    signCommandForTarget,
    createRevocation,
    applyRevocation,
    isRouteRevoked,
    listRevocations,
    onLeave,
    leaveLocal,
    verifyIncomingRootCommand,
    createTunnelOffer,
    verifyIncomingTunnelOffer,
    nodeNoiseIdentity,
  }
}

export function treeStoreRoutes(rt) {
  return {
    'tree-status': {
      readOnly: true,
      handler: () => rt.treeStore.publicStatus(),
    },
    'tree-init-root': {
      handler: () => rt.treeStore.initRoot(),
    },
    'tree-invite': {
      handler: ({ body }) => rt.treeStore.createInvite({
        parentPath: Array.isArray(body?.parentPath) ? body.parentPath : ['root'],
        parentRouteId: body?.parentRouteId,
        parentEndpoint: body?.parentEndpoint,
        ttlMs: body?.ttlMs !== undefined ? Number(body.ttlMs) : undefined,
      }),
    },
    'tree-join': {
      handler: ({ body }) => rt.treeStore.joinWithInvite(body?.code ?? body?.uri ?? ''),
    },
    'tree-complete-join': {
      handler: ({ body }) => {
        if (body?.cert) return rt.treeStore.acceptMemberCertificate(body.cert)
        return rt.treeStore.issueCertificateForJoin(body ?? {})
      },
    },
    'tree-leave': {
      handler: () => rt.treeStore.leaveLocal(),
    },
    'tree-unbind': {
      handler: () => rt.treeStore.leaveLocal(),
    },
    'tree-remove-child': {
      handler: ({ body }) => rt.treeStore.createRevocation({ routeId: body?.routeId }),
    },
    'tree-command': {
      handler: async ({ body }) => await rt.executeSignedRootCommand(body?.envelope ?? body),
    },
  }
}

export function install(rt) {
  const store = createTreeStore({ home: rt.home })
  rt.treeStore = store
  const executedCommands = new Map() // commandId -> { at, result }
  const inFlightCommands = new Map() // commandId -> Promise<any>

  rt.executeSignedRootCommand = async (envelope, options) => {
    const verified = store.verifyIncomingRootCommand(envelope, options)
    const cmdId = typeof verified.commandId === 'string' && verified.commandId !== '' ? verified.commandId : null
    if (cmdId && executedCommands.has(cmdId)) {
      return executedCommands.get(cmdId).result
    }
    if (cmdId && inFlightCommands.has(cmdId)) {
      return await inFlightCommands.get(cmdId)
    }

    const executeOnce = (async () => {
      if (verified.endpoint === 'tree-unbind') {
        const out = store.leaveLocal()
        if (cmdId) executedCommands.set(cmdId, { at: Date.now(), result: out })
        return out
      }
      const res = await rt.channelCall(
        verified.endpoint,
        verified.payload,
        undefined,
        { remote: true, ownerComposer: true },
      )
      if (!res?.ok) {
        const err = new Error(res?.error?.message ?? 'Remote root command failed')
        err.code = res?.error?.code ?? 'bot/refused'
        throw err
      }
      const scrubbed = sanitizeRemoteCommandValue(verified.endpoint, res.value)
      if (cmdId) {
        executedCommands.set(cmdId, { at: Date.now(), result: scrubbed })
        if (executedCommands.size > 128) {
          const oldestKey = executedCommands.keys().next().value
          if (oldestKey !== undefined) executedCommands.delete(oldestKey)
        }
      }
      return scrubbed
    })()

    if (cmdId) inFlightCommands.set(cmdId, executeOnce)
    try {
      return await executeOnce
    } finally {
      if (cmdId && inFlightCommands.get(cmdId) === executeOnce) {
        inFlightCommands.delete(cmdId)
      }
    }
  }

  rt.registerChannelRoutes('tree', treeStoreRoutes(rt))
}
