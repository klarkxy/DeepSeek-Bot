import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { runInit, upsertDotEnvFile, validateApiKeyValue } from '../src/init-cli.mjs'

const root = mkdtempSync(join(tmpdir(), 'ds-bot-init-cli-'))
after(() => { rmSync(root, { recursive: true, force: true }) })

describe('ds-bot init (init-cli.mjs)', () => {
  test('initializes ds-bot profile, writes 0600 .env, and preserves existing entries idempotently', async () => {
    const home = join(root, 'fresh-home')
    const workspace = join(root, 'fresh-work')
    const passFile = join(root, 'secrets.pass')
    writeFileSync(passFile, 'correct-horse-battery-staple\n', { mode: 0o600 })

    const res = await runInit({
      home,
      workspace,
      provider: 'deepseek',
      passphraseFile: passFile,
      skipImport: true,
      nonInteractive: true,
      env: { DEEPSEEK_API_KEY: 'sk-test-deepseek-key-123456' },
    })

    assert.equal(res.ok, true)
    assert.equal(res.keyConfigured, true)
    assert.equal(res.secretsPassphraseConfigured, true)
    assert.equal(existsSync(join(home, 'profiles', 'ds-bot', 'cordis.patch.yml')), true)
    assert.equal(existsSync(join(home, 'profiles', 'ds-bot', 'package.json')), true)

    const envFile = join(home, '.env')
    assert.equal(existsSync(envFile), true)
    if (process.platform !== 'win32') {
      assert.equal(statSync(envFile).mode & 0o777, 0o600)
    }
    const envContent = readFileSync(envFile, 'utf8')
    assert.match(envContent, /^DEEPSEEK_API_KEY=sk-test-deepseek-key-123456$/m)
    assert.match(envContent, /^DS_BOT_SECRETS_PASSPHRASE_FILE=/m)

    // Add a custom line and re-run init for another provider: both keys must coexist.
    upsertDotEnvFile(envFile, { CUSTOM_FLAG: 'keep-me' })
    const second = await runInit({
      home,
      workspace,
      provider: 'openai',
      apiKey: 'sk-openai-second-key-789012',
      skipImport: true,
      nonInteractive: true,
      env: {},
    })
    assert.equal(second.keyConfigured, true)
    const merged = readFileSync(envFile, 'utf8')
    assert.match(merged, /^DEEPSEEK_API_KEY=sk-test-deepseek-key-123456$/m)
    assert.match(merged, /^OPENAI_API_KEY=sk-openai-second-key-789012$/m)
    assert.match(merged, /^CUSTOM_FLAG=keep-me$/m)
  })

  test('imports an existing ~/.dsh team read-only without mutating source directory', async () => {
    const srcDsh = join(root, 'source-dsh')
    const dstHome = join(root, 'imported-home')
    const dstWork = join(root, 'imported-work')
    mkdirSync(join(srcDsh, 'bot', 'workspace'), { recursive: true })
    writeFileSync(join(srcDsh, 'bot', 'workspace', 'hello.md'), '# Team Note\n')
    const srcState = JSON.stringify({
      version: 1,
      mainBotIds: ['alpha'],
      bots: {
        alpha: {
          id: 'alpha',
          sessionId: 'sess-alpha',
          name: 'Alpha',
          role: 'Engineer',
          instructions: 'Build cleanly',
          createdAt: 100,
        },
      },
      rooms: {},
    }, null, 2)
    writeFileSync(join(srcDsh, 'bot', 'state.json'), srcState)

    const res = await runInit({
      home: dstHome,
      workspace: dstWork,
      importFrom: srcDsh,
      nonInteractive: true,
      env: { DEEPSEEK_API_KEY: 'sk-import-key-123456789' },
    })

    assert.equal(res.imported, true)
    assert.equal(res.importedFrom, srcDsh)
    assert.equal(readFileSync(join(srcDsh, 'bot', 'state.json'), 'utf8'), srcState, 'source ~/.dsh state.json must stay untouched')
    assert.equal(existsSync(join(dstWork, 'hello.md')), true)
    const importedTeam = JSON.parse(readFileSync(join(dstHome, 'bot', 'state.json'), 'utf8'))
    assert.equal(importedTeam.bots.alpha.name, 'Alpha')
    assert.equal(existsSync(join(dstHome, 'profiles', 'ds-bot', 'cordis.patch.yml')), true)

    // Re-running init when a team already exists skips re-import cleanly.
    const rerun = await runInit({
      home: dstHome,
      workspace: dstWork,
      importFrom: srcDsh,
      nonInteractive: true,
      env: {},
    })
    assert.equal(rerun.imported, false)
  })

  test('rejects malformed API key assignments and missing passphrase files', async () => {
    assert.throws(() => validateApiKeyValue('DEEPSEEK_API_KEY=sk-123'), /raw API key value/)
    assert.throws(() => validateApiKeyValue('"sk-quoted"'), /without surrounding quotes/)
    await assert.rejects(
      () => runInit({
        home: join(root, 'bad-pass-home'),
        passphraseFile: join(root, 'does-not-exist.pass'),
        skipImport: true,
        nonInteractive: true,
      }),
      /does not exist or is empty/,
    )
  })
})
