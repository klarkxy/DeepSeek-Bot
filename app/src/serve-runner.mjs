// Standalone headless & web-UI daemon runner for `ds-bot serve`, `status`, and `stop`.
// Manages `<bot-home>/serve.pid`, PID ownership checks, and redacted `<bot-home>/logs/host.log`.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bootHost, serve } from './host.mjs'
import { processStartDefault } from './import.mjs'

export function resolveServePaths({ home, env = process.env } = {}) {
  const explicit = typeof home === 'string' && home.trim() !== ''
    ? home.trim()
    : (env?.DS_BOT_HOME?.trim() || env?.DSH_HOME?.trim() || join(homedir(), '.ds-bot'))
  const dshHome = resolve(explicit)
  const botHome = join(dshHome, 'bot')
  const logDir = join(botHome, 'logs')
  return {
    dshHome,
    botHome,
    pidFile: join(botHome, 'serve.pid'),
    logDir,
    logFile: join(logDir, 'host.log'),
    apiEndpointFile: join(botHome, 'api-endpoint.json'),
  }
}

export function redactLogText(input) {
  const text = typeof input === 'string' ? input : String(input ?? '')
  return text
    .replace(/([?&](?:token|access_token|ticket)=)[^&\s"'#]+/gi, '$1***REDACTED***')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***REDACTED***')
    .replace(/("(?:token|secret|apiKey|passphrase)"\s*:\s*")[^"]*(")/gi, '$1***REDACTED***$2')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, 'sk-***REDACTED***')
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function writeAtomicJson(file, payload) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') {
    try { chmodSync(tmp, 0o600) } catch {}
  }
  renameSync(tmp, file)
  if (process.platform !== 'win32') {
    try { chmodSync(file, 0o600) } catch {}
  }
}

export function inspectServePid(paths, {
  isAlive = pidAlive,
  processStart = processStartDefault,
  platform = process.platform,
  cleanStale = true,
} = {}) {
  if (!existsSync(paths.pidFile)) {
    return { running: false, staleCleaned: false, record: null }
  }
  let record = null
  try {
    record = JSON.parse(readFileSync(paths.pidFile, 'utf8'))
  } catch {
    if (cleanStale) rmSync(paths.pidFile, { force: true })
    return { running: false, staleCleaned: cleanStale, record: null }
  }
  const pid = record?.pid
  if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) {
    if (cleanStale) rmSync(paths.pidFile, { force: true })
    return { running: false, staleCleaned: cleanStale, record: null }
  }
  if (record.processStart !== undefined && record.processStart !== null) {
    let actualStart
    try { actualStart = processStart(platform, pid) } catch { actualStart = undefined }
    if (actualStart !== undefined && actualStart !== null && typeof actualStart !== 'symbol' && String(actualStart) !== String(record.processStart)) {
      if (cleanStale) rmSync(paths.pidFile, { force: true })
      return { running: false, staleCleaned: cleanStale, record: null }
    }
  }
  return { running: true, staleCleaned: false, record }
}

export function releaseServePid(paths, expectedPid = process.pid) {
  if (!existsSync(paths.pidFile)) return false
  try {
    const current = JSON.parse(readFileSync(paths.pidFile, 'utf8'))
    if (current?.pid !== expectedPid) return false
  } catch {
    return false
  }
  rmSync(paths.pidFile, { force: true })
  return true
}

export function serveStatus({ home, env = process.env, isAlive, processStart, platform } = {}) {
  const paths = resolveServePaths({ home, env })
  const state = inspectServePid(paths, { isAlive, processStart, platform, cleanStale: true })
  return {
    running: state.running,
    staleCleaned: state.staleCleaned,
    pid: state.record?.pid ?? null,
    host: state.record?.host ?? null,
    port: state.record?.port ?? null,
    ui: state.record?.ui ?? null,
    startedAt: state.record?.startedAt ?? null,
    home: paths.dshHome,
    botHome: paths.botHome,
    pidFile: paths.pidFile,
    logFile: paths.logFile,
  }
}

export async function serveStop({
  home,
  env = process.env,
  timeoutMs = 10_000,
  isAlive = pidAlive,
  processStart = processStartDefault,
  platform = process.platform,
  killFn = (pid, sig) => process.kill(pid, sig),
} = {}) {
  const paths = resolveServePaths({ home, env })
  const initial = inspectServePid(paths, { isAlive, processStart, platform, cleanStale: true })
  if (!initial.running || !initial.record) {
    return {
      ok: true,
      stopped: false,
      alreadyStopped: true,
      staleCleaned: initial.staleCleaned,
      pid: null,
      home: paths.dshHome,
    }
  }
  const targetPid = initial.record.pid
  try {
    killFn(targetPid, 'SIGTERM')
  } catch (error) {
    if (error?.code === 'ESRCH') {
      releaseServePid(paths, targetPid)
      return { ok: true, stopped: true, alreadyStopped: false, staleCleaned: false, pid: targetPid, home: paths.dshHome }
    }
    throw error
  }
  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 10_000)
  while (Date.now() < deadline) {
    const probe = inspectServePid(paths, { isAlive, processStart, platform, cleanStale: true })
    if (!probe.running || probe.record?.pid !== targetPid) {
      releaseServePid(paths, targetPid)
      return {
        ok: true,
        stopped: true,
        alreadyStopped: false,
        staleCleaned: false,
        pid: targetPid,
        home: paths.dshHome,
      }
    }
    await new Promise(resolveDelay => setTimeout(resolveDelay, 50))
  }
  throw new Error(`ds-bot serve (pid ${targetPid}) did not stop within ${timeoutMs}ms`)
}

export function installDualLogSink(logFile, { proc = process } = {}) {
  mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 })
  const fd = openSync(logFile, 'a', 0o600)
  if (process.platform !== 'win32') {
    try { chmodSync(logFile, 0o600) } catch {}
  }
  let closed = false
  const origStdoutWrite = proc.stdout.write.bind(proc.stdout)
  const origStderrWrite = proc.stderr.write.bind(proc.stderr)

  const appendRedacted = (chunk, encoding) => {
    if (closed) return
    try {
      const str = typeof chunk === 'string'
        ? chunk
        : Buffer.isBuffer(chunk)
          ? chunk.toString(typeof encoding === 'string' ? encoding : 'utf8')
          : String(chunk)
      writeSync(fd, redactLogText(str))
    } catch {}
  }

  proc.stdout.write = (chunk, encoding, cb) => {
    appendRedacted(chunk, encoding)
    return origStdoutWrite(chunk, encoding, cb)
  }
  proc.stderr.write = (chunk, encoding, cb) => {
    appendRedacted(chunk, encoding)
    return origStderrWrite(chunk, encoding, cb)
  }

  return {
    writeLogOnly(line) {
      appendRedacted(line.endsWith('\n') ? line : `${line}\n`, 'utf8')
    },
    writeStdoutRaw(line) {
      const formatted = line.endsWith('\n') ? line : `${line}\n`
      appendRedacted(formatted, 'utf8')
      origStdoutWrite(formatted)
    },
    close() {
      if (closed) return
      closed = true
      proc.stdout.write = origStdoutWrite
      proc.stderr.write = origStderrWrite
      try { closeSync(fd) } catch {}
    },
  }
}

