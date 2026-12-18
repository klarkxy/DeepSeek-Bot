// Agent Plugin enablement is bound to a content-hash fingerprint. Packages that
// contain hooks or stdio MCP servers stay disabled until the user enables them.
import { consentFingerprint, evaluateConsent } from '../plugins/consent.js'
import { hashPluginTree } from '../plugins/content-hash.js'

export function pluginNeedsConsent(record) {
  return Boolean(record?.hooksDisabled === false && Object.keys(record?.hooks ?? {}).length > 0)
    || Boolean((record?.mcpServers ?? []).some(server => server.transport === 'stdio'))
}

export function fingerprintInputs(record) {
  const stdio = (record.mcpServers ?? []).filter(server => server.transport === 'stdio')
  const hooks = Object.values(record.hooks ?? {}).flat()
  const entry = stdio[0]?.command ?? hooks[0]?.command ?? record.root
  const entryArgs = [
    ...stdio.flatMap(server => server.args ?? []),
    ...hooks.flatMap(handler => handler.args ?? []),
  ]
  return {
    execution: 'trusted-worker',
    capabilities: pluginNeedsConsent(record) ? ['entry', 'process'] : ['data'],
    entry: typeof entry === 'string' ? entry : null,
    entryArgs,
    envKeys: [...new Set(stdio.flatMap(server => Object.keys(server.env ?? {})))],
    headerKeys: [...new Set((record.mcpServers ?? []).flatMap(server => Object.keys(server.headers ?? {})))],
    version: record.manifest?.version ?? null,
    contentHash: record.contentHash ?? null,
    slot: 'agent-plugin',
    replaces: [],
  }
}

export function pluginFingerprint(record) {
  return consentFingerprint(fingerprintInputs(record))
}

export async function hashAndFingerprint(record) {
  let contentHash = null
  try {
    contentHash = (await hashPluginTree(record.root)).hash
  } catch {
    contentHash = null
  }
  const next = { ...record, contentHash }
  return { ...next, fingerprint: pluginFingerprint(next) }
}

export function consentState(record, stored) {
  const fingerprint = record.fingerprint ?? pluginFingerprint(record)
  if (!pluginNeedsConsent(record)) {
    return { state: 'granted', fingerprint, required: false }
  }
  const evaluation = evaluateConsent(stored, fingerprint)
  return {
    state: evaluation.state,
    fingerprint,
    required: evaluation.state !== 'granted' || stored?.enabled !== true,
  }
}
