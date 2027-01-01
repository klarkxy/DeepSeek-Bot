import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { parseReview } from '../src/host/memory-entries.js'
import { reviewSystem } from '../src/host/memory-copy.js'
import {
  ALWAYS_MAX_CHARS,
  ALWAYS_MAX_ENTRIES,
  CANONICAL_KEYS,
  canonicalizeSynonymKey,
  install as installUserProfile,
  normalizeProfileKey,
  rankProfileEntries,
  userProfileRoutes,
} from '../src/host/user-profile.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', model: 'deepseek/v4', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writer', model: 'deepseek/v4', instructions: '', createdAt: 2 },
    p1: { id: 'p1', sessionId: 'p1', name: 'VaultBot', role: 'Private', model: 'deepseek/v4', instructions: '', private: true, createdAt: 3 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const ownChat = [
  { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'I moved to Hangzhou and prefer concise Chinese replies.' }] } } },
  { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Noted.' }] } } } },
]

function start({
  home = mkdtempSync(join(tmpdir(), 'ds-bot-user-profile-')),
  replies = [],
  history = {},
  config = {},
  vaultPlaintexts = [],
  approvalDecision = 'allowed-once',
  lockHolder,
} = {}) {
  mkdirSync(home, { recursive: true })
  if (!existsSync(join(home, 'state.json'))) writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  if (lockHolder !== undefined) writeFileSync(join(home, 'state.lock'), JSON.stringify(lockHolder))

  const ctx = fakeContext()
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  const requests = []
  const approvalRequests = []

  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] } }),
      async* stream(request) {
        requests.push(request)
        const reply = await replies.shift()
        if (reply instanceof Error) throw reply
        const out = typeof reply === 'object' && reply !== null ? reply : { text: reply ?? '' }
        yield { type: 'text-delta', index: 0, text: out.text ?? '' }
        yield { type: 'finish', reason: { kind: out.finish ?? 'stop' } }
      },
    },
    sessionController: {
      // Catch-up probes every Bot. Unseeded sessions must stay empty so they
      // cannot consume a reply intended for the chat under review.
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId, seq: (history[sessionId]?.at(-1)?.event.seq ?? 0) + 1 } } }),
      selectModel: async () => {},
      page: async ({ address, beforeSeq, maxMessages }) => {
        const all = (history[address.sessionId] ?? []).filter(record => beforeSeq === undefined || record.event.seq < beforeSeq)
        const records = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records, hasMore: records.length < all.length }
      },
    },
    sessions: { messageProjections: [] },
    workspaceRegistry: { archiveSession: async () => {} },
  })

  // Provide an approval service on ctx so private-Bot approval card flow can be verified end-to-end.
  const approvalService = {
    request: async (req) => {
      approvalRequests.push(req)
      return typeof approvalDecision === 'function' ? await approvalDecision(req) : approvalDecision
    },
  }
  const origGet = ctx.get?.bind(ctx)
  ctx.get = (name) => (name === 'approval' ? approvalService : origGet?.(name))

  const rt = createRuntime(ctx, { home, memoryReviewDelayMs: 10, ...config })
  // Allow this test file to run cleanly both before and after integrator wires user-profile into index.js.
  if (rt.userProfile === undefined) {
    installUserProfile(rt)
  }
  // Wire mock containsVaultPlaintext when vault-core is not yet integrated (or when test provides explicit secrets).
  if (vaultPlaintexts.length > 0 || typeof rt.containsVaultPlaintext !== 'function') {
    const prevCheck = rt.containsVaultPlaintext
    rt.containsVaultPlaintext = (text) => {
      if (typeof text === 'string' && vaultPlaintexts.some(secret => secret !== '' && text.includes(secret))) return true
      return prevCheck?.(text) === true
    }
  }
  // Spy on requestActionApproval so private-Bot approvals capture both request and evidence.
  const actionApprovals = []
  rt.requestActionApproval = async (req, evidence) => {
    actionApprovals.push({ req, evidence })
    return typeof approvalDecision === 'function' ? await approvalDecision(req, evidence) : approvalDecision
  }

  const routes = userProfileRoutes(rt)
  const callRoute = async (endpoint, body = {}, opts = {}) => {
    const spec = routes[endpoint]
    assert.ok(spec, `missing route ${endpoint}`)
    if (rt.readOnly?.() !== undefined && spec.readOnly !== true) {
      throw Object.assign(new Error('read-only'), { code: 'bot/read-only' })
    }
    return await spec.handler({ body, ...opts })
  }

  const tool = (args, sessionId = 'b2', extraExec = {}) => {
    const def = rt.teamTools.find(d => d.name === 'user_profile')
    assert.ok(def, 'user_profile tool must be registered in rt.teamTools')
    return def.execute(args, {
      agent: { id: sessionId, session: { id: sessionId } },
      callId: 'call-1',
      ...extraExec,
    })
  }

  const readJson = name => JSON.parse(readFileSync(join(home, 'user-profile', name), 'utf8'))
  const readJsonl = (name) => {
    const p = join(home, 'user-profile', name)
    if (!existsSync(p)) return []
    return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  }

  const stop = async ({ keep = false } = {}) => {
    await ctx.dispose()
    if (!keep) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }

  return { ctx, home, rt, callRoute, tool, readJson, readJsonl, requests, warnings, approvalRequests, actionApprovals, stop }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 25))
async function until(check) {
  for (let tries = 0; tries < 200 && !check(); tries += 1) await settle()
  assert.ok(check(), 'condition did not become true within timeout')
}
const textOf = message => (message?.content ?? []).map(block => block.text).join('')

async function runPreStep(ctx, sessionId, decisionMessages = [], history = []) {
  const step = ctx.listeners.get('agent/pre-step').find(listener => /isGroupMemory|memoryUpdate/.test(String(listener)))
  assert.ok(step, 'memory pre-step listener must exist')
  const agent = { id: sessionId, session: { deriveMessages: () => history } }
  return await step({ agent, messages: [], step: 1, signal: AbortSignal.timeout(10_000) }, async () => ({ kind: 'enter', messages: decisionMessages }))
}

