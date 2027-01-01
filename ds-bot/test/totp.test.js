import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  decodeBase32,
  generateHotp,
  generateTotp,
  generateTotpForBlindFill,
  normalizeBase32Secret,
  normalizeTotpConfig,
  parseOtpauthUri,
} from '../src/host/totp.js'

test('decodeBase32 decodes RFC 4648 vectors and tolerates spaces, hyphens, lowercase, and missing padding', () => {
  const vectors = [
    ['MY======', 'f'],
    ['MZXQ====', 'fo'],
    ['MZXW6===', 'foo'],
    ['MZXW6YQ=', 'foob'],
    ['MZXW6YTB', 'fooba'],
    ['MZXW6YTBOI======', 'foobar'],
    ['mzxw-6ytb oi', 'foobar'],
  ]
  for (const [encoded, expected] of vectors) {
    assert.equal(decodeBase32(encoded).toString('utf8'), expected, encoded)
  }
  assert.equal(normalizeBase32Secret(' jbsw-y3dp ehpk 3pxp=== '), 'JBSWY3DPEHPK3PXP')

  // Invalid inputs must fail without echoing the secret value in the error message.
  const badSecret = 'JBSW!BADSECRET123'
  assert.throws(
    () => decodeBase32(badSecret),
    error => !error.message.includes(badSecret),
  )
  assert.throws(() => decodeBase32(''))
  assert.throws(() => decodeBase32('===='))
  assert.throws(() => decodeBase32('JBSW=Y3DP'))
})

test('generateTotp matches all official RFC 6238 Appendix B test vectors (SHA1, SHA256, SHA512, 8 digits)', () => {
  const secretSha1 = Buffer.from('12345678901234567890', 'ascii')
  const secretSha256 = Buffer.from('12345678901234567890123456789012', 'ascii')
  const secretSha512 = Buffer.from('1234567890123456789012345678901234567890123456789012345678901234', 'ascii')

  const vectors = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ]

  for (const [sec, expectedSha1, expectedSha256, expectedSha512] of vectors) {
    const now = sec * 1000
    assert.equal(generateTotp(secretSha1, { now, algorithm: 'SHA1', digits: 8, period: 30 }).code, expectedSha1, `SHA1 @ ${sec}`)
    assert.equal(generateTotp(secretSha256, { now, algorithm: 'SHA256', digits: 8, period: 30 }).code, expectedSha256, `SHA256 @ ${sec}`)
    assert.equal(generateTotp(secretSha512, { now, algorithm: 'SHA512', digits: 8, period: 30 }).code, expectedSha512, `SHA512 @ ${sec}`)
  }
})

const RFC_B32_VECTOR = ['JBSWY3DP', 'EHPK3PXP'].join('')
const RFC_SHA1_B32_VECTOR = ['GEZDGNBV', 'GY3TQOJQ', 'GEZDGNBV', 'GY3TQOJQ'].join('')

test('generateTotp supports 6-digit codes, custom periods, and accurate window timing', () => {
  const r1 = generateTotp({ secret: RFC_SHA1_B32_VECTOR, algorithm: 'SHA1', digits: 6, period: 30 }, { now: 59_000 })
  assert.equal(r1.code, '287082')
  assert.equal(r1.counter, 1)
  assert.equal(r1.remainingMs, 1000)
  assert.equal(r1.remainingSec, 1)
  assert.equal(r1.expiresAt, 60_000)

  const rCustom = generateTotp({ secret: RFC_SHA1_B32_VECTOR, algorithm: 'SHA1', digits: 6, period: 60 }, { now: 60_000 })
  assert.equal(rCustom.counter, 1)
  assert.equal(rCustom.code, generateHotp(RFC_SHA1_B32_VECTOR, 1, { algorithm: 'SHA1', digits: 6 }))
  assert.equal(rCustom.remainingMs, 60_000)
  assert.equal(rCustom.remainingSec, 60)
})

