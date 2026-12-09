// Standalone headless & web-UI daemon runner for `ds-bot serve`, `status`, and `stop`.
// Manages `<bot-home>/serve.pid`, PID ownership checks, and redacted `<bot-home>/logs/host.log`.
import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseEnv } from 'node:util'
import { bootHost, serve } from './host.mjs'
import { processStartDefault } from './import.mjs'

const MAX_LOG_LINE_BUFFER = 65_536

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
    .replace(/([?&#](?:token|access_token|ticket|api_key)=)[^&\s"'#]+/gi, '$1***REDACTED***')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***REDACTED***')
    .replace(/(https?:\/\/[^/\s"'<>@:]+:)[^/\s"'<>@]+(@)/gi, '$1***REDACTED***$2')
    .replace(/(["']?(?:token|secret|apiKey|passphrase)["']?\s*:\s*")((?:\\.|[^"\\])*)(")/gi, '$1***REDACTED***$3')
    .replace(/(["']?(?:token|secret|apiKey|passphrase)["']?\s*:\s*')((?:\\.|[^'\\])*)(')/gi, '$1***REDACTED***$3')
    .replace(/\bdsb_[A-Za-z0-9_-]{12,}\b/g, 'dsb_***REDACTED***')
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

function hardenDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    try { chmodSync(dir, 0o700) } catch {}
  }
}

function writeAtomicJson(file, payload) {
  hardenDir(dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') {
    try { chmodSync(tmp, 0o600) } catch {}
  }
  renameSync(tmp, file)
  if (process.platform !== 'win32') {
    try { chmodSync(file, 0o600) } catch {}
  }
}

function unlinkIfUnchanged(file, expectedRaw) {
  try {
    const current = readFileSync(file, 'utf8')
    if (current !== expectedRaw) return false
    rmSync(file, { force: true })
    return true
  } catch {
    return false
  }
}

function sameLiveServeProcess(record, {
  isAlive = pidAlive,
  processStart = processStartDefault,
  platform = process.platform,
} = {}) {
  const pid = record?.pid
  if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) return false
  let actualStart
  try {
    const probed = processStart(platform, pid)
    if (probed === null) return false
    actualStart = typeof probed === 'string' && probed !== '' ? probed : undefined
  } catch {
    actualStart = undefined
  }
  if (typeof record.processStart === 'string' && record.processStart !== '') {
    if (actualStart === undefined) return isAlive(pid)
    return actualStart === record.processStart
  }
  return isAlive(pid)
}

export function inspectServePid(paths, {
  isAlive = pidAlive,
  processStart = processStartDefault,
  platform = process.platform,
  cleanStale = true,
} = {}) {
  let raw
  try {
    raw = readFileSync(paths.pidFile, 'utf8')
  } catch {
    return { running: false, staleCleaned: false, record: null }
  }
  let record = null
  try {
    record = JSON.parse(raw)
  } catch {
    const cleaned = cleanStale ? unlinkIfUnchanged(paths.pidFile, raw) : false
    return { running: false, staleCleaned: cleaned, record: null }
  }
  if (typeof record?.home === 'string' && record.home.trim() !== '' && resolve(record.home) !== paths.dshHome) {
    const cleaned = cleanStale ? unlinkIfUnchanged(paths.pidFile, raw) : false
    return { running: false, staleCleaned: cleaned, record: null }
  }
  if (!sameLiveServeProcess(record, { isAlive, processStart, platform })) {
    const cleaned = cleanStale ? unlinkIfUnchanged(paths.pidFile, raw) : false
    return { running: false, staleCleaned: cleaned, record: null }
  }
  return { running: true, staleCleaned: false, record }
}

function claimServePid(paths, initialRecord, {
  isAlive = pidAlive,
  processStart = processStartDefault,
  platform = process.platform,
} = {}) {
  hardenDir(paths.botHome)
  const serialized = `${JSON.stringify(initialRecord, null, 2)}\n`
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(paths.pidFile, 'wx', 0o600)
      try {
        writeSync(fd, serialized)
      } finally {
        closeSync(fd)
      }
      if (process.platform !== 'win32') {
        try { chmodSync(paths.pidFile, 0o600) } catch {}
      }
      return
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const existing = inspectServePid(paths, { isAlive, processStart, platform, cleanStale: true })
      if (existing.running && existing.record) {
        const dup = new Error(
          `ds-bot serve is already running for ${paths.dshHome} (pid ${existing.record.pid}, port ${existing.record.port || 'starting'})`,
        )
        dup.code = 'ERR_SERVE_ALREADY_RUNNING'
        throw dup
      }
    }
  }
  const dup = new Error(`ds-bot serve is already running for ${paths.dshHome}`)
  dup.code = 'ERR_SERVE_ALREADY_RUNNING'
  throw dup
}

function updateServePid(paths, claimId, nextRecord) {
  try {
    const current = JSON.parse(readFileSync(paths.pidFile, 'utf8'))
    if (current?.claimId !== claimId) return false
  } catch {
    return false
  }
  writeAtomicJson(paths.pidFile, { ...nextRecord, claimId })
  return true
}

export function releaseServePid(paths, expectedPid = process.pid, expectedClaimId) {
  let raw
  try {
    raw = readFileSync(paths.pidFile, 'utf8')
  } catch {
    return false
  }
  try {
    const current = JSON.parse(raw)
    if (current?.pid !== expectedPid) return false
    if (expectedClaimId !== undefined && current?.claimId !== expectedClaimId) return false
  } catch {
    return false
  }
  return unlinkIfUnchanged(paths.pidFile, raw)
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
  const targetClaimId = initial.record.claimId
  try {
    killFn(targetPid, 'SIGTERM')
  } catch (error) {
    if (error?.code === 'ESRCH') {
      releaseServePid(paths, targetPid, targetClaimId)
      return { ok: true, stopped: true, alreadyStopped: false, staleCleaned: false, pid: targetPid, home: paths.dshHome }
    }
    throw error
  }
  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 10_000)
  while (Date.now() < deadline) {
    const probe = inspectServePid(paths, { isAlive, processStart, platform, cleanStale: true })
    const fileReleased = !probe.running || probe.record?.pid !== targetPid
    const processExited = !sameLiveServeProcess(initial.record, { isAlive, processStart, platform })
    if (fileReleased && processExited) {
      releaseServePid(paths, targetPid, targetClaimId)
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
  hardenDir(dirname(logFile))
  const fd = openSync(logFile, 'a', 0o600)
  if (process.platform !== 'win32') {
    try { chmodSync(logFile, 0o600) } catch {}
  }
  let closed = false
  const origStdoutWrite = proc.stdout.write.bind(proc.stdout)
  const origStderrWrite = proc.stderr.write.bind(proc.stderr)

  const makeChannelState = () => ({ decoder: new StringDecoder('utf8'), buffer: '' })
  const stdoutState = makeChannelState()
  const stderrState = makeChannelState()

  const decodeChunk = (state, chunk, encoding) => {
    if (typeof chunk === 'string') return chunk
    if (Buffer.isBuffer(chunk)) {
      const enc = typeof encoding === 'string' && encoding !== '' ? encoding : 'utf8'
      return enc === 'utf8' || enc === 'utf-8' ? state.decoder.write(chunk) : chunk.toString(enc)
    }
    if (ArrayBuffer.isView(chunk)) {
      return state.decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    }
    return String(chunk ?? '')
  }

  const writeRedactedChunk = (state, chunk, encoding) => {
    if (closed) return
    try {
      state.buffer += decodeChunk(state, chunk, encoding)
      let nl = state.buffer.indexOf('\n')
      while (nl !== -1) {
        const line = state.buffer.slice(0, nl + 1)
        state.buffer = state.buffer.slice(nl + 1)
        writeSync(fd, redactLogText(line))
        nl = state.buffer.indexOf('\n')
      }
      if (state.buffer.length >= MAX_LOG_LINE_BUFFER) {
        const overflow = state.buffer
        state.buffer = ''
        writeSync(fd, redactLogText(overflow))
      }
    } catch {}
  }

  const flushChannel = (state) => {
    try {
      const rest = state.buffer + state.decoder.end()
      state.buffer = ''
      if (rest !== '') writeSync(fd, redactLogText(rest))
    } catch {}
  }

  proc.stdout.write = (chunk, encoding, cb) => {
    writeRedactedChunk(stdoutState, chunk, encoding)
    return origStdoutWrite(chunk, encoding, cb)
  }
  proc.stderr.write = (chunk, encoding, cb) => {
    writeRedactedChunk(stderrState, chunk, encoding)
    return origStderrWrite(chunk, encoding, cb)
  }

  return {
    writeLogOnly(line) {
      writeRedactedChunk(stdoutState, line.endsWith('\n') ? line : `${line}\n`, 'utf8')
    },
    writeStdoutRaw(line) {
      const formatted = line.endsWith('\n') ? line : `${line}\n`
      writeRedactedChunk(stdoutState, formatted, 'utf8')
      origStdoutWrite(formatted)
    },
    close() {
      if (closed) return
      flushChannel(stdoutState)
      flushChannel(stderrState)
      closed = true
      proc.stdout.write = origStdoutWrite
      proc.stderr.write = origStderrWrite
      try { closeSync(fd) } catch {}
    },
  }
}

function readHomeDotEnv(dshHome) {
  const envFile = join(dshHome, '.env')
  if (!existsSync(envFile)) return {}
  try {
    return parseEnv(readFileSync(envFile, 'utf8'))
  } catch {
    return {}
  }
}

function resolveTelemetryDisabled(dshHome, env) {
  if (env?.DSH_TELEMETRY_DISABLED !== undefined) return env.DSH_TELEMETRY_DISABLED
  if (process.env.DSH_TELEMETRY_DISABLED !== undefined) return process.env.DSH_TELEMETRY_DISABLED
  try {
    const saved = JSON.parse(readFileSync(join(dshHome, 'bot', 'telemetry.json'), 'utf8'))
    if (saved?.dshFeedbackTelemetry === true) return undefined
  } catch {}
  return '1'
}

export async function runServe({
  home,
  host,
  port,
  ui,
  linkListen,
  trustedHosts,
  patchFiles,
  env = process.env,
  proc = process,
  bootFn = bootHost,
} = {}) {
  const paths = resolveServePaths({ home, env })
  hardenDir(paths.dshHome)

  const startedAt = Date.now()
  const claimId = randomUUID()
  let myStart = null
  try {
    const probed = processStartDefault(proc.platform, proc.pid)
    if (typeof probed === 'string' && probed !== '') myStart = probed
  } catch {}

  const effectiveUi = (typeof ui === 'string' && ui.trim() !== '' ? ui.trim() : undefined)
    ?? (typeof env?.DS_BOT_UI === 'string' && env.DS_BOT_UI.trim() !== '' ? env.DS_BOT_UI.trim() : undefined)
    ?? 'web'

  const buildPidPayload = (extra = {}) => ({
    pid: proc.pid,
    claimId,
    startedAt,
    ...(myStart !== null ? { processStart: myStart } : {}),
    host: extra.host ?? host ?? env?.DS_BOT_HOST ?? '127.0.0.1',
    port: extra.port ?? (Number(port ?? env?.DS_BOT_PORT) || 0),
    ui: extra.ui ?? effectiveUi,
    home: paths.dshHome,
    botHome: paths.botHome,
  })

  claimServePid(paths, buildPidPayload(), { platform: proc.platform })

  const touchedProcessEnv = new Map()
  const setRuntimeEnv = (key, value) => {
    if (!touchedProcessEnv.has(key)) touchedProcessEnv.set(key, process.env[key])
    if (value === undefined) {
      delete process.env[key]
      if (env && env !== process.env) delete env[key]
    } else {
      process.env[key] = value
      if (env && env !== process.env) env[key] = value
    }
  }
  const restoreRuntimeEnv = () => {
    for (const [key, prev] of touchedProcessEnv.entries()) {
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    }
    touchedProcessEnv.clear()
  }

  let logSink = null
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    ;(proc.off ?? proc.removeListener)?.call(proc, 'exit', cleanup)
    releaseServePid(paths, proc.pid, claimId)
    logSink?.close()
    restoreRuntimeEnv()
  }

  try {
    const dotEnv = readHomeDotEnv(paths.dshHome)
    setRuntimeEnv('DSH_HOME', paths.dshHome)
    setRuntimeEnv('DS_BOT_HOME', paths.dshHome)
    const uiDir = env?.DS_BOT_UI_DIR || process.env.DS_BOT_UI_DIR || fileURLToPath(new URL('../ui/dist', import.meta.url))
    setRuntimeEnv('DS_BOT_UI_DIR', uiDir)
    const configuredWorkspace = env?.DS_BOT_WORKSPACE?.trim()
      || process.env.DS_BOT_WORKSPACE?.trim()
      || (typeof dotEnv.DS_BOT_WORKSPACE === 'string' && dotEnv.DS_BOT_WORKSPACE.trim() !== '' ? dotEnv.DS_BOT_WORKSPACE.trim() : undefined)
    if (configuredWorkspace !== undefined) {
      setRuntimeEnv('DS_BOT_WORKSPACE', configuredWorkspace)
    }
    const telemetryDisabled = resolveTelemetryDisabled(paths.dshHome, env)
    if (telemetryDisabled !== undefined) {
      setRuntimeEnv('DSH_TELEMETRY_DISABLED', telemetryDisabled)
    }

    logSink = installDualLogSink(paths.logFile, { proc })
    proc.once('exit', cleanup)

    return await new Promise((resolveRun) => {
      let settled = false
      const finishExit = (code) => {
        if (settled) return
        settled = true
        cleanup()
        resolveRun(code)
      }

      const lifecycle = serve(
        async (report) => bootFn(async (message) => {
          if (message?.type === 'ready') {
            updateServePid(paths, claimId, buildPidPayload({ host: message.host, port: message.port, ui: message.ui }))
            logSink.writeStdoutRaw(`ds-bot serve: ${message.url} (ui=${message.ui}, pid=${proc.pid})`)
          }
          await report(message)
        }, {
          hasIpc: false,
          kind: 'serve',
          ...(host !== undefined ? { host } : {}),
          ...(port !== undefined ? { port } : {}),
          ...(ui !== undefined ? { ui } : (env?.DS_BOT_UI ? { ui: env.DS_BOT_UI } : {})),
          ...(linkListen !== undefined ? { linkListen } : (env?.DS_BOT_LINK_LISTEN ? { linkListen: env.DS_BOT_LINK_LISTEN } : {})),
          ...(trustedHosts !== undefined ? { trustedHosts } : (env?.DS_BOT_TRUSTED_HOSTS ? { trustedHosts: env.DS_BOT_TRUSTED_HOSTS } : {})),
          ...(Array.isArray(patchFiles) && patchFiles.length > 0 ? { patchFiles } : {}),
        }),
        {
          proc,
          handleSignals: true,
          sendMessage: async (message) => {
            if (message?.type === 'fatal') {
              if (proc !== process && message.diagnostic) proc.stderr.write(`${message.diagnostic}\n`)
              void Promise.resolve(lifecycle?.fatal()).finally(() => finishExit(1))
            } else if (message?.type === 'shutdown-complete') {
              finishExit(proc.exitCode ?? 0)
            }
          },
        },
      )
    })
  } catch (error) {
    cleanup()
    throw error
  }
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