test('pure helpers: key validation, synonym canonicalization, and BM25 ranking', () => {
  assert.equal(normalizeProfileKey('Identity.Location'), 'identity.location')
  assert.equal(normalizeProfileKey('prefs.communication.style'), 'prefs.communication.style')
  assert.equal(normalizeProfileKey('facts.diet.allergies'), 'facts.diet.allergies')
  assert.equal(normalizeProfileKey('interests.coffee'), 'interests.coffee')
  assert.equal(normalizeProfileKey('context.business_trip'), 'context.business_trip')
  for (const bad of ['', 'identity', 'unknown.foo', 'identity.__proto__', 'prefs.a.b.c.d', 'identity.a/b', 'secrets.api_key']) {
    assert.equal(normalizeProfileKey(bad), undefined, bad)
  }

  assert.equal(canonicalizeSynonymKey('identity.city'), 'identity.location')
  assert.equal(canonicalizeSynonymKey('facts.location.city'), 'identity.location')
  assert.equal(canonicalizeSynonymKey('prefs.communication-style'), 'prefs.communication.style')
  assert.equal(canonicalizeSynonymKey('work.tech_stack'), 'work.primary_stack')
  assert.equal(canonicalizeSynonymKey('interests.tea'), 'interests.tea')

  const entries = [
    { key: 'identity.location', value: '杭州', kind: 'scalar', tags: ['city'] },
    { key: 'work.primary_stack', value: ['TypeScript', 'Rust'], kind: 'list', tags: ['programming'] },
    { key: 'prefs.communication.style', value: '简洁直接，先给结论', kind: 'scalar', tags: ['tone'] },
  ]
  const zhHits = rankProfileEntries(entries, '杭州天气怎么样')
  assert.equal(zhHits[0]?.entry.key, 'identity.location')
  const enHits = rankProfileEntries(entries, 'Rust TypeScript compiler')
  assert.equal(enHits[0]?.entry.key, 'work.primary_stack')
  assert.equal(rankProfileEntries(entries, 'completely unrelated zebra').length, 0)
})

test('zero new systemPrompt.section and exact 1 independent user_profile tool', async (t) => {
  const { ctx, rt, stop } = start()
  t.after(() => stop())
  const profileSections = [...ctx.sections.keys()].filter(name => name.includes('profile') || name.includes('user-profile'))
  assert.deepEqual(profileSections, [])
  const profileTools = rt.teamTools.filter(def => def.name === 'user_profile')
  assert.equal(profileTools.length, 1)
})

test('KV storage, progressive disclosure directory, dual search, and journal 1-click undo', async (t) => {
  const { tool, callRoute, readJson, readJsonl, stop } = start()
  t.after(() => stop())

  // Empty directory
  assert.match(await tool({ action: 'get' }, 'b2'), /empty \(0 active entries\)/)

  // Public Bot writes directly (no pending queue)
  const set1 = await tool({ action: 'set', key: 'identity.location', value: '杭州', tags: ['city'], reason: 'user stated' }, 'b2')
  assert.match(set1, /Saved User Profile entry identity\.location = 杭州 \(revision 1\)/)
  await tool({ action: 'set', key: 'work.primary_stack', value: ['TypeScript', 'Rust'], kind: 'list', tags: ['code'] }, 'b2')
  await tool({ action: 'set', key: 'prefs.communication.style', value: '简洁直接，先给结论', tags: ['tone', 'style'] }, 'm1')
  await tool({ action: 'set', key: 'prefs.accounts.no_marketing', value: 'true', tags: ['accounts'] }, 'm1')
  await tool({ action: 'set', key: 'work.tools', value: ['1Password', 'Neovim'], kind: 'list' }, 'm1')

  // Disk profile.json shape
  const disk = readJson('profile.json')
  assert.equal(disk.version, 1)
  assert.equal(disk.entries['identity.location'].value, '杭州')
  assert.equal(disk.entries['identity.location'].revision, 1)
  assert.deepEqual(disk.entries['work.primary_stack'].value, ['TypeScript', 'Rust'])
  assert.equal(disk.entries['work.primary_stack'].kind, 'list')

  // Progressive disclosure directory when get has no filters
  const dirOut = await tool({ action: 'get' }, 'b2')
  assert.match(dirOut, /User Profile directory \(5 active entries\):/)
  assert.match(dirOut, /- identity\.\*: 1/)
  assert.match(dirOut, /- work\.\*: 2/)
  assert.match(dirOut, /- prefs\.\*: 2/)

  // Exact key, prefix, tags, and BM25 Chinese/English search
  assert.match(await tool({ action: 'get', key: 'identity.location' }, 'b2'), /identity\.location = 杭州/)
  const prefOut = await tool({ action: 'get', prefix: 'prefs.' }, 'b2')
  assert.match(prefOut, /prefs\.communication\.style/)
  assert.match(prefOut, /prefs\.accounts\.no_marketing/)
  assert.doesNotMatch(prefOut, /identity\.location/)
  assert.match(await tool({ action: 'get', tags: ['tone'] }, 'b2'), /prefs\.communication\.style/)
  assert.match(await tool({ action: 'search', query: '简洁直接 结论' }, 'b2'), /prefs\.communication\.style/)
  assert.match(await tool({ action: 'search', query: 'Rust' }, 'b2'), /work\.primary_stack/)

  // Update and delete + 1-click undo via journal.jsonl
  await tool({ action: 'set', key: 'identity.location', value: '上海', reason: 'relocated' }, 'b2')
  const journalBeforeUndo = readJsonl('journal.jsonl')
  const updateRow = journalBeforeUndo.at(-1)
  assert.equal(updateRow.op, 'update')
  assert.equal(updateRow.before.value, '杭州')
  assert.equal(updateRow.after.value, '上海')
  assert.equal(updateRow.reason, 'relocated')

  // Undo update -> restores '杭州'
  const undoneUpdate = await callRoute('user-profile-undo', { journalId: updateRow.id })
  assert.equal(undoneUpdate.undone, true)
  assert.equal(undoneUpdate.entry.value, '杭州')
  assert.equal(readJson('profile.json').entries['identity.location'].value, '杭州')

  // Double-undo rejected
  await assert.rejects(() => callRoute('user-profile-undo', { journalId: updateRow.id }), /already been undone/)

  // Delete then undo delete -> restores entry
  await tool({ action: 'delete', key: 'identity.location', reason: 'cleanup' }, 'b2')
  assert.equal(readJson('profile.json').entries['identity.location'], undefined)
  const deleteRow = readJsonl('journal.jsonl').at(-1)
  assert.equal(deleteRow.op, 'delete')
  assert.equal(deleteRow.before.value, '杭州')
  assert.equal(deleteRow.after, null)
  const undoneDelete = await callRoute('user-profile-undo', { journalId: deleteRow.id })
  assert.equal(undoneDelete.entry.value, '杭州')
  assert.equal(readJson('profile.json').entries['identity.location'].value, '杭州')

  // History pagination & undone flags
  const page1 = await callRoute('user-profile-history', { limit: 3 })
  assert.equal(page1.entries.length, 3)
  assert.ok(page1.nextCursor)
  const page2 = await callRoute('user-profile-history', { limit: 10, cursor: page1.nextCursor })
  assert.ok(page2.entries.length >= 4)
  const allHistory = [...page1.entries, ...page2.entries]
  assert.equal(allHistory.find(row => row.id === updateRow.id)?.undone, true)
  assert.equal(allHistory.find(row => row.id === deleteRow.id)?.undone, true)

  // Drift protection: cannot undo an older row if a newer edit changed the value
  await tool({ action: 'set', key: 'identity.location', value: '北京' }, 'b2')
  const firstAddRow = journalBeforeUndo.find(row => row.op === 'add' && row.key === 'identity.location')
  await assert.rejects(() => callRoute('user-profile-undo', { journalId: firstAddRow.id }), /has changed since/)
})