export async function runServe({
  home,
  host,
  port,
  ui = 'web',
  linkListen,
  trustedHosts,
  env = process.env,
  proc = process,
  bootFn = bootHost,
} = {}) {
  const paths = resolveServePaths({ home, env })
  const existing = inspectServePid(paths, { cleanStale: true })
  if (existing.running && existing.record && existing.record.pid !== proc.pid) {
    const err = new Error(
      `ds-bot serve is already running for ${paths.dshHome} (pid ${existing.record.pid}, port ${existing.record.port || 'starting'})`,
    )
    err.code = 'ERR_SERVE_ALREADY_RUNNING'
    throw err
  }

  mkdirSync(paths.dshHome, { recursive: true, mode: 0o700 })
  env.DSH_HOME = paths.dshHome
  env.DS_BOT_HOME = paths.dshHome
  if (!env.DS_BOT_UI_DIR) {
    env.DS_BOT_UI_DIR = fileURLToPath(new URL('../ui/dist', import.meta.url))
  }

  const startedAt = Date.now()
  let myStart = null
  try {
    const probed = processStartDefault(proc.platform, proc.pid)
    if (probed !== undefined && probed !== null && typeof probed !== 'symbol') myStart = probed
  } catch {}

  const writePidRecord = (extra = {}) => {
    writeAtomicJson(paths.pidFile, {
      pid: proc.pid,
      startedAt,
      ...(myStart !== null ? { processStart: myStart } : {}),
      host: extra.host ?? host ?? env.DS_BOT_HOST ?? '127.0.0.1',
      port: extra.port ?? (Number(port ?? env.DS_BOT_PORT) || 0),
      ui: extra.ui ?? ui,
      home: paths.dshHome,
      botHome: paths.botHome,
    })
  }

  writePidRecord()
  const logSink = installDualLogSink(paths.logFile, { proc })
  const cleanup = () => {
    releaseServePid(paths, proc.pid)
    logSink.close()
  }
  proc.once('exit', cleanup)

  return await new Promise((resolveRun) => {
    let settled = false
    const finishExit = (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolveRun(code)
    }

    serve(
      async (report) => bootFn(async (message) => {
        if (message?.type === 'ready') {
          writePidRecord({ host: message.host, port: message.port, ui: message.ui })
          logSink.writeStdoutRaw(`ds-bot serve: ${message.url} (ui=${message.ui}, pid=${proc.pid})`)
        }
        await report(message)
      }, {
        hasIpc: false,
        kind: 'serve',
        ...(host !== undefined ? { host } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(ui !== undefined ? { ui } : {}),
        ...(linkListen !== undefined ? { linkListen } : {}),
        ...(trustedHosts !== undefined ? { trustedHosts } : {}),
      }),
      {
        proc,
        handleSignals: true,
        sendMessage: async (message) => {
          if (message?.type === 'fatal') {
            if (message.diagnostic) proc.stderr.write(`${message.diagnostic}\n`)
            finishExit(1)
          } else if (message?.type === 'shutdown-complete') {
            finishExit(proc.exitCode ?? 0)
          }
        },
      },
    )
  })
}

function invokedDirectly() {
  if (process.argv[1] === undefined) return false
  return import.meta.url === pathToFileURL(resolve(process.argv[1])).href
}

if (invokedDirectly()) {
  runServe().then(
    code => { process.exitCode = code },
    (err) => {
      console.error(`ds-bot serve: ${err?.message ?? err}`)
      process.exit(1)
    },
  )
}
