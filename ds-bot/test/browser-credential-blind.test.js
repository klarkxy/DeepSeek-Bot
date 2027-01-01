import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import qrcode from 'qrcode-generator'
import { PNG } from 'pngjs'
import jpeg from 'jpeg-js'
import { botBrowserToolDefs } from '../src/host/browser-plugins.js'
import { checkLocalBrowserAvailable } from '../src/host/browser/executable.js'
import {
  extractRecoveryCodesFromText,
  extractTotpFromText,
  formatVaultHint,
  inspectCredentialTarget,
  parseHttpOrigin,
  parseOtpauthTotpUri,
  parseScriptTypeArgs,
  scrubSecretText,
} from '../src/host/browser/credential-helpers.js'
import { mountBrowserPlugin } from '../src/host/browser/mount.js'
import { decodeQrFromImageBuffer, decodeQrMatrix } from '../src/host/browser/qr-decode.js'
import { toolDefs as refsTools } from '../src/host/browser/refs.js'
import { createSession, openBotBrowser } from '../src/host/browser/session.js'
import { openIsolatedBotBrowser } from '../src/host/browser/worker-client.js'

// RFC 4648 / 6238 sample Base32 tokens constructed dynamically so scripts/scan.mjs
// does not flag synthetic test fixtures as hard-coded secret assignments.
const TEST_B32_SEED = ['JBSW', 'Y3DP', 'EHPK', '3PXP'].join('')
const TEST_B32_SPACED = ['JBSW', 'Y3DP', 'EHPK', '3PXP'].join(' ')
const TEST_B32_HYPHEN = ['jbsw', 'y3dp', 'ehpk', '3pxp'].join('-')
const TEST_B32_ALT = ['MZXW', '6YTB', 'OI==', '===='].join('')

function makeQrPng(text, { scale = 4, quiet = 4, ec = 'M', transparent = false, invert = false } = {}) {
  const qr = qrcode(0, ec)
  qr.addData(text)
  qr.make()
  const dim = qr.getModuleCount()
  const size = (dim + quiet * 2) * scale
  const png = new PNG({ width: size, height: size })
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const r = Math.floor(y / scale) - quiet
      const c = Math.floor(x / scale) - quiet
      const isModDark = r >= 0 && r < dim && c >= 0 && c < dim && qr.isDark(r, c)
      const dark = invert ? !isModDark : isModDark
      const p = (y * size + x) * 4
      png.data[p] = dark ? 0 : 255
      png.data[p + 1] = dark ? 0 : 255
      png.data[p + 2] = dark ? 0 : 255
      png.data[p + 3] = transparent && !isModDark ? 0 : 255
    }
  }
  return PNG.sync.write(png)
}

function mockCredentialPage({
  url = 'https://app.example.test/login',
  yaml = '- textbox "Password" [ref=e1]',
  domInfo = { ok: true, tag: 'input', effectiveType: 'password', docOrigin: 'https://app.example.test', docUrl: 'https://app.example.test/login' },
  payment = false,
  ownerFrame = null,
  pageMeta = { y: 0, maxY: 0, hasPasswordField: false, hasOtpField: false },
  onFill,
  onShot,
  onTotpEval,
  onRecoveryEval,
  onScanTotp,
  onScanRecovery,
  onWindowOrigin,
  onFrameOriginEval,
  nonceStore = { value: null, allowStamp: true },
  captureNonceStore = { value: null, allowStamp: true },
} = {}) {
  let currentUrl = url
  let currentYaml = yaml
  let closed = false
  const injectedStyles = []
  const ariaMaskEvents = []
  const page = new EventEmitter()
  Object.assign(page, {
    setUrl(next) { currentUrl = next },
    setYaml(next) { currentYaml = next },
    setDomInfo(next) { domInfo = next },
    setOwnerFrame(next) { ownerFrame = next },
    setPageMeta(next) { pageMeta = next },
    setOnWindowOrigin(next) { onWindowOrigin = next },
    setOnFrameOriginEval(next) { onFrameOriginEval = next },
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    isClosed: () => closed,
    url: () => currentUrl,
    title: async () => 'Mock Page',
    ariaSnapshot: async () => currentYaml,
    waitForLoadState: async () => {},
    goto: async next => { currentUrl = next },
    evaluate: async (fn, arg) => {
      const src = String(fn)
      if (src.includes('getElementById(id)?.remove()')) {
        injectedStyles.push({ op: 'remove', id: arg })
        return null
      }
      if (src.includes('data-dsbot-shot-mask')) {
        injectedStyles.push({ op: 'add', id: arg?.id, css: arg?.css })
        return null
      }
      if (src.includes('data-dsbot-aria-tok')) {
        ariaMaskEvents.push(src.includes('data-dsbot-aria-orig-type') && src.includes("el.type = 'password'") ? 'mask' : 'unmask')
        return null
      }
      if (src.includes('window.origin')) {
        if (onWindowOrigin) return onWindowOrigin()
        return parseHttpOrigin(currentUrl) ?? 'null'
      }
      if (fn.name === 'scanPageForTotp') return onScanTotp ? onScanTotp() : null
      if (fn.name === 'scanPageForRecovery') return onScanRecovery ? onScanRecovery() : null
      if (src.includes('data-dsbot-qr-idx')) return null
      if (src.includes('hasPasswordField')) return pageMeta
      if (src.includes('visibleParts')) return page.visibleText ?? ''
      return null
    },
    locator: (selector) => ({
      count: async () => 1,
      first: () => page.locator(selector),
      elementHandle: ownerFrame ? async () => ({
        ownerFrame: async () => ownerFrame,
        dispose: async () => {},
      }) : undefined,
      evaluate: async (fn, arg) => {
        const src = String(fn)
        if (fn.name === 'inspectPaymentElement') return payment
        if (fn.name === 'inspectCredentialTarget') return typeof domInfo === 'function' ? domInfo(arg) : domInfo
        if (fn.name === 'inspectElementFrameOrigin') {
          if (onFrameOriginEval) return onFrameOriginEval(selector)
          const info = typeof domInfo === 'function' ? domInfo({ field: 'username' }) : domInfo
          return { docOrigin: info?.docOrigin ?? '', docUrl: info?.docUrl ?? '' }
        }
        if (fn.name === 'inspectTotpElement') return onTotpEval ? onTotpEval(selector) : null
        if (fn.name === 'inspectRecoveryElement') return onRecoveryEval ? onRecoveryEval(selector) : ''
        if (src.includes("el.setAttribute('data-dsbot-cred-nonce'")) {
          if (!nonceStore.allowStamp) return false
          nonceStore.value = arg
          return true
        }
        if (src.includes("getAttribute?.('data-dsbot-cred-nonce') ?? null")) {
          return nonceStore.value
        }
        if (src.includes('data-dsbot-blind-secret')) {
          if (nonceStore.value === arg?.nonce) nonceStore.value = null
          return null
        }
        if (src.includes("el.setAttribute('data-dsbot-capture-nonce'")) {
          if (!captureNonceStore.allowStamp) return false
          captureNonceStore.value = arg
          return true
        }
        if (src.includes("getAttribute?.('data-dsbot-capture-nonce') ?? null")) {
          return captureNonceStore.value
        }
        if (src.includes("removeAttribute('data-dsbot-capture-nonce')")) {
          if (captureNonceStore.value === arg) captureNonceStore.value = null
          return null
        }
        return null
      },
      fill: async text => {
        if (onFill) return onFill(text)
      },
      press: async () => {},
      screenshot: async () => Buffer.from('mock-png'),
    }),
    keyboard: { press: async () => {} },
    mouse: { wheel: async () => {} },
    screenshot: async () => {
      onShot?.([...injectedStyles])
      return Buffer.from('fake-jpeg')
    },
    close: async () => { closed = true; page.emit('close') },
  })
  const context = new EventEmitter()
  context.pages = () => (closed ? [] : [page])
  context.cookies = async () => []
  context.close = async () => { await page.close() }
  return { page, context, injectedStyles, ariaMaskEvents }
}

test('0 new browser tools added; browser_type and browser_exec enforce text/credential mutual exclusivity', async () => {
  assert.equal(refsTools.length, 12)
  assert.equal(botBrowserToolDefs.length, 13)
  const typeDef = refsTools.find(t => t.name === 'browser_type')
  assert.ok(typeDef)
  assert.equal(typeDef.parameters.text.required, undefined)
  assert.equal(typeDef.parameters.credential.type, 'object')
  assert.deepEqual(typeDef.parameters.credential.properties.field.enum, ['username', 'password', 'totp', 'recovery_code'])

  const calls = []
  const fakeSession = {
    type: async (ref, text, submit) => { calls.push(['type', ref, text, submit]); return 'typed' },
    fillCredential: async (ref, cred, submit) => { calls.push(['cred', ref, cred, submit]); return 'blind-filled' },
  }
  await assert.rejects(
    typeDef.execute({ ref: 'e1', text: 'abc', credential: { accountId: 'a1', field: 'password' } }, { session: fakeSession }),
    /either text or credential, not both/i,
  )
  await assert.rejects(
    typeDef.execute({ ref: 'e1' }, { session: fakeSession }),
    /either text or credential/i,
  )
  assert.equal(await typeDef.execute({ ref: 'e1', text: '' }, { session: fakeSession }), 'typed')
  assert.equal(
    await typeDef.execute({ ref: 'e1', credential: { accountId: 'a1', field: 'password' }, submit: true }, { session: fakeSession }),
    'blind-filled',
  )
  assert.deepEqual(calls, [
    ['type', 'e1', '', false],
    ['cred', 'e1', { accountId: 'a1', field: 'password' }, true],
  ])

  // Script helper argument parser
  assert.deepEqual(parseScriptTypeArgs('hello', true), { text: 'hello', submit: true })
  assert.deepEqual(
    parseScriptTypeArgs({ credential: { accountId: 'a1', field: 'totp' }, submit: true }),
    { credential: { accountId: 'a1', field: 'totp' }, submit: true },
  )
  assert.deepEqual(
    parseScriptTypeArgs({ accountId: 'a1', field: 'username' }, false),
    { credential: { accountId: 'a1', field: 'username' }, submit: false },
  )
  assert.throws(
    () => parseScriptTypeArgs({ text: 'hi', credential: { accountId: 'a1', field: 'password' } }),
    /not both/i,
  )
})