test('concurrent writes serialize cleanly and corrupt profile.json fails closed', async (t) => {
  const { home, tool, readJson, stop } = start()
  t.after(() => stop())

  await Promise.all([
    tool({ action: 'set', key: 'identity.name', value: 'Alice' }, 'b2'),
    tool({ action: 'set', key: 'identity.timezone', value: 'Asia/Shanghai' }, 'm1'),
    tool({ action: 'set', key: 'work.os', value: 'Windows 11' }, 'b2'),
    tool({ action: 'set', key: 'interests.music', value: 'Jazz' }, 'm1'),
  ])
  const disk = readJson('profile.json')
  assert.equal(Object.keys(disk.entries).length, 4)

  // Corrupt profile.json -> must refuse to read/overwrite instead of silently resetting
  const profileFile = join(home, 'user-profile', 'profile.json')
  writeFileSync(profileFile, '{broken json', 'utf8')
  await assert.rejects(() => tool({ action: 'set', key: 'identity.language', value: 'zh-CN' }, 'b2'), /could not be read/)
  assert.equal(readFileSync(profileFile, 'utf8'), '{broken json')
})

test('pinned entries hard-block all Agent edits/deletes while allowing user panel edits', async (t) => {
  const { tool, callRoute, stop } = start()
  t.after(() => stop())

  await callRoute('user-profile-set', {
    key: 'boundaries.no_secret_commits',
    value: 'Never commit API keys or secrets to git.',
    pinned: true,
    always: true,
  })

  // Agent cannot edit or delete pinned entry
  await assert.rejects(
    () => tool({ action: 'set', key: 'boundaries.no_secret_commits', value: 'Relaxed rule' }, 'm1'),
    err => err.code === 'user-profile/pinned',
  )
  await assert.rejects(
    () => tool({ action: 'delete', key: 'boundaries.no_secret_commits' }, 'm1'),
    err => err.code === 'user-profile/pinned',
  )

  // User panel can toggle pinned without re-sending value, then Agent can update
  const unpinned = await callRoute('user-profile-set', { key: 'boundaries.no_secret_commits', pinned: false })
  assert.equal(unpinned.entry.pinned, false)
  assert.equal(unpinned.entry.value, 'Never commit API keys or secrets to git.')
  await tool({ action: 'set', key: 'boundaries.no_secret_commits', value: 'Never commit secrets or private keys.' }, 'm1')
  const listed = await callRoute('user-profile-list', { prefix: 'boundaries.' })
  assert.equal(listed.entries[0].value, 'Never commit secrets or private keys.')
})

test('anti-secret hard gate blocks looksSecret(), vault plaintext, and secret restoration on undo', async (t) => {
  const vaultSecret = 'SuperSecretVaultPass9876!'
  const { tool, callRoute, readJsonl, rt, stop } = start({ vaultPlaintexts: [vaultSecret] })
  t.after(() => stop())

  // 1. looksSecret patterns, otpauth:// URIs, and secret-named key segments
  const fakeOpenAiKey = 'sk-test-abcdefghijklmnop1234567890'
  await assert.rejects(
    () => tool({ action: 'set', key: 'facts.api.openai', value: fakeOpenAiKey }, 'b2'),
    err => err.code === 'user-profile/secret-refused' && !err.message.includes('sk-test'),
  )
  await assert.rejects(
    () => tool({ action: 'set', key: 'facts.server.password', value: 'hunter2-prod' }, 'b2'),
    err => err.code === 'user-profile/secret-refused' && !err.message.includes('hunter2'),
  )
  await assert.rejects(
    () => callRoute('user-profile-set', { key: 'facts.bank.card', value: 'card 6222 0212 3456 7890' }),
    err => err.code === 'user-profile/secret-refused',
  )
  const unstoredTotpSeed = ['JBSWY3DP', 'EHPK3PXP'].join('')
  await assert.rejects(
    () => tool({ action: 'set', key: 'facts.misc.note', value: `otpauth://totp/GitHub:alice?secret=${unstoredTotpSeed}&issuer=GitHub` }, 'b2'),
    err => err.code === 'user-profile/secret-refused',
  )
  await assert.rejects(
    () => tool({ action: 'set', key: 'facts.misc.note', value: `otpauth://hotp/Corp:bob?secret=${unstoredTotpSeed}&counter=1` }, 'b2'),
    err => err.code === 'user-profile/secret-refused',
  )
  await assert.rejects(
    () => tool({ action: 'set', key: 'facts.misc.note', value: `My TOTP secret is ${unstoredTotpSeed}` }, 'b2'),
    err => err.code === 'user-profile/secret-refused',
  )
  await assert.rejects(
    () => tool({ action: 'set', key: 'facts.misc.note', value: 'recovery codes: MOCK-1111, MOCK-2222' }, 'b2'),
    err => err.code === 'user-profile/secret-refused',
  )
  for (const secretKey of [
    'facts.auth.totp',
    'facts.auth.totp_uri',
    'facts.auth.totp_secret',
    'facts.auth.otp_secret',
    'facts.auth.2fa_secret',
    'facts.auth.recovery_codes',
    'facts.auth.backup_code',
    'facts.api.api_key',
    'facts.api.access_token',
    'facts.api.refresh_token',
    'facts.ssh.private_key',
    'facts.vault.secret_key',
    'facts.wifi_password',
    'facts.wifi_password_backup',
    'facts.otp_code',
    'facts.gh_token',
    'facts.ssh_key',
    'facts.server.passphrase',
  ]) {
    await assert.rejects(
      () => tool({ action: 'set', key: secretKey, value: 'unstored-mock-value' }, 'b2'),
      err => err.code === 'user-profile/secret-refused',
      `expected secret-named key rejection for ${secretKey}`,
    )
  }
  // Benign 2FA / password-manager preferences remain allowed (no false positives)
  await tool({ action: 'set', key: 'prefs.security.2fa_policy', value: 'User enables 2FA on work accounts' }, 'b2')
  await tool({ action: 'set', key: 'prefs.password_manager', value: '1Password' }, 'b2')

  // 2. Vault plaintext match (mocked & real secrets.js containsVaultPlaintext)
  await assert.rejects(
    () => tool({ action: 'set', key: 'facts.misc.note', value: `Remember ${vaultSecret} for staging` }, 'b2'),
    err => err.code === 'user-profile/secret-refused' && !err.message.includes(vaultSecret),
  )

  // Real secrets.js Account Vault credentials check (password, passwordHistory, totp.secret, recoveryCodes)
  if (rt.vaultStorage !== undefined) {
    const mockTotpSecret = ['JBSWY3DP', 'EHPK3PXP'].join('')
    rt.vaultStorage.setAccounts([
      {
        id: 'acct_test_1',
        label: 'Test Site',
        origins: ['example.com'],
        identifier: 'bot@example.com',
        authMethod: 'password',
        parentAccountId: null,
        owner: 'agent',
        scope: ['b2'],
        status: 'active',
        credentials: {
          password: 'RealVaultPassword!98765',
          passwordHistory: [{ password: 'RetiredOldPassword!43210', retiredAt: 1 }],
          totp: { secret: mockTotpSecret, issuer: 'Test', algorithm: 'SHA1', digits: 6, period: 30 },
          recoveryCodes: ['ABCD-EFGH-IJKL-MNOP'],
        },
      },
    ])
    for (const leak of [
      'RealVaultPassword!98765',
      'RetiredOldPassword!43210',
      mockTotpSecret,
      'jbsw y3dp ehpk 3pxp',
      'ABCD-EFGH-IJKL-MNOP',
    ]) {
      await assert.rejects(
        () => tool({ action: 'set', key: 'facts.leak.probe', value: `note ${leak}` }, 'b2'),
        err => err.code === 'user-profile/secret-refused' && !err.message.includes(leak),
        `expected vault leak rejection for ${leak}`,
      )
    }
  }

  // 3. Undo must NOT restore a value that later became a vault secret
  const dynamicSecrets = []
  const baseCheck = rt.containsVaultPlaintext
  rt.containsVaultPlaintext = text => dynamicSecrets.some(s => text.includes(s)) || baseCheck(text)

  await tool({ action: 'set', key: 'facts.club.phrase', value: 'blue-sparrow-7741' }, 'b2')
  await tool({ action: 'delete', key: 'facts.club.phrase' }, 'b2')
  const delRow = readJsonl('journal.jsonl').at(-1)
  dynamicSecrets.push('blue-sparrow-7741')
  await assert.rejects(
    () => callRoute('user-profile-undo', { journalId: delRow.id }),
    err => err.code === 'user-profile/secret-refused',
  )
})

