import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { parseEnv } from 'node:util'
import { keyEnvNameForProvider, runInit, upsertDotEnvFile, validateApiKeyValue } from '../src/init-cli.mjs'

const root = mkdtempSync(join(tmpdir(), 'ds-bot-init-cli-'))
after(() => { rmSync(root, { recursive: true, force: true }) })

describe('ds-bot init (init-cli.mjs)', () => {
  test('initializes ds-bot profile, persists DS_BOT_WORKSPACE, quotes #/spaces for util.parseEnv, and enforces 0600/0700', async () => {
    const home = join(root, 'fresh-home')
    const workspace = join(root, 'fresh work #1')
    const passFile = join(root, 'secrets.pass')
    writeFileSync(passFile, 'correct-horse-battery-staple\n', { mode: 0o600 })

    const res = await runInit({
      home,
      workspace,
      provider: 'deepseek',
      baseUrl: 'https://proxy.example.test/v1#route',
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
      assert.equal(statSync(home).mode & 0o777, 0o700)
      assert.equal(statSync(envFile).mode & 0o777, 0o600)
    }
    const parsed = parseEnv(readFileSync(envFile, 'utf8'))
    assert.equal(parsed.DEEPSEEK_API_KEY, 'sk-test-deepseek-key-123456')
    assert.equal(parsed.DEEPSEEK_BASE_URL, 'https://proxy.example.test/v1#route')
    assert.equal(parsed.DS_BOT_WORKSPACE, workspace)
    assert.equal(parsed.DS_BOT_SECRETS_PASSPHRASE_FILE, passFile)

    // Existing `export CUSTOM_FLAG="keep # me"` lines survive and update in-place without duplicates.
    writeFileSync(envFile, `${readFileSync(envFile, 'utf8')}export CUSTOM_FLAG="keep # me"\n`, { mode: 0o600 })
    const second = await runInit({
      home,
      workspace,
      provider: 'openai',
      apiKey: 'sk-openai-second-key-789012',
      baseUrl: 'https://api.openai.example/v1',
      skipImport: true,
      nonInteractive: true,
      env: {},
    })
    assert.equal(second.keyConfigured, true)
    const merged = parseEnv(readFileSync(envFile, 'utf8'))
    assert.equal(merged.DEEPSEEK_API_KEY, 'sk-test-deepseek-key-123456')
    assert.equal(merged.OPENAI_API_KEY, 'sk-openai-second-key-789012')
    assert.equal(merged.OPENAI_BASE_URL, 'https://api.openai.example/v1')
    assert.equal(merged.CUSTOM_FLAG, 'keep # me')

    // Updating an exported variable replaces it in place cleanly.
    upsertDotEnvFile(envFile, { CUSTOM_FLAG: 'updated #2' })
    const afterExportUpdate = parseEnv(readFileSync(envFile, 'utf8'))
    assert.equal(afterExportUpdate.CUSTOM_FLAG, 'updated #2')
  })

  test('imports ~/.dsh team before .env upsert, copies desktop profile MODEL_ROWS, leaves serve.pid behind, and rejects live source/target locks', async () => {
    const srcDsh = join(root, 'source-dsh')
    const dstHome = join(root, 'imported-home')
    const dstWork = join(root, 'imported-work')
    mkdirSync(join(srcDsh, 'bot', 'workspace'), { recursive: true })
    mkdirSync(join(srcDsh, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(srcDsh, 'bot', 'workspace', 'hello.md'), '# Team Note\n')
    writeFileSync(join(srcDsh, '.env'), 'SOURCE_ONLY_KEY=from-source-dsh\nDEEPSEEK_API_KEY=sk-old-source-key-000000\n')
    writeFileSync(
      join(srcDsh, 'profiles', 'desktop', 'cordis.patch.yml'),
      [
        '- id: agent-default-model',
        '  config:',
        '    model: deepseek/deepseek-reasoner',
        '- id: unrelated-plugin-row',
        '  config:',
        '    enabled: true',
        '',
      ].join('\n'),
    )
    // A leftover serve.pid in source must NOT be copied into the imported target home.
    writeFileSync(join(srcDsh, 'bot', 'serve.pid'), JSON.stringify({ pid: 42424, home: srcDsh }))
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

    // 1. Live state.lock on source must block import cleanly.
    const srcLock = join(srcDsh, 'bot', 'state.lock')
    writeFileSync(srcLock, JSON.stringify({ pid: process.pid, host: hostname(), since: Date.now() }))
    await assert.rejects(
      () => runInit({
        home: dstHome,
        workspace: dstWork,
        importFrom: srcDsh,
        nonInteractive: true,
        env: {},
      }),
      /Source DSH home .* is currently in use/,
    )
    rmSync(srcLock, { force: true })

    // 2. Clean import brings over source `.env` AND `desktop` MODEL_ROWS, while explicit --api-key overrides source `.env`.
    const res = await runInit({
      home: dstHome,
      workspace: dstWork,
      importFrom: srcDsh,
      apiKey: 'sk-override-target-key-999999',
      nonInteractive: true,
      env: {},
    })

    assert.equal(res.imported, true)
    assert.equal(res.importedFrom, srcDsh)
    assert.equal(readFileSync(join(srcDsh, 'bot', 'state.json'), 'utf8'), srcState, 'source ~/.dsh state.json must stay untouched')
    assert.equal(existsSync(join(dstWork, 'hello.md')), true)
    assert.equal(existsSync(join(dstHome, 'bot', 'serve.pid')), false, 'serve.pid must be left behind on import')

    const dstEnv = parseEnv(readFileSync(join(dstHome, '.env'), 'utf8'))
    assert.equal(dstEnv.SOURCE_ONLY_KEY, 'from-source-dsh', 'source .env must be imported before target overrides')
    assert.equal(dstEnv.DEEPSEEK_API_KEY, 'sk-override-target-key-999999', 'explicit init apiKey must layer over imported .env')
    assert.equal(dstEnv.DS_BOT_WORKSPACE, dstWork)

    const patchText = readFileSync(join(dstHome, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8')
    assert.match(patchText, /deepseek\/deepseek-reasoner/, 'desktop profile MODEL_ROWS must import into ds-bot profile')
    assert.doesNotMatch(patchText, /unrelated-plugin-row/)

    // 3. Re-running init when target home has a live state.lock fails fast without mutating .env.
    writeFileSync(join(dstHome, 'bot', 'state.lock'), JSON.stringify({ pid: process.pid, host: hostname(), since: Date.now() }))
    await assert.rejects(
      () => runInit({
        home: dstHome,
        apiKey: 'sk-should-not-write-while-live',
        skipImport: true,
        nonInteractive: true,
      }),
      /Target DS Bot home .* is currently in use/,
    )
    rmSync(join(dstHome, 'bot', 'state.lock'), { force: true })
  })

  test('rejects malformed provider names, newline base URLs, bad API keys, and missing passphrase files', async () => {
    assert.throws(() => keyEnvNameForProvider(''), /cannot be empty/)
    assert.throws(() => keyEnvNameForProvider('123bad'), /must start with an ASCII letter/)
    assert.throws(() => keyEnvNameForProvider('dsh'), /reserved environment variable prefix/)
    assert.throws(() => keyEnvNameForProvider('xdg_custom'), /reserved environment variable prefix/)
    assert.throws(() => validateApiKeyValue('DEEPSEEK_API_KEY=sk-123'), /raw API key value/)
    assert.throws(() => validateApiKeyValue('"sk-quoted"'), /without surrounding quotes/)

    await assert.rejects(
      () => runInit({
        home: join(root, 'bad-url-home'),
        baseUrl: 'https://api.deepseek.com/v1\nINJECTED=1',
        skipImport: true,
        nonInteractive: true,
      }),
      /Invalid --base-url/,
    )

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
