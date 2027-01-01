import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import {
  accountPublicView,
  accountVaultRoutes,
  generatePassword,
  install as installAccountVault,
  normalizeOriginEntry,
  originMatchesAccount,
  siteKeyOfOrigin,
} from '../src/host/account-vault.js'
import { generateTotp } from '../src/host/totp.js'
import { PASSPHRASE_ENV, PASSPHRASE_FILE_ENV } from '../src/host/secrets-crypto.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Researcher', role: 'Research', instructions: '', createdAt: 2 },
    p3: { id: 'p3', sessionId: 'p3', name: 'PrivateBot', role: 'Private', instructions: '', private: true, createdAt: 3 },
  },
  rooms: {
    r1: { id: 'r1', name: 'Team', named: true, members: ['m1', 'b2'], admin: 'm1', mode: 'everyone', notice: '', sessions: { m1: 'g-m1', b2: 'g-b2' }, log: [] },
  },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const PASS = 'correct horse battery staple'
const fresh = () => `v-${randomBytes(10).toString('hex')}`

function start({ home = mkdtempSync(join(tmpdir(), 'ds-bot-vault-')) } = {}) {
  if (!existsSync(join(home, 'state.json'))) {
    writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  }
  const contributors = []
  const shellEnv = {
    register(contributor) {
      const entry = { ...contributor, live: true }
      contributors.push(entry)
      return () => { entry.live = false }
    },
  }
  const promptSections = []
  const ctx = fakeContext({ services: { shellEnv } })
  const origRegisterSection = ctx.systemPrompt?.register?.bind(ctx.systemPrompt)
  if (ctx.systemPrompt) {
    ctx.systemPrompt.register = (section) => {
      promptSections.push(section)
      return origRegisterSection ? origRegisterSection(section) : () => {}
    }
  }
  const listeners = {}
  const origOn = ctx.on
  ctx.on = (name, listener, options) => {
    ;(listeners[name] ??= []).push(listener)
    return origOn(name, listener, options)
  }
  ctx.sessionController = {
    resolveAgent: async () => ({ agent: { session: {}, followup: () => {} } }),
  }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm.stream = () => (async function* () {})()
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }

  const rt = createRuntime(ctx, { home })
  const sectionsBeforeVault = promptSections.length
  // Support running both standalone (before index.js wires account-vault) and integrated.
  if (typeof rt.vaultResolveCredential !== 'function') {
    installAccountVault(rt)
  }
  const sectionsAfterVault = promptSections.length
  const routes = accountVaultRoutes(rt)

  const callChannel = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  const callVault = async (endpoint, body = {}, { remote = false, signal } = {}) => {
    const spec = routes[endpoint]
    assert.ok(spec, `missing vault route ${endpoint}`)
    try {
      const value = await spec.handler({ body, remote, signal, readOnly: rt.readOnly?.() })
      return { ok: true, value }
    } catch (error) {
      return { ok: false, error: { code: error?.code ?? 'bot/error', message: error?.message ?? String(error) } }
    }
  }

  const tool = async (args, sessionId = 'b2', extra = {}) => {
    const def = rt.teamTools.find(item => item.name === 'vault_account')
    assert.ok(def, 'vault_account tool must be registered')
    const exec = {
      name: 'vault_account',
      agent: { id: sessionId, session: { id: sessionId, header: { id: sessionId } } },
      arguments: args,
      callId: `call-${sessionId}-${randomBytes(4).toString('hex')}`,
      signal: extra.signal ?? new AbortController().signal,
      ...extra,
    }
    return def.execute(args, exec)
  }

  const stop = async ({ keep = false } = {}) => {
    await ctx.dispose()
    if (!keep) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }

  return {
    ctx,
    rt,
    home,
    listeners,
    sectionsAddedByVault: sectionsAfterVault - sectionsBeforeVault,
    callChannel,
    callVault,
    tool,
    stop,
  }
}