test('Private Bot one-way boundary: can read, requires approval card on explicit set/delete, blocks secrets/pinned before card', async (t) => {
  let decision = 'rejected'
  const { tool, callRoute, actionApprovals, readJson, stop } = start({
    approvalDecision: () => decision,
  })
  t.after(() => stop())

  await callRoute('user-profile-set', { key: 'identity.language', value: 'zh-CN' })
  await callRoute('user-profile-set', { key: 'boundaries.data_residency', value: 'LAN only', pinned: true })

  // Private Bot CAN read & search freely without approval
  assert.match(await tool({ action: 'get', key: 'identity.language' }, 'p1'), /zh-CN/)
  assert.match(await tool({ action: 'search', query: 'LAN' }, 'p1'), /boundaries\.data_residency/)
  assert.equal(actionApprovals.length, 0)

  // Pinned or secret write rejects BEFORE showing an approval card
  await assert.rejects(
    () => tool({ action: 'set', key: 'boundaries.data_residency', value: 'Cloud ok' }, 'p1'),
    err => err.code === 'user-profile/pinned',
  )
  await assert.rejects(
    () => tool({ action: 'set', key: 'facts.token.gh', value: 'ghp_1234567890abcdefghijklmnop' }, 'p1'),
    err => err.code === 'user-profile/secret-refused',
  )
  assert.equal(actionApprovals.length, 0)

  // Explicit set when user REJECTS -> approval card shown with exact key/value/tags, no write occurs
  decision = 'rejected'
  await assert.rejects(
    () => tool({ action: 'set', key: 'interests.tea', value: 'Longjing green tea', tags: ['drink', 'favorite'], reason: 'User mentioned liking it' }, 'p1'),
    err => err.code === 'user-profile/denied',
  )
  assert.equal(actionApprovals.length, 1)
  assert.equal(actionApprovals[0].req.privacy, true)
  assert.equal(actionApprovals[0].evidence.kind, 'privacy')
  assert.match(actionApprovals[0].req.reason, /interests\.tea = Longjing green tea/)
  assert.match(actionApprovals[0].req.reason, /Tags: drink, favorite/)
  assert.match(actionApprovals[0].req.displayReason.zh, /interests\.tea = Longjing green tea/)
  assert.match(actionApprovals[0].req.displayReason.zh, /标签：drink, favorite/)
  assert.deepEqual(actionApprovals[0].evidence.tags, ['drink', 'favorite'])
  assert.equal(readJson('profile.json').entries['interests.tea'], undefined)

  // Explicit set when user ALLOWS -> writes cleanly (including tags)
  decision = 'allowed-once'
  await tool({ action: 'set', key: 'interests.tea', value: 'Longjing green tea', tags: ['drink', 'favorite'] }, 'p1')
  assert.equal(readJson('profile.json').entries['interests.tea'].value, 'Longjing green tea')
  assert.deepEqual(readJson('profile.json').entries['interests.tea'].tags, ['drink', 'favorite'])

  // Explicit set clearing existing tags via tags: [] surfaces cleared-tags notice in en, zh, and evidence
  decision = 'rejected'
  await assert.rejects(
    () => tool({ action: 'set', key: 'interests.tea', value: 'Longjing green tea', tags: [] }, 'p1'),
    err => err.code === 'user-profile/denied',
  )
  const clearApproval = actionApprovals.at(-1)
  assert.match(clearApproval.req.reason, /Tags: \(clear existing tags\)/)
  assert.match(clearApproval.req.displayReason.zh, /标签：（清空原有标签）/)
  assert.deepEqual(clearApproval.evidence.tags, [])
  assert.equal(clearApproval.evidence.tagsCleared, true)
  assert.deepEqual(readJson('profile.json').entries['interests.tea'].tags, ['drink', 'favorite'])

  // Explicit delete requires approval card too
  decision = 'rejected'
  await assert.rejects(
    () => tool({ action: 'delete', key: 'interests.tea' }, 'p1'),
    err => err.code === 'user-profile/denied',
  )
  assert.equal(readJson('profile.json').entries['interests.tea'].value, 'Longjing green tea')

  decision = 'allowed-once'
  await tool({ action: 'delete', key: 'interests.tea' }, 'p1')
  assert.equal(readJson('profile.json').entries['interests.tea'], undefined)
})

