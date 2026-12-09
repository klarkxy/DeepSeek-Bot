import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { installDualLogSink, redactLogText, runServe, serveStatus, serveStop } from '../../app/src/serve-runner.mjs'
import { main as cliMain } from '../bin/ds-bot-cli.mjs'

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

test('redactLogText and installDualLogSink scrub split-chunk UTF-8 tokens, fragments, basic-auth URLs, single/escaped quotes, dsb_ and sk- keys', () => {
  const sample = [
    'ds-bot serve: http://127.0.0.1:3080/#token=frag_secret_111&api_key=query_key_222',
    'proxy https://alice:super_pass_333@proxy.internal:8443/path',
    'Authorization: Bearer dsb_live_token_998877665544',
    '{"token":"json_\\"escaped\\"_555","passphrase":"my_vault_phrase"}',
    "{ apiKey: 'inspect_single_quote_777', secret: 'inspect_secret_888' }",
    'raw token dsb_standalone_token_123456789 and sk-abcdefghijklmnopqrstuvwxyz012345',
  ].join('\n')
  const redacted = redactLogText(sample)
  for (const secret of [
    'frag_secret_111',
    'query_key_222',
    'super_pass_333',
    'dsb_live_token_998877665544',
    'escaped',
    'my_vault_phrase',
    'inspect_single_quote_777',
    'inspect_secret_888',
    'dsb_standalone_token_123456789',
    'sk-abcdefghijklmnopqrstuvwxyz012345',
  ]) {
    assert.equal(redacted.includes(secret), false, `expected ${secret} to be redacted in:\n${redacted}`)
  }

  // Split multi-byte UTF-8 and split secret token across consecutive write() calls:
  const logDir = mkdtempSync(join(tmpdir(), 'ds-bot-logsink-'))
  try {
    const logFile = join(logDir, 'host.log')
    const fakeProc = {
      stdout: { write: () => true },
      stderr: { write: () => true },
    }
    const sink = installDualLogSink(logFile, { proc: fakeProc })
    const utf8Emoji = Buffer.from('启动节点 🚀 ?token=split_launch_secret_999\n', 'utf8')
    fakeProc.stdout.write(utf8Emoji.subarray(0, 8)) // splits inside multi-byte UTF-8 character
    fakeProc.stdout.write(utf8Emoji.subarray(8, 26)) // splits inside `?token=split_...`
    fakeProc.stdout.write(new Uint8Array(utf8Emoji.subarray(26)))
    fakeProc.stderr.write('trailing line sk-partial')
    fakeProc.stderr.write('_secret_key_1234567890')
    sink.close()

    const disk = readFileSync(logFile, 'utf8')
    assert.match(disk, /启动节点 🚀 \?token=\*\*\*REDACTED\*\*\*/)
    assert.doesNotMatch(disk, /split_launch_secret_999/)
    assert.doesNotMatch(disk, /_secret_key_1234567890/)
    assert.doesNotMatch(disk, /\uFFFD/, 'split UTF-8 chunks must decode without replacement characters')
  } finally {
    rmSync(logDir, { recursive: true, force: true })
  }
})