async function withEnv(vars, run) {
  const saved = {}
  for (const [name, value] of Object.entries(vars)) {
    saved[name] = process.env[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try {
    return await run()
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

async function waitForSignupAsk(rt, timeoutMs = 5000) {
  // The first tool call also boots the team and probes browser providers. Only
  // measure the approval wait once that shared runtime initialization is done.
  await rt.load()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const asks = rt.vaultSignupAsksView()
    const ids = Object.keys(asks)
    if (ids.length > 0) return asks[ids[0]]
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for pending signup ask')
}

test('generatePassword uses crypto.randomInt and enforces passwordPolicy constraints', () => {
  const defaultPw = generatePassword()
  assert.equal(defaultPw.length, 20)
  assert.match(defaultPw, /[a-z]/)
  assert.match(defaultPw, /[A-Z]/)
  assert.match(defaultPw, /[0-9]/)
  assert.match(defaultPw, /[^a-zA-Z0-9]/)

  const noSymbols = generatePassword({ length: 16, symbols: false })
  assert.equal(noSymbols.length, 16)
  assert.match(noSymbols, /^[a-zA-Z0-9]{16}$/)
  assert.match(noSymbols, /[a-z]/)
  assert.match(noSymbols, /[A-Z]/)
  assert.match(noSymbols, /[0-9]/)

  const digitsOnlyRequired = generatePassword({ length: 12, symbols: false, requireClasses: ['digits', 'upper'] })
  assert.equal(digitsOnlyRequired.length, 12)
  assert.match(digitsOnlyRequired, /[0-9]/)
  assert.match(digitsOnlyRequired, /[A-Z]/)

  // Ensure uniqueness across consecutive calls.
  const samples = new Set(Array.from({ length: 20 }, () => generatePassword({ length: 20 })))
  assert.equal(samples.size, 20)

  assert.throws(() => generatePassword({ length: 4 }))
  assert.throws(() => generatePassword({ length: 200 }))
  assert.throws(() => generatePassword({ symbols: false, requireClasses: ['symbols'] }))
  assert.throws(() => generatePassword({ requireClasses: ['emoji'] }))
})

test('origin normalization and Layer-1 matching strictly enforce host/scheme boundaries', () => {
  assert.equal(normalizeOriginEntry('https://GitHub.com/login'), 'github.com')
  assert.equal(normalizeOriginEntry('http://127.0.0.1:4321/signin'), 'http://127.0.0.1:4321')
  assert.equal(normalizeOriginEntry('https://example.com:8443/app'), 'https://example.com:8443')
  assert.equal(normalizeOriginEntry('mail.example.com'), 'mail.example.com')

  assert.throws(() => normalizeOriginEntry('data:text/html,hi'))
  assert.throws(() => normalizeOriginEntry('javascript:alert(1)'))
  assert.throws(() => normalizeOriginEntry('file:///etc/passwd'))
  assert.throws(() => normalizeOriginEntry('*.github.com'))
  assert.throws(() => normalizeOriginEntry('https://user:pass@github.com'))

  // Strict matching checks.
  assert.equal(originMatchesAccount('https://github.com', ['github.com']), true)
  assert.equal(originMatchesAccount('https://github.com/login', ['github.com']), true)
  assert.equal(originMatchesAccount('http://github.com', ['github.com']), false)
  assert.equal(originMatchesAccount('https://evil.github.com', ['github.com']), false)
  assert.equal(originMatchesAccount('https://github.com.evil.com', ['github.com']), false)
  assert.equal(originMatchesAccount('https://github.com:8443', ['github.com']), false)
  assert.equal(originMatchesAccount('data:text/html,<input>', ['github.com']), false)
  assert.equal(originMatchesAccount('about:blank', ['github.com']), false)
  assert.equal(originMatchesAccount('null', ['github.com']), false)
  assert.equal(originMatchesAccount('http://127.0.0.1:4321', ['http://127.0.0.1:4321']), true)
  assert.equal(originMatchesAccount('http://127.0.0.1:9999', ['http://127.0.0.1:4321']), false)
  // Bare host bindings ALWAYS require https: uniformly (including loopback) and default port;
  // plaintext http:// (including loopback dev servers) always requires an explicit http:// binding.
  assert.equal(originMatchesAccount('https://localhost', ['localhost']), true)
  assert.equal(originMatchesAccount('http://localhost', ['localhost']), false)
  assert.equal(originMatchesAccount('https://localhost:3000', ['localhost']), false)
  assert.equal(originMatchesAccount('http://localhost:3000', ['localhost']), false)
  assert.equal(originMatchesAccount('https://localhost:3000', ['localhost:3000']), true)
  assert.equal(originMatchesAccount('http://localhost:3000', ['localhost:3000']), false)
  assert.equal(originMatchesAccount('http://localhost:3000', ['http://localhost:3000']), true)
  assert.equal(originMatchesAccount('https://localhost:3000', ['http://localhost:3000']), false)
  assert.equal(originMatchesAccount('http://localhost', ['http://localhost']), true)
  assert.equal(originMatchesAccount('http://localhost:3000', ['http://localhost']), false)
  assert.equal(originMatchesAccount('https://127.0.0.1', ['127.0.0.1']), true)
  assert.equal(originMatchesAccount('http://127.0.0.1', ['127.0.0.1']), false)
  assert.equal(originMatchesAccount('https://[::1]:3000', ['[::1]:3000']), true)
  assert.equal(originMatchesAccount('http://[::1]:3000', ['[::1]:3000']), false)
  assert.equal(originMatchesAccount('http://[::1]:3000', ['http://[::1]:3000']), true)

  // siteKeyOfOrigin preserves explicit http:// scheme so HTTPS rules never auto-approve HTTP (including loopback).
  assert.equal(siteKeyOfOrigin('https://example.com'), 'example.com')
  assert.equal(siteKeyOfOrigin('https://example.com:8443'), 'example.com:8443')
  assert.equal(siteKeyOfOrigin('http://example.com'), 'http://example.com')
  assert.equal(siteKeyOfOrigin('http://example.com:8080'), 'http://example.com:8080')
  assert.equal(siteKeyOfOrigin('https://localhost'), 'localhost')
  assert.equal(siteKeyOfOrigin('https://localhost:3000'), 'localhost:3000')
  assert.equal(siteKeyOfOrigin('localhost:3000'), 'localhost:3000')
  assert.equal(siteKeyOfOrigin('http://localhost'), 'http://localhost')
  assert.equal(siteKeyOfOrigin('http://localhost:3000'), 'http://localhost:3000')
  assert.notEqual(siteKeyOfOrigin('http://example.com'), siteKeyOfOrigin('https://example.com'))
  assert.notEqual(siteKeyOfOrigin('http://localhost:3000'), siteKeyOfOrigin('https://localhost:3000'))
  assert.notEqual(siteKeyOfOrigin('http://localhost:3000'), siteKeyOfOrigin('localhost:3000'))
})

test('install registers 0 new systemPrompt sections and unified account CRUD + derivation tree works', async (t) => {
  const bench = start()
  t.after(() => bench.stop())
  assert.equal(bench.sectionsAddedByVault, 0)

  // Root email account (no special email account type — same unified Account schema).
  const pw1 = `EmailPass-${fresh()}!`
  const mail = await bench.callVault('vault-account-create', {
    label: 'Research Mail',
    origins: ['mail.example.com'],
    identifier: 'bot@example.com',
    authMethod: 'password',
    scope: ['b2'],
    password: pw1,
  })
  assert.equal(mail.ok, true, JSON.stringify(mail.error))
  assert.equal(mail.value.account.hasPassword, true)
  assert.equal(JSON.stringify(mail.value).includes(pw1), false)

  // Child GitHub account derived from email account.
  const gh = await bench.callVault('vault-account-create', {
    label: 'GitHub',
    origins: ['https://github.com/login'],
    identifier: 'bot-gh',
    authMethod: 'password',
    parentAccountId: mail.value.account.id,
    scope: ['b2'],
    generatePassword: { length: 24, symbols: true },
    totpUri: 'otpauth://totp/GitHub:bot-gh?secret=JBSWY3DPEHPK3PXP&issuer=GitHub',
    recoveryCodes: ['ABCD-1111', 'EFGH-2222'],
  })
  assert.equal(gh.ok, true, JSON.stringify(gh.error))
  assert.equal(gh.value.account.parentAccountId, mail.value.account.id)
  assert.deepEqual(gh.value.account.origins, ['github.com'])
  assert.equal(gh.value.account.hasTotp, true)
  assert.equal(gh.value.account.totpMeta.issuer, 'GitHub')
  assert.equal(gh.value.account.recoveryCodesCount, 2)

  // Grandchild OAuth account with no password of its own.
  const vercel = await bench.callVault('vault-account-create', {
    label: 'Vercel',
    origins: ['vercel.com'],
    identifier: 'bot-gh',
    authMethod: 'oauth',
    parentAccountId: gh.value.account.id,
    scope: ['b2'],
  })
  assert.equal(vercel.ok, true)
  assert.equal(vercel.value.account.hasPassword, false)

  // Cycle detection blocks circular parentAccountId chains.
  const cycle = await bench.callVault('vault-account-update', {
    id: mail.value.account.id,
    parentAccountId: vercel.value.account.id,
  })
  assert.equal(cycle.ok, false)
  assert.equal(cycle.error.code, 'bot/invalid')

  // Password rotation moves previous password into passwordHistory.
  const pw2 = `EmailPassRotated-${fresh()}!`
  const rotated = await bench.callVault('vault-account-update', {
    id: mail.value.account.id,
    password: pw2,
  })
  assert.equal(rotated.ok, true)
  assert.equal(rotated.value.account.passwordHistoryCount, 1)

  const revealedPw = await bench.callVault('vault-account-reveal', { id: mail.value.account.id, field: 'password' })
  assert.equal(revealedPw.ok, true)
  assert.equal(revealedPw.value.password, pw2)

  const revealedHist = await bench.callVault('vault-account-reveal', { id: mail.value.account.id, field: 'passwordHistory' })
  assert.equal(revealedHist.ok, true)
  assert.equal(revealedHist.value.passwordHistory.length, 1)
  assert.equal(revealedHist.value.passwordHistory[0].password, pw1)

  const revealedTotp = await bench.callVault('vault-account-reveal', { id: gh.value.account.id, field: 'totp' })
  assert.equal(revealedTotp.ok, true)
  assert.match(revealedTotp.value.code, /^\d{6}$/)
  assert.equal(revealedTotp.value.period, 30)
  assert.equal(revealedTotp.value.digits, 6)
  assert.equal(revealedTotp.value.issuer, 'GitHub')

  const revealedRecovery = await bench.callVault('vault-account-reveal', { id: gh.value.account.id, field: 'recoveryCodes' })
  assert.equal(revealedRecovery.ok, true)
  assert.deepEqual(revealedRecovery.value.recoveryCodes, ['ABCD-1111', 'EFGH-2222'])

  // All 7 computer-only vault routes strictly refuse remote callers.
  for (const [ep, payload] of [
    ['vault-accounts-list', {}],
    ['vault-account-create', { origins: ['r.example.com'], identifier: 'u' }],
    ['vault-account-update', { id: mail.value.account.id, label: 'Remote' }],
    ['vault-account-delete', { id: mail.value.account.id }],
    ['vault-account-reveal', { id: mail.value.account.id, field: 'password' }],
    ['vault-account-generate-password', { length: 16 }],
    ['vault-signup-rule-delete', { id: 'rule_any' }],
  ]) {
    const res = await bench.callVault(ep, payload, { remote: true })
    assert.equal(res.ok, false, `${ep} must reject remote=true`)
    assert.equal(res.error.code, 'bot/refused', `${ep} must return bot/refused`)
  }

  // vaultAccountsForOrigin returns OAuth chain parent metadata and zero secrets.
  const hints = await bench.rt.vaultAccountsForOrigin('b2', 'https://vercel.com/login')
  assert.equal(hints.length, 1)
  assert.equal(hints[0].id, vercel.value.account.id)
  assert.equal(hints[0].authMethod, 'oauth')
  assert.equal(hints[0].parent.id, gh.value.account.id)
  assert.deepEqual(hints[0].parent.origins, ['github.com'])
  assert.equal(JSON.stringify(hints).includes(pw2), false)
  assert.equal(JSON.stringify(hints).includes('JBSWY3DPEHPK3PXP'), false)

  // Deleting parent detaches child cleanly.
  const deleted = await bench.callVault('vault-account-delete', { id: mail.value.account.id })
  assert.equal(deleted.ok, true)
  const listed = await bench.callVault('vault-accounts-list')
  const ghAfter = listed.value.accounts.find(a => a.id === gh.value.account.id)
  assert.equal(ghAfter.parentAccountId, null)
})

test('redactor and containsVaultPlaintext cover passwords, passwordHistory, totp.secret, recoveryCodes, and skip 6-digit live TOTP', async (t) => {
  const bench = start()
  t.after(() => bench.stop())

  const apiVal = `api-${fresh()}`
  assert.equal((await bench.callChannel('secret-set', { name: 'MY_API_KEY', value: apiVal, scope: 'all' })).ok, true)

  const pwOld = `OldPass-${fresh()}!`
  const pwNew = `NewPass-${fresh()}!`
  const totpSecret = 'JBSWY3DPEHPK3PXP'
  const recCode = `REC-${fresh().slice(0, 10)}`

  const created = await bench.callVault('vault-account-create', {
    label: 'Example',
    origins: ['example.com'],
    identifier: 'alice@example.com',
    password: pwOld,
    totpUri: `otpauth://totp/Example:alice?secret=${totpSecret}`,
    recoveryCodes: [recCode],
    scope: 'all',
  })
  assert.equal(created.ok, true)
  assert.equal((await bench.callVault('vault-account-update', { id: created.value.account.id, password: pwNew })).ok, true)

  const id = created.value.account.id
  for (const patch of [{ password: 'abc' }, { recoveryCodes: ['123'] }]) {
    const rejected = await bench.callVault('vault-account-update', { id, ...patch })
    assert.equal(rejected.error?.code, 'bot/invalid')
  }
  const previousCheck = bench.rt.inScheduledCheck
  bench.rt.inScheduledCheck = () => true
  try {
    const origin = 'https://example.com'
    for (const field of ['password', 'totp', 'recovery_code']) {
      const result = await bench.rt.vaultResolveCredential({ botId: 'b2', accountId: id, field, pageOrigin: origin, frameOrigin: origin })
      assert.equal(result.code, 'forbidden')
    }
  } finally {
    bench.rt.inScheduledCheck = previousCheck
  }

  // Global redactor masks current password, historical password, TOTP seed (raw + 4-char grouped/hyphenated, upper & lower), and recovery code.
  assert.equal(bench.rt.redactSecrets(`pw=${pwNew}`), 'pw=[secret:VAULT_PASSWORD]')
  assert.equal(bench.rt.redactSecrets(`old=${pwOld}`), 'old=[secret:VAULT_PASSWORD]')
  assert.equal(bench.rt.redactSecrets(`seed=${totpSecret}`), 'seed=[secret:VAULT_TOTP_SECRET]')
  assert.equal(bench.rt.redactSecrets(`seed=${totpSecret.toLowerCase()}`), 'seed=[secret:VAULT_TOTP_SECRET]')
  const groupedSpace = ['JBSW', 'Y3DP', 'EHPK', '3PXP'].join(' ')
  const groupedHyphen = ['JBSW', 'Y3DP', 'EHPK', '3PXP'].join('-')
  assert.equal(bench.rt.redactSecrets(`setup ${groupedSpace}`), 'setup [secret:VAULT_TOTP_SECRET]')
  assert.equal(bench.rt.redactSecrets(`setup ${groupedSpace.toLowerCase()}`), 'setup [secret:VAULT_TOTP_SECRET]')
  assert.equal(bench.rt.redactSecrets(`setup ${groupedHyphen}`), 'setup [secret:VAULT_TOTP_SECRET]')
  assert.equal(bench.rt.redactSecrets(`setup ${groupedHyphen.toLowerCase()}`), 'setup [secret:VAULT_TOTP_SECRET]')
  assert.equal(bench.rt.redactSecrets(`rec=${recCode}`), 'rec=[secret:VAULT_RECOVERY]')

  // Live 6-digit TOTP code MUST NOT be added to global redactor()!
  const liveCode = generateTotp({ secret: totpSecret, digits: 6, period: 30 }).code
  assert.equal(bench.rt.redactSecrets(`Order number ${liveCode} confirmed`), `Order number ${liveCode} confirmed`)

  // containsVaultPlaintext catches API keys + all account secrets (including spaced/lowercase TOTP seed)
  // while leaving normal text and 6-digit live codes untouched.
  assert.equal(bench.rt.containsVaultPlaintext(`key ${apiVal}`), true)
  assert.equal(bench.rt.containsVaultPlaintext(`current ${pwNew}`), true)
  assert.equal(bench.rt.containsVaultPlaintext(`history ${pwOld}`), true)
  assert.equal(bench.rt.containsVaultPlaintext(`seed ${totpSecret}`), true)
  assert.equal(bench.rt.containsVaultPlaintext('spaced jbsw y3dp ehpk 3pxp'), true)
  assert.equal(bench.rt.containsVaultPlaintext(`backup ${recCode}`), true)
  assert.equal(bench.rt.containsVaultPlaintext(`Order ${liveCode} from Hangzhou`), false)
  assert.equal(bench.rt.containsVaultPlaintext('User prefers dark mode and concise answers'), false)
})

test('4-state signup approval policy works for allow-once, always-allow, deny-once, always-deny, and multi-origin defense', async (t) => {
  const bench = start()
  t.after(() => bench.stop())

  // 1) allow-once: shows approval card, creates pending_signup account with blind password, persists no rule.
  const firstPrep = bench.tool({
    action: 'prepare',
    origins: ['alpha.example.com'],
    identifier: 'bot@alpha.example.com',
    label: 'Alpha',
    passwordPolicy: { length: 22, symbols: true },
  }, 'b2')
  const ask1 = await waitForSignupAsk(bench.rt)
  assert.equal(ask1.botId, 'b2')
  assert.equal(ask1.site, 'alpha.example.com')
  assert.equal(bench.rt.waitsForApproval('b2'), true)
  assert.equal(bench.rt.inboxView().items.some(i => i.kind === 'vault-signup' && i.ref === ask1.id), true)

  // Remote cannot persist always-* rules, only one-time choices.
  const remoteAlways = await bench.callVault('vault-signup-answer', { id: ask1.id, choice: 'always-allow' }, { remote: true })
  assert.equal(remoteAlways.ok, false)
  assert.equal(remoteAlways.error.code, 'bot/refused')

  assert.equal((await bench.callVault('vault-signup-answer', { id: ask1.id, choice: 'allow-once' })).ok, true)
  const res1 = await firstPrep
  assert.match(res1, /Prepared pending signup account (acct_[0-9a-f]+)/)
  const acct1Id = res1.match(/(acct_[0-9a-f]+)/)[1]

  const listAfter1 = await bench.callVault('vault-accounts-list')
  assert.equal(listAfter1.value.signupRules.length, 0)
  const acct1 = listAfter1.value.accounts.find(a => a.id === acct1Id)
  assert.equal(acct1.status, 'pending_signup')
  assert.equal(acct1.owner, 'agent')
  assert.deepEqual(acct1.scope, ['b2'])
  assert.equal(acct1.hasPassword, true)
  const pw1 = (await bench.callVault('vault-account-reveal', { id: acct1Id, field: 'password' })).value.password
  assert.equal(pw1.length, 22)
  assert.equal(res1.includes(pw1), false, 'prepare output must NEVER leak generated password')

  // Confirm transitions pending_signup -> active.
  const confirmed = await bench.tool({ action: 'confirm', accountId: acct1Id }, 'b2')
  assert.match(confirmed, /status: active/)
  assert.equal((await bench.callVault('vault-accounts-list')).value.accounts.find(a => a.id === acct1Id).status, 'active')

  // 2) always-allow: persists rule, subsequent prepare on same site proceeds immediately with no card.
  const secondPrep = bench.tool({ action: 'prepare', origins: ['alpha.example.com'], identifier: 'bot2@alpha.example.com' }, 'b2')
  const ask2 = await waitForSignupAsk(bench.rt)
  assert.equal((await bench.callVault('vault-signup-answer', { id: ask2.id, choice: 'always-allow' })).ok, true)
  const res2 = await secondPrep
  assert.match(res2, /Prepared pending signup account acct_/)

  const thirdPrep = await bench.tool({ action: 'prepare', origins: ['alpha.example.com'], identifier: 'bot3@alpha.example.com' }, 'b2')
  assert.match(thirdPrep, /Prepared pending signup account acct_/)
  assert.deepEqual(bench.rt.vaultSignupAsksView(), {})

  // HTTPS-to-HTTP scheme boundary: always-allow for HTTPS `alpha.example.com` MUST NOT auto-approve `http://alpha.example.com` in prepare!
  const httpPrep = bench.tool({ action: 'prepare', origins: ['http://alpha.example.com'] }, 'b2')
  const httpAsk = await waitForSignupAsk(bench.rt)
  assert.equal(httpAsk.site, 'http://alpha.example.com')
  // Remote callers CAN answer one-time deny-once / allow-once on signup cards (only always-* is refused).
  assert.equal((await bench.callVault('vault-signup-answer', { id: httpAsk.id, choice: 'deny-once' }, { remote: true })).ok, true)
  assert.match(await httpPrep, /denied/i)

  // Agents can NEVER expand origins on an existing account via update — even when an always-allow rule exists!
  const betaPrep = bench.tool({ action: 'prepare', origins: ['beta.example.com'] }, 'b2')
  const betaAsk = await waitForSignupAsk(bench.rt)
  assert.equal((await bench.callVault('vault-signup-answer', { id: betaAsk.id, choice: 'always-allow' })).ok, true)
  await betaPrep

  const expandAllowed = await bench.tool({
    action: 'update',
    accountId: acct1Id,
    origins: ['alpha.example.com', 'beta.example.com'],
  }, 'b2')
  assert.match(expandAllowed, /Cannot add new origins/i)
  assert.deepEqual((await bench.callVault('vault-accounts-list')).value.accounts.find(a => a.id === acct1Id).origins, ['alpha.example.com'])

  const expandHttp = await bench.tool({
    action: 'update',
    accountId: acct1Id,
    origins: ['alpha.example.com', 'http://alpha.example.com'],
  }, 'b2')
  assert.match(expandHttp, /Cannot add new origins/i)
  assert.deepEqual(bench.rt.vaultSignupAsksView(), {})

  // Narrowing existing origins via update is still allowed.
  assert.equal((await bench.callVault('vault-account-update', { id: acct1Id, origins: ['alpha.example.com', 'beta.example.com'] })).ok, true)
  const narrowed = await bench.tool({ action: 'update', accountId: acct1Id, origins: ['alpha.example.com'] }, 'b2')
  assert.match(narrowed, /Updated account/)
  assert.deepEqual((await bench.callVault('vault-accounts-list')).value.accounts.find(a => a.id === acct1Id).origins, ['alpha.example.com'])

  // Atomic cancellation vs rule persistence in answerVaultSignupAsk:
  // If cancelled before the queued mutation writes, bot/stale is returned AND zero rules are persisted.
  const racePrep = bench.tool({ action: 'prepare', origins: ['race.example.com'] }, 'b2')
  const raceAsk = await waitForSignupAsk(bench.rt)
  const releaseBlocker = Promise.withResolvers()
  const blockerStarted = Promise.withResolvers()
  const blocker = bench.rt.vaultStorage.mutate(async () => {
    blockerStarted.resolve()
    await releaseBlocker.promise
  })
  await blockerStarted.promise
  const answerRace = bench.callVault('vault-signup-answer', { id: raceAsk.id, choice: 'always-allow' })
  assert.equal(bench.rt.cancelApprovals('b2'), true)
  releaseBlocker.resolve()
  await blocker
  const raceAnswerRes = await answerRace
  assert.equal(raceAnswerRes.ok, false)
  assert.equal(raceAnswerRes.error.code, 'bot/stale')
  assert.match(await racePrep, /cancelled/i)
  const rulesAfterRace = (await bench.callVault('vault-accounts-list')).value.signupRules
  assert.equal(rulesAfterRace.some(r => r.site === 'race.example.com'), false, 'cancelled ask must not persist a signup rule')

  // Multi-origin defense: always-allow on alpha.example.com must NOT auto-allow adding evil.example.com!
  const multiPrep = bench.tool({ action: 'prepare', origins: ['alpha.example.com', 'evil.example.com'] }, 'b2')
  const multiAsk = await waitForSignupAsk(bench.rt)
  assert.equal(multiAsk.site, 'evil.example.com')
  assert.equal((await bench.callVault('vault-signup-answer', { id: multiAsk.id, choice: 'deny-once' })).ok, true)
  const multiRes = await multiPrep
  assert.match(multiRes, /denied/i)

  // 3) always-deny: persists deny rule, subsequent prepare immediately hard-rejects WITHOUT showing a card!
  const countBeforeDeny = (await bench.callVault('vault-accounts-list')).value.accounts.length
  const denyPrep = bench.tool({ action: 'prepare', origins: ['blocked.example.com'] }, 'b2')
  const denyAsk = await waitForSignupAsk(bench.rt)
  assert.equal((await bench.callVault('vault-signup-answer', { id: denyAsk.id, choice: 'always-deny' })).ok, true)
  const denyRes = await denyPrep
  assert.match(denyRes, /permanently denied/i)
  assert.equal((await bench.callVault('vault-accounts-list')).value.accounts.length, countBeforeDeny)

  // Subsequent attempt on blocked.example.com MUST immediately reject with 0 pending cards.
  const hardRejected = await bench.tool({ action: 'prepare', origins: ['blocked.example.com'] }, 'b2')
  assert.match(hardRejected, /permanently denied/i)
  assert.deepEqual(bench.rt.vaultSignupAsksView(), {})

  // Attempt to sneak blocked.example.com via vault_account(update) on existing agent-owned account is unconditionally refused!
  const sneaked = await bench.tool({
    action: 'update',
    accountId: acct1Id,
    origins: ['alpha.example.com', 'blocked.example.com'],
  }, 'b2')
  assert.match(sneaked, /Cannot add new origins/i)

  // Loopback HTTPS/HTTP strict bijection:
  // (a) `always-deny` on `http://localhost:3000` cannot be bypassed via bare `localhost:3000`:
  //     bare `localhost:3000` is HTTPS-only and NEVER matches `http://localhost:3000`.
  const denyLoopbackHttp = bench.tool({ action: 'prepare', origins: ['http://localhost:3000'] }, 'b2')
  const denyLoopbackAsk = await waitForSignupAsk(bench.rt)
  assert.equal(denyLoopbackAsk.site, 'http://localhost:3000')
  assert.equal((await bench.callVault('vault-signup-answer', { id: denyLoopbackAsk.id, choice: 'always-deny' })).ok, true)
  assert.match(await denyLoopbackHttp, /permanently denied/i)

  const bareLoopbackPrep = bench.tool({ action: 'prepare', origins: ['localhost:3000'] }, 'b2')
  const bareLoopbackAsk = await waitForSignupAsk(bench.rt)
  assert.equal(bareLoopbackAsk.site, 'localhost:3000')
  assert.equal((await bench.callVault('vault-signup-answer', { id: bareLoopbackAsk.id, choice: 'always-allow' })).ok, true)
  const bareLoopbackRes = await bareLoopbackPrep
  const bareLoopbackId = bareLoopbackRes.match(/(acct_[0-9a-f]+)/)[1]
  // The bare `localhost:3000` account matches `https://localhost:3000` ONLY — never plaintext `http://localhost:3000`!
  assert.equal((await bench.rt.vaultAccountsForOrigin('b2', 'https://localhost:3000')).some(a => a.id === bareLoopbackId), true)
  assert.equal((await bench.rt.vaultAccountsForOrigin('b2', 'http://localhost:3000')).some(a => a.id === bareLoopbackId), false)
  assert.equal((await bench.rt.vaultResolveCredential({
    botId: 'b2',
    accountId: bareLoopbackId,
    field: 'password',
    pageOrigin: 'http://localhost:3000',
    frameOrigin: 'http://localhost:3000',
  })).code, 'origin_mismatch')
  // And `http://localhost:3000` remains permanently denied.
  assert.match(await bench.tool({ action: 'prepare', origins: ['http://localhost:3000'] }, 'b2'), /permanently denied/i)

  // (b) `always-allow` on `https://localhost:4000` MUST NOT auto-allow plaintext `http://localhost:4000`
  //     nor resolve credentials on `http://localhost:4000` (no HTTPS->HTTP loopback downgrade).
  const httpsLoopbackPrep = bench.tool({ action: 'prepare', origins: ['https://localhost:4000'] }, 'b2')
  const httpsLoopbackAsk = await waitForSignupAsk(bench.rt)
  assert.equal(httpsLoopbackAsk.site, 'localhost:4000')
  assert.equal((await bench.callVault('vault-signup-answer', { id: httpsLoopbackAsk.id, choice: 'always-allow' })).ok, true)
  const httpsLoopbackId = (await httpsLoopbackPrep).match(/(acct_[0-9a-f]+)/)[1]
  const httpDowngradePrep = bench.tool({ action: 'prepare', origins: ['http://localhost:4000'] }, 'b2')
  const httpDowngradeAsk = await waitForSignupAsk(bench.rt)
  assert.equal(httpDowngradeAsk.site, 'http://localhost:4000')
  assert.equal((await bench.callVault('vault-signup-answer', { id: httpDowngradeAsk.id, choice: 'deny-once' })).ok, true)
  assert.match(await httpDowngradePrep, /denied/i)
  assert.equal((await bench.rt.vaultResolveCredential({
    botId: 'b2',
    accountId: httpsLoopbackId,
    field: 'password',
    pageOrigin: 'http://localhost:4000',
    frameOrigin: 'http://localhost:4000',
  })).code, 'origin_mismatch')

  // Revoking the deny rule removes it from signupRules.
  const rulesNow = (await bench.callVault('vault-accounts-list')).value.signupRules
  const denyRule = rulesNow.find(r => r.botId === 'b2' && r.site === 'blocked.example.com' && r.decision === 'deny')
  assert.ok(denyRule)
  const delRule = await bench.callVault('vault-signup-rule-delete', { id: denyRule.id })
  assert.equal(delRule.ok, true)
  assert.equal(delRule.value.signupRules.some(r => r.id === denyRule.id), false)
})

test('capture_totp and capture_recovery bridge Worker -> Host storage without ever exposing plaintext to LLM', async (t) => {
  const bench = start()
  t.after(() => bench.stop())

  const created = await bench.callVault('vault-account-create', {
    label: 'WorkSite',
    origins: ['work.example.com'],
    identifier: 'bot@work.example.com',
    owner: 'agent',
    scope: ['b2'],
    generatePassword: true,
  })
  const accountId = created.value.account.id
  const totpSeed = 'MFRGGZDFMZTWQ2LK'
  const rec1 = `RC-${fresh().slice(0, 8)}`
  const rec2 = `RC-${fresh().slice(0, 8)}`

  bench.rt.browserCaptureTotp = async (botId, opts) => {
    assert.equal(botId, 'b2')
    assert.equal(opts.ref, 'e42')
    return {
      ok: true,
      otpauthUri: `otpauth://totp/WorkSite:bot?secret=${totpSeed}&issuer=WorkSite&digits=6&period=30`,
      pageOrigin: 'https://work.example.com',
      frameOrigin: 'https://work.example.com',
      source: 'qr',
    }
  }
  bench.rt.browserCaptureRecovery = async (botId) => {
    assert.equal(botId, 'b2')
    return {
      ok: true,
      codes: [rec1, rec2],
      pageOrigin: 'https://work.example.com',
      frameOrigin: 'https://work.example.com',
    }
  }

  const totpOut = await bench.tool({ action: 'capture_totp', accountId, ref: 'e42' }, 'b2')
  assert.match(totpOut, /Saved TOTP authenticator/)
  assert.equal(totpOut.includes(totpSeed), false, 'capture_totp output must NEVER expose seed')

  const recOut = await bench.tool({ action: 'capture_recovery', accountId }, 'b2')
  assert.match(recOut, /Saved 2 recovery code/)
  assert.equal(recOut.includes(rec1), false, 'capture_recovery output must NEVER expose codes')
  assert.equal(recOut.includes(rec2), false)

  // Secrets are stored and immediately protected by redactor & containsVaultPlaintext.
  assert.equal(bench.rt.containsVaultPlaintext(totpSeed), true)
  assert.equal(bench.rt.containsVaultPlaintext(rec1), true)

  // Resolution returns live TOTP and recovery code strictly on matching pageOrigin + frameOrigin.
  const resolvedTotp = await bench.rt.vaultResolveCredential({
    botId: 'b2',
    accountId,
    field: 'totp',
    pageOrigin: 'https://work.example.com',
    frameOrigin: 'https://work.example.com',
  })
  assert.equal(resolvedTotp.ok, true)
  assert.match(resolvedTotp.value, /^\d{6}$/)

  // Two-phase recovery_code fill: reserve -> rollback preserves code untouched;
  // reserve -> commit moves code into usedRecoveryCodes; sequential commits exhaust the list
  // while spent codes remain permanently redacted and flagged by containsVaultPlaintext.
  const reserved1 = await bench.rt.vaultResolveCredential({
    botId: 'b2',
    accountId,
    field: 'recovery_code',
    pageOrigin: 'https://work.example.com',
    frameOrigin: 'https://work.example.com',
  })
  assert.equal(reserved1.ok, true)
  assert.equal(reserved1.value, rec1)
  assert.equal(typeof reserved1.reservationId, 'string')
  // Not removed from storage before commit.
  assert.deepEqual(
    (await bench.callVault('vault-account-reveal', { id: accountId, field: 'recoveryCodes' })).value,
    { recoveryCodes: [rec1, rec2], usedRecoveryCodes: [] },
  )
  // Another Bot cannot finalize or cancel b2's reservation.
  const wrongBotFin = await bench.rt.vaultFinalizeCredential('m1', reserved1.reservationId, { committed: true })
  assert.equal(wrongBotFin.ok, false)
  assert.equal(wrongBotFin.code, 'forbidden')

  // Concurrent reservation skips the already-reserved code and reserves the next one.
  const reservedConcurrent = await bench.rt.vaultResolveCredential({
    botId: 'b2',
    accountId,
    field: 'recovery_code',
    pageOrigin: 'https://work.example.com',
    frameOrigin: 'https://work.example.com',
  })
  assert.equal(reservedConcurrent.ok, true)
  assert.equal(reservedConcurrent.value, rec2)
  // All codes currently reserved -> busy error.
  const busyRes = await bench.rt.vaultResolveCredential({
    botId: 'b2',
    accountId,
    field: 'recovery_code',
    pageOrigin: 'https://work.example.com',
    frameOrigin: 'https://work.example.com',
  })
  assert.equal(busyRes.ok, false)
  assert.equal(busyRes.code, 'recovery_codes_busy')

  // Roll back both reservations -> both codes remain untouched in storage.
  assert.deepEqual(
    await bench.rt.vaultFinalizeCredential('b2', reservedConcurrent.reservationId, { committed: false }),
    { ok: true, committed: false, accountId },
  )
  assert.deepEqual(
    await bench.rt.vaultFinalizeCredential('b2', reserved1.reservationId, { committed: false }),
    { ok: true, committed: false, accountId },
  )
  assert.deepEqual(
    (await bench.callVault('vault-account-reveal', { id: accountId, field: 'recoveryCodes' })).value,
    { recoveryCodes: [rec1, rec2], usedRecoveryCodes: [] },
  )

  // Now commit code 0 while a vault mutation blocker holds persistence in flight:
  // - double-finalize while finalizing returns not_found
  // - a concurrent vaultResolveCredential MUST skip the committing rec1 and receive rec2!
  const resolvedRec1 = await bench.rt.vaultResolveCredential({
    botId: 'b2',
    accountId,
    field: 'recovery_code',
    pageOrigin: 'https://work.example.com',
    frameOrigin: 'https://work.example.com',
  })
  assert.equal(resolvedRec1.ok, true)
  assert.equal(resolvedRec1.value, rec1)

  const releaseCommitBlocker = Promise.withResolvers()
  const commitBlockerStarted = Promise.withResolvers()
  const commitBlocker = bench.rt.vaultStorage.mutate(async () => {
    commitBlockerStarted.resolve()
    await releaseCommitBlocker.promise
  })
  await commitBlockerStarted.promise

  const commit1Promise = bench.rt.vaultFinalizeCredential('b2', resolvedRec1.reservationId, { committed: true })
  // Double-finalize while commit is queued/in-flight is rejected cleanly.
  assert.equal((await bench.rt.vaultFinalizeCredential('b2', resolvedRec1.reservationId, { committed: true })).code, 'not_found')

  // Parallel resolve during commit MUST get rec2, never the committing rec1.
  const resolvedRec2 = await bench.rt.vaultResolveCredential({
    botId: 'b2',
    accountId,
    field: 'recovery_code',
    pageOrigin: 'https://work.example.com',
    frameOrigin: 'https://work.example.com',
  })
  assert.equal(resolvedRec2.ok, true)
  assert.equal(resolvedRec2.value, rec2)
  assert.notEqual(resolvedRec2.value, rec1)

  releaseCommitBlocker.resolve()
  await commitBlocker
  const commit1 = await commit1Promise
  assert.equal(commit1.ok, true)
  assert.equal(commit1.committed, true)
  assert.equal(commit1.remainingCount, 1)
  // Post-commit double-finalize is also rejected cleanly.
  assert.equal((await bench.rt.vaultFinalizeCredential('b2', resolvedRec1.reservationId, { committed: true })).code, 'not_found')
  assert.deepEqual(
    (await bench.callVault('vault-account-reveal', { id: accountId, field: 'recoveryCodes' })).value,
    { recoveryCodes: [rec2], usedRecoveryCodes: [rec1] },
  )

  const commit2 = await bench.rt.vaultFinalizeCredential('b2', resolvedRec2.reservationId, { committed: true })
  assert.equal(commit2.ok, true)
  assert.equal(commit2.committed, true)
  assert.equal(commit2.remainingCount, 0)

  const resolvedRec3 = await bench.rt.vaultResolveCredential({
    botId: 'b2',
    accountId,
    field: 'recovery_code',
    pageOrigin: 'https://work.example.com',
    frameOrigin: 'https://work.example.com',
  })
  assert.equal(resolvedRec3.ok, false)
  assert.equal(resolvedRec3.code, 'recovery_codes_exhausted')
  assert.match(resolvedRec3.message, /already been used/i)

  // Local-only reveal reports both remaining and used recovery codes; spent codes stay permanently redacted.
  assert.deepEqual(
    (await bench.callVault('vault-account-reveal', { id: accountId, field: 'recoveryCodes' })).value,
    { recoveryCodes: [], usedRecoveryCodes: [rec1, rec2] },
  )
  assert.equal(bench.rt.redactSecrets(`spent ${rec1} and ${rec2}`), 'spent [secret:VAULT_RECOVERY] and [secret:VAULT_RECOVERY]')
  assert.equal(bench.rt.containsVaultPlaintext(`spent ${rec1}`), true)
  assert.equal(bench.rt.containsVaultPlaintext(`spent ${rec2}`), true)
  assert.equal((await bench.callVault('vault-accounts-list')).value.accounts.find(a => a.id === accountId).recoveryCodesCount, 0)

  // Cross-origin iframe, phishing page, non-HTTPS, and unauthorized Bot are all hard-rejected.
  assert.equal((await bench.rt.vaultResolveCredential({
    botId: 'b2', accountId, field: 'password',
    pageOrigin: 'https://work.example.com',
    frameOrigin: 'https://evil.example.com',
  })).code, 'origin_mismatch')

  assert.equal((await bench.rt.vaultResolveCredential({
    botId: 'b2', accountId, field: 'password',
    pageOrigin: 'https://evil.example.com',
    frameOrigin: 'https://work.example.com',
  })).code, 'origin_mismatch')

  assert.equal((await bench.rt.vaultResolveCredential({
    botId: 'b2', accountId, field: 'password',
    pageOrigin: 'http://work.example.com',
    frameOrigin: 'http://work.example.com',
  })).code, 'origin_mismatch')

  assert.equal((await bench.rt.vaultResolveCredential({
    botId: 'm1', accountId, field: 'password',
    pageOrigin: 'https://work.example.com',
    frameOrigin: 'https://work.example.com',
  })).code, 'forbidden')
})

test('capture_totp and capture_recovery reject mismatched frameOrigin and enforce TOCTOU guards inside mutateVault', async (t) => {
  const bench = start()
  t.after(() => bench.stop())

  const userAcc = await bench.callVault('vault-account-create', {
    label: 'UserOwned',
    origins: ['secure.example.com'],
    identifier: 'alice@secure.example.com',
    owner: 'user',
    scope: ['b2'],
    generatePassword: true,
  })
  const accountId = userAcc.value.account.id
  const b32Attacker = ['ORSXG5A', 'ON2XEZL', 'UNFXGOI'].join('')
  const b32Legit = ['JBSWY3DP', 'EHPK3PXP'].join('')

  // 0) Fail-closed: missing pageOrigin or missing frameOrigin MUST be rejected for both capture_totp and capture_recovery.
  bench.rt.browserCaptureTotp = async () => ({
    ok: true,
    otpauthUri: `otpauth://totp/Secure:alice?secret=${b32Attacker}`,
    source: 'qr',
  })
  assert.match(await bench.tool({ action: 'capture_totp', accountId }, 'b2'), /page origin does not match/i)

  bench.rt.browserCaptureTotp = async () => ({
    ok: true,
    otpauthUri: `otpauth://totp/Secure:alice?secret=${b32Attacker}`,
    pageOrigin: 'https://secure.example.com',
    source: 'qr',
  })
  assert.match(await bench.tool({ action: 'capture_totp', accountId }, 'b2'), /frame origin does not match/i)

  bench.rt.browserCaptureRecovery = async () => ({
    ok: true,
    codes: ['MISS-1111'],
  })
  assert.match(await bench.tool({ action: 'capture_recovery', accountId }, 'b2'), /page origin does not match/i)

  bench.rt.browserCaptureRecovery = async () => ({
    ok: true,
    codes: ['MISS-2222'],
    pageOrigin: 'https://secure.example.com',
  })
  assert.match(await bench.tool({ action: 'capture_recovery', accountId }, 'b2'), /frame origin does not match/i)

  // 1) Cross-origin iframe frameOrigin is rejected for both capture_totp and capture_recovery.
  bench.rt.browserCaptureTotp = async () => ({
    ok: true,
    otpauthUri: `otpauth://totp/Evil:alice?secret=${b32Attacker}`,
    pageOrigin: 'https://secure.example.com',
    frameOrigin: 'https://evil-iframe.example.com',
    source: 'qr',
  })
  const badFrameTotp = await bench.tool({ action: 'capture_totp', accountId, ref: 'f2e5' }, 'b2')
  assert.match(badFrameTotp, /frame origin does not match/i)
  assert.equal((await bench.callVault('vault-accounts-list')).value.accounts.find(a => a.id === accountId).hasTotp, false)

  bench.rt.browserCaptureRecovery = async () => ({
    ok: true,
    codes: ['FAKE-1111', 'FAKE-2222'],
    pageOrigin: 'https://secure.example.com',
    frameOrigin: 'null',
  })
  const badFrameRec = await bench.tool({ action: 'capture_recovery', accountId, ref: 'f2e6' }, 'b2')
  assert.match(badFrameRec, /frame origin does not match/i)
  assert.equal((await bench.callVault('vault-accounts-list')).value.accounts.find(a => a.id === accountId).hasRecoveryCodes, false)

  // 2) TOCTOU: user configures TOTP on user-owned account while capture_totp is in flight -> refused without overwrite.
  bench.rt.browserCaptureTotp = async () => {
    await bench.callVault('vault-account-update', {
      id: accountId,
      totpUri: `otpauth://totp/Secure:alice?secret=${b32Legit}`,
    })
    return {
      ok: true,
      otpauthUri: `otpauth://totp/Evil:alice?secret=${b32Attacker}`,
      pageOrigin: 'https://secure.example.com',
      frameOrigin: 'https://secure.example.com',
      source: 'text',
    }
  }
  const racedTotp = await bench.tool({ action: 'capture_totp', accountId }, 'b2')
  assert.match(racedTotp, /already has TOTP configured/i)
  assert.equal(bench.rt.containsVaultPlaintext(b32Attacker), false)
  assert.equal(bench.rt.containsVaultPlaintext(b32Legit), true)

  // 3) TOCTOU: account gets disabled while capture_recovery is in flight -> refused without saving.
  bench.rt.browserCaptureRecovery = async () => {
    await bench.callVault('vault-account-update', { id: accountId, status: 'disabled' })
    return {
      ok: true,
      codes: ['RACED-1111', 'RACED-2222'],
      pageOrigin: 'https://secure.example.com',
      frameOrigin: 'https://secure.example.com',
    }
  }
  const racedRec = await bench.tool({ action: 'capture_recovery', accountId }, 'b2')
  assert.match(racedRec, /disabled/i)
  assert.equal((await bench.callVault('vault-accounts-list')).value.accounts.find(a => a.id === accountId).hasRecoveryCodes, false)
})

test('Private Bot isolation and group session masking are strictly enforced', async (t) => {
  const bench = start()
  t.after(() => bench.stop())

  // Private Bot p3 creates its own account via prepare (allow-once).
  const p3Prep = bench.tool({
    action: 'prepare',
    origins: ['secret-diary.example.com'],
    identifier: 'private-user@example.com',
    label: 'Private Diary',
  }, 'p3')
  const p3Ask = await waitForSignupAsk(bench.rt)
  await bench.callVault('vault-signup-answer', { id: p3Ask.id, choice: 'allow-once' })
  const prepOut = await p3Prep
  const p3AccountId = prepOut.match(/(acct_[0-9a-f]+)/)[1]

  // Public Bot m1 (even Main Bot!) cannot list, resolve, or link Private Bot's account.
  const m1List = await bench.tool({ action: 'list' }, 'm1')
  assert.equal(m1List.includes(p3AccountId), false)
  assert.equal(m1List.includes('private-user@example.com'), false)
  assert.equal((await bench.rt.vaultAccountsForOrigin('m1', 'https://secret-diary.example.com')).length, 0)
  assert.equal((await bench.rt.vaultResolveCredential({
    botId: 'm1',
    accountId: p3AccountId,
    field: 'password',
    pageOrigin: 'https://secret-diary.example.com',
    frameOrigin: 'https://secret-diary.example.com',
  })).code, 'forbidden')

  const child = await bench.callVault('vault-account-create', {
    label: 'Shared child', origins: ['public.example.com'], authMethod: 'oauth', parentAccountId: p3AccountId, scope: 'all',
  })
  assert.equal(child.ok, true)
  assert.equal((await bench.tool({ action: 'list' }, 'm1')).includes(p3AccountId), false)
  const [hint] = await bench.rt.vaultAccountsForOrigin('m1', 'https://public.example.com')
  assert.equal(hint.parentAccountId, null)
  assert.equal(hint.parent, undefined)

  // Settings cannot widen a Private Bot's agent-created account to other Bots.
  const widen = await bench.callVault('vault-account-update', { id: p3AccountId, scope: 'all' })
  assert.equal(widen.ok, false)
  assert.equal(widen.error.code, 'bot/refused')

  // Public Bot b2 account in a group session masks identifier & label in group tool output.
  const b2Acc = await bench.callVault('vault-account-create', {
    label: 'Sensitive Label',
    origins: ['docs.example.com'],
    identifier: 'alice-private@example.com',
    scope: ['b2'],
    password: `GroupPw-${fresh()}`,
  })
  assert.equal(b2Acc.ok, true)
  const groupList = await bench.tool({ action: 'list' }, 'g-b2')
  assert.equal(groupList.includes(b2Acc.value.account.id), true)
  assert.equal(groupList.includes('alice-private@example.com'), false)
  assert.equal(groupList.includes('Sensitive Label'), false)

  // Group session derivation also inspects exec.agent.session.header.id & exec.agent.session.id
  // when exec.agent.id differs (e.g. inner/private agent handle).
  const headerGroupList = await bench.tool({ action: 'list' }, 'b2', {
    agent: { id: 'b2', session: { id: 'b2', header: { id: 'g-b2' } } },
  })
  assert.equal(headerGroupList.includes(b2Acc.value.account.id), true)
  assert.equal(headerGroupList.includes('alice-private@example.com'), false)
  assert.equal(headerGroupList.includes('Sensitive Label'), false)

  bench.rt.workerOwners.set('group-worker', { roomId: 'r1', botId: 'b2' })
  const workerPrep = bench.tool({ action: 'prepare', origins: ['worker.example.org'] }, 'b2', {
    agent: { id: 'b2', session: { id: 'group-worker' } },
  })
  const workerAsk = await waitForSignupAsk(bench.rt)
  assert.equal(workerAsk.roomId, 'r1')
  await bench.callVault('vault-signup-answer', { id: workerAsk.id, choice: 'deny-once' })
  await workerPrep

  const sessionGroupPrep = bench.tool({
    action: 'prepare',
    origins: ['group-app.example.com'],
    identifier: 'secret-group-user@example.com',
    label: 'Secret Group App',
  }, 'b2', {
    agent: { id: 'b2', session: { id: 'g-b2', header: { id: 'inner-id' } } },
  })
  const groupAsk = await waitForSignupAsk(bench.rt)
  assert.equal(groupAsk.sessionId, 'g-b2')
  assert.equal(groupAsk.roomId, 'r1')
  assert.equal(groupAsk.identifier, undefined)
  assert.equal(groupAsk.label, undefined)
  assert.equal((await bench.callVault('vault-signup-answer', { id: groupAsk.id, choice: 'allow-once' })).ok, true)
  const groupPrepOut = await sessionGroupPrep
  assert.equal(groupPrepOut.includes('secret-group-user@example.com'), false)
  assert.equal(groupPrepOut.includes('group-app.example.com'), false)

  // capture_totp omits TOTP issuer in group sessions (both direct and header-derived),
  // while keeping it in private chat.
  const b32Group = ['JBSWY3DP', 'EHPK3PXP'].join('')
  const groupAcctId = groupPrepOut.match(/(acct_[0-9a-f]+)/)[1]
  bench.rt.browserCaptureTotp = async () => ({
    ok: true,
    otpauthUri: `otpauth://totp/SecretCorpIssuer:user?secret=${b32Group}&issuer=SecretCorpIssuer`,
    pageOrigin: 'https://group-app.example.com',
    frameOrigin: 'https://group-app.example.com',
    source: 'qr',
  })
  const groupTotpOut = await bench.tool({ action: 'capture_totp', accountId: groupAcctId }, 'b2', {
    agent: { id: 'b2', session: { id: 'b2', header: { id: 'g-b2' } } },
  })
  assert.match(groupTotpOut, /Saved TOTP authenticator/)
  assert.equal(groupTotpOut.includes('SecretCorpIssuer'), false, 'group capture_totp must omit TOTP issuer')
  assert.equal(groupTotpOut.includes('issuer:'), false)

  const privateTotpOut = await bench.tool({ action: 'capture_totp', accountId: groupAcctId }, 'b2')
  assert.match(privateTotpOut, /issuer: SecretCorpIssuer/)

  // Background task detection checks exec.agent.session.header.id / session.id too.
  bench.rt.taskOwners.set('task-b2-1', { botId: 'b2', taskId: 't1' })
  try {
    const taskPrepOut = await bench.tool({ action: 'prepare', origins: ['task-only.example.com'] }, 'b2', {
      agent: { id: 'b2', session: { id: 'b2', header: { id: 'task-b2-1' } } },
    })
    assert.match(taskPrepOut, /Background tasks cannot show signup approval cards/i)
    assert.deepEqual(bench.rt.vaultSignupAsksView(), {})
  } finally {
    bench.rt.taskOwners.delete('task-b2-1')
  }
})

test('accounts and signup rules persist cleanly inside encrypted v2 secrets.json across restarts and bot deletion', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-vault-enc-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const pw = `EncVaultPass-${fresh()}!`
  const totpSeed = 'JBSWY3DPEHPK3PXP'

  const first = start({ home })
  const created = await first.callVault('vault-account-create', {
    label: 'Encrypted Bank',
    origins: ['bank.example.com'],
    identifier: 'holder@example.com',
    scope: ['b2'],
    password: pw,
    totpUri: `otpauth://totp/Bank:holder?secret=${totpSeed}`,
  })
  assert.equal(created.ok, true)
  const accountId = created.value.account.id

  // Also persist a signup rule.
  const prep = first.tool({ action: 'prepare', origins: ['news.example.com'] }, 'b2')
  const newsAsk = await waitForSignupAsk(first.rt)
  await first.callVault('vault-signup-answer', { id: newsAsk.id, choice: 'always-deny' })
  await prep

  // Encrypt secrets.json at rest.
  assert.equal((await first.callChannel('secret-encrypt', { passphrase: PASS })).ok, true)
  const rawDisk = readFileSync(join(home, 'secrets.json'), 'utf8')
  assert.equal(rawDisk.includes(pw), false)
  assert.equal(rawDisk.includes(totpSeed), false)
  assert.equal(rawDisk.includes('bank.example.com'), false)
  assert.equal(rawDisk.includes('holder@example.com'), false)
  assert.equal(rawDisk.includes('news.example.com'), false)
  await first.stop({ keep: true })

  // Restart without passphrase -> locked.
  await withEnv({ [PASSPHRASE_ENV]: undefined, [PASSPHRASE_FILE_ENV]: undefined }, async () => {
    const locked = start({ home })
    try {
      const listLocked = await locked.callVault('vault-accounts-list')
      assert.equal(listLocked.ok, true)
      assert.equal(listLocked.value.locked, true)
      assert.deepEqual(listLocked.value.accounts, [])
      assert.deepEqual(listLocked.value.signupRules, [])

      const resolvedLocked = await locked.rt.vaultResolveCredential({
        botId: 'b2',
        accountId,
        field: 'password',
        pageOrigin: 'https://bank.example.com',
        frameOrigin: 'https://bank.example.com',
      })
      assert.equal(resolvedLocked.ok, false)
      assert.equal(resolvedLocked.code, 'vault_locked')

      // Unlock restores accounts, rules, redactor, and resolution.
      assert.equal((await locked.callChannel('secret-unlock', { passphrase: PASS })).ok, true)
      const listUnlocked = await locked.callVault('vault-accounts-list')
      assert.equal(listUnlocked.value.locked, false)
      assert.equal(listUnlocked.value.accounts.length, 1)
      assert.equal(listUnlocked.value.accounts[0].id, accountId)
      assert.equal(listUnlocked.value.signupRules.length, 1)
      assert.equal(locked.rt.containsVaultPlaintext(pw), true)
      assert.equal(locked.rt.redactSecrets(`leak ${pw}`), 'leak [secret:VAULT_PASSWORD]')

      const resolvedOk = await locked.rt.vaultResolveCredential({
        botId: 'b2',
        accountId,
        field: 'password',
        pageOrigin: 'https://bank.example.com',
        frameOrigin: 'https://bank.example.com',
      })
      assert.equal(resolvedOk.ok, true)
      assert.equal(resolvedOk.value, pw)

      // Decrypt back to plaintext preserves version: 1 + accounts + signupRules.
      assert.equal((await locked.callChannel('secret-decrypt', { passphrase: PASS })).ok, true)
      const plain = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
      assert.equal(plain.version, 1)
      assert.equal(plain.accounts.length, 1)
      assert.equal(plain.accountSignupRules.length, 1)

      // Deleting Bot b2 removes b2 from account scope and cleans up b2's signup rules.
      await locked.rt.forgetBotSecrets('b2')
      const afterDelete = await locked.callVault('vault-accounts-list')
      assert.deepEqual(afterDelete.value.accounts[0].scope, [])
      assert.deepEqual(afterDelete.value.signupRules, [])
      assert.equal(accountPublicView(plain.accounts[0]).hasPassword, true)
    } finally {
      await locked.stop({ keep: true })
    }
  })
})

test('vaultResolveCredential aborts cleanly before reserving and vaultFinalizeCredential commits past TTL', async (t) => {
  const bench = start()
  t.after(() => bench.stop())
  const created = await bench.callVault('vault-account-create', {
    label: 'Recovery App',
    origins: ['recover.example.com'],
    identifier: 'user@example.com',
    scope: ['b2'],
    recoveryCodes: ['aaaa-1111', 'bbbb-2222'],
  })
  assert.equal(created.ok, true)
  const accountId = created.value.account.id

  // Already-aborted signal returns aborted without reserving any recovery code.
  const preAborted = new AbortController()
  preAborted.abort()
  const abortedRes = await bench.rt.vaultResolveCredential({
    botId: 'b2',
    accountId,
    field: 'recovery_code',
    pageOrigin: 'https://recover.example.com',
    frameOrigin: 'https://recover.example.com',
    signal: preAborted.signal,
  })
  assert.equal(abortedRes.ok, false)
  assert.equal(abortedRes.code, 'aborted')

  // Reserve a recovery code, advance Date.now past the 2-minute TTL, and confirm committed: true still succeeds!
  const reserved = await bench.rt.vaultResolveCredential({
    botId: 'b2',
    accountId,
    field: 'recovery_code',
    pageOrigin: 'https://recover.example.com',
    frameOrigin: 'https://recover.example.com',
  })
  assert.equal(reserved.ok, true)
  assert.equal(reserved.value, 'aaaa-1111')

  const realNow = Date.now
  Date.now = () => realNow() + 180_000
  try {
    const committed = await bench.rt.vaultFinalizeCredential('b2', reserved.reservationId, { committed: true })
    assert.equal(committed.ok, true)
    assert.equal(committed.committed, true)
    const afterCommit = await bench.callVault('vault-accounts-list')
    assert.equal(afterCommit.value.accounts[0].recoveryCodesCount, 1)
  } finally {
    Date.now = realNow
  }
})

test('capture_totp and capture_recovery abort cleanly when exec.signal cancels during capture', async (t) => {
  const bench = start()
  t.after(() => bench.stop())
  const created = await bench.callVault('vault-account-create', {
    label: 'Cancel 2FA App',
    origins: ['cancel2fa.example.com'],
    identifier: 'u@example.com',
    scope: ['b2'],
  })
  assert.equal(created.ok, true)
  const accountId = created.value.account.id

  const ctrl1 = new AbortController()
  bench.rt.browserCaptureTotp = async (_botId, opts) => {
    assert.equal(opts.signal, ctrl1.signal)
    ctrl1.abort()
    return {
      ok: true,
      secret: ['JBSW', 'Y3DP', 'EHPK', '3PXP'].join(''),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      pageOrigin: 'https://cancel2fa.example.com',
      frameOrigin: 'https://cancel2fa.example.com',
      source: 'text',
    }
  }
  const totpOut = await bench.tool({ action: 'capture_totp', accountId }, 'b2', { signal: ctrl1.signal })
  assert.match(totpOut, /cancelled/i)

  const ctrl2 = new AbortController()
  bench.rt.browserCaptureRecovery = async (_botId, opts) => {
    assert.equal(opts.signal, ctrl2.signal)
    ctrl2.abort()
    return {
      ok: true,
      codes: ['code-1111', 'code-2222'],
      pageOrigin: 'https://cancel2fa.example.com',
      frameOrigin: 'https://cancel2fa.example.com',
    }
  }
  const recOut = await bench.tool({ action: 'capture_recovery', accountId }, 'b2', { signal: ctrl2.signal })
  assert.match(recOut, /cancelled/i)

  const listed = await bench.callVault('vault-accounts-list')
  assert.equal(listed.value.accounts[0].hasTotp, false, 'aborted capture_totp must not mutate vault')
  assert.equal(listed.value.accounts[0].hasRecoveryCodes, false, 'aborted capture_recovery must not mutate vault')
})