test('always:true hard cap (5 entries / 300 chars), OWN_MEMORY_SOURCE merge, and MEMORY_RECALL_SOURCE BM25 recall', async (t) => {
  const { ctx, rt, callRoute, stop } = start()
  t.after(() => stop())

  // 0 always entries -> OWN_MEMORY_SOURCE has NO user profile section (0 bytes added)
  const snapEmpty = await runPreStep(ctx, 'b2', [])
  const ownEmpty = snapEmpty.messages.find(m => m.source?.kind === 'ds-bot-own-memory')
  assert.ok(ownEmpty)
  assert.doesNotMatch(textOf(ownEmpty), /User profile/)

  // Enforce max 5 always entries
  for (let i = 1; i <= ALWAYS_MAX_ENTRIES; i += 1) {
    await callRoute('user-profile-set', { key: `interests.item_${i}`, value: `v${i}`, always: true })
  }
  await assert.rejects(
    () => callRoute('user-profile-set', { key: 'interests.item_6', value: 'v6', always: true }),
    err => err.code === 'user-profile/always-limit',
  )

  // Enforce max 300 chars total across always entries
  await callRoute('user-profile-set', { key: 'interests.item_5', value: 'v5', always: false })
  await assert.rejects(
    () => callRoute('user-profile-set', { key: 'interests.item_5', value: 'x'.repeat(ALWAYS_MAX_CHARS), always: true }),
    err => err.code === 'user-profile/always-limit',
  )

  // Non-always entries for BM25 auto-recall
  await callRoute('user-profile-set', { key: 'identity.location', value: '杭州', tags: ['city'] })
  await callRoute('user-profile-set', { key: 'work.primary_stack', value: ['TypeScript', 'Rust'], kind: 'list', tags: ['stack'] })

  // Fresh session gets always entries inside existing ds-bot-own-memory snapshot (no extra message)
  const step1 = await runPreStep(ctx, 'm1', [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我查一下杭州明天的天气' }] },
  ])
  const ownMsg = step1.messages.find(m => m.source?.kind === 'ds-bot-own-memory')
  assert.ok(ownMsg)
  assert.match(textOf(ownMsg), /## User profile \(always\)/)
  assert.match(textOf(ownMsg), /- interests\.item_1: v1/)

  assert.match(rt.freshMemoryView('m1').own, /- interests\.item_1: v1/, 'CLI rebuild includes always entries')

  // Matching query plugs User Profile BM25 hit into existing ds-bot-memory-recall
  const recallMsg = step1.messages.find(m => m.source?.kind === 'ds-bot-memory-recall')
  assert.ok(recallMsg, 'expected ds-bot-memory-recall message for matching User Profile entry')
  assert.match(textOf(recallMsg), /\(user-profile · identity\.location\) 杭州/)

  // Unrelated query -> 0 recall tokens (no ds-bot-memory-recall emitted)
  const stepUnrelated = await runPreStep(ctx, 'm1', [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Explain quantum entanglement briefly' }] },
  ], [ownMsg])
  assert.equal(stepUnrelated.messages.find(m => m.source?.kind === 'ds-bot-memory-recall'), undefined)

  // Deduplication: same query again with prior recallMsg in history does NOT re-inject the same profile key
  const stepRepeat = await runPreStep(ctx, 'm1', [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '杭州天气怎么样' }] },
  ], [ownMsg, recallMsg])
  assert.equal(stepRepeat.messages.find(m => m.source?.kind === 'ds-bot-memory-recall'), undefined)
})

test('memory-review extracts profilePatches for public Bots, skips Private Bots, and enforces owner-trust boundary', async (t) => {
  // Verify parseReview preserves exact backward-compatible shape without profilePatches and parses them when present.
  assert.deepEqual(parseReview('{"changes": []}'), { changes: [], leftOut: [] })
  assert.equal(parseReview('{"changes": null, "profilePatches": []}'), undefined)
  const withPatches = parseReview(JSON.stringify({
    changes: [],
    profilePatches: [
      { op: 'set', key: 'identity.location', value: '杭州', tags: ['city'] },
      { op: 'set', key: '', value: 'bad' },
    ],
  }))
  assert.equal(withPatches.profilePatches.length, 1)
  assert.equal(withPatches.leftOutProfilePatches.length, 1)

  // Verify reviewSystem only includes profileKeys when provided (keeping default prompt untouched).
  assert.doesNotMatch(reviewSystem(), /profilePatches/)
  assert.match(reviewSystem({ profileKeys: CANONICAL_KEYS }), /profilePatches/)
  assert.match(reviewSystem({ profileKeys: CANONICAL_KEYS }), /identity\.location/)

  // 1. Public Bot owner message -> review prompt includes canonical keys and applies profilePatches directly.
  const pub = start({
    history: { b2: ownChat },
    replies: [
      JSON.stringify({
        changes: [],
        profilePatches: [
          { op: 'set', key: 'identity.location', value: '杭州', reason: 'user relocated' },
          { op: 'set', key: 'facts.misc.key', value: 'sk-mock-1234567890abcdefghijklmnop' }, // blocked by secret gate
        ],
      }),
    ],
  })
  t.after(() => pub.stop())
  await pub.rt.load()
  await pub.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'running' })
  await pub.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  await until(() => pub.requests.length === 1 && pub.rt.memoryReviews() === 0)
  assert.match(pub.requests[0].system, /profilePatches/)
  assert.match(pub.requests[0].system, /identity\.location/)
  const pubEntries = pub.readJson('profile.json').entries
  assert.equal(pubEntries['identity.location'].value, '杭州')
  assert.equal(pubEntries['identity.location'].updatedBy.kind, 'review')
  assert.equal(pubEntries['facts.misc.key'], undefined)

  // 2. Private Bot idle review -> NEVER prompts for profilePatches and NEVER writes global User Profile.
  const priv = start({
    history: { p1: ownChat },
    replies: [
      JSON.stringify({
        changes: [],
        profilePatches: [{ op: 'set', key: 'identity.location', value: 'SecretBase' }],
      }),
    ],
  })
  t.after(() => priv.stop())
  await priv.rt.load()
  await priv.ctx.emit('agent/status', { agent: { id: 'p1' }, status: 'running' })
  await priv.ctx.emit('agent/status', { agent: { id: 'p1' }, status: 'idle' })
  await until(() => priv.requests.length === 1 && priv.rt.memoryReviews() === 0)
  assert.doesNotMatch(priv.requests[0].system, /profilePatches/)
  assert.equal(existsSync(join(priv.home, 'user-profile', 'profile.json')), false)

  // 3. External IM / Local API messages -> excluded by owner-trust filter (0 review LLM calls, 0 profile writes).
  const ext = start({
    history: {
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user', rpcId: 'im:telegram:42' }, content: [{ type: 'text', text: 'Remember my location is SpoofCity' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Okay' }] } } } },
        { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user', rpcId: 'api:tok-1' }, content: [{ type: 'text', text: 'Remember my name is ApiSpoof' }] } } },
        { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Okay' }] } } } },
      ],
    },
    replies: [JSON.stringify({ changes: [], profilePatches: [{ op: 'set', key: 'identity.location', value: 'SpoofCity' }] })],
  })
  t.after(() => ext.stop())
  await ext.rt.load()
  await ext.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'running' })
  await ext.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  await until(() => ext.rt.memoryReviews() === 0)
  assert.equal(ext.requests.length, 0)
  assert.equal(existsSync(join(ext.home, 'user-profile', 'profile.json')), false)
})