test('serveStatus and serveStop handle dead PIDs, recycled PIDs, zombies (processStart null), cross-home pidfiles, and wait for kernel exit', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-serve-stale-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const pidFile = join(home, 'bot', 'serve.pid')
  mkdirSync(join(home, 'bot'), { recursive: true })

  // 1. Dead PID
  writeFileSync(pidFile, JSON.stringify({ pid: 99999999, startedAt: 1, port: 3080, ui: 'web', home }))
  const deadStatus = serveStatus({ home, isAlive: () => false })
  assert.equal(deadStatus.running, false)
  assert.equal(deadStatus.staleCleaned, true)
  assert.equal(existsSync(pidFile), false)

  // 2. Recycled PID (alive, but processStart mismatches)
  writeFileSync(pidFile, JSON.stringify({ pid: process.pid, processStart: 'old-boot-epoch', startedAt: 1, port: 3080, ui: 'web', home }))
  const recycled = serveStatus({ home, isAlive: () => true, processStart: () => 'new-boot-epoch' })
  assert.equal(recycled.running, false)
  assert.equal(recycled.staleCleaned, true)
  assert.equal(existsSync(pidFile), false)

  // 3. Zombie PID (isAlive true, processStart returns null even without recorded processStart)
  writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startedAt: 1, port: 3080, ui: 'web', home }))
  const zombie = serveStatus({ home, isAlive: () => true, processStart: () => null })
  assert.equal(zombie.running, false)
  assert.equal(zombie.staleCleaned, true)
  assert.equal(existsSync(pidFile), false)

  // 4. Cross-home copied pidfile (record.home points elsewhere; must never signal live PID)
  let signaled = false
  writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startedAt: 1, port: 3080, ui: 'web', home: join(home, 'other-home') }))
  const crossStop = await serveStop({
    home,
    isAlive: () => true,
    processStart: () => 'same-epoch',
    killFn: () => { signaled = true },
  })
  assert.equal(signaled, false, 'cross-home pidfile must never signal foreign daemon PID')
  assert.equal(crossStop.alreadyStopped, true)
  assert.equal(existsSync(pidFile), false)

  // 5. serveStop waits until the kernel process actually exits even if serve.pid was unlinked early
  let alivePolls = 0
  writeFileSync(pidFile, JSON.stringify({ pid: 54321, processStart: 'epoch-54321', claimId: 'c1', startedAt: 1, port: 3080, ui: 'web', home }))
  const delayedStop = await serveStop({
    home,
    timeoutMs: 2000,
    isAlive: () => {
      alivePolls += 1
      return alivePolls < 5
    },
    processStart: () => 'epoch-54321',
    killFn: () => {
      // Simulate daemon unlinking serve.pid immediately while still draining sockets for 3 more polls.
      rmSync(pidFile, { force: true })
    },
  })
  assert.equal(delayedStop.stopped, true)
  assert.ok(alivePolls >= 5, `serveStop must wait for process exit after pidfile unlink (alivePolls=${alivePolls})`)
})

test('runServe waits for full engine shutdown on fatal error before resolving or closing host.log', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-serve-fatal-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, '.env'), 'DS_BOT_WORKSPACE="/custom/init/workspace"\n', { mode: 0o600 })

  const fakeProc = Object.assign(new EventEmitter(), {
    pid: process.pid,
    platform: process.platform,
    connected: false,
    exitCode: undefined,
    stdout: { write: () => true },
    stderr: { write: () => true },
  })

  let shutdownCompleted = false
  let observedWorkspace = null
  let observedTelemetry = null

  const exitCode = await runServe({
    home,
    env: {},
    proc: fakeProc,
    bootFn: () => {
      observedWorkspace = process.env.DS_BOT_WORKSPACE
      observedTelemetry = process.env.DSH_TELEMETRY_DISABLED
      const application = Promise.resolve({
        shutdown: {
          shutdown: async () => {
            await new Promise(r => setTimeout(r, 80))
            fakeProc.stderr.write('shutdown-drain-token ?token=drain_secret_999\n')
            shutdownCompleted = true
          },
        },
      })
      const finish = async () => {
        throw new Error('simulated post-boot fatal failure')
      }
      return { application, finish }
    },
  })

  assert.equal(exitCode, 1)
  assert.equal(shutdownCompleted, true, 'runServe must wait for application.shutdown.shutdown(1) before resolving on fatal')
  assert.equal(observedWorkspace, '/custom/init/workspace', 'runServe must load DS_BOT_WORKSPACE from <DSH_HOME>/.env')
  assert.equal(observedTelemetry, '1', 'runServe must default DSH_TELEMETRY_DISABLED=1 when telemetry opt-in is absent')
  assert.equal(existsSync(join(home, 'bot', 'serve.pid')), false)
  const logContents = readFileSync(join(home, 'bot', 'logs', 'host.log'), 'utf8')
  assert.match(logContents, /shutdown-drain-token \?token=\*\*\*REDACTED\*\*\*/, 'host.log must remain open and redacted until shutdown finishes')
})

