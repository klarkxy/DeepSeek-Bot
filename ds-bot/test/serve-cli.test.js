import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { redactLogText, serveStatus, serveStop } from '../../app/src/serve-runner.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI_BIN = join(HERE, '..', 'bin', 'ds-bot-cli.mjs')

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

test('redactLogText scrubs launch tokens, bearer headers, JSON secrets, and sk- keys', () => {
  const sample = [
    'ds-bot serve: http://127.0.0.1:3080/?token=launch_secret_abc123&mode=web',
    'Authorization: Bearer dsb_live_token_998877',
    '{"token":"json_tok_555","passphrase":"my_vault_phrase"}',
    'loaded key sk-abcdefghijklmnopqrstuvwxyz012345',
  ].join('\n')
  const redacted = redactLogText(sample)
  assert.doesNotMatch(redacted, /launch_secret_abc123/)
  assert.doesNotMatch(redacted, /dsb_live_token_998877/)
  assert.doesNotMatch(redacted, /json_tok_555/)
  assert.doesNotMatch(redacted, /my_vault_phrase/)
  assert.doesNotMatch(redacted, /sk-abcdefghijklmnopqrstuvwxyz012345/)
  assert.match(redacted, /\?token=\*\*\*REDACTED\*\*\*&mode=web/)
})

test('serveStatus and serveStop self-heal stale or recycled pidfiles idempotently', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-serve-stale-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const pidFile = join(home, 'bot', 'serve.pid')
  mkdirSync(join(home, 'bot'), { recursive: true })

  // 1. Dead PID
  writeFileSync(pidFile, JSON.stringify({ pid: 99999999, startedAt: 1, port: 3080, ui: 'web' }))
  const deadStatus = serveStatus({ home, isAlive: () => false })
  assert.equal(deadStatus.running, false)
  assert.equal(deadStatus.staleCleaned, true)
  assert.equal(existsSync(pidFile), false)

  // 2. Recycled PID (alive, but processStart mismatches)
  writeFileSync(pidFile, JSON.stringify({ pid: process.pid, processStart: 'old-boot-epoch', startedAt: 1, port: 3080, ui: 'web' }))
  const recycled = serveStatus({ home, isAlive: () => true, processStart: () => 'new-boot-epoch' })
  assert.equal(recycled.running, false)
  assert.equal(recycled.staleCleaned, true)
  assert.equal(existsSync(pidFile), false)

  // 3. Stopping an already-stopped home exits cleanly
  const stopIdle = await serveStop({ home })
  assert.equal(stopIdle.ok, true)
  assert.equal(stopIdle.alreadyStopped, true)
})

test('E2E CLI lifecycle: ds-bot init -> ds-bot serve --ui none -> status -> duplicate conflict -> redacted 0600 host.log -> stop', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-serve-e2e-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  // 1. ds-bot init
  const initRun = spawnSync(
    process.execPath,
    [CLI_BIN, 'init', '--home', home, '--no-import', '--non-interactive', '--json'],
    {
      cwd: tmpdir(),
      env: { ...process.env, DEEPSEEK_API_KEY: 'sk-e2e-init-key-1234567890', DSH_TELEMETRY_DISABLED: '1' },
      encoding: 'utf8',
    },
  )
  assert.equal(initRun.status, 0, `init failed: ${initRun.stderr}`)
  const initJson = JSON.parse(initRun.stdout)
  assert.equal(initJson.keyConfigured, true)

  // 2. ds-bot serve --ui none (invoked from neutral tmpdir cwd!)
  const port = await getFreePort()
  const daemon = spawn(
    process.execPath,
    [CLI_BIN, 'serve', '--home', home, '--host', '127.0.0.1', '--port', String(port), '--ui', 'none', '--link-listen', '127.0.0.1:0'],
    {
      cwd: tmpdir(),
      env: { ...process.env, DSH_TELEMETRY_DISABLED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  t.after(() => { if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL') })

  let stdout = ''
  let stderr = ''
  daemon.stdout.setEncoding('utf8')
  daemon.stderr.setEncoding('utf8')
  daemon.stdout.on('data', chunk => { stdout += chunk })
  daemon.stderr.on('data', chunk => { stderr += chunk })

  const deadline = Date.now() + 45_000
  while (!stdout.includes('ds-bot serve: http://') && Date.now() < deadline) {
    if (daemon.exitCode !== null) {
      assert.fail(`serve exited early (${daemon.exitCode}): ${stderr}`)
    }
    await new Promise(r => setTimeout(r, 100))
  }
  assert.match(stdout, /ds-bot serve: http:\/\/127\.0\.0\.1:\d+\/.*\(ui=none, pid=\d+\)/)

  // 3. ds-bot serve status --json
  const statusRun = spawnSync(
    process.execPath,
    [CLI_BIN, 'serve', 'status', '--home', home, '--json'],
    { cwd: tmpdir(), encoding: 'utf8' },
  )
  assert.equal(statusRun.status, 0, `status failed: ${statusRun.stderr}`)
  const statusJson = JSON.parse(statusRun.stdout)
  assert.equal(statusJson.running, true)
  assert.equal(statusJson.pid, daemon.pid)
  assert.equal(statusJson.port, port)
  assert.equal(statusJson.ui, 'none')

  // 4. Duplicate ds-bot serve must fail with exit code 1 AND preserve the active pidfile
  const dupRun = spawnSync(
    process.execPath,
    [CLI_BIN, 'serve', '--home', home, '--port', '0', '--ui', 'none'],
    { cwd: tmpdir(), encoding: 'utf8' },
  )
  assert.equal(dupRun.status, 1)
  assert.match(dupRun.stderr, /already running/)
  assert.equal(existsSync(join(home, 'bot', 'serve.pid')), true, 'duplicate start must not delete owner serve.pid')

  // 5. host.log exists with 0600 permissions and redacts the launch token
  const logFile = join(home, 'bot', 'logs', 'host.log')
  assert.equal(existsSync(logFile), true)
  if (process.platform !== 'win32') {
    assert.equal(statSync(logFile).mode & 0o777, 0o600)
  }
  const logText = readFileSync(logFile, 'utf8')
  assert.match(logText, /token=\*\*\*REDACTED\*\*\*/)

  // 6. ds-bot serve stop --json
  const stopRun = spawnSync(
    process.execPath,
    [CLI_BIN, 'serve', 'stop', '--home', home, '--json'],
    { cwd: tmpdir(), encoding: 'utf8' },
  )
  assert.equal(stopRun.status, 0, `stop failed: ${stopRun.stderr}`)
  const stopJson = JSON.parse(stopRun.stdout)
  assert.equal(stopJson.stopped, true)
  assert.equal(stopJson.pid, daemon.pid)
  assert.equal(existsSync(join(home, 'bot', 'serve.pid')), false)
  assert.equal(existsSync(join(home, 'bot', 'state.lock')), false)
}, { timeout: 120_000 })