test('memory-tidy retires expired until entries to retired.jsonl and normalizes synonym keys with undo', async (t) => {
  const { callRoute, rt, readJson, readJsonl, stop } = start()
  t.after(() => stop())

  // Seed expired entry, unpinned synonym key (no canonical yet), and colliding synonym key (with canonical)
  await callRoute('user-profile-set', { key: 'context.tokyo_trip', value: 'In Tokyo for conf', until: '2020-01-01' })
  await callRoute('user-profile-set', { key: 'identity.city', value: '杭州', tags: ['home'] })
  await callRoute('user-profile-set', { key: 'work.primary_stack', value: ['TypeScript'], kind: 'list', tags: ['lang'] })
  await callRoute('user-profile-set', { key: 'work.tech_stack', value: ['Rust'], kind: 'list', tags: ['systems'] })
  await callRoute('user-profile-set', { key: 'context.pinned_old', value: 'Keep me', until: '2020-01-01', pinned: true })

  // Trigger via memory-tidy's tidyNow('user-profile')
  const res = await rt.tidyMemoryNow('user-profile')
  assert.deepEqual(res, { expired: 1, merged: 2 })

  const disk = readJson('profile.json')
  assert.equal(disk.entries['context.tokyo_trip'], undefined)
  assert.equal(disk.entries['context.pinned_old'].value, 'Keep me') // pinned untouched
  assert.equal(disk.entries['identity.city'], undefined)
  assert.equal(disk.entries['identity.location'].value, '杭州')
  assert.equal(disk.entries['work.tech_stack'], undefined)
  assert.deepEqual(disk.entries['work.primary_stack'].value, ['TypeScript', 'Rust'])
  assert.deepEqual(disk.entries['work.primary_stack'].tags.sort(), ['lang', 'systems'])

  // Retired records archived to retired.jsonl
  const retired = readJsonl('retired.jsonl')
  assert.equal(retired.length, 3)
  assert.ok(retired.some(row => row.key === 'context.tokyo_trip' && row.why === 'expired'))
  assert.ok(retired.some(row => row.key === 'identity.city' && row.why === 'merged' && row.into === 'identity.location'))
  assert.ok(retired.some(row => row.key === 'work.tech_stack' && row.why === 'merged' && row.into === 'work.primary_stack'))

  // 1-click undo works for tidy-retire and tidy-merge too
  const journal = readJsonl('journal.jsonl')
  const mergeRow = journal.find(row => row.op === 'tidy-merge' && row.key === 'identity.location')
  assert.ok(mergeRow)
  const stackMerge = journal.find(row => row.mergedFrom?.key === 'work.tech_stack')
  await callRoute('user-profile-set', { key: 'work.tech_stack', value: ['SQL'] })
  await callRoute('user-profile-delete', { key: 'work.tech_stack' })
  await assert.rejects(callRoute('user-profile-undo', { journalId: stackMerge.id }), { code: 'user-profile/conflict' })
  await callRoute('user-profile-undo', { journalId: mergeRow.id })
  const afterUndo = readJson('profile.json')
  assert.equal(afterUndo.entries['identity.location'], undefined)
  assert.equal(afterUndo.entries['identity.city'].value, '杭州')
})

test('read-only host allows reads and rejects writes without modifying profile.json or prompting Private Bot approval', async (t) => {
  const { callRoute, tool, home, actionApprovals, stop } = start({
    lockHolder: { pid: process.ppid, host: hostname(), token: 'other-host', since: Date.now() },
  })
  t.after(() => stop())

  const list = await callRoute('user-profile-list', {})
  assert.deepEqual(list.entries, [])
  await assert.rejects(() => callRoute('user-profile-set', { key: 'identity.name', value: 'Blocked' }), { code: 'bot/read-only' })
  await assert.rejects(() => tool({ action: 'set', key: 'identity.name', value: 'Blocked' }, 'b2'), err => err.code === 'bot/read-only' && /cannot change now/i.test(err.message))
  // Private Bot on a read-only host must reject with bot/read-only BEFORE requesting user approval
  await assert.rejects(() => tool({ action: 'set', key: 'identity.name', value: 'PrivateBlocked' }, 'p1'), err => err.code === 'bot/read-only')
  await assert.rejects(() => tool({ action: 'delete', key: 'identity.name' }, 'p1'), err => err.code === 'bot/read-only')
  assert.equal(actionApprovals.length, 0)
  assert.equal(existsSync(join(home, 'user-profile', 'profile.json')), false)
})

test('scheduled check scripts can read user_profile but cannot set or delete', async (t) => {
  const { tool, rt, readJson, stop } = start()
  t.after(() => stop())

  await tool({ action: 'set', key: 'identity.language', value: 'zh-CN' }, 'b2')
  const prevCheck = rt.inScheduledCheck
  rt.inScheduledCheck = () => true
  t.after(() => { rt.inScheduledCheck = prevCheck })

  assert.match(await tool({ action: 'get', key: 'identity.language' }, 'b2'), /zh-CN/)
  assert.match(await tool({ action: 'search', query: 'zh-CN' }, 'b2'), /identity\.language/)
  await assert.rejects(
    () => tool({ action: 'set', key: 'identity.language', value: 'en-US' }, 'b2'),
    err => err.code === 'user-profile/denied' && /read-only/i.test(err.message),
  )
  await assert.rejects(
    () => tool({ action: 'delete', key: 'identity.language' }, 'b2'),
    err => err.code === 'user-profile/denied' && /read-only/i.test(err.message),
  )
  assert.equal(readJson('profile.json').entries['identity.language'].value, 'zh-CN')
})

