// Cryptographic identity, non-exportable encrypted Ed25519 root key vault,
// one-time expiring invitations, member certificates, and replay-guarded root commands.
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  scryptSync,
  sign as edSign,
  verify as edVerify,
} from 'node:crypto'
import { deviceIdFor, fromBase64Url, toBase64Url } from '../../../link.js'

export const TREE_INVITE_SCHEME = 'dsbot-tree://invite'
export const ROOT_CMD_REPLAY_WINDOW = 64
const DOMAIN_INVITE = 'DS-BOT-TREE-INVITE-V1\n'
const DOMAIN_CERT = 'DS-BOT-TREE-CERT-V1\n'
const DOMAIN_CMD = 'DS-BOT-TREE-CMD-V1\n'
const DOMAIN_REVOKE = 'DS-BOT-TREE-REVOKE-V1\n'
const DOMAIN_CHALLENGE = 'DS-BOT-TREE-HELLO-V1\n'
const DOMAIN_TUNNEL = 'DS-BOT-TREE-TUNNEL-V1\n'

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item === undefined ? null : item)).join(',')}]`
  }
  const keys = Object.keys(value)
    .filter(k => value[k] !== undefined)
    .sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

function domainMessageBytes(domain, payload) {
  return Buffer.from(`${domain}${canonicalJson(payload)}`, 'utf8')
}

function publicKeyFromRawBase64Url(pubB64) {
  const raw = Buffer.from(fromBase64Url(pubB64))
  if (raw.byteLength !== 32) {
    throw new Error('Invalid Ed25519 public key length')
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  })
}

function extractRawEd25519Public(pubKeyObj) {
  const spki = pubKeyObj.export({ format: 'der', type: 'spki' })
  const raw = Buffer.from(spki.subarray(spki.byteLength - 32))
  return new Uint8Array(raw)
}

export function generateEd25519Identity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubB64 = toBase64Url(extractRawEd25519Public(publicKey))
  const pkcs8 = Buffer.from(privateKey.export({ format: 'der', type: 'pkcs8' }))
  return {
    id: deviceIdFor(pubB64),
    publicKey: pubB64,
    pkcs8Base64Url: toBase64Url(new Uint8Array(pkcs8)),
  }
}

export function createNodeChallengeSigner(pkcs8Base64Url, publicKeyBase64Url) {
  const priv = createPrivateKey({
    key: Buffer.from(fromBase64Url(pkcs8Base64Url)),
    format: 'der',
    type: 'pkcs8',
  })
  return Object.freeze({
    publicKey: publicKeyBase64Url,
    signChallenge(challengePayload) {
      const sig = edSign(null, domainMessageBytes(DOMAIN_CHALLENGE, challengePayload), priv)
      return toBase64Url(new Uint8Array(sig))
    },
  })
}

export function verifyNodeChallengeSignature(publicKeyBase64Url, challengePayload, signatureB64) {
  try {
    const pub = publicKeyFromRawBase64Url(publicKeyBase64Url)
    const sig = Buffer.from(fromBase64Url(signatureB64))
    return edVerify(null, domainMessageBytes(DOMAIN_CHALLENGE, challengePayload), pub, sig)
  } catch {
    return false
  }
}

/**
 * Generates a unique Ed25519 root key encrypted at rest with scrypt + AES-256-GCM.
 * No raw private key bytes are ever returned; callers must unlock a closure-scoped RootSigner.
 */
export function createEncryptedRootVault(wrappingSecret) {
  if (typeof wrappingSecret !== 'string' || wrappingSecret.length < 16) {
    throw new Error('Root key vault requires a high-entropy wrapping secret')
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubB64 = toBase64Url(extractRawEd25519Public(publicKey))
  const rootId = deviceIdFor(pubB64)
  const pkcs8 = Buffer.from(privateKey.export({ format: 'der', type: 'pkcs8' }))

  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = scryptSync(wrappingSecret, salt, 32)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
  cipher.setAAD(Buffer.from(`dsbot-root-v1:${rootId}:${pubB64}`, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(pkcs8), cipher.final()])
  const tag = cipher.getAuthTag()
  pkcs8.fill(0)

  return Object.freeze({
    version: 1,
    kdf: 'scrypt',
    cipher: 'aes-256-gcm',
    nonExportable: true,
    rootId,
    publicKey: pubB64,
    createdAt: Date.now(),
    salt: toBase64Url(new Uint8Array(salt)),
    iv: toBase64Url(new Uint8Array(iv)),
    tag: toBase64Url(new Uint8Array(tag)),
    ciphertext: toBase64Url(new Uint8Array(ciphertext)),
  })
}

/**
 * Unlocks the encrypted root vault into a non-exportable closure signer.
 */
export function unlockRootSigner(vault, wrappingSecret) {
  if (!vault || vault.version !== 1 || vault.nonExportable !== true) {
    throw new Error('Invalid encrypted root vault')
  }
  if (typeof wrappingSecret !== 'string' || wrappingSecret.length < 16) {
    throw new Error('Invalid root wrapping secret')
  }
  if (deviceIdFor(vault.publicKey) !== vault.rootId) {
    throw new Error('Root vault public key does not match rootId')
  }
  const salt = Buffer.from(fromBase64Url(vault.salt))
  const iv = Buffer.from(fromBase64Url(vault.iv))
  const tag = Buffer.from(fromBase64Url(vault.tag))
  const ciphertext = Buffer.from(fromBase64Url(vault.ciphertext))
  const key = scryptSync(wrappingSecret, salt, 32)
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
  decipher.setAAD(Buffer.from(`dsbot-root-v1:${vault.rootId}:${vault.publicKey}`, 'utf8'))
  let pkcs8
  try {
    if (tag.byteLength !== 16) throw new Error('bad tag')
    decipher.setAuthTag(tag)
    pkcs8 = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new Error('Failed to unlock root signing key: invalid wrapping secret or tampered vault')
  }
  const privKey = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
  pkcs8.fill(0)

  const signDomain = (domain, payload) => {
    const sig = edSign(null, domainMessageBytes(domain, payload), privKey)
    return toBase64Url(new Uint8Array(sig))
  }

  return Object.freeze({
    rootId: vault.rootId,
    publicKey: vault.publicKey,
    signInvite: payload => signDomain(DOMAIN_INVITE, payload),
    signCertificate: payload => signDomain(DOMAIN_CERT, payload),
    signCommand: payload => signDomain(DOMAIN_CMD, payload),
    signRevocation: payload => signDomain(DOMAIN_REVOKE, payload),
    signChallenge: payload => signDomain(DOMAIN_CHALLENGE, payload),
    signTunnelOffer: payload => signDomain(DOMAIN_TUNNEL, payload),
  })
}

export function issueTreeInvite(signer, {
  parentPath = ['root'],
  parentRouteId = 'root',
  parentEndpoint = '',
  rootNoisePublicKey = '',
  ttlMs = 15 * 60_000,
  now = Date.now(),
} = {}) {
  if (!signer || typeof signer.signInvite !== 'function') {
    throw new Error('A live unlocked RootSigner is required to issue invitations')
  }
  if (!Array.isArray(parentPath) || parentPath.length === 0 || parentPath.some(seg => typeof seg !== 'string' || seg.trim() === '')) {
    throw new Error('parentPath must be a non-empty array of route IDs')
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > 7 * 24 * 3600_000) {
    throw new Error('Invitation ttlMs must be between 1ms and 7 days')
  }
  const payload = {
    v: 1,
    inviteId: randomUUID(),
    rootId: signer.rootId,
    rootPublicKey: signer.publicKey,
    rootNoisePublicKey: String(rootNoisePublicKey || ''),
    parentPath: [...parentPath],
    parentRouteId: String(parentRouteId || parentPath[parentPath.length - 1]),
    parentEndpoint: String(parentEndpoint || ''),
    issuedAt: now,
    expiresAt: now + Math.floor(ttlMs),
  }
  const signature = signer.signInvite(payload)
  const envelope = { ...payload, signature }
  const code = toBase64Url(new Uint8Array(Buffer.from(JSON.stringify(envelope), 'utf8')))
  return {
    inviteId: payload.inviteId,
    envelope,
    code,
    uri: `${TREE_INVITE_SCHEME}?code=${code}`,
  }
}

export function parseAndVerifyTreeInvite(input, { now = Date.now() } = {}) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new Error('Invitation code or URI is required')
  }
  const trimmed = input.trim()
  let code = trimmed
  if (trimmed.startsWith('dsbot-tree://')) {
    let parsedUrl
    try { parsedUrl = new URL(trimmed) } catch { throw new Error('Invalid tree invitation URI') }
    code = parsedUrl.searchParams.get('code') ?? ''
  }
  if (code === '') throw new Error('Invitation code is empty')
  let envelope
  try {
    envelope = JSON.parse(Buffer.from(fromBase64Url(code)).toString('utf8'))
  } catch {
    throw new Error('Malformed tree invitation encoding')
  }
  if (!envelope || envelope.v !== 1 || typeof envelope.signature !== 'string') {
    throw new Error('Unsupported tree invitation version')
  }
  const { signature, ...payload } = envelope
  if (deviceIdFor(payload.rootPublicKey) !== payload.rootId) {
    throw new Error('Tree invitation rootId does not match rootPublicKey')
  }
  const pubKey = publicKeyFromRawBase64Url(payload.rootPublicKey)
  const valid = edVerify(null, domainMessageBytes(DOMAIN_INVITE, payload), pubKey, Buffer.from(fromBase64Url(signature)))
  if (!valid) {
    throw new Error('Tree invitation signature verification failed')
  }
  if (!Number.isFinite(payload.expiresAt) || !Number.isFinite(payload.issuedAt) || payload.expiresAt <= payload.issuedAt) {
    throw new Error('Invalid tree invitation timestamps')
  }
  if (now > payload.expiresAt) {
    throw new Error('Tree invitation has expired')
  }
  return Object.freeze({ ...payload, signature })
}

export function issueMemberCertificate(signer, {
  machinePublicKey,
  machineSignPublicKey = '',
  parentRouteId,
  routeId,
  seq,
  now = Date.now(),
} = {}) {
  if (!signer || typeof signer.signCertificate !== 'function') {
    throw new Error('A live unlocked RootSigner is required to issue member certificates')
  }
  const machineId = deviceIdFor(machinePublicKey)
  if (typeof parentRouteId !== 'string' || parentRouteId.trim() === '') {
    throw new Error('parentRouteId is required')
  }
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new Error('Certificate seq must be a positive integer')
  }
  const assignedRouteId = typeof routeId === 'string' && routeId.trim() !== ''
    ? routeId.trim()
    : `r_${toBase64Url(new Uint8Array(randomBytes(9)))}`
  const payload = {
    v: 1,
    certId: randomUUID(),
    rootId: signer.rootId,
    rootPublicKey: signer.publicKey,
    machineId,
    machinePublicKey,
    machineSignPublicKey: String(machineSignPublicKey || ''),
    parentRouteId: parentRouteId.trim(),
    routeId: assignedRouteId,
    seq,
    issuedAt: now,
  }
  const signature = signer.signCertificate(payload)
  return Object.freeze({ ...payload, signature })
}

export function verifyMemberCertificate(cert, {
  expectedRootPublicKey,
  expectedParentRouteId,
} = {}) {
  if (!cert || cert.v !== 1 || typeof cert.signature !== 'string') {
    throw new Error('Invalid member certificate format')
  }
  const rootPubB64 = expectedRootPublicKey ?? cert.rootPublicKey
  if (typeof rootPubB64 !== 'string' || cert.rootPublicKey !== rootPubB64) {
    throw new Error('Member certificate rootPublicKey mismatch')
  }
  if (deviceIdFor(rootPubB64) !== cert.rootId) {
    throw new Error('Member certificate rootId mismatch')
  }
  if (deviceIdFor(cert.machinePublicKey) !== cert.machineId) {
    throw new Error('Member certificate machineId mismatch')
  }
  if (!Number.isSafeInteger(cert.seq) || cert.seq < 1) {
    throw new Error('Member certificate seq is invalid')
  }
  if (expectedParentRouteId !== undefined && cert.parentRouteId !== expectedParentRouteId) {
    throw new Error(`Member certificate parentRouteId "${cert.parentRouteId}" does not match "${expectedParentRouteId}"`)
  }
  const { signature, ...payload } = cert
  const pubKey = publicKeyFromRawBase64Url(rootPubB64)
  const ok = edVerify(null, domainMessageBytes(DOMAIN_CERT, payload), pubKey, Buffer.from(fromBase64Url(signature)))
  if (!ok) {
    throw new Error('Member certificate signature verification failed')
  }
  return true
}

export function signRootCommand(signer, {
  targetMachineId,
  seq,
  endpoint,
  payload = {},
  commandId,
  timestamp = Date.now(),
}) {
  if (!signer || typeof signer.signCommand !== 'function') {
    throw new Error('A live unlocked RootSigner is required to sign commands')
  }
  if (typeof targetMachineId !== 'string' || targetMachineId.trim() === '') {
    throw new Error('targetMachineId is required')
  }
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new Error('Command seq must be a positive integer')
  }
  if (typeof endpoint !== 'string' || endpoint.trim() === '') {
    throw new Error('Command endpoint is required')
  }
  const body = {
    v: 1,
    rootId: signer.rootId,
    targetMachineId: targetMachineId.trim(),
    seq,
    timestamp,
    endpoint: endpoint.trim(),
    payload: payload ?? {},
    ...(typeof commandId === 'string' && commandId.trim() !== '' ? { commandId: commandId.trim() } : {}),
  }
  const signature = signer.signCommand(body)
  return Object.freeze({ ...body, signature })
}

export function verifyRootCommand(envelope, {
  pinnedRootPublicKey,
  selfMachineId,
  lastSeq = 0,
  seenSeqs = null,
  replayWindowSize = ROOT_CMD_REPLAY_WINDOW,
  now = Date.now(),
  maxSkewMs = 5 * 60_000,
} = {}) {
  if (!envelope || envelope.v !== 1 || typeof envelope.signature !== 'string') {
    throw new Error('Malformed root command envelope')
  }
  if (typeof pinnedRootPublicKey !== 'string' || pinnedRootPublicKey.trim() === '') {
    throw new Error('This host is not adopted by any root')
  }
  const expectedRootId = deviceIdFor(pinnedRootPublicKey)
  if (envelope.rootId !== expectedRootId) {
    throw new Error('Root command signer does not match pinned root')
  }
  if (typeof selfMachineId === 'string' && selfMachineId !== '' && envelope.targetMachineId !== selfMachineId) {
    throw new Error('Root command targetMachineId does not match this host')
  }
  if (!Number.isFinite(envelope.timestamp) || Math.abs(now - envelope.timestamp) > maxSkewMs) {
    throw new Error('Root command timestamp is outside the allowed replay window')
  }
  if (!Number.isSafeInteger(envelope.seq) || envelope.seq < 1) {
    throw new Error(`Invalid root command seq ${String(envelope.seq)}`)
  }
  if (seenSeqs !== null && seenSeqs !== undefined) {
    const seen = seenSeqs instanceof Set ? seenSeqs : new Set(seenSeqs)
    const maxSeq = Math.max(lastSeq, ...seen)
    const floorSeq = Math.max(0, maxSeq - replayWindowSize)
    if (seen.has(envelope.seq) || envelope.seq <= floorSeq) {
      throw new Error(`Replayed or stale root command seq ${String(envelope.seq)} (maxSeq=${String(maxSeq)})`)
    }
  } else if (envelope.seq <= lastSeq) {
    throw new Error(`Replayed or out-of-order root command seq ${String(envelope.seq)} (lastSeq=${String(lastSeq)})`)
  }
  const { signature, ...body } = envelope
  const pubKey = publicKeyFromRawBase64Url(pinnedRootPublicKey)
  const ok = edVerify(null, domainMessageBytes(DOMAIN_CMD, body), pubKey, Buffer.from(fromBase64Url(signature)))
  if (!ok) {
    throw new Error('Root command Ed25519 signature verification failed')
  }
  return body
}

export function signNodeRevocation(signer, {
  revokedRouteId,
  revokedMachineId,
  parentRouteId,
  seq,
  timestamp = Date.now(),
}) {
  if (!signer || typeof signer.signRevocation !== 'function') {
    throw new Error('A live unlocked RootSigner is required to sign revocations')
  }
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new Error('Revocation seq must be a positive integer')
  }
  const body = {
    v: 1,
    rootId: signer.rootId,
    revokedRouteId: String(revokedRouteId || ''),
    revokedMachineId: String(revokedMachineId || ''),
    parentRouteId: String(parentRouteId || ''),
    seq,
    timestamp,
  }
  const signature = signer.signRevocation(body)
  return Object.freeze({ ...body, signature })
}

export function verifyNodeRevocation(envelope, {
  pinnedRootPublicKey,
  lastRevokeSeq = 0,
  allowHistorical = false,
} = {}) {
  if (!envelope || envelope.v !== 1 || typeof envelope.signature !== 'string') {
    throw new Error('Malformed node revocation envelope')
  }
  if (typeof pinnedRootPublicKey !== 'string' || pinnedRootPublicKey.trim() === '') {
    throw new Error('Missing pinned root public key for revocation verification')
  }
  if (deviceIdFor(pinnedRootPublicKey) !== envelope.rootId) {
    throw new Error('Revocation rootId does not match pinned root')
  }
  if (!Number.isSafeInteger(envelope.seq) || envelope.seq < 1 || (!allowHistorical && envelope.seq <= lastRevokeSeq)) {
    throw new Error('Replayed or stale revocation seq')
  }
  const { signature, ...body } = envelope
  const pubKey = publicKeyFromRawBase64Url(pinnedRootPublicKey)
  const ok = edVerify(null, domainMessageBytes(DOMAIN_REVOKE, body), pubKey, Buffer.from(fromBase64Url(signature)))
  if (!ok) {
    throw new Error('Revocation signature verification failed')
  }
  return body
}

export function signTreeTunnelOffer(signer, {
  offerId = randomUUID(),
  rootMachineId,
  targetRouteId,
  targetMachineId,
  timestamp = Date.now(),
  expiresAt = timestamp + 15_000,
} = {}) {
  if (!signer || typeof signer.signTunnelOffer !== 'function') {
    throw new Error('A live unlocked RootSigner is required to sign tunnel offers')
  }
  if (typeof rootMachineId !== 'string' || rootMachineId.trim() === '') {
    throw new Error('rootMachineId is required for tunnel offer')
  }
  if (typeof targetRouteId !== 'string' || targetRouteId.trim() === '') {
    throw new Error('targetRouteId is required for tunnel offer')
  }
  if (typeof targetMachineId !== 'string' || targetMachineId.trim() === '') {
    throw new Error('targetMachineId is required for tunnel offer')
  }
  if (!Number.isFinite(timestamp) || !Number.isFinite(expiresAt) || expiresAt <= timestamp) {
    throw new Error('Invalid tunnel offer timestamps')
  }
  const body = {
    v: 1,
    offerId: String(offerId),
    rootId: signer.rootId,
    rootMachineId: rootMachineId.trim(),
    targetRouteId: targetRouteId.trim(),
    targetMachineId: targetMachineId.trim(),
    timestamp,
    expiresAt,
  }
  const signature = signer.signTunnelOffer(body)
  return Object.freeze({ ...body, signature })
}

export function verifyTreeTunnelOffer(envelope, {
  pinnedRootPublicKey,
  expectedTargetRouteId,
  expectedTargetMachineId,
  now = Date.now(),
  maxSkewMs = 5 * 60_000,
} = {}) {
  if (!envelope || envelope.v !== 1 || typeof envelope.signature !== 'string' || typeof envelope.offerId !== 'string' || envelope.offerId === '') {
    throw new Error('Malformed tunnel offer envelope')
  }
  if (typeof pinnedRootPublicKey !== 'string' || pinnedRootPublicKey.trim() === '') {
    throw new Error('Missing pinned root public key for tunnel offer verification')
  }
  if (deviceIdFor(pinnedRootPublicKey) !== envelope.rootId) {
    throw new Error('Tunnel offer rootId does not match pinned root')
  }
  if (expectedTargetRouteId && envelope.targetRouteId !== expectedTargetRouteId) {
    throw new Error('Tunnel offer targetRouteId mismatch')
  }
  if (expectedTargetMachineId && envelope.targetMachineId !== expectedTargetMachineId) {
    throw new Error('Tunnel offer targetMachineId mismatch')
  }
  if (!Number.isFinite(envelope.timestamp) || !Number.isFinite(envelope.expiresAt)) {
    throw new Error('Invalid tunnel offer timestamps')
  }
  if (now > envelope.expiresAt || Math.abs(now - envelope.timestamp) > maxSkewMs) {
    throw new Error('Tunnel offer has expired or is outside clock skew window')
  }
  const { signature, ...body } = envelope
  const pubKey = publicKeyFromRawBase64Url(pinnedRootPublicKey)
  const ok = edVerify(null, domainMessageBytes(DOMAIN_TUNNEL, body), pubKey, Buffer.from(fromBase64Url(signature)))
  if (!ok) {
    throw new Error('Tunnel offer Ed25519 signature verification failed')
  }
  return body
}