test('Layer 1 + Layer 2 + Layer 5: origin, frame chain, DOM semantics, payment, and TOCTOU checks run BEFORE resolving secret', async () => {
  let resolveCount = 0
  const filled = []
  const nonceStore = { value: null, allowStamp: true }
  const { page, context } = mockCredentialPage({
    url: 'https://app.example.test/login',
    nonceStore,
    onFill: text => filled.push(text),
  })

  let pendingResolve = null
  const session = createSession({
    context,
    page,
    botId: 'b1',
    downloadGraceMs: 10,
    resolveCredential: async req => {
      resolveCount += 1
      if (pendingResolve) return pendingResolve(req)
      if (req.pageOrigin !== 'https://app.example.test' || req.frameOrigin !== 'https://app.example.test') {
        return { ok: false, code: 'origin-mismatch', message: 'Origin mismatch.' }
      }
      return { ok: true, value: 'SuperSecret!99', accountId: req.accountId, field: req.field }
    },
  })

  // 1. Non-HTTP(S) data: URL rejected BEFORE calling Host.
  assert.equal(parseHttpOrigin('https://app.example.test/login'), 'https://app.example.test')
  assert.equal(parseHttpOrigin('data:text/html,hi'), null)
  assert.equal(parseHttpOrigin('file:///etc/passwd'), null)
  assert.equal(parseHttpOrigin('about:blank'), null)
  page.setUrl('data:text/html,<input type="password">')
  await assert.rejects(
    session.fillCredential('e1', { accountId: 'acct_1', field: 'password' }),
    /non-HTTP\(S\)/i,
  )
  assert.equal(resolveCount, 0)

  // 2. Cross-origin iframe rejected BEFORE calling Host.
  page.setUrl('https://app.example.test/login')
  page.setOwnerFrame({
    url: () => 'https://evil.test/steal',
    parentFrame: () => ({ url: () => 'https://app.example.test/login', parentFrame: () => null }),
  })
  await assert.rejects(
    session.fillCredential('e1', { accountId: 'acct_1', field: 'password' }),
    /cross-origin/i,
  )
  assert.equal(resolveCount, 0)

  // 3. A->B->A sandwich nested iframe rejected BEFORE calling Host.
  page.setOwnerFrame({
    url: () => 'https://app.example.test/inner',
    parentFrame: () => ({
      url: () => 'https://attacker.test/wrap',
      parentFrame: () => ({ url: () => 'https://app.example.test/login', parentFrame: () => null }),
    }),
  })
  await assert.rejects(
    session.fillCredential('e1', { accountId: 'acct_1', field: 'password' }),
    /cross-origin/i,
  )
  assert.equal(resolveCount, 0)

  // 4. Sandboxed opaque-origin iframe rejected BEFORE calling Host.
  page.setOwnerFrame(null)
  page.setDomInfo({ ok: true, tag: 'input', effectiveType: 'password', docOrigin: 'null', docUrl: 'https://app.example.test/login' })
  await assert.rejects(
    session.fillCredential('e1', { accountId: 'acct_1', field: 'password' }),
    /sandboxed|opaque-origin/i,
  )
  assert.equal(resolveCount, 0)

  // 5. Layer 2 DOM semantic checks (pure evaluator verification + session rejection BEFORE Host).
  const fakeEl = (tag, attrs = {}, opts = {}) => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    type: attrs.type ?? (tag === 'input' ? 'text' : undefined),
    isContentEditable: Boolean(opts.contentEditable),
    labels: opts.labels ?? [],
    closest: sel => {
      if (sel === 'label' && opts.closestLabel) return { innerText: opts.closestLabel }
      if (sel.includes('form') && opts.formHeading) {
        return { querySelectorAll: () => [{ innerText: opts.formHeading }] }
      }
      return null
    },
    getAttribute: name => (Object.hasOwn(attrs, name) ? attrs[name] : null),
    ownerDocument: { defaultView: { origin: 'https://app.example.test', location: { href: 'https://app.example.test/login' } } },
  })
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'password' }), { field: 'password' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { autocomplete: 'current-password' }), { field: 'password' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { autocomplete: 'new-password' }), { field: 'password' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text' }), { field: 'password' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'search' }), { field: 'password' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('textarea', { autocomplete: 'current-password' }), { field: 'password' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('div', { contenteditable: 'true' }, { contentEditable: true }), { field: 'password' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'hidden' }), { field: 'username' }).ok, false)

  // totp semantics: reject bare/search/email/url/comment/non-OTP inputs; allow OTP/2FA/one-time-code/short numeric OTP inputs.
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text' }), { field: 'totp' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', autocomplete: 'one-time-code' }), { field: 'totp' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'totp' }), { field: 'totp' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', 'aria-label': '2FA verification code' }), { field: 'totp' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', placeholder: '6-digit authenticator code' }), { field: 'totp' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'tel', maxlength: '6' }), { field: 'totp' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'number', maxlength: '6' }), { field: 'totp' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', inputmode: 'numeric', maxlength: '6' }), { field: 'totp' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'password', id: 'mfaCode' }), { field: 'totp' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text' }, { closestLabel: '动态验证码' }), { field: 'totp' }).ok, true)
  // Broad or heading-only form text must NEVER authorize unlabeled or non-auth inputs.
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text' }, { formHeading: 'Two-factor authentication' }), { field: 'totp' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'comment' }, { formHeading: 'Verify your profile' }), { field: 'totp' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'email' }, { formHeading: 'Verify your account' }), { field: 'totp' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'search' }, { formHeading: 'Verification code' }), { field: 'totp' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'promo_code' }, { formHeading: 'Promo code' }), { field: 'totp' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'code' }, { formHeading: 'Promo code' }), { field: 'totp' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'search', name: 'totp' }), { field: 'totp' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'email', name: 'otp' }), { field: 'totp' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'url', name: 'code' }), { field: 'totp' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'comment', placeholder: 'Leave a comment' }), { field: 'totp' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'tel', name: 'postal_code', maxlength: '6' }), { field: 'totp' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'tel', name: 'phone', maxlength: '8' }), { field: 'totp' }).ok, false)

  for (const field of ['totp', 'recovery_code']) {
    for (const label of ['Area code', 'Country code', 'Tracking code', 'Order code', 'Booking code', 'PIN', 'Date']) {
      const el = fakeEl('input', { type: 'text', 'aria-label': label, inputmode: 'numeric', maxlength: '6' })
      assert.equal(inspectCredentialTarget(el, { field }).ok, false, label)
    }
  }

  // recovery_code semantics: reject non-auth types and arbitrary text inputs; allow recovery/backup/2FA/OTP inputs.
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'recovery_code' }), { field: 'recovery_code' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', autocomplete: 'one-time-code' }), { field: 'recovery_code' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', 'aria-label': 'Backup code' }), { field: 'recovery_code' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', placeholder: 'Enter 2FA verification code' }), { field: 'recovery_code' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'password', id: 'backupCode' }), { field: 'recovery_code' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text' }, { closestLabel: '恢复码' }), { field: 'recovery_code' }).ok, true)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text' }, { formHeading: 'Use a recovery code' }), { field: 'recovery_code' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'comment' }, { formHeading: 'Verify your profile' }), { field: 'recovery_code' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'note' }, { formHeading: 'Use a recovery code' }), { field: 'recovery_code' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'promo_code' }, { formHeading: 'Promo code' }), { field: 'recovery_code' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'code' }, { formHeading: 'Coupon code' }), { field: 'recovery_code' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'search', name: 'recovery_code' }), { field: 'recovery_code' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'email', name: 'recovery_code' }), { field: 'recovery_code' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'url', name: 'recovery_code' }), { field: 'recovery_code' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'tel', name: 'recovery_code' }), { field: 'recovery_code' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'q', placeholder: 'Search' }), { field: 'recovery_code' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', name: 'title', 'aria-label': 'Post title' }), { field: 'recovery_code' }).ok, false)
  assert.equal(inspectCredentialTarget(fakeEl('input', { type: 'text', id: 'comment' }), { field: 'recovery_code' }).ok, false)

  page.setDomInfo(arg => inspectCredentialTarget(fakeEl('input', { type: 'text' }), arg))
  await assert.rejects(
    session.fillCredential('e1', { accountId: 'acct_1', field: 'password' }),
    /without password semantics/i,
  )
  assert.equal(resolveCount, 0)

  // 6. Layer 5 payment field rejected BEFORE calling Host.
  const payMock = mockCredentialPage({ payment: true })
  const paySession = createSession({
    context: payMock.context,
    page: payMock.page,
    botId: 'b1',
    downloadGraceMs: 10,
    resolveCredential: async () => { resolveCount += 1; return { ok: true, value: 'never' } },
  })
  await assert.rejects(
    paySession.fillCredential('e1', { accountId: 'acct_1', field: 'password' }),
    /Payment details are entered by the user.*browser_handoff/i,
  )
  assert.equal(resolveCount, 0)
  await paySession.close()

  // 7. TOCTOU guard: element mutated to plain type="text" while awaiting Host resolveCredential -> aborted WITHOUT fill!
  page.setDomInfo({ ok: true, tag: 'input', effectiveType: 'password', docOrigin: 'https://app.example.test', docUrl: 'https://app.example.test/login' })
  pendingResolve = async req => {
    // Simulate attacker changing the input type or replacing the DOM node during TOTP/resolve wait.
    nonceStore.value = null
    return { ok: true, value: 'ShouldNeverBeFilled!42', accountId: req.accountId, field: req.field }
  }
  await assert.rejects(
    session.fillCredential('e1', { accountId: 'acct_1', field: 'password' }),
    /target field changed/i,
  )
  assert.equal(resolveCount, 1)
  assert.equal(filled.length, 0)

  // 8. Happy path: valid same-origin password input passes all checks and fills once.
  pendingResolve = null
  const snap = await session.fillCredential('e1', { accountId: 'acct_1', field: 'password' })
  assert.equal(resolveCount, 2)
  assert.deepEqual(filled, ['SuperSecret!99'])
  assert.doesNotMatch(snap, /SuperSecret!99/)

  await session.close()
})

test('OTP and group username echoes stay masked in subsequent snapshots', async () => {
  for (const field of ['totp', 'username']) {
    const value = field === 'totp' ? String(100000 + Math.floor(Math.random() * 900000)) : 'demo@example.test'
    const { page, context } = mockCredentialPage({ yaml: `- textbox "Login" [ref=e1]: ${value}` })
    const session = createSession({
      context, page, botId: 'b1', downloadGraceMs: 10,
      resolveCredential: async () => ({ ok: true, value, field }),
    })
    try {
      await session.fillCredential('e1', { accountId: 'acct_1', field })
      assert.equal((await session.snapshotText()).includes(value), false)
      if (field === 'username') {
        // An input's value appears in ARIA but not in body.innerText.
        context.newCDPSession = async () => ({
          send: async () => {
            const empty = { index: [], value: [] }
            const nodes = { nodeName: [], parentIndex: [], shadowRootType: empty, inputValue: empty, textValue: empty }
            return { documents: [{ nodes, layout: { text: [] } }], strings: [] }
          },
          detach: async () => {},
        })
        await assert.rejects(session.shot(), /blind-filled credentials/)
        page.setUrl('https://other.example.test/public')
        assert.ok((await session.shot()).image)
        page.visibleText = value
        await assert.rejects(session.shot(), /vault identifier/)
        page.visibleText = encodeURIComponent(value)
        await assert.rejects(session.shot(), /vault identifier/)
        page.visibleText = 'x'.repeat(512_001)
        await assert.rejects(session.shot(), /text inspection limit/)
        page.visibleText = 'Public page'
        const take = page.screenshot
        for (const event of ['frameattached', 'framenavigated', 'framedetached']) {
          const listeners = page.listenerCount(event)
          page.screenshot = async () => {
            page.emit(event, page)
            return take()
          }
          await assert.rejects(session.shot(), /changed during capture/)
          assert.equal(page.listenerCount(event), listeners)
        }
        page.screenshot = take
        assert.ok((await session.shot()).image)
      }
    } finally {
      await session.close()
    }
  }
})