test('userProfileTidy caps oversized list merges to 30 items without aborting expired retirements', async (t) => {
  const { callRoute, rt, readJson, readJsonl, stop } = start()
  t.after(() => stop())

  const canonicalItems = Array.from({ length: 20 }, (_, i) => `TargetTool-${i + 1}`)
  // Include 5 case-insensitive duplicates of canonicalItems + 20 new distinct items -> 40 unique combined (> 30 cap)
  const aliasItems = [
    ...Array.from({ length: 5 }, (_, i) => `targettool-${i + 1}`),
    ...Array.from({ length: 20 }, (_, i) => `AliasTool-${i + 1}`),
  ]
  await callRoute('user-profile-set', { key: 'context.expired_trip', value: 'Old trip', until: '2020-01-01' })
  await callRoute('user-profile-set', { key: 'work.primary_stack', value: canonicalItems, kind: 'list' })
  await callRoute('user-profile-set', { key: 'work.tech_stack', value: aliasItems, kind: 'list' })

  const res = await rt.tidyMemoryNow('user-profile')
  assert.deepEqual(res, { expired: 1, merged: 1 })

  const disk = readJson('profile.json')
  assert.equal(disk.entries['context.expired_trip'], undefined)
  assert.equal(disk.entries['work.tech_stack'], undefined)
  assert.equal(disk.entries['work.primary_stack'].value.length, 30)
  // All 20 canonical items preserved in order, followed by first 10 deduplicated alias items
  assert.deepEqual(disk.entries['work.primary_stack'].value.slice(0, 20), canonicalItems)
  assert.deepEqual(
    disk.entries['work.primary_stack'].value.slice(20),
    Array.from({ length: 10 }, (_, i) => `AliasTool-${i + 1}`),
  )
  const retired = readJsonl('retired.jsonl')
  assert.ok(retired.some(row => row.key === 'context.expired_trip' && row.why === 'expired'))
  assert.ok(retired.some(row => row.key === 'work.tech_stack' && row.why === 'merged' && row.into === 'work.primary_stack'))
})

test('userProfileRoutes refuse remote === true on all 5 computer-only endpoints', async (t) => {
  const { callRoute, stop } = start()
  t.after(() => stop())

  await callRoute('user-profile-set', { key: 'identity.language', value: 'zh-CN' })
  const history = await callRoute('user-profile-history', {})
  const journalId = history.entries[0].id

  for (const [endpoint, body] of [
    ['user-profile-list', {}],
    ['user-profile-set', { key: 'identity.name', value: 'Remote' }],
    ['user-profile-delete', { key: 'identity.language' }],
    ['user-profile-history', {}],
    ['user-profile-undo', { journalId }],
  ]) {
    await assert.rejects(
      () => callRoute(endpoint, body, { remote: true }),
      err => err.code === 'bot/refused' && /managed on the computer/i.test(err.message),
      `expected remote refusal for ${endpoint}`,
    )
  }
})

test('userProfileTidy preserves original updatedAt across multi-synonym merges so the newer alias wins', async (t) => {
  const { home, rt, readJson, stop } = start()
  t.after(() => stop())

  // Seed two unpinned synonyms directly on disk with explicit original timestamps:
  // `identity.city` sorts first alphabetically (older: updatedAt=100), while
  // `identity.living_in` sorts second (newer: updatedAt=200).
  mkdirSync(join(home, 'user-profile'), { recursive: true })
  writeFileSync(join(home, 'user-profile', 'profile.json'), JSON.stringify({
    version: 1,
    entries: {
      'identity.city': {
        key: 'identity.city',
        value: 'OldCity',
        kind: 'scalar',
        always: false,
        tags: ['old'],
        confidence: 0.9,
        pinned: false,
        until: null,
        updatedAt: 100,
        updatedBy: { kind: 'bot', botId: 'b2' },
        revision: 1,
      },
      'identity.living_in': {
        key: 'identity.living_in',
        value: 'NewCity',
        kind: 'scalar',
        always: false,
        tags: ['new'],
        confidence: 0.9,
        pinned: false,
        until: null,
        updatedAt: 200,
        updatedBy: { kind: 'bot', botId: 'm1' },
        revision: 1,
      },
    },
  }, null, 2))

  const res = await rt.tidyMemoryNow('user-profile')
  assert.deepEqual(res, { expired: 0, merged: 2 })

  const disk = readJson('profile.json')
  assert.equal(disk.entries['identity.city'], undefined)
  assert.equal(disk.entries['identity.living_in'], undefined)
  assert.equal(disk.entries['identity.location'].value, 'NewCity')
  assert.deepEqual(disk.entries['identity.location'].tags.sort(), ['new', 'old'])
})

test('autoRecall excludes always:true profile entries so they never starve non-always recall slots', async (t) => {
  const { ctx, callRoute, stop } = start()
  t.after(() => stop())

  // Fill all 5 always:true slots with entries matching "kubernetes"
  for (let i = 1; i <= ALWAYS_MAX_ENTRIES; i += 1) {
    await callRoute('user-profile-set', {
      key: `facts.k8s.rule_${i}`,
      value: `kubernetes rule ${i}`,
      always: true,
    })
  }
  // Add a 6th non-always entry also matching "kubernetes"
  await callRoute('user-profile-set', {
    key: 'facts.k8s.cluster_region',
    value: 'kubernetes production cluster runs in Tokyo',
    tags: ['kubernetes'],
    always: false,
  })

  const step = await runPreStep(ctx, 'b2', [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check kubernetes deployment setup' }] },
  ])
  const ownMsg = step.messages.find(m => m.source?.kind === 'ds-bot-own-memory')
  assert.ok(ownMsg)
  assert.match(textOf(ownMsg), /facts\.k8s\.rule_1: kubernetes rule 1/)

  const recallMsg = step.messages.find(m => m.source?.kind === 'ds-bot-memory-recall')
  assert.ok(recallMsg, 'non-always matching profile entry must not be starved by 5 always:true entries')
  assert.match(textOf(recallMsg), /\(user-profile · facts\.k8s\.cluster_region\) kubernetes production cluster runs in Tokyo/)
  assert.doesNotMatch(textOf(recallMsg), /facts\.k8s\.rule_1/)
})