test('CLI argument validation handles --json before subcommand, -h, missing option values, and invalid DS_BOT_ENGINE_ROOT', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-cli-flags-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  // `-h` on subcommands returns 0
  assert.equal(await cliMain(['node', 'ds-bot', 'serve', '-h']), 0)
  assert.equal(await cliMain(['node', 'ds-bot', 'init', '-h']), 0)

  // Missing values or out-of-range ports/timeouts return exit code 2
  assert.equal(await cliMain(['node', 'ds-bot', 'serve', '--port']), 2)
  assert.equal(await cliMain(['node', 'ds-bot', 'serve', '--port', '70000']), 2)
  assert.equal(await cliMain(['node', 'ds-bot', 'serve', 'stop', '--timeout', 'abc']), 2)
  assert.equal(await cliMain(['node', 'ds-bot', 'init', '--provider']), 2)
  assert.equal(await cliMain(['node', 'ds-bot', 'init', 'unexpected-arg']), 2)

  // `--json` before `stop` does not swallow `stop`
  assert.equal(await cliMain(['node', 'ds-bot', 'serve', '--json', 'stop', '--home', home]), 0)

  // Bad explicit DS_BOT_ENGINE_ROOT fails fast instead of silently falling back to repo app/
  const badEngine = spawnSync(
    process.execPath,
    [CLI_BIN, 'serve', 'status', '--home', home],
    {
      cwd: tmpdir(),
      env: { ...process.env, DS_BOT_ENGINE_ROOT: join(home, 'nonexistent-engine') },
      encoding: 'utf8',
    },
  )
  assert.equal(badEngine.status, 1)
  assert.match(badEngine.stderr, /Invalid DS_BOT_ENGINE_ROOT/)
})

test('E2E CLI lifecycle: ds-bot init -> ds-bot serve (DS_BOT_UI=none) -> status -> duplicate conflict -> redacted 0600 host.log -> --json stop', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-serve-e2e-'))
  const customWork = mkdtempSync(join(tmpdir(), 'ds-bot-serve-ws-'))
  t.after(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(customWork, { recursive: true, force: true })
  })

  // 1. ds-bot init with explicit --workspace
  const initRun = spawnSync(
    process.execPath,
    [CLI_BIN, 'init', '--home', home, '--workspace', customWork, '--no-import', '--non-interactive', '--json'],
    {
      cwd: tmpdir(),
      env: { ...process.env, DEEPSEEK_API_KEY: 'sk-e2e-init-key-1234567890', DSH_TELEMETRY_DISABLED: '1' },
      encoding: 'utf8',
    },
  )
  assert.equal(initRun.status, 0, `init failed: ${initRun.stderr}`)
  const initJson = JSON.parse(initRun.stdout)
  assert.equal(initJson.keyConfigured, true)
  assert.equal(initJson.workspace, customWork)

  // 2. ds-bot serve with DS_BOT_UI=none env (omitting --ui flag to verify env fallback!)
  const port = await getFreePort()
  const daemon = spawn(
    process.execPath,
    [CLI_BIN, 'serve', '--home', home, '--host', '127.0.0.1', '--port', String(port), '--link-listen', '127.0.0.1:0'],
    {
      cwd: tmpdir(),
      env: { ...process.env, DS_BOT_UI: 'none', DSH_TELEMETRY_DISABLED: '1' },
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

  // 6. ds-bot serve --json stop (boolean flag BEFORE subcommand!)
  const stopRun = spawnSync(
    process.execPath,
    [CLI_BIN, 'serve', '--json', 'stop', '--home', home],
    { cwd: tmpdir(), encoding: 'utf8' },
  )
  assert.equal(stopRun.status, 0, `stop failed: ${stopRun.stderr}`)
  const stopJson = JSON.parse(stopRun.stdout)
  assert.equal(stopJson.stopped, true)
  assert.equal(stopJson.pid, daemon.pid)
  assert.equal(existsSync(join(home, 'bot', 'serve.pid')), false)
  assert.equal(existsSync(join(home, 'bot', 'state.lock')), false)
}, { timeout: 120_000 })
