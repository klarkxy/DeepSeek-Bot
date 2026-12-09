import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { migrateWebProfile } from '../src/migrate-web-profile.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, '..', '..')
const CLI_BIN = join(REPO_ROOT, 'ds-bot', 'bin', 'ds-bot-cli.mjs')
const DOCKER_PATCH = join(REPO_ROOT, 'docker', 'docker.patch.yml')

const root = mkdtempSync(join(tmpdir(), 'ds-bot-migrate-docker-'))
after(() => { rmSync(root, { recursive: true, force: true }) })

async function getFreePort() {
  return await new Promise((resolvePort, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(err => (err ? reject(err) : resolvePort(port)))
    })
    srv.on('error', reject)
  })
}

describe('Docker legacy /data/profiles/web migration (migrate-web-profile.mjs)', () => {
  test('initializes a brand-new /data volume directly on profiles/ds-bot with 0600 manifest', () => {
    const dataDir = join(root, 'fresh-data')
    const res = migrateWebProfile({ dataDir })
    assert.equal(res.action, 'initialized')
    const pkgFile = join(dataDir, 'profiles', 'ds-bot', 'package.json')
    assert.equal(existsSync(pkgFile), true)
    if (process.platform !== 'win32') {
      assert.equal(statSync(pkgFile).mode & 0o777, 0o600)
    }
    const second = migrateWebProfile({ dataDir })
    assert.equal(second.action, 'already-migrated')
  })

  test('recovers mid-crash partial profiles/ds-bot/package.json without losing cordis.patch.yml rows and creates fresh backup even after prior rollback', () => {
    const dataDir = join(root, 'crash-recovery-data')
    const profilesDir = join(dataDir, 'profiles')
    const webDir = join(profilesDir, 'web')
    const dsDir = join(profilesDir, 'ds-bot')
    const oldBackup = join(profilesDir, 'web.bak-1600000000000')
    mkdirSync(webDir, { recursive: true })
    mkdirSync(dsDir, { recursive: true })
    mkdirSync(oldBackup, { recursive: true })
    writeFileSync(join(oldBackup, 'package.json'), '{"name":"old-rollback-backup"}')
    writeFileSync(join(webDir, 'package.json'), '{"name":"current-legacy-web"}')
    writeFileSync(join(webDir, 'cordis.patch.yml'), [
      '- id: llm-deepseek',
      '  config:',
      '    baseURL: https://corp.proxy/v1',
      '- id: permission',
      '  config:',
      '    mode: danger-full-access',
      '',
    ].join('\n'))
    // Simulate crash right after initDsBotProfile wrote package.json before .migrated-from-web or cordis.patch.yml
    writeFileSync(join(dsDir, 'package.json'), JSON.stringify({
      name: 'ds-bot-profile',
      private: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsbot-engine', 'ds-bot'] } },
    }))

    const recovered = migrateWebProfile({ dataDir, now: () => 1700000123456 })
    assert.equal(recovered.action, 'migrated')
    assert.equal(recovered.backupDir, join(profilesDir, 'web.bak-1700000123456'))
    assert.equal(JSON.parse(readFileSync(join(recovered.backupDir, 'package.json'), 'utf8')).name, 'current-legacy-web')
    const patch = readFileSync(join(dsDir, 'cordis.patch.yml'), 'utf8')
    assert.match(patch, /https:\/\/corp\.proxy\/v1/)
    assert.match(patch, /danger-full-access/)

    const pkg = JSON.parse(readFileSync(join(dsDir, 'package.json'), 'utf8'))
    assert.deepEqual(pkg.dependencies, {})

    const idempotent = migrateWebProfile({ dataDir, now: () => 1700000999999 })
    assert.equal(idempotent.action, 'already-migrated')
  })

  test('backs up legacy profiles/web, migrates model rows, recovers interrupted retries, and serves migrated team on ds-bot serve --ui web', async (t) => {
    const dataDir = join(root, 'legacy-data')
    const webDir = join(dataDir, 'profiles', 'web')
    mkdirSync(webDir, { recursive: true })
    mkdirSync(join(dataDir, 'bot'), { recursive: true })
    writeFileSync(join(webDir, 'package.json'), JSON.stringify({ name: 'web-profile', dependencies: { 'ds-bot': 'file:/opt/ds-bot/ds-bot.tgz' } }))
    writeFileSync(join(webDir, 'cordis.patch.yml'), [
      '- id: webserver',
      '  config:',
      '    port: 9999',
      '- id: llm-deepseek',
      '  config:',
      '    baseURL: https://api.deepseek.com/anthropic',
      '',
    ].join('\n'))
    writeFileSync(join(dataDir, 'bot', 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['captain'],
      bots: {
        captain: {
          id: 'captain',
          sessionId: 'sess-captain',
          name: 'Captain',
          role: 'Lead',
          instructions: 'Keep ship steady',
          createdAt: 42,
        },
      },
      rooms: {},
    }))

    // Simulate interrupted debris (empty profiles/ds-bot + .web-bak-tmp-*): must self-heal cleanly.
    mkdirSync(join(dataDir, 'profiles', 'ds-bot'), { recursive: true })
    mkdirSync(join(dataDir, 'profiles', '.web-bak-tmp-111'), { recursive: true })

    const migrated = migrateWebProfile({ dataDir, now: () => 1700000000000 })
    assert.equal(migrated.action, 'migrated')
    assert.equal(migrated.backupDir, join(dataDir, 'profiles', 'web.bak-1700000000000'))
    assert.equal(existsSync(join(migrated.backupDir, 'package.json')), true)
    assert.deepEqual(migrated.migratedRows, ['llm-deepseek'])

    const dsPatch = readFileSync(join(dataDir, 'profiles', 'ds-bot', 'cordis.patch.yml'), 'utf8')
    assert.match(dsPatch, /llm-deepseek/)
    assert.doesNotMatch(dsPatch, /port: 9999/, 'legacy web profile webserver row must not clobber ds-bot profile')

    // Re-running migration does not create a second backup.
    const again = migrateWebProfile({ dataDir, now: () => 1700000009999 })
    assert.equal(again.action, 'already-migrated')
    const backups = readdirSync(join(dataDir, 'profiles')).filter(n => n.startsWith('web.bak-'))
    assert.equal(backups.length, 1)

    // Boot `ds-bot serve --ui web --patch docker/docker.patch.yml` on the migrated dataDir and verify HTTP UI + migrated Bot state!
    const port = await getFreePort()
    const child = spawn(
      process.execPath,
      [CLI_BIN, 'serve', '--home', dataDir, '--ui', 'web', '--patch', DOCKER_PATCH, '--host', '127.0.0.1', '--port', String(port), '--link-listen', '127.0.0.1:0'],
      {
        cwd: tmpdir(),
        env: { ...process.env, DS_BOT_DOCKER: '1', DSH_TELEMETRY_DISABLED: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })

    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })

    const deadline = Date.now() + 45_000
    while (!stdout.includes('ds-bot serve: http://') && Date.now() < deadline) {
      if (child.exitCode !== null) assert.fail(`serve exited early (${child.exitCode}): ${stderr}`)
      await new Promise(r => setTimeout(r, 100))
    }

    const loginUrl = stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)?.[0]
    assert.ok(loginUrl, `must emit login URL in stdout: ${stdout}`)

    const loginRes = await fetch(loginUrl, { redirect: 'manual' })
    const cookie = loginRes.headers.getSetCookie().map(v => v.split(';')[0]).join('; ')
    assert.ok(cookie, 'launch token exchange must set session cookie')

    const indexRes = await fetch(`http://127.0.0.1:${port}/`, { headers: { cookie } })
    assert.equal(indexRes.status, 200, 'app/ui/dist frontend must be served on /')
    const html = await indexRes.text()
    assert.match(html, /<!doctype html>/i)

    const apiRes = await fetch(`http://127.0.0.1:${port}/api/bot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ endpoint: 'state', payload: {} }),
    })
    assert.equal(apiRes.status, 200)
    const body = await apiRes.json()
    assert.equal(body.ok, true)
    assert.equal(body.value.bots.some(b => b.id === 'captain' && b.name === 'Captain'), true, 'migrated Bot team must load intact')
    assert.equal(body.value.hostCapabilities.kind, 'serve')
    assert.equal(body.value.hostCapabilities.ownFrontend, true)

    child.kill('SIGTERM')
    await new Promise(resolveExit => child.once('exit', resolveExit))
  }, { timeout: 120_000 })
})