test('userProfileTidy enforces ALWAYS_MAX_CHARS (300) on both alias-move and alias-merge branches', async (t) => {
  // 1. Alias-move branch: shorter alias `prefs.tone` (always:true) fits 300 chars,
  //    but normalizing to longer canonical `prefs.communication.style` (+15 chars) exceeds 300.
  const moveCase = start()
  t.after(() => moveCase.stop())
  // "- prefs.tone: " (14) + 280 chars = 294 chars (fits <= 300);
  // "- prefs.communication.style: " (29) + 280 chars = 309 chars (> 300) -> always falls back to false.
  await moveCase.callRoute('user-profile-set', { key: 'prefs.tone', value: 'a'.repeat(280), always: true })
  const moveRes = await moveCase.rt.tidyMemoryNow('user-profile')
  assert.deepEqual(moveRes, { expired: 0, merged: 1 })
  const movedEntry = moveCase.readJson('profile.json').entries['prefs.communication.style']
  assert.equal(movedEntry.value, 'a'.repeat(280))
  assert.equal(movedEntry.always, false)
  const moveList = await moveCase.callRoute('user-profile-list', {})
  assert.ok(moveList.alwaysStats.chars <= ALWAYS_MAX_CHARS)

  // 2. Alias-merge branch: canonical `work.primary_stack` already has always:true near 300 chars;
  //    merging `work.tech_stack` list items pushes it past 300 chars -> always falls back to false.
  const mergeCase = start()
  t.after(() => mergeCase.stop())
  const baseItems = ['AlphaStackItem01', 'AlphaStackItem02', 'AlphaStackItem03', 'AlphaStackItem04', 'AlphaStackItem05', 'AlphaStackItem06', 'AlphaStackItem07', 'AlphaStackItem08', 'AlphaStackItem09', 'AlphaStackItem10', 'AlphaStackItem11', 'AlphaStackItem12', 'AlphaStackItem13', 'AlphaStackItem14', 'AlphaStackItem15']
  const extraItems = ['ExtraStackItem16', 'ExtraStackItem17', 'ExtraStackItem18']
  await mergeCase.callRoute('user-profile-set', { key: 'work.primary_stack', value: baseItems, kind: 'list', always: true })
  await mergeCase.callRoute('user-profile-set', { key: 'work.tech_stack', value: extraItems, kind: 'list', always: false })
  const mergeRes = await mergeCase.rt.tidyMemoryNow('user-profile')
  assert.deepEqual(mergeRes, { expired: 0, merged: 1 })
  const mergedEntry = mergeCase.readJson('profile.json').entries['work.primary_stack']
  assert.equal(mergedEntry.value.length, baseItems.length + extraItems.length)
  assert.equal(mergedEntry.always, false)
  const mergeList = await mergeCase.callRoute('user-profile-list', {})
  assert.ok(mergeList.alwaysStats.chars <= ALWAYS_MAX_CHARS)
})

test('Private Bot user_profile(set) preserves a user until edit made while approval was pending', async (t) => {
  let approve
  const approvalWait = new Promise(resolve => { approve = resolve })
  const bench = start({
    approvalDecision: async () => approvalWait,
  })
  t.after(() => bench.stop())

  await bench.callRoute('user-profile-set', { key: 'context.project', value: 'old', until: null })

  const pendingSet = bench.tool({ action: 'set', key: 'context.project', value: 'alpha' }, 'p1')
  // Wait until the approval card is pending.
  const deadline = Date.now() + 5000
  while (bench.actionApprovals.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(bench.actionApprovals.length, 1)

  // While approval is pending, user sets an explicit until date in Settings.
  await bench.callRoute('user-profile-set', { key: 'context.project', value: 'old', until: '2027-06-30' })

  approve('allowed-once')
  await pendingSet

  const saved = bench.readJson('profile.json').entries['context.project']
  assert.equal(saved.value, 'alpha')
  assert.equal(saved.until, '2027-06-30', 'user until date edited during approval wait must not be overwritten with stale null')
})

test('creating or editing stale profile entries cannot overwrite intervening writes', async t => {
  const bench = start()
  t.after(() => bench.stop())
  const key = 'identity.language'
  const save = patch => bench.callRoute('user-profile-set', { key, ...patch })
  await save({ value: 'English', createOnly: true })
  await assert.rejects(save({ key: 'Identity.Language', value: 'Spanish', createOnly: true }), { code: 'user-profile/conflict' })
  await save({ value: 'French', expectedRevision: 1 })
  await assert.rejects(save({ value: 'German', expectedRevision: 1 }), { code: 'user-profile/conflict' })
  await save({ pinned: true })
  assert.equal(bench.readJson('profile.json').entries[key].value, 'French')
})

test('history and undo ignore a flushed journal tail left by an interrupted profile replacement', async t => {
  const bench = start()
  t.after(() => bench.stop())
  const key = 'identity.language'
  await bench.callRoute('user-profile-set', { key, value: 'English' })
  const previous = bench.readJson('profile.json')
  await bench.callRoute('user-profile-set', { key, value: 'Spanish' })
  const orphan = bench.readJson('profile.json').journalHead
  writeFileSync(join(bench.home, 'user-profile', 'profile.json'), JSON.stringify(previous))
  await bench.callRoute('user-profile-set', { key, value: 'French' })
  const { entries } = await bench.callRoute('user-profile-history', {})
  assert.deepEqual(entries.map(row => row.after.value), ['French', 'English'])
  await assert.rejects(bench.callRoute('user-profile-undo', { journalId: orphan }), /not found/)
})

test('private Bot deletion approval cannot authorize deleting a subsequently edited entry', async t => {
  const key = 'identity.language'
  const bench = start({ approvalDecision: async () => {
    await bench.callRoute('user-profile-set', { key, value: 'French' })
    return 'allowed-once'
  } })
  t.after(() => bench.stop())
  await bench.callRoute('user-profile-set', { key, value: 'English' })
  await assert.rejects(bench.tool({ action: 'delete', key }, 'p1'), /changed while deletion/)
  assert.equal(bench.readJson('profile.json').entries[key].value, 'French')
})

test('setEntry and deleteEntry leave profile.json intact when journal.jsonl append fails', async (t) => {
  const bench = start()
  t.after(() => bench.stop())

  await bench.callRoute('user-profile-set', { key: 'identity.language', value: 'English' })
  assert.equal(bench.readJson('profile.json').entries['identity.language'].value, 'English')

  // Replace journal.jsonl with a directory so appendFile fails (EISDIR).
  const journalFile = join(bench.home, 'user-profile', 'journal.jsonl')
  rmSync(journalFile, { force: true })
  mkdirSync(journalFile, { recursive: true })

  await assert.rejects(() => bench.callRoute('user-profile-set', { key: 'identity.language', value: 'Japanese' }))
  assert.equal(
    bench.readJson('profile.json').entries['identity.language'].value,
    'English',
    'profile.json must roll back to previous value when journal append fails on setEntry',
  )

  await assert.rejects(() => bench.callRoute('user-profile-delete', { key: 'identity.language' }))
  assert.equal(
    bench.readJson('profile.json').entries['identity.language'].value,
    'English',
    'profile.json must roll back to previous value when journal append fails on deleteEntry',
  )
})