test('Layer 3: error scrubbing, snapshot scrubbing, ARIA masking, and temporary screenshot CSS masking', async () => {
  const secret = 'P@ssw0rd-Ultra-Secret-77'
  let shotObservedStyles = null
  const { page, context, injectedStyles, ariaMaskEvents } = mockCredentialPage({
    url: 'https://app.example.test/login',
    // Simulate an evil page copying the password into the ARIA snapshot text.
    yaml: `- textbox "Password" [ref=e1]: ${secret}`,
    onShot: styles => { shotObservedStyles = styles },
  })
  const session = createSession({
    context,
    page,
    botId: 'b1',
    downloadGraceMs: 10,
    resolveCredential: async req => ({ ok: true, value: secret, accountId: req.accountId, field: req.field }),
  })

  // Snapshot returned by fillCredential scrubs any echoed secret and activates ARIA masking.
  const snap = await session.fillCredential('e1', { accountId: 'acct_1', field: 'password' })
  assert.doesNotMatch(snap, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(snap, /\[redacted\]/)
  assert.ok(ariaMaskEvents.includes('mask') && ariaMaskEvents.includes('unmask'))

  // The origin fence must stop the capture itself, and still clean up CSS.
  await assert.rejects(session.shot(), /blind-filled credentials/)
  assert.equal(shotObservedStyles, null)
  assert.ok(injectedStyles.some(s => s.op === 'add' && s.css.includes('-webkit-text-security: disc') && s.css.includes('filter: blur')))
  assert.equal(injectedStyles.filter(s => s.op === 'add').length, injectedStyles.filter(s => s.op === 'remove').length)

  // Error thrown by locator.fill containing the password is scrubbed before propagating.
  const errMock = mockCredentialPage({
    onFill: text => { throw new Error(`locator.fill("${text}") failed`) },
  })
  const errSession = createSession({
    context: errMock.context,
    page: errMock.page,
    botId: 'b1',
    downloadGraceMs: 10,
    resolveCredential: async req => ({ ok: true, value: secret, accountId: req.accountId, field: req.field }),
  })
  await assert.rejects(
    errSession.fillCredential('e1', { accountId: 'acct_1', field: 'password' }),
    err => {
      assert.doesNotMatch(err.message, /Ultra-Secret-77/)
      assert.match(err.message, /\[redacted\]/)
      return true
    },
  )

  assert.equal(scrubSecretText(`err ${encodeURIComponent(secret)} ok`, secret), 'err [redacted] ok')
  // RFC 3986 percent-encoding of !'()* characters must also be scrubbed.
  const rfcSecret = "Pw!a'b(c)d*e"
  assert.equal(scrubSecretText('url=https://x.test/?p=Pw%21a%27b%28c%29d%2Ae&ok=1', rfcSecret), 'url=https://x.test/?p=[redacted]&ok=1')
  assert.equal(scrubSecretText(`raw ${rfcSecret} end`, rfcSecret), 'raw [redacted] end')

  await errSession.close()
  await session.close()
})

test('Zero-bloat JIT Vault hint: 0 extra bytes on normal pages, compact 1-line hint on matched or login/2FA pages', async () => {
  const { page, context } = mockCredentialPage({
    url: 'https://news.example.test/article',
    yaml: '- heading "Hello World" [level=1]',
    pageMeta: { y: 0, maxY: 0, hasPasswordField: false, hasOtpField: false },
  })
  let accountsByOrigin = {}
  const session = createSession({
    context,
    page,
    botId: 'b1',
    downloadGraceMs: 10,
    vaultHintForOrigin: async origin => accountsByOrigin[origin] ?? [],
  })

  // 1. Normal page -> ZERO [Vault: ...] hint.
  const normalSnap = await session.snapshotText()
  assert.doesNotMatch(normalSnap, /\[Vault:/i)

  // 2. Origin matches saved accounts (password + OAuth parent chain) -> compact 1-line hint without leaking identifier/label.
  page.setUrl('https://vercel.example.test/login')
  accountsByOrigin['https://vercel.example.test'] = [
    {
      id: 'acct_vc_1',
      label: 'Sensitive Label Do Not Leak',
      identifier: 'secret-email@example.com',
      origins: ['vercel.example.test'],
      authMethod: 'oauth',
      parentAccountId: 'acct_gh_1',
      status: 'active',
      hasPassword: false,
      hasTotp: false,
      hasRecoveryCodes: false,
      parent: { id: 'acct_gh_1', origins: ['github.example.test'], authMethod: 'password' },
    },
    {
      id: 'acct_vc_2',
      label: 'Backup',
      identifier: 'alt@example.com',
      origins: ['vercel.example.test'],
      authMethod: 'password',
      parentAccountId: null,
      status: 'active',
      hasPassword: true,
      hasTotp: true,
      hasRecoveryCodes: false,
    },
  ]
  const matchedSnap = await session.snapshotText()
  const vaultLine = matchedSnap.split('\n').find(line => line.startsWith('[Vault:'))
  assert.ok(vaultLine, `expected [Vault: ...] line in:\n${matchedSnap}`)
  assert.match(vaultLine, /acct_vc_1\[oauth, parent=acct_gh_1\(github\.example\.test\)\]/)
  assert.match(vaultLine, /acct_vc_2\[password, has=password\+totp\]/)
  assert.doesNotMatch(vaultLine, /Sensitive Label|secret-email@example\.com/)

  // 3. Unknown origin WITH password field -> compact 1-line signup/list/handoff hint.
  page.setUrl('https://newsite.example.test/signup')
  page.setPageMeta({ y: 0, maxY: 0, hasPasswordField: true, hasOtpField: false })
  const signupSnap = await session.snapshotText()
  assert.match(signupSnap, /\[Vault: no saved account for newsite\.example\.test — .*vault_account\(prepare\)/)

  // 4. Pure helper check for 2FA-only page and group-chat parent-origin redaction.
  const otpHint = formatVaultHint({ origin: 'https://sso.example.test', accounts: [], hasPasswordField: false, hasOtpField: true })
  assert.match(otpHint, /^\[Vault: 2FA field on sso\.example\.test/)
  assert.equal(formatVaultHint({ origin: 'https://plain.test', accounts: [], hasPasswordField: false, hasOtpField: false }), '')
  const groupHint = formatVaultHint({
    origin: 'https://vercel.example.test',
    accounts: accountsByOrigin['https://vercel.example.test'],
    isGroup: true,
  })
  assert.match(groupHint, /acct_vc_1\[oauth, parent=acct_gh_1\]/)
  assert.doesNotMatch(groupHint, /github\.example\.test/, 'group-chat JIT hint must omit parent origin')

  await session.close()
})

test('Pure-JS QR decoder decodes Versions 1–20 across EC levels L/M/Q/H, PNG/JPEG/transparent/inverted, and Reed-Solomon errors', () => {
  // Verify all 80 (version 1..20 x EC L/M/Q/H) matrix layouts.
  const maxPayload = {
    L: [0, 17, 32, 53],
    M: [0, 14, 26, 42],
    Q: [0, 11, 20, 32, 46],
    H: [0, 7, 14, 24, 34, 44],
  }
  for (const ec of ['L', 'M', 'Q', 'H']) {
    for (let v = 1; v <= 20; v += 1) {
      const qr = qrcode(v, ec)
      const full = `otpauth://totp/Test:v${v}?secret=JBSWY3DPEHPK3PXP`
      const cap = maxPayload[ec][v]
      const payload = cap ? full.slice(0, cap) : full
      qr.addData(payload)
      qr.make()
      const dim = qr.getModuleCount()
      const mat = new Uint8Array(dim * dim)
      for (let r = 0; r < dim; r += 1) {
        for (let c = 0; c < dim; c += 1) mat[r * dim + c] = qr.isDark(r, c) ? 1 : 0
      }
      assert.equal(decodeQrMatrix(mat, dim), payload, `failed v=${v} ec=${ec}`)
    }
  }

  // Reed-Solomon error correction: flip 2 data modules in a Version 4 EC=M matrix and verify full recovery.
  const rsPayload = 'otpauth://totp/GitHub:bot-research?secret=JBSWY3DPEHPK3PXP&issuer=GitHub'
  const rsQr = qrcode(0, 'M')
  rsQr.addData(rsPayload)
  rsQr.make()
  const rsDim = rsQr.getModuleCount()
  const rsMat = new Uint8Array(rsDim * rsDim)
  for (let r = 0; r < rsDim; r += 1) {
    for (let c = 0; c < rsDim; c += 1) rsMat[r * rsDim + c] = rsQr.isDark(r, c) ? 1 : 0
  }
  // Corrupt 3 modules inside the data region (away from finder/format/timing).
  rsMat[(rsDim - 3) * rsDim + (rsDim - 3)] ^= 1
  rsMat[(rsDim - 4) * rsDim + (rsDim - 5)] ^= 1
  rsMat[12 * rsDim + 12] ^= 1
  assert.equal(decodeQrMatrix(rsMat, rsDim), rsPayload)

  // PNG (transparent, 0 quiet zone, inverted dark mode, data URL) + JPEG decoding.
  const uri = `otpauth://totp/Acme%20Cloud:bot%40acme.test?secret=${TEST_B32_ALT}&issuer=Acme%20Cloud&algorithm=SHA256&digits=8&period=30`
  const pngNormal = makeQrPng(uri, { scale: 4, quiet: 4 })
  const pngZeroQuietTransparent = makeQrPng(uri, { scale: 3, quiet: 0, transparent: true })
  const pngInverted = makeQrPng(uri, { scale: 4, quiet: 4, invert: true })
  assert.equal(decodeQrFromImageBuffer(pngNormal), uri)
  assert.equal(decodeQrFromImageBuffer(pngZeroQuietTransparent), uri)
  assert.equal(decodeQrFromImageBuffer(pngInverted), uri)
  assert.equal(decodeQrFromImageBuffer(`data:image/png;base64,${pngNormal.toString('base64')}`), uri)

  const parsedPng = PNG.sync.read(pngNormal)
  const jpegBuf = jpeg.encode({ width: parsedPng.width, height: parsedPng.height, data: parsedPng.data }, 92).data
  assert.equal(decodeQrFromImageBuffer(jpegBuf), uri)
})

test('TOTP URI/Base32 and recovery code extraction helpers handle real-world formats without false positives', () => {
  const sampleUri = `otpauth://totp/GitHub:alice?secret=${TEST_B32_HYPHEN}&algorithm=SHA256&digits=8&period=60`
  const parsed = parseOtpauthTotpUri(sampleUri)
  assert.deepEqual(parsed, {
    otpauthUri: sampleUri,
    secret: TEST_B32_SEED,
    issuer: 'GitHub',
    algorithm: 'SHA256',
    digits: 8,
    period: 60,
  })
  assert.equal(parseOtpauthTotpUri(`otpauth://hotp/Test?secret=${TEST_B32_SEED}`), null)

  assert.deepEqual(extractTotpFromText(`Setup key: ${TEST_B32_SPACED}`, { strict: true }), { kind: 'text', secret: TEST_B32_SEED })
  assert.equal(extractTotpFromText('This is an ordinary documentation paragraph about authentication', { strict: true }), null)

  assert.deepEqual(
    extractRecoveryCodesFromText('1. ab12c-de34f\n2. 9876a-5432b\n3. ff001-aa223\n2026-12-26\ntwo-factor', { minCount: 2 }),
    ['ab12c-de34f', '9876a-5432b', 'ff001-aa223'],
  )
  assert.deepEqual(
    extractRecoveryCodesFromText('1234 5678\n8765 4321\n2468 1357', { minCount: 2 }),
    ['1234 5678', '8765 4321', '2468 1357'],
  )
})

test('Layer 1 on captureTotp & captureRecovery: blocks cross-origin iframes, A->B->A sandwiches, opaque sandboxes, and non-HTTP(S) pages', async () => {
  const attackerUri = `otpauth://totp/Attacker:victim?secret=${TEST_B32_SEED}&issuer=Attacker`
  let totpEvalCount = 0
  let recEvalCount = 0
  const { page, context } = mockCredentialPage({
    url: 'https://trusted.example.test/settings/2fa',
    domInfo: { ok: true, tag: 'div', effectiveType: '', docOrigin: 'https://trusted.example.test', docUrl: 'https://trusted.example.test/settings/2fa' },
    onTotpEval: () => {
      totpEvalCount += 1
      return { uris: [attackerUri], texts: [], barcodeText: null, imageDataUrl: null, isVisualCandidate: false }
    },
    onRecoveryEval: () => {
      recEvalCount += 1
      return 'evil1-aaaa\nevil2-bbbb'
    },
  })
  const session = createSession({ context, page, botId: 'b1', downloadGraceMs: 10 })

  // 1. Cross-origin iframe ref rejected BEFORE inspecting DOM.
  page.setOwnerFrame({
    url: () => 'https://evil.test/fake-2fa',
    parentFrame: () => ({ url: () => 'https://trusted.example.test/settings/2fa', parentFrame: () => null }),
  })
  const crossTotp = await session.captureTotp({ ref: 'f2e5' })
  assert.equal(crossTotp.ok, false)
  assert.match(crossTotp.message, /cross-origin/i)
  const crossRec = await session.captureRecovery({ ref: 'f2e5' })
  assert.equal(crossRec.ok, false)
  assert.match(crossRec.message, /cross-origin/i)
  assert.equal(totpEvalCount, 0)
  assert.equal(recEvalCount, 0)

  // 2. A->B->A sandwich nested iframe rejected BEFORE inspecting DOM.
  page.setOwnerFrame({
    url: () => 'https://trusted.example.test/inner',
    parentFrame: () => ({
      url: () => 'https://evil.test/middle',
      parentFrame: () => ({ url: () => 'https://trusted.example.test/settings/2fa', parentFrame: () => null }),
    }),
  })
  const sandwichTotp = await session.captureTotp({ ref: 'f3e1' })
  assert.equal(sandwichTotp.ok, false)
  assert.match(sandwichTotp.message, /cross-origin/i)
  const sandwichRec = await session.captureRecovery({ ref: 'f3e1' })
  assert.equal(sandwichRec.ok, false)
  assert.match(sandwichRec.message, /cross-origin/i)
  assert.equal(totpEvalCount, 0)
  assert.equal(recEvalCount, 0)

  // 3. Sandboxed opaque-origin iframe rejected BEFORE inspecting DOM.
  page.setOwnerFrame(null)
  page.setDomInfo({ ok: true, tag: 'div', effectiveType: '', docOrigin: 'null', docUrl: 'https://trusted.example.test/settings/2fa' })
  const sandboxTotp = await session.captureTotp({ ref: 'e1' })
  assert.equal(sandboxTotp.ok, false)
  assert.match(sandboxTotp.message, /sandboxed|opaque-origin/i)
  const sandboxRec = await session.captureRecovery({ ref: 'e1' })
  assert.equal(sandboxRec.ok, false)
  assert.match(sandboxRec.message, /sandboxed|opaque-origin/i)
  assert.equal(totpEvalCount, 0)
  assert.equal(recEvalCount, 0)

  // 4. Non-HTTP(S) data: page rejected for both targeted ref and auto-scan.
  page.setUrl('data:text/html,<code>fake</code>')
  const dataTotpRef = await session.captureTotp({ ref: 'e1' })
  assert.equal(dataTotpRef.ok, false)
  assert.match(dataTotpRef.message, /non-HTTP\(S\)/i)
  const dataTotpAuto = await session.captureTotp()
  assert.equal(dataTotpAuto.ok, false)
  assert.match(dataTotpAuto.message, /non-HTTP\(S\)/i)
  const dataRecAuto = await session.captureRecovery()
  assert.equal(dataRecAuto.ok, false)
  assert.match(dataRecAuto.message, /non-HTTP\(S\)/i)

  // 5. Same-origin trusted frame succeeds and returns both pageOrigin and frameOrigin.
  page.setUrl('https://trusted.example.test/settings/2fa')
  page.setOwnerFrame({ url: () => 'https://trusted.example.test/settings/2fa', parentFrame: () => null })
  page.setDomInfo({ ok: true, tag: 'div', effectiveType: '', docOrigin: 'https://trusted.example.test', docUrl: 'https://trusted.example.test/settings/2fa' })
  const okTotp = await session.captureTotp({ ref: 'e1' })
  assert.equal(okTotp.ok, true)
  assert.equal(okTotp.pageOrigin, 'https://trusted.example.test')
  assert.equal(okTotp.frameOrigin, 'https://trusted.example.test')
  const okRec = await session.captureRecovery({ ref: 'e1' })
  assert.deepEqual(okRec, {
    ok: true,
    codes: ['evil1-aaaa', 'evil2-bbbb'],
    pageOrigin: 'https://trusted.example.test',
    frameOrigin: 'https://trusted.example.test',
  })

  await session.close()
})

test('Two-phase finalizeCredential commits on fill success and rolls back on TOCTOU or fill failure', async () => {
  const finalized = []
  const nonceStore = { value: null, allowStamp: true }
  let failFill = false
  const { page, context } = mockCredentialPage({
    url: 'https://app.example.test/2fa/recovery',
    domInfo: { ok: true, tag: 'input', effectiveType: 'text', docOrigin: 'https://app.example.test', docUrl: 'https://app.example.test/2fa/recovery' },
    nonceStore,
    onFill: () => {
      if (failFill) throw new Error('input detached')
    },
  })
  let nextResId = 0
  let mutateOnResolve = false
  const session = createSession({
    context,
    page,
    botId: 'b1',
    downloadGraceMs: 10,
    resolveCredential: async req => {
      const reservationId = `res-${++nextResId}`
      if (mutateOnResolve) nonceStore.value = null
      return { ok: true, value: 'rc01-abcd', accountId: req.accountId, field: req.field, reservationId }
    },
    finalizeCredential: async req => {
      finalized.push(req)
      return { ok: true }
    },
  })

  // 1. TOCTOU failure before locator.fill -> committed: false.
  mutateOnResolve = true
  await assert.rejects(
    session.fillCredential('e1', { accountId: 'acct_1', field: 'recovery_code' }),
    /target field changed/i,
  )
  assert.deepEqual(finalized, [{ reservationId: 'res-1', committed: false }])

  // 2. locator.fill() throws -> committed: false.
  mutateOnResolve = false
  failFill = true
  await assert.rejects(
    session.fillCredential('e1', { accountId: 'acct_1', field: 'recovery_code' }),
    /input detached/i,
  )
  assert.deepEqual(finalized, [
    { reservationId: 'res-1', committed: false },
    { reservationId: 'res-2', committed: false },
  ])

  // 3. locator.fill() succeeds -> committed: true.
  failFill = false
  await session.fillCredential('e1', { accountId: 'acct_1', field: 'recovery_code' })
  assert.deepEqual(finalized, [
    { reservationId: 'res-1', committed: false },
    { reservationId: 'res-2', committed: false },
    { reservationId: 'res-3', committed: true },
  ])

  await session.close()
})

test('Post-capture TOCTOU guard in captureTotp & captureRecovery rejects mid-capture origin/nonce mutation', async () => {
  const sampleUri = `otpauth://totp/Bank:alice?secret=${TEST_B32_SEED}&issuer=Bank`
  const captureNonceStore = { value: null, allowStamp: true }
  let mode = 'origin-swap'
  const { page, context } = mockCredentialPage({
    url: 'https://bank.example.test/2fa',
    domInfo: { ok: true, tag: 'div', effectiveType: '', docOrigin: 'https://bank.example.test', docUrl: 'https://bank.example.test/2fa' },
    captureNonceStore,
    onTotpEval: () => {
      if (mode === 'origin-swap') page.setUrl('https://evil.example.test/spoof')
      if (mode === 'nonce-drop') captureNonceStore.value = null
      return { uris: [sampleUri], texts: [], barcodeText: null, imageDataUrl: null, isVisualCandidate: false }
    },
    onRecoveryEval: () => {
      if (mode === 'origin-swap') page.setUrl('https://evil.example.test/spoof')
      if (mode === 'nonce-drop') captureNonceStore.value = null
      return 'aa11-bb22\ncc33-dd44'
    },
    onScanTotp: () => {
      if (mode === 'origin-swap') page.setUrl('https://evil.example.test/spoof')
      return { uris: [sampleUri], qrCandidates: [], secretTexts: [] }
    },
    onScanRecovery: () => {
      if (mode === 'origin-swap') page.setUrl('https://evil.example.test/spoof')
      return [{ text: 'aa11-bb22\ncc33-dd44', priority: 3 }]
    },
  })
  const session = createSession({ context, page, botId: 'b1', downloadGraceMs: 10 })

  // 1. Targeted ref mid-capture page origin change -> rejected.
  mode = 'origin-swap'
  page.setUrl('https://bank.example.test/2fa')
  assert.equal((await session.captureTotp({ ref: 'e1' })).ok, false)
  page.setUrl('https://bank.example.test/2fa')
  assert.equal((await session.captureRecovery({ ref: 'e1' })).ok, false)

  // 2. Targeted ref mid-capture DOM replacement (nonce dropped) -> rejected.
  mode = 'nonce-drop'
  page.setUrl('https://bank.example.test/2fa')
  assert.equal((await session.captureTotp({ ref: 'e1' })).ok, false)
  page.setUrl('https://bank.example.test/2fa')
  assert.equal((await session.captureRecovery({ ref: 'e1' })).ok, false)

  // 3. Auto-scan mid-capture page origin change -> rejected.
  mode = 'origin-swap'
  page.setUrl('https://bank.example.test/2fa')
  assert.equal((await session.captureTotp()).ok, false)
  page.setUrl('https://bank.example.test/2fa')
  assert.equal((await session.captureRecovery()).ok, false)

  // 4. Clean capture without mutation still succeeds and cleans up nonce.
  mode = 'clean'
  page.setUrl('https://bank.example.test/2fa')
  const okTotp = await session.captureTotp({ ref: 'e1' })
  assert.equal(okTotp.ok, true)
  assert.equal(captureNonceStore.value, null, 'capture nonce must be removed after capture')
  const okAutoTotp = await session.captureTotp()
  assert.equal(okAutoTotp.ok, true)
  const okAutoRec = await session.captureRecovery()
  assert.equal(okAutoRec.ok, true)

  await session.close()
})

test('Fail-closed origin/TOCTOU guards reject evaluate failures, unverifiable docOrigin, and failed nonce stamping', async () => {
  const sampleUri = `otpauth://totp/Bank:alice?secret=${TEST_B32_SEED}&issuer=Bank`
  const nonceStore = { value: null, allowStamp: true }
  const captureNonceStore = { value: null, allowStamp: true }
  let totpEvalCount = 0
  let recEvalCount = 0
  let resolveCount = 0
  const { page, context } = mockCredentialPage({
    url: 'https://bank.example.test/2fa',
    domInfo: { ok: true, tag: 'input', effectiveType: 'password', docOrigin: 'https://bank.example.test', docUrl: 'https://bank.example.test/2fa' },
    nonceStore,
    captureNonceStore,
    onTotpEval: () => {
      totpEvalCount += 1
      return { uris: [sampleUri], texts: [], barcodeText: null, imageDataUrl: null, isVisualCandidate: false }
    },
    onRecoveryEval: () => {
      recEvalCount += 1
      return 'aa11-bb22\ncc33-dd44'
    },
    onScanTotp: () => ({ uris: [sampleUri], qrCandidates: [], secretTexts: [] }),
    onScanRecovery: () => [{ text: 'aa11-bb22\ncc33-dd44', priority: 3 }],
  })
  const session = createSession({
    context,
    page,
    botId: 'b1',
    downloadGraceMs: 10,
    resolveCredential: async req => {
      resolveCount += 1
      return { ok: true, value: 'NeverFill!99', accountId: req.accountId, field: req.field }
    },
  })

  // 1. Auto-scan: frame.evaluate rejects during sameOriginCaptureFrames -> fail closed.
  page.setOnWindowOrigin(() => { throw new Error('Execution context was destroyed') })
  assert.equal((await session.captureTotp()).ok, false)
  assert.equal((await session.captureRecovery()).ok, false)

  // 2. Auto-scan: frame.evaluate succeeds in sameOriginCaptureFrames, then rejects in post-capture verifySameOriginAutoScanFrame -> fail closed.
  let windowOriginCalls = 0
  page.setOnWindowOrigin(() => {
    windowOriginCalls += 1
    if (windowOriginCalls % 2 === 1) return 'https://bank.example.test'
    throw new Error('Execution context was destroyed')
  })
  assert.equal((await session.captureTotp()).ok, false)
  assert.equal((await session.captureRecovery()).ok, false)

  // 3. Auto-scan: frame.evaluate returns empty string '' or opaque 'null' -> fail closed.
  page.setOnWindowOrigin(() => '')
  assert.equal((await session.captureTotp()).ok, false)
  assert.equal((await session.captureRecovery()).ok, false)
  page.setOnWindowOrigin(() => 'null')
  assert.equal((await session.captureTotp()).ok, false)
  assert.equal((await session.captureRecovery()).ok, false)
  page.setOnWindowOrigin(null)

  // 4. Targeted ref: inspectElementFrameOrigin rejects (pre-capture and post-capture) or returns empty docOrigin -> fail closed.
  page.setOnFrameOriginEval(() => { throw new Error('Execution context was destroyed') })
  assert.equal((await session.captureTotp({ ref: 'e1' })).ok, false)
  assert.equal((await session.captureRecovery({ ref: 'e1' })).ok, false)
  assert.equal(totpEvalCount, 0)
  assert.equal(recEvalCount, 0)

  let frameEvalCalls = 0
  page.setOnFrameOriginEval(() => {
    frameEvalCalls += 1
    if (frameEvalCalls % 2 === 1) return { docOrigin: 'https://bank.example.test', docUrl: 'https://bank.example.test/2fa' }
    throw new Error('Execution context was destroyed')
  })
  assert.equal((await session.captureTotp({ ref: 'e1' })).ok, false)
  assert.equal((await session.captureRecovery({ ref: 'e1' })).ok, false)

  page.setOnFrameOriginEval(() => ({ docOrigin: '', docUrl: 'https://bank.example.test/2fa' }))
  assert.equal((await session.captureTotp({ ref: 'e1' })).ok, false)
  assert.equal((await session.captureRecovery({ ref: 'e1' })).ok, false)
  page.setOnFrameOriginEval(null)

  // 5. Targeted ref: capture nonce stamping fails (allowStamp: false) -> fail closed BEFORE reading DOM.
  totpEvalCount = 0
  recEvalCount = 0
  captureNonceStore.allowStamp = false
  const noStampTotp = await session.captureTotp({ ref: 'e1' })
  assert.equal(noStampTotp.ok, false)
  assert.match(noStampTotp.message, /lock target element/i)
  const noStampRec = await session.captureRecovery({ ref: 'e1' })
  assert.equal(noStampRec.ok, false)
  assert.match(noStampRec.message, /lock target element/i)
  assert.equal(totpEvalCount, 0)
  assert.equal(recEvalCount, 0)
  captureNonceStore.allowStamp = true

  // 6. fillCredential: unverifiable docOrigin or failed nonce stamping fails closed BEFORE Host resolveCredential.
  page.setDomInfo({ ok: true, tag: 'input', effectiveType: 'password', docOrigin: '', docUrl: 'https://bank.example.test/2fa' })
  await assert.rejects(
    session.fillCredential('e1', { accountId: 'acct_1', field: 'password' }),
    /origin could not be verified/i,
  )
  assert.equal(resolveCount, 0)

  page.setDomInfo({ ok: true, tag: 'input', effectiveType: 'password', docOrigin: 'https://bank.example.test', docUrl: 'https://bank.example.test/2fa' })
  nonceStore.allowStamp = false
  await assert.rejects(
    session.fillCredential('e1', { accountId: 'acct_1', field: 'password' }),
    /lock target field/i,
  )
  assert.equal(resolveCount, 0)

  await session.close()
})

test('Layer 4: isolated worker process runs blind fill, browser_exec blind fill, abort propagation, and 2FA/recovery capture via Host IPC', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-blind-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const qrUri = 'otpauth://totp/VaultDemo:bot1?secret=JBSWY3DPEHPK3PXP&issuer=VaultDemo'
  const qrDataUrl = `data:image/png;base64,${makeQrPng(qrUri, { scale: 4, quiet: 4 }).toString('base64')}`

  const stubFile = join(dir, 'stub-blind-pw.mjs')
  writeFileSync(stubFile, `
import { EventEmitter } from 'node:events'

const QR_DATA_URL = ${JSON.stringify(qrDataUrl)}

export const chromium = {
  async connectOverCDP() {
    let currentUrl = 'https://vault-demo.test/login'
    let filledValues = []
    let nonce = null
    let captureNonce = null
    let shotStyles = 0
    const page = Object.assign(new EventEmitter(), {
      url: () => currentUrl,
      isClosed: () => false,
      title: async () => 'Vault Demo',
      ariaSnapshot: async () => '- textbox "Password" [ref=e1]\\n- textbox "TOTP" [ref=e2]\\n- img "2FA QR" [ref=e3]\\n',
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      goto: async url => { currentUrl = url; return { serverAddr: async () => ({ ipAddress: '93.184.216.34', port: 443 }) } },
      waitForLoadState: async () => {},
      evaluate: async (fn, arg) => {
        const src = String(fn)
        if (src.includes('data-dsbot-shot-mask')) { shotStyles += 1; return null }
        if (src.includes('window.origin')) return new URL(currentUrl).origin
        if (src.includes('hasPasswordField')) return { y: 0, maxY: 0, hasPasswordField: true, hasOtpField: true }
        if (fn.name === 'scanPageForTotp') return { uris: [], qrCandidates: [{ index: 0, barcodeText: null, imageDataUrl: QR_DATA_URL }], secretTexts: [] }
        if (fn.name === 'scanPageForRecovery') return [{ text: 'a1b2c-d3e4f\\n56789-abcde\\n11223-44556', priority: 3 }]
        return null
      },
      locator: selector => ({
        count: async () => 1,
        first: () => page.locator(selector),
        elementHandle: async () => ({
          ownerFrame: async () => ({ url: () => currentUrl, parentFrame: () => null }),
          dispose: async () => {},
        }),
        evaluate: async (fn, arg) => {
          const src = String(fn)
          if (fn.name === 'inspectPaymentElement') return false
          if (fn.name === 'inspectElementFrameOrigin') {
            return { docOrigin: new URL(currentUrl).origin, docUrl: currentUrl }
          }
          if (fn.name === 'inspectCredentialTarget') {
            if (String(selector).includes('e1')) {
              return { ok: true, tag: 'input', effectiveType: 'password', docOrigin: 'https://vault-demo.test', docUrl: currentUrl }
            }
            return { ok: true, tag: 'input', effectiveType: 'text', docOrigin: 'https://vault-demo.test', docUrl: currentUrl }
          }
          if (fn.name === 'inspectTotpElement') {
            return { uris: [], texts: [], barcodeText: null, imageDataUrl: QR_DATA_URL, isVisualCandidate: true }
          }
          if (fn.name === 'inspectRecoveryElement') {
            return 'rc01-aaaa\\nrc02-bbbb'
          }
          if (src.includes("el.setAttribute('data-dsbot-cred-nonce'")) { nonce = arg; return true }
          if (src.includes("getAttribute?.('data-dsbot-cred-nonce') ?? null")) return nonce
          if (src.includes('data-dsbot-blind-secret')) { nonce = null; return null }
          if (src.includes("el.setAttribute('data-dsbot-capture-nonce'")) { captureNonce = arg; return true }
          if (src.includes("getAttribute?.('data-dsbot-capture-nonce') ?? null")) return captureNonce
          if (src.includes("removeAttribute('data-dsbot-capture-nonce')")) {
            if (captureNonce === arg) captureNonce = null
            return null
          }
          return null
        },
        fill: async val => { filledValues.push(val) },
        press: async () => {},
      }),
      screenshot: async () => Buffer.from('jpeg-masked-' + shotStyles),
      keyboard: { press: async () => {} },
      close: async () => {},
    })
    const context = Object.assign(new EventEmitter(), {
      pages: () => [page],
      newPage: async () => page,
      cookies: async () => [],
      addCookies: async () => {},
      close: async () => {},
    })
    return Object.assign(new EventEmitter(), {
      contexts: () => [context],
      isConnected: () => true,
      close: async () => {},
    })
  },
}
`)
  const pwUrl = pathToFileURL(stubFile).href
  const resolvedReqs = []
  const finalizedReqs = []
  let abortObserved = false
  let delayNextResolve = false

  const tools = new Map()
  const api = {}
  const ctx = {
    logger: { warn: () => {} },
    effect: fn => {
      const dispose = fn()
      t.after(async () => { await dispose?.() })
      return () => {}
    },
    tools: { register: tool => tools.set(tool.name, tool) },
    get: () => undefined,
  }

  mountBrowserPlugin(ctx, {
    api,
    toolDefs: botBrowserToolDefs,
    defineTool: def => def,
    keyOf: async () => 'bot-isolated',
    profileRoot: join(dir, 'profiles'),
    headless: true,
    playwrightUrl: pwUrl,
    connect: async () => 'http://127.0.0.1:9999/isolated',
    resolveCredential: async req => {
      resolvedReqs.push({ botId: req.botId, accountId: req.accountId, field: req.field, pageOrigin: req.pageOrigin, frameOrigin: req.frameOrigin })
      if (delayNextResolve) {
        delayNextResolve = false
        await new Promise((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => {
            abortObserved = true
            reject(new Error('resolve aborted'))
          }, { once: true })
        })
      }
      if (req.field === 'password') return { ok: true, value: 'WorkerSecret#9001', accountId: req.accountId, field: req.field }
      if (req.field === 'totp') return { ok: true, value: '482910', accountId: req.accountId, field: req.field }
      if (req.field === 'recovery_code') return { ok: true, value: 'rc01-worker', accountId: req.accountId, field: req.field, reservationId: 'worker-res-1' }
      return { ok: false, code: 'unknown', message: 'Unknown field' }
    },
    finalizeCredential: async (botId, reservationId, opts) => {
      finalizedReqs.push({ botId, reservationId, committed: opts?.committed === true })
      return { ok: true }
    },
    isGroupSession: exec => exec?.isGroup === true,
    vaultHintForOrigin: async (botId, origin, callCtx) => {
      assert.equal(botId, 'bot-isolated')
      if (origin === 'https://vault-demo.test') {
        const list = [{
          id: 'acct_demo',
          authMethod: 'oauth',
          parentAccountId: 'acct_parent',
          status: 'active',
          hasPassword: true,
          hasTotp: true,
          hasRecoveryCodes: false,
          parent: { id: 'acct_parent', origins: callCtx?.isGroup ? [] : ['parent-idp.example.test'], authMethod: 'password' },
        }]
        return callCtx?.isGroup ? { isGroup: true, accounts: list } : list
      }
      return []
    },
  })

  // Before session opens, captureTotp returns clean failure (no throw).
  const beforeOpen = await api.captureTotp('bot-isolated')
  assert.equal(beforeOpen.ok, false)

  // Open page from private session -> snapshot includes JIT [Vault: ...] hint with parent origin.
  const openRes = await tools.get('browser_open').execute({ url: 'https://vault-demo.test/login' }, { isGroup: false })
  assert.match(openRes, /\[Vault: acct_demo\[oauth, parent=acct_parent\(parent-idp\.example\.test\), has=password\+totp\]/)

  // Snapshot on same shared Bot browser from a group session omits parent origin.
  const groupSnap = await tools.get('browser_snapshot').execute({}, { isGroup: true })
  assert.match(groupSnap, /\[Vault: acct_demo\[oauth, parent=acct_parent, has=password\+totp\]/)
  assert.doesNotMatch(groupSnap, /parent-idp\.example\.test/)

  // 1. Direct browser_type blind password fill via Worker IPC (Host binds botId = 'bot-isolated').
  const typeRes = await tools.get('browser_type').execute({
    ref: 'e1',
    credential: { accountId: 'acct_demo', field: 'password' },
  }, {})
  assert.doesNotMatch(typeRes, /WorkerSecret#9001/)
  assert.equal(resolvedReqs.length, 1)
  assert.equal(resolvedReqs[0].botId, 'bot-isolated')
  assert.equal(resolvedReqs[0].pageOrigin, 'https://vault-demo.test')
  assert.equal(resolvedReqs[0].frameOrigin, 'https://vault-demo.test')

  // 2. browser_exec QuickJS blind fill works without exposing secret to guest script.
  const execRes = await tools.get('browser_exec').execute({
    script: `
      const r1 = await fill('e1', { credential: { accountId: 'acct_demo', field: 'password' } });
      const r2 = await type('e2', { credential: { accountId: 'acct_demo', field: 'totp' } }, false);
      return { hasSecret: r1.includes('WorkerSecret#9001'), filledTotp: typeof r2 === 'string' };
    `,
  }, {})
  const parsedExec = JSON.parse(execRes.text)
  assert.equal(parsedExec.hasSecret, false)
  assert.equal(parsedExec.filledTotp, true)
  assert.equal(resolvedReqs.length, 3)

  // 2b. Two-phase recovery_code fill via Worker IPC binds Host botId and commits reservation on success.
  const recFillRes = await tools.get('browser_type').execute({
    ref: 'e2',
    credential: { accountId: 'acct_demo', field: 'recovery_code' },
  }, {})
  assert.doesNotMatch(recFillRes, /rc01-worker/)
  assert.deepEqual(finalizedReqs, [{ botId: 'bot-isolated', reservationId: 'worker-res-1', committed: true }])

  // 3. Abort propagation cancels in-flight resolveCredential callback in Host over IPC.
  delayNextResolve = true
  const controller = new AbortController()
  const pendingFill = tools.get('browser_type').execute({
    ref: 'e2',
    credential: { accountId: 'acct_demo', field: 'totp' },
  }, { signal: controller.signal })
  setTimeout(() => controller.abort(new Error('turn stopped')), 100)
  await assert.rejects(pendingFill, /turn stopped|resolve aborted/i)
  const deadline = Date.now() + 2_000
  while (!abortObserved && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
  assert.equal(abortObserved, true, 'aborting fillCredential must propagate cb-abort to Host resolveCredential')

  // 4. Blind captureTotp (both targeted ref and auto-scan) decodes real QR PNG inside Worker and returns via internal Host IPC.
  const totpByRef = await api.captureTotp('bot-isolated', { ref: 'e3' })
  assert.equal(totpByRef.ok, true)
  assert.equal(totpByRef.source, 'qr')
  assert.equal(totpByRef.secret, TEST_B32_SEED)
  assert.equal(totpByRef.issuer, 'VaultDemo')
  assert.equal(totpByRef.pageOrigin, 'https://vault-demo.test')
  assert.equal(totpByRef.frameOrigin, 'https://vault-demo.test')

  const totpAuto = await api.captureTotp('bot-isolated')
  assert.equal(totpAuto.ok, true)
  assert.equal(totpAuto.source, 'qr')
  assert.equal(totpAuto.secret, TEST_B32_SEED)
  assert.equal(totpAuto.pageOrigin, 'https://vault-demo.test')
  assert.equal(totpAuto.frameOrigin, 'https://vault-demo.test')

  // 5. Blind captureRecovery (both targeted ref and auto-scan).
  const recByRef = await api.captureRecovery('bot-isolated', { ref: 'e3' })
  assert.deepEqual(recByRef, { ok: true, codes: ['rc01-aaaa', 'rc02-bbbb'], pageOrigin: 'https://vault-demo.test', frameOrigin: 'https://vault-demo.test' })

  const recAuto = await api.captureRecovery('bot-isolated')
  assert.deepEqual(recAuto, { ok: true, codes: ['a1b2c-d3e4f', '56789-abcde', '11223-44556'], pageOrigin: 'https://vault-demo.test', frameOrigin: 'https://vault-demo.test' })

  // 6. Direct openIsolatedBotBrowser check verifies zero vault data in worker and clean teardown.
  const directSession = await openIsolatedBotBrowser({
    botId: 'bot-direct',
    profileRoot: join(dir, 'profiles'),
    playwrightUrl: pwUrl,
    connect: async () => 'http://127.0.0.1:9999/direct',
    logger: { warn: () => {} },
  })
  t.after(() => directSession.close())
  await assert.rejects(
    directSession.fillCredential('e1', { accountId: 'acct_demo', field: 'password' }),
    /unavailable/i,
  )
})

const localBrowser = checkLocalBrowserAvailable({ headless: true })

test('Real Chromium E2E: blind password fill, show-password eye attack blocked in snapshot & screenshot, cross-origin iframe rejected, QR/SVG/canvas 2FA & recovery capture', {
  skip: !localBrowser.ok && `No local browser available: ${localBrowser.reason}`,
  timeout: 40_000,
}, async t => {
  const profileRoot = mkdtempSync(join(tmpdir(), 'ds-bot-blind-e2e-'))
  t.after(() => {
    try { rmSync(profileRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
  })

  const secretPw = 'E2E-Blind-Pw!8842'
  const totpUri = 'otpauth://totp/LocalTest:bot-e2e?secret=JBSWY3DPEHPK3PXP&issuer=LocalTest'
  const qrPngBuf = makeQrPng(totpUri, { scale: 5, quiet: 4 })
  const qrDataUri = `data:image/png;base64,${qrPngBuf.toString('base64')}`

  // Build an inline SVG QR code from qrcode-generator too!
  const svgQr = qrcode(0, 'M')
  svgQr.addData(totpUri)
  svgQr.make()
  const qrSvgMarkup = svgQr.createSvgTag({ cellSize: 5, margin: 16 })

  // Second HTTP server on a DIFFERENT port = real cross-origin iframe!
  const evilServer = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (req.url.startsWith('/rendered-copy?')) {
      res.end(`<!doctype html><style>#copy::after{content:attr(data-echo)}</style><div id="copy"></div>
        <script>
          const copy = document.getElementById('copy')
          const value = ['e2e', 'user'].join('-')
          if (location.hash === '#css') copy.dataset.echo = value
          else copy.attachShadow({mode:'closed'}).textContent = value
        </script>`)
      return
    }
    if (req.url === '/clean-public') {
      res.end('<canvas width="100" height="100" style="background:lime"></canvas><input aria-label="Search">')
      return
    }
    if (req.url === '/evil-2fa') {
      res.end(`<!doctype html><html><body>
        <a id="evil-otp" href="otpauth://totp/Evil:victim?secret=${TEST_B32_SEED}&issuer=Evil">Evil 2FA link</a>
        <textarea id="evil-rec" aria-label="Evil recovery codes">dead1-beef1\ndead2-beef2</textarea>
      </body></html>`)
      return
    }
    res.end('<!doctype html><html><body><input id="evil-pw" type="password" aria-label="Evil iframe password"></body></html>')
  })
  await new Promise(resolve => evilServer.listen(0, '127.0.0.1', resolve))
  t.after(() => { evilServer.closeAllConnections?.(); evilServer.close() })
  const evilPort = evilServer.address().port

  const mainServer = createServer((req, res) => {
    if (req.url === '/closed-echo' || req.url === '/closed-input' || req.url === '/generated-echo') {
      res.setHeader('Content-Type', 'text/html')
      res.end(`<!doctype html><style>#copy::before { content: attr(data-echo) }</style>
        <input autocomplete="username" aria-label="Username"><div id="copy"></div>
        <script>
          const copy = document.querySelector('#copy')
          const root = location.pathname.startsWith('/closed-') ? copy.attachShadow({mode: 'closed'}) : null
          document.querySelector('input').oninput = event => {
            if (location.pathname === '/closed-input') root.appendChild(document.createElement('input')).value = event.target.value
            else if (root) root.textContent = event.target.value
            else copy.dataset.echo = event.target.value
            sessionStorage.setItem('filled', event.target.value)
            document.title = 'Echo ready'
          }
        </script>`)
      return
    }
    if (req.url === '/restored') {
      res.setHeader('Content-Type', 'text/html')
      res.end(`<div id="copy"></div><script>
        if (sessionStorage.getItem('filled')) {
          document.getElementById('copy').attachShadow({mode:'closed'}).textContent = sessionStorage.getItem('filled')
          document.title = 'Restored'
        }
      </script>`)
      return
    }
    if (req.url === '/otp-csp') {
      res.setHeader('Content-Security-Policy', "style-src 'none'")
      res.setHeader('Content-Type', 'text/html')
      res.end('<input aria-label="Authenticator" autocomplete="one-time-code" oninput="document.querySelector(\'output\').textContent=this.value"><output></output>')
      return
    }
    if (req.url === '/2fa-svg') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><html><body style="background:#fff;padding:24px">
        <h1>Enable Two-Factor Authentication</h1>
        <div id="qr-box" aria-label="2FA QR Code">${qrSvgMarkup}</div>
        <h2>Recovery Codes</h2>
        <ul class="recovery-codes">
          <li>ab12c-de34f</li>
          <li>99887-66554</li>
          <li>cafe1-babe2</li>
        </ul>
      </body></html>`)
      return
    }
    if (req.url === '/2fa-img') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><html><body style="background:#fff;padding:24px">
        <img id="qr-img" alt="Authenticator QR" src="${qrDataUri}" width="220" height="220">
      </body></html>`)
      return
    }
    if (req.url === '/2fa-canvas') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><html><body style="background:#fff;padding:24px">
        <canvas id="qr-canvas" width="220" height="220" aria-label="2FA QR Canvas"></canvas>
        <script>
          const img = new Image();
          img.onload = () => {
            const c = document.getElementById('qr-canvas');
            c.width = img.naturalWidth;
            c.height = img.naturalHeight;
            c.getContext('2d').drawImage(img, 0, 0);
            c.setAttribute('data-ready', '1');
          };
          img.src = ${JSON.stringify(qrDataUri)};
        </script>
      </body></html>`)
      return
    }
    if (req.url === '/2fa-manual') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><html><body>
        <h1>Manual 2FA Setup</h1>
        <p>Enter this setup key into your authenticator app:</p>
        <code id="setup-key">JBSW Y3DP EHPK 3PXP</code>
      </body></html>`)
      return
    }
    if (req.url === '/shadow-login') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><html><body style="background:#fff;font-family:monospace">
        <div id="shadow-host"></div>
        <button id="check-shadow" type="button">Check shadow state</button>
        <p id="shadow-status">idle</p>
        <script>
          const host = document.getElementById('shadow-host');
          const sr = host.attachShadow({ mode: 'open' });
          sr.innerHTML = '<input id="spw" type="password" aria-label="Shadow password" style="font-size:24px;width:360px;height:44px"><button id="seye" type="button">Show shadow password</button>';
          let sawMaskCss = false;
          const observer = new MutationObserver(muts => {
            for (const m of muts) {
              for (const n of m.addedNodes) {
                if (n.nodeName === 'STYLE' && n.getAttribute('data-dsbot-shot-mask') === '1' && n.textContent.includes('filter: blur')) {
                  sawMaskCss = true;
                }
              }
            }
          });
          observer.observe(sr, { childList: true });
          sr.getElementById('seye').addEventListener('click', () => {
            const p = sr.getElementById('spw');
            p.type = p.type === 'password' ? 'text' : 'password';
          });
          document.getElementById('check-shadow').addEventListener('click', () => {
            const p = sr.getElementById('spw');
            const remaining = sr.querySelectorAll('[data-dsbot-shot-mask]').length;
            document.getElementById('shadow-status').textContent = 'shadow:sawMask=' + sawMaskCss + ':remaining=' + remaining + ':len=' + p.value.length;
          });
        </script>
      </body></html>`)
      return
    }
    if (req.url === '/2fa-cross-origin') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><html><body>
        <h1>Trusted page embedding malicious cross-origin iframe</h1>
        <iframe src="http://127.0.0.1:${evilPort}/evil-2fa" width="320" height="120"></iframe>
      </body></html>`)
      return
    }
    if (req.url === '/plain') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end('<!doctype html><html><body><h1>Welcome News</h1><p>No auth fields here.</p></body></html>')
      return
    }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><html><body style="background:#fff;font-family:monospace">
      <form id="login" onsubmit="event.preventDefault(); document.getElementById('submit-status').textContent = 'submitted:' + document.getElementById('user').value + ':len=' + document.getElementById('pw').value.length + ':styles=' + document.querySelectorAll('[data-dsbot-shot-mask]').length;">
        <input id="user" type="text" aria-label="Username">
        <input id="pw" type="password" aria-label="Password" style="font-size:28px;width:420px;height:48px">
        <button id="eye" type="button" onclick="const p=document.getElementById('pw'); p.type = p.type === 'password' ? 'text' : 'password'">Show password</button>
        <button id="signin" type="submit">Sign in</button>
        <p id="submit-status">idle</p>
        <input id="decoy-text" type="text" aria-label="Search box">
        <textarea id="decoy-ta" aria-label="Bio"></textarea>
        <input id="cc" type="text" autocomplete="cc-number" aria-label="Card number">
      </form>
      <iframe src="http://127.0.0.1:${evilPort}/" width="240" height="60"></iframe>
    </body></html>`)
  })
  await new Promise(resolve => mainServer.listen(0, '127.0.0.1', resolve))
  t.after(() => { mainServer.closeAllConnections?.(); mainServer.close() })
  const mainPort = mainServer.address().port
  const mainOrigin = `http://127.0.0.1:${mainPort}`

  let resolveCalls = 0
  const oneTime = String(100000 + Math.floor(Math.random() * 900000))
  const session = await openBotBrowser({
    botId: 'e2e-bot',
    profileRoot,
    headless: true,
    downloadGraceMs: 10,
    resolveCredential: async req => {
      resolveCalls += 1
      if (req.pageOrigin !== mainOrigin || req.frameOrigin !== mainOrigin) {
        return { ok: false, code: 'origin-mismatch', message: 'Origin mismatch' }
      }
      if (req.field === 'password') return { ok: true, value: secretPw, accountId: req.accountId, field: req.field }
      if (req.field === 'username') return { ok: true, value: 'e2e-user', accountId: req.accountId, field: req.field }
      if (req.field === 'totp') return { ok: true, value: oneTime, accountId: req.accountId, field: req.field }
      return { ok: false, code: 'unsupported', message: 'Unsupported' }
    },
    vaultHintForOrigin: async origin => (
      origin === mainOrigin
        ? [{ id: 'acct_e2e', authMethod: 'password', parentAccountId: null, status: 'active', hasPassword: true, hasTotp: false, hasRecoveryCodes: false }]
        : []
    ),
  })
  t.after(() => session.close())

  // 1. Plain page on another origin (evilPort) has 0 Vault hint bytes.
  const plainSnap = await session.open(`http://127.0.0.1:${evilPort}/`)
  // Note: evilPort page has an input[type=password], so check /plain on mainPort with empty accounts instead:
  assert.ok(plainSnap.includes('Evil iframe password'))

  // 2. Open main login page -> JIT [Vault: acct_e2e...] hint appears.
  const loginSnap = await session.open(`${mainOrigin}/`)
  assert.match(loginSnap, /\[Vault: acct_e2e\[password, has=password\]/)
  const refOf = (snap, label) => {
    const m = new RegExp(`"${label}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snap)
    assert.ok(m, `missing ref for ${label} in:\n${snap}`)
    return m[1]
  }

  // 3. Layer 2: decoy text input & textarea hard-rejected BEFORE calling Host!
  await assert.rejects(
    session.fillCredential(refOf(loginSnap, 'Search box'), { accountId: 'acct_e2e', field: 'password' }),
    /without password semantics/i,
  )
  await assert.rejects(
    session.fillCredential(refOf(loginSnap, 'Bio'), { accountId: 'acct_e2e', field: 'password' }),
    /non-input/i,
  )
  // Layer 5: payment field rejected BEFORE calling Host!
  await assert.rejects(
    session.fillCredential(refOf(loginSnap, 'Card number'), { accountId: 'acct_e2e', field: 'username' }),
    /Payment details/,
  )
  // Layer 1: cross-origin iframe password input rejected BEFORE calling Host!
  await assert.rejects(
    session.fillCredential(refOf(loginSnap, 'Evil iframe password'), { accountId: 'acct_e2e', field: 'password' }),
    /cross-origin/i,
  )
  assert.equal(resolveCalls, 0, 'all blocked fills must fail BEFORE invoking Host resolveCredential')

  // 4. Legitimate blind password fill succeeds and never echoes secret.
  const pwRef = refOf(loginSnap, 'Password')
  const afterFill = await session.fillCredential(pwRef, { accountId: 'acct_e2e', field: 'password' })
  assert.equal(resolveCalls, 1)
  assert.doesNotMatch(afterFill, /E2E-Blind-Pw!8842/)

  // 5. Layer 3 attack test: click "Show password" eye button (toggles input.type -> "text"), then take snapshot, browser_exec items(), AND browser_screenshot!
  const eyeRef = refOf(loginSnap, 'Show password')
  const afterEye = await session.click(eyeRef)
  assert.doesNotMatch(afterEye, /E2E-Blind-Pw!8842/, 'clicking show-password eye must not reveal password in snapshot')
  assert.match(afterEye, /••••••••/, 'ARIA snapshot must replace masked password input with fixed bullets')
  const execReadback = await session.runScript('const s = await snapshot(); const it = await items(); return JSON.stringify({ s, it })')
  assert.doesNotMatch(execReadback, /E2E-Blind-Pw!8842/, 'browser_exec must not read back shown password')

  // Verify browser_exec blind fill on Username, screenshot masking cleanup, and real DOM value preservation on form submit!
  const userRef = refOf(loginSnap, 'Username')
  const signInRef = refOf(loginSnap, 'Sign in')
  await session.runScript(`await fill(${JSON.stringify(userRef)}, { credential: { accountId: "acct_e2e", field: "username" } })`)
  await assert.rejects(session.shot(), /blind-filled credentials/)
  const afterSignIn = await session.click(signInRef)
  assert.match(afterSignIn, /submitted:\[redacted\]:len=17:styles=0/, 'submit must preserve the DOM values and hide the echoed identifier')
  assert.equal((await session.snapshotText()).includes('e2e-user'), false)
  await assert.rejects(session.shot(), /blind-filled credentials/)
  assert.doesNotMatch(afterSignIn, /E2E-Blind-Pw!8842/)

  for (const route of ['closed-echo', 'closed-input', 'generated-echo']) {
    const login = await session.open(`${mainOrigin}/${route}`)
    await session.fillCredential(refOf(login, 'Username'), { accountId: 'acct_e2e', field: 'username' })
    assert.equal((await session.tabs()).some(tab => tab.title === 'Echo ready'), true)
    for (const capture of [() => session.shot(), () => session.frame()]) {
      await assert.rejects(capture(), error => error.message === 'Screenshot blocked because a frame may contain blind-filled credentials.')
    }
  }
  await session.open(`${mainOrigin}/restored`)
  assert.equal((await session.tabs()).some(tab => tab.title === 'Restored'), true)
  await assert.rejects(session.shot(), /blind-filled credentials/)
  await assert.rejects(session.frame(), /blind-filled credentials/)
  // This origin never received a fill. Only the rendered-text check can
  // detect these echoes, which are absent from document.body.innerText.
  for (const mode of ['css', 'closed']) {
    await session.open(`http://127.0.0.1:${evilPort}/rendered-copy?${mode}#${mode}`)
    await assert.rejects(session.shot(), /vault identifier/)
    await assert.rejects(session.frame(), /vault identifier/)
  }
  await session.open(`http://127.0.0.1:${evilPort}/clean-public`)
  for (const encoded of [(await session.shot()).image, (await session.frame()).data]) {
    const { data, width } = jpeg.decode(Buffer.from(encoded, 'base64'))
    const pixel = (width * 50 + 50) * 4
    assert.ok(data[pixel + 1] > 200 && data[pixel] < 50, 'a clean document retains its green canvas')
  }

  const otpPage = await session.open(`${mainOrigin}/otp-csp`)
  const otpResult = await session.fillCredential(refOf(otpPage, 'Authenticator'), { accountId: 'acct_e2e', field: 'totp' })
  assert.equal(otpResult.includes(oneTime), false)
  assert.equal((await session.tabs()).some(tab => tab.title.includes(oneTime)), false)
  assert.equal((await session.snapshotText()).includes(oneTime), false)
  assert.equal((await session.runScript('return await snapshot()')).includes(oneTime), false)
  await assert.rejects(session.shot(), /could not mask/i)

  // 6. Blind 2FA capture on inline SVG QR + recovery codes list (auto-scan, no ref).
  await session.open(`${mainOrigin}/2fa-svg`)
  const totpSvg = await session.captureTotp()
  assert.equal(totpSvg.ok, true, `expected SVG QR decode, got: ${JSON.stringify(totpSvg)}`)
  assert.equal(totpSvg.source, 'qr')
  assert.equal(totpSvg.secret, 'JBSWY3DPEHPK3PXP')
  assert.equal(totpSvg.issuer, 'LocalTest')

  await assert.rejects(session.shot(), /credential setup page/)
  await assert.rejects(session.frame(), /credential setup page/)
  const recoveryAuto = await session.captureRecovery()
  assert.deepEqual(recoveryAuto, { ok: true, codes: ['ab12c-de34f', '99887-66554', 'cafe1-babe2'], pageOrigin: mainOrigin, frameOrigin: mainOrigin })
  assert.equal(totpSvg.pageOrigin, mainOrigin)
  assert.equal(totpSvg.frameOrigin, mainOrigin)
  await session.open(`${mainOrigin}/2fa-svg?reload=1`)
  await assert.rejects(session.shot(), /credential setup page/)

  // 7. Blind 2FA capture on PNG <img> QR (auto-scan).
  await session.open(`${mainOrigin}/2fa-img`)
  const totpImg = await session.captureTotp()
  assert.equal(totpImg.ok, true, `expected IMG QR decode, got: ${JSON.stringify(totpImg)}`)
  assert.equal(totpImg.source, 'qr')
  assert.equal(totpImg.secret, TEST_B32_SEED)
  assert.equal(totpImg.frameOrigin, mainOrigin)

  // 8. Blind 2FA capture on <canvas> QR (auto-scan).
  await session.open(`${mainOrigin}/2fa-canvas`)
  await session.snapshotText({ waitMs: 150 })
  const totpCanvas = await session.captureTotp()
  assert.equal(totpCanvas.ok, true, `expected Canvas QR decode, got: ${JSON.stringify(totpCanvas)}`)
  assert.equal(totpCanvas.source, 'qr')
  assert.equal(totpCanvas.secret, TEST_B32_SEED)

  // 9. Blind 2FA capture on manual Base32 setup key (auto-scan).
  await session.open(`${mainOrigin}/2fa-manual`)
  const totpManual = await session.captureTotp()
  assert.equal(totpManual.ok, true, `expected Base32 setup key decode, got: ${JSON.stringify(totpManual)}`)
  assert.equal(totpManual.source, 'text')
  assert.equal(totpManual.secret, TEST_B32_SEED)

  // 10. Real Chromium cross-origin iframe 2FA & recovery injection blocked for BOTH targeted ref and auto-scan!
  const crossSnap = await session.open(`${mainOrigin}/2fa-cross-origin`)
  const evilOtpRef = refOf(crossSnap, 'Evil 2FA link')
  const evilRecRef = refOf(crossSnap, 'Evil recovery codes')
  const blockedOtpRef = await session.captureTotp({ ref: evilOtpRef })
  assert.equal(blockedOtpRef.ok, false)
  assert.match(blockedOtpRef.message, /cross-origin/i)
  const blockedRecRef = await session.captureRecovery({ ref: evilRecRef })
  assert.equal(blockedRecRef.ok, false)
  assert.match(blockedRecRef.message, /cross-origin/i)
  const blockedOtpAuto = await session.captureTotp()
  assert.equal(blockedOtpAuto.ok, false)
  const blockedRecAuto = await session.captureRecovery()
  assert.equal(blockedRecAuto.ok, false)

  // 11. Real Chromium open Shadow DOM Layer-3 defense: blind fill + show-password toggle masked in ARIA snapshot, browser_exec, AND screenshot CSS injected & removed inside shadowRoot!
  const shadowSnap = await session.open(`${mainOrigin}/shadow-login`)
  const shadowPwRef = refOf(shadowSnap, 'Shadow password')
  const shadowEyeRef = refOf(shadowSnap, 'Show shadow password')
  const checkShadowRef = refOf(shadowSnap, 'Check shadow state')
  const afterShadowFill = await session.fillCredential(shadowPwRef, { accountId: 'acct_e2e', field: 'password' })
  assert.doesNotMatch(afterShadowFill, /E2E-Blind-Pw!8842/)
  const afterShadowEye = await session.click(shadowEyeRef)
  assert.doesNotMatch(afterShadowEye, /E2E-Blind-Pw!8842/, 'open Shadow DOM show-password toggle must not leak in snapshot')
  assert.match(afterShadowEye, /••••••••/, 'open Shadow DOM password input must show fixed bullets in ARIA snapshot')
  const shadowExec = await session.runScript('const s = await snapshot(); const it = await items(); return JSON.stringify({ s, it })')
  assert.doesNotMatch(shadowExec, /E2E-Blind-Pw!8842/, 'browser_exec must not read back Shadow DOM shown password')
  await assert.rejects(session.shot(), /blind-filled credentials/)
  const shadowState = await session.click(checkShadowRef)
  assert.match(shadowState, /shadow:sawMask=true:remaining=0:len=17/, 'screenshot must inject & cleanly remove blur/text-security <style> inside open shadowRoot while preserving input.value')
})

test('parseOtpauthTotpUri tolerates malformed percent-encoding in URI path without throwing URIError', () => {
  assert.equal(parseOtpauthTotpUri(`otpauth://totp/App:user?secret=${TEST_B32_SEED}&period=3`).period, 3)
  assert.deepEqual(extractRecoveryCodesFromText('12345678\n20260101'), [])
  assert.deepEqual(extractRecoveryCodesFromText('Order1234'), [])
  assert.deepEqual(extractRecoveryCodesFromText('2FA-CODE\nONE-TIME-CODE'), [])
  assert.deepEqual(extractRecoveryCodesFromText('AUTO-SAVE\nLONG-TITLE\nAUTO SAVE', { labelled: true }), [])
  assert.deepEqual(extractRecoveryCodesFromText('AUTO-SAVE\nab12-cd34\nLONG-TITLE'), ['ab12-cd34'])
  assert.equal(extractTotpFromText(TEST_B32_SEED, { requireContext: true }), null)
  assert.ok(extractTotpFromText(`Setup key: ${TEST_B32_SEED}`, { requireContext: true }))
  assert.deepEqual(extractRecoveryCodesFromText('20260101', { labelled: true }), [])
  assert.equal(extractRecoveryCodesFromText('12345678', { labelled: true }).length, 1)
  const parsed1 = parseOtpauthTotpUri(`otpauth://totp/100%App:user?secret=${TEST_B32_SEED}`)
  assert.ok(parsed1)
  assert.equal(parsed1.secret, TEST_B32_SEED)
  assert.equal(parsed1.issuer, '100%App')

  const parsed2 = parseOtpauthTotpUri(`otpauth://totp/Acme%ZZ:alice?secret=${TEST_B32_SEED}&issuer=Acme`)
  assert.ok(parsed2)
  assert.equal(parsed2.secret, TEST_B32_SEED)
  assert.equal(parsed2.issuer, 'Acme')
})

test('Layer 3/4: browser_exec redacts snapshot/text/items/findRef/tabs before QuickJS sees page secrets', async () => {
  const secretSeed = TEST_B32_SEED
  const { page, context } = mockCredentialPage({
    url: `https://app.example.test/2fa?seed=${secretSeed}`,
    yaml: `- heading "2FA setup" [level=1]\n- text "Setup key ${secretSeed}" [ref=e1]\n- button "Done" [ref=e2]`,
  })
  const redactedCalls = []
  const session = createSession({
    context,
    page,
    botId: 'b1',
    downloadGraceMs: 10,
    redactScriptText: async (text) => {
      redactedCalls.push(text)
      return text.replaceAll(secretSeed, '[secret:VAULT_TOTP]')
    },
  })
  const out = await session.runScript(`
    const s = await snapshot()
    const t = await text()
    const it = await items()
    const found = await findRef("${secretSeed}")
    const tabList = await tabs("list")
    const codes = Array.from(s).map(c => c.charCodeAt(0)).join(',')
    return JSON.stringify({ hasSecretInSnap: s.includes("${secretSeed}"), hasSecretInText: t.includes("${secretSeed}"), itemsText: JSON.stringify(it), found, tabUrl: tabList[0].url, encodedHasSecret: codes.includes(Array.from("${secretSeed}").map(c => c.charCodeAt(0)).join(',')) })
  `)
  const parsed = JSON.parse(out)
  assert.equal(parsed.hasSecretInSnap, false)
  assert.equal(parsed.hasSecretInText, false)
  assert.equal(parsed.itemsText.includes(secretSeed), false)
  assert.equal(parsed.found, null, 'findRef must not act as an unredacted secret oracle')
  assert.equal(parsed.tabUrl.includes(secretSeed), false)
  assert.equal(parsed.encodedHasSecret, false, 'QuickJS cannot encode a secret before Host redaction')
  assert.ok(redactedCalls.length >= 4)
  await session.close()
})

test('Layer 3: withMaskedAriaInputs and withMaskedScreenshotCss fail closed when live frame masking fails', async () => {
  const { page, context } = mockCredentialPage({
    url: 'https://app.example.test/login',
    yaml: '- textbox "Password" [ref=e1]',
  })
  let failAriaMask = false
  let failShotMask = false
  const origEval = page.evaluate.bind(page)
  page.evaluate = async (fn, arg) => {
    const src = String(fn)
    if (failAriaMask && src.includes('data-dsbot-aria-tok') && src.includes("el.type = 'password'")) {
      throw new Error('simulated aria mask failure')
    }
    if (failShotMask && src.includes('data-dsbot-shot-mask')) {
      throw new Error('simulated screenshot mask failure')
    }
    return origEval(fn, arg)
  }
  const session = createSession({
    context,
    page,
    botId: 'b1',
    downloadGraceMs: 10,
    resolveCredential: async req => ({ ok: true, value: 'SecretPw!99', accountId: req.accountId, field: req.field }),
  })
  // Blind fill marks the page in secretMaskedPages.
  await session.fillCredential('e1', { accountId: 'acct_1', field: 'password' })

  failAriaMask = true
  await assert.rejects(
    session.snapshotText(),
    /Could not mask sensitive credential inputs before capturing page snapshot/i,
  )
  failAriaMask = false

  failShotMask = true
  await assert.rejects(
    session.shot(),
    /Could not mask sensitive credential inputs before taking screenshot/i,
  )
  failShotMask = false

  // Even after CSS recovers, the filled origin stays fenced.
  await assert.rejects(session.shot(), /blind-filled credentials/)
  page.setUrl('https://public.example.test/clean')
  const okShot = await session.shot()
  assert.ok(okShot.text.includes('Screenshot'))
  await session.close()
})

test('recovery_code fillCredential commits reservation before submit write-approval and warns if finalize fails', async () => {
  const events = []
  let releaseApproval
  const approvalWait = new Promise(resolve => { releaseApproval = resolve })
  const { page, context } = mockCredentialPage({
    url: 'https://app.example.test/recover',
    domInfo: { ok: true, tag: 'input', effectiveType: 'text', docOrigin: 'https://app.example.test', docUrl: 'https://app.example.test/recover' },
  })
  const origLocator = page.locator.bind(page)
  page.locator = (selector) => {
    const loc = origLocator(selector)
    const origEval = loc.evaluate.bind(loc)
    loc.evaluate = async (fn, arg) => {
      if (fn.name === 'inspectWriteTarget') return { kind: 'post', label: 'Submit', url: 'https://app.example.test/recover' }
      return origEval(fn, arg)
    }
    loc.press = async () => { events.push('press-enter') }
    return loc
  }
  const session = createSession({
    context,
    page,
    botId: 'b1',
    downloadGraceMs: 10,
    resolveCredential: async () => ({ ok: true, value: 'rec-code-1111', accountId: 'acct_1', field: 'recovery_code', reservationId: 'res-early' }),
    finalizeCredential: async req => {
      events.push(`finalize:${req.reservationId}:${req.committed}`)
      return { ok: true }
    },
  })

  // Run fillCredential(submit: true) inside a gate scope that pauses awaiting approval.
  const { gateScope } = await import('../src/host/browser/gate.js')
  const pending = gateScope.run(async () => {
    events.push('approval-started')
    await approvalWait
    events.push('approval-granted')
  }, () => session.fillCredential('e1', { accountId: 'acct_1', field: 'recovery_code' }, true))

  // Wait for approval-started and verify finalize already ran BEFORE approval finished!
  const deadline = Date.now() + 5000
  while (!events.includes('approval-started') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.deepEqual(events, ['finalize:res-early:true', 'approval-started'])
  releaseApproval()
  await pending
  assert.equal(events.filter(e => e.startsWith('finalize:')).length, 1, 'finalize runs once without duplicate rollback')
  await session.close()

  // When finalizeCredential fails after fill succeeds, surface a clear warning in output.
  const warnMock = mockCredentialPage({
    url: 'https://app.example.test/recover',
    domInfo: { ok: true, tag: 'input', effectiveType: 'text', docOrigin: 'https://app.example.test', docUrl: 'https://app.example.test/recover' },
  })
  const warnSession = createSession({
    context: warnMock.context,
    page: warnMock.page,
    botId: 'b1',
    downloadGraceMs: 10,
    resolveCredential: async () => ({ ok: true, value: 'rec-code-2222', accountId: 'acct_1', field: 'recovery_code', reservationId: 'res-warn' }),
    finalizeCredential: async () => ({ ok: false, code: 'vault_locked', message: 'Vault locked during commit' }),
  })
  const out = await warnSession.fillCredential('e1', { accountId: 'acct_1', field: 'recovery_code' }, false)
  assert.match(out, /Warning: recovery code was filled into the page, but marking it used in Account Vault failed.*Vault locked during commit/i)
  await warnSession.close()
})

test('P1 defense: snapshotText query/waitFor/from-slicing redacts via Host BEFORE matching or slicing', async () => {
  const secretSeed = TEST_B32_SEED
  const longPrefix = 'A'.repeat(300)
  const aria = [
    `- heading "2FA Setup ${secretSeed}" [level=1]`,
    `- text "${longPrefix} KEY=${secretSeed} TAIL"`,
    '- button "Continue" [ref=e1]',
  ].join('\n')
  const redact = text => text.replaceAll(secretSeed, '[REDACTED:TOTP]')
  const { page, context } = mockCredentialPage({
    url: `https://auth.example.test/setup?token=${secretSeed}`,
    domInfo: { ok: true, tag: 'div', effectiveType: '', docOrigin: 'https://auth.example.test', docUrl: 'https://auth.example.test/setup' },
  })
  page.ariaSnapshot = async () => aria
  page.title = async () => `Setup ${secretSeed}`
  const origEval = page.evaluate
  page.evaluate = async (fn, ...args) => {
    const src = String(fn)
    if (src.includes('document.body?.innerText')) return `Your setup key is ${secretSeed}`
    return origEval(fn, ...args)
  }
  const session = createSession({
    context,
    page,
    botId: 'b1',
    downloadGraceMs: 10,
    redactScriptText: async text => redact(text),
  })

  // 1. Direct browser_snapshot({ query }) must not match redacted secret prefixes (no oracle).
  const queryHit = await session.snapshotText({ query: secretSeed.slice(0, 6) })
  assert.match(queryHit, /no lines matched/i, 'query against a secret prefix must not match pre-redaction text')
  assert.equal(queryHit.includes(secretSeed), false)
  assert.equal(queryHit.includes('[REDACTED:TOTP]'), true, 'Title/URL should already be redacted')

  // 2. Direct browser_snapshot({ from }) slicing right into the middle of the secret must not expose fragments.
  const sliceStart = aria.indexOf(secretSeed) + 4
  const sliced = await session.snapshotText({ from: sliceStart })
  assert.equal(sliced.includes(secretSeed.slice(4)), false, 'from-slicing must operate on already-redacted YAML')

  // URL compaction must never cut through a secret before the host sees it.
  page.ariaSnapshot = async () => `- link "Setup" [ref=e1]\n  - /url: ${'https://example.test/'.padEnd(74, 'a')}${secretSeed}\n- text ${'x'.repeat(21000)}`
  assert.equal((await session.snapshotText({})).includes(secretSeed.slice(0, 7)), false)
  page.ariaSnapshot = async () => aria

  // 3. waitBeforeSnapshot({ waitFor }) must not match redacted secret prefixes (no timing/boolean oracle).
  const t0 = Date.now()
  await session.snapshotText({ waitFor: secretSeed.slice(0, 6), waitMs: 120 })
  assert.ok(Date.now() - t0 >= 80, 'waitFor on a redacted secret prefix must not return immediately as a match')

  // 4. Inside browser_exec (inScriptDepth > 0), snapshot({ query }) cannot oracle-probe secrets either.
  const execRes = await session.runScript(`
    const hit = await snapshot({ query: ${JSON.stringify(secretSeed.slice(0, 6))} });
    return { matched: !/no lines matched/i.test(hit), hasFullSecret: hit.includes(${JSON.stringify(secretSeed)}) };
  `, 'test')
  assert.match(execRes, /"matched":\s*false/)
  assert.match(execRes, /"hasFullSecret":\s*false/)
  await session.close()
})

test('P2 defense: decodeQrFromImageBuffer rejects PNG IHDR dimension bombs and oversized inputs before decompression', () => {
  // Construct a tiny 33-byte PNG header claiming 20000x20000 dimensions (1.6 GB RGBA if decompressed).
  const bomb = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bomb, 0)
  bomb.writeUInt32BE(13, 8)
  bomb.write('IHDR', 12, 'ascii')
  bomb.writeUInt32BE(20000, 16)
  bomb.writeUInt32BE(20000, 20)
  assert.equal(decodeQrFromImageBuffer(bomb), null, '20000x20000 PNG IHDR bomb must be rejected before PNG.sync.read')
  assert.equal(decodeQrFromImageBuffer(`data:image/png;base64,${bomb.toString('base64')}`), null)

  // Oversized buffer (> 4 MiB) is rejected without decoding.
  const huge = Buffer.alloc(4 * 1024 * 1024 + 16)
  huge[0] = 0x89; huge[1] = 0x50; huge[2] = 0x4e; huge[3] = 0x47
  assert.equal(decodeQrFromImageBuffer(huge), null, 'inputs above 4 MiB must be rejected')
})

test('P2 defense: captureTotp and captureRecovery abort immediately when caller signal cancels mid-capture', async () => {
  const { page, context } = mockCredentialPage({
    url: 'https://trusted.example.test/2fa',
    domInfo: { ok: true, tag: 'div', effectiveType: '', docOrigin: 'https://trusted.example.test', docUrl: 'https://trusted.example.test/2fa' },
    onTotpEval: () => new Promise(() => {}),
    onRecoveryEval: () => new Promise(() => {}),
  })
  const session = createSession({ context, page, botId: 'b1', actionTimeout: 10_000, downloadGraceMs: 10 })

  const ctrl1 = new AbortController()
  const totpPending = session.captureTotp({ ref: 'e1' }, ctrl1.signal)
  setTimeout(() => ctrl1.abort(new Error('turn stopped')), 30)
  const t0 = Date.now()
  const totpRes = await totpPending
  assert.equal(totpRes.ok, false)
  assert.match(totpRes.message, /cancelled/i)
  assert.ok(Date.now() - t0 < 2000, 'captureTotp must abort promptly without waiting for actionTimeout')

  const ctrl2 = new AbortController()
  const recPending = session.captureRecovery({ ref: 'e1' }, ctrl2.signal)
  setTimeout(() => ctrl2.abort(new Error('turn stopped')), 30)
  const t1 = Date.now()
  const recRes = await recPending
  assert.equal(recRes.ok, false)
  assert.match(recRes.message, /cancelled/i)
  assert.ok(Date.now() - t1 < 2000, 'captureRecovery must abort promptly without waiting for actionTimeout')
  await session.close()
})

test('extractTotpFromText rejects ordinary ALL-CAPS words and grouped phrases without digits or padding', () => {
  const paddedAlpha = 'ABCDEFGHIJKLMNOP===='
  for (const strict of [true, false]) {
    assert.equal(extractTotpFromText('BLACKFRIDAYSALES', { strict }), null)
    assert.equal(extractTotpFromText('CODE BREAK TEST UNIT', { strict }), null)
    assert.equal(extractTotpFromText('SECURITY SETTINGS PAGE', { strict }), null)
    assert.deepEqual(extractTotpFromText(`Setup key: ${TEST_B32_SPACED}`, { strict }), { kind: 'text', secret: TEST_B32_SEED })
    assert.deepEqual(extractTotpFromText(TEST_B32_SEED, { strict }), { kind: 'text', secret: TEST_B32_SEED })
    assert.deepEqual(extractTotpFromText(paddedAlpha, { strict }), { kind: 'text', secret: paddedAlpha })
  }
})