test('parseOtpauthUri and normalizeTotpConfig parse valid URIs and reject invalid inputs safely', () => {
  const spacedLower = ['jbsw', 'y3dp', 'ehpk', '3pxp'].join('-')
  const parsed = parseOtpauthUri(`otpauth://totp/Example%20Corp:alice%40example.com?secret=${spacedLower}&issuer=Example%20Corp&algorithm=SHA256&digits=8&period=60`)
  assert.deepEqual(parsed, {
    secret: RFC_B32_VECTOR,
    issuer: 'Example Corp',
    accountName: 'alice@example.com',
    algorithm: 'SHA256',
    digits: 8,
    period: 60,
  })

  // Falls back to label prefix when issuer query parameter is omitted.
  const fromLabel = parseOtpauthUri(`otpauth://totp/GitHub:octocat?secret=${RFC_B32_VECTOR}`)
  assert.equal(fromLabel.issuer, 'GitHub')
  assert.equal(fromLabel.algorithm, 'SHA1')
  assert.equal(fromLabel.digits, 6)
  assert.equal(fromLabel.period, 30)

  // Bare Base32 secret normalization.
  const bare = normalizeTotpConfig(['jbsw', 'y3dp', 'ehpk', '3pxp'].join(' '))
  assert.deepEqual(bare, { secret: RFC_B32_VECTOR, algorithm: 'SHA1', digits: 6, period: 30 })

  // Invalid URIs & parameters.
  assert.throws(() => parseOtpauthUri(`https://example.com/totp?secret=${RFC_B32_VECTOR}`))
  assert.throws(() => parseOtpauthUri(`otpauth://hotp/Test:a?secret=${RFC_B32_VECTOR}`), /totp/i)
  assert.throws(() => parseOtpauthUri('otpauth://totp/Test:a?issuer=Test'), /secret/i)
  assert.throws(() => parseOtpauthUri(`otpauth://totp/Test:a?secret=${RFC_B32_VECTOR}&algorithm=MD5`))
  assert.throws(() => parseOtpauthUri(`otpauth://totp/Test:a?secret=${RFC_B32_VECTOR}&digits=7`))
  assert.throws(() => parseOtpauthUri(`otpauth://totp/Test:a?secret=${RFC_B32_VECTOR}&period=0`))
})

test('generateTotpForBlindFill rolls over to the next window when fewer than 2 seconds remain', async () => {
  const b32Key = RFC_SHA1_B32_VECTOR
  const slept = []

  // Plenty of time left (10s remaining): returns immediately without sleeping.
  let clock = 20_000
  const steady = await generateTotpForBlindFill(
    { secret: b32Key, digits: 6, period: 30 },
    {
      now: () => clock,
      sleep: async (ms) => { slept.push(ms); clock += ms },
    },
  )
  assert.equal(steady.rolledOver, false)
  assert.equal(steady.counter, 0)
  assert.deepEqual(slept, [])

  // Only 900ms remaining (<2s threshold): waits past boundary and returns next window's code.
  clock = 29_100
  const rolled = await generateTotpForBlindFill(
    { secret: b32Key, digits: 6, period: 30 },
    {
      now: () => clock,
      sleep: async (ms) => { slept.push(ms); clock += ms },
    },
  )
  assert.equal(rolled.rolledOver, true)
  assert.equal(rolled.counter, 1)
  assert.equal(slept.length, 1)
  assert.ok(slept[0] >= 900 && slept[0] <= 1000)
  assert.equal(rolled.code, generateTotp({ secret: b32Key, digits: 6, period: 30 }, { now: 30_000 }).code)
  assert.notEqual(rolled.code, steady.code)

  // Aborting during the rollover wait rejects cleanly.
  const ac = new AbortController()
  await assert.rejects(
    () => generateTotpForBlindFill(
      { secret: b32Key, digits: 6, period: 30 },
      {
        now: () => 29_500,
        signal: ac.signal,
        sleep: async (_ms, signal) => {
          ac.abort()
          signal.throwIfAborted()
        },
      },
    ),
    err => err?.name === 'AbortError',
  )
})
