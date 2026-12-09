#!/usr/bin/env node
// Thin CLI for DS Bot:
//   ds-bot doctor [...]             diagnose / fix stale DSH pins (delegates to ds-bot-doctor.mjs)
//   ds-bot mcp                      stdio <-> Streamable HTTP (/mcp) bridge for external coding agents
//   ds-bot send --bot|--group ...   send a message or background task and optionally wait/stream
//   ds-bot bots | groups            list authorized Bots or group chats
//   ds-bot run <runId> [--cancel]   inspect or cancel a Run
//   ds-bot event ...                submit an external untrusted event to POST /v1/events
//   ds-bot health                   check local API gateway connectivity
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isLoopbackHost } from '../src/host/api/auth.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const DOCTOR_BIN = join(HERE, 'ds-bot-doctor.mjs')

export function resolveEngineAppDir(env = process.env) {
  const rawExplicit = typeof env?.DS_BOT_ENGINE_ROOT === 'string' && env.DS_BOT_ENGINE_ROOT.trim() !== ''
    ? env.DS_BOT_ENGINE_ROOT.trim()
    : null
  if (rawExplicit !== null) {
    const explicitRoot = resolve(rawExplicit)
    for (const dir of [explicitRoot, resolve(explicitRoot, 'app')]) {
      if (existsSync(join(dir, 'src', 'serve-runner.mjs')) && existsSync(join(dir, 'src', 'init-cli.mjs'))) {
        return dir
      }
    }
    throw new Error(
      `Invalid DS_BOT_ENGINE_ROOT "${rawExplicit}": engine runtime (src/serve-runner.mjs) not found.`,
    )
  }
  const candidates = [
    resolve(HERE, '..', '..', 'app'),
    resolve(HERE, '..', '..', '..'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'src', 'serve-runner.mjs')) && existsSync(join(dir, 'src', 'init-cli.mjs'))) {
      return dir
    }
  }
  throw new Error(
    'ds-bot serve/init requires the DS Bot engine runtime (app/). Run from a DS Bot installation or set DS_BOT_ENGINE_ROOT.',
  )
}

const MAX_ATTACH_BYTES = 32 * 1024 * 1024
const MAX_ATTACH_COUNT = 20
const MULTI_FLAGS = new Set(['attach', 'patch'])
const BOOLEAN_FLAGS = new Set([
  'json',
  'help',
  'no-import',
  'non-interactive',
  'cancel',
  'task',
  'stream',
  'dry-run',
  'force',
])

function desktopDataDir() {
  const home = homedir()
  const candidates = process.platform === 'darwin'
    ? [join(home, 'Library', 'Application Support', 'DS Bot', 'locations.json')]
    : process.platform === 'win32'
      ? [join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'DS Bot', 'locations.json')]
      : [join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'DS Bot', 'locations.json')]
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof parsed?.dataDir === 'string' && parsed.dataDir.trim() !== '') return parsed.dataDir.trim()
    } catch { /* absent */ }
  }
  return undefined
}


export function resolveLocalBotHome({ home, env = process.env } = {}) {
  const candidates = []
  const explicitHome = home || env?.DS_BOT_HOME?.trim()
  if (explicitHome) {
    if (existsSync(join(explicitHome, 'tree.json')) || existsSync(join(explicitHome, 'tree-local.json')) || basename(explicitHome) === 'bot') {
      candidates.push(resolve(explicitHome))
    }
    candidates.push(resolve(explicitHome, 'bot'))
  }
  if (env?.DSH_HOME?.trim()) candidates.push(resolve(env.DSH_HOME.trim(), 'bot'))
  const appData = desktopDataDir()
  if (appData) candidates.push(resolve(appData, 'bot'))
  candidates.push(resolve(homedir(), '.ds-bot', 'bot'), resolve(homedir(), '.dsh', 'bot'))
  for (const dir of candidates) {
    if (existsSync(join(dir, 'tree-local.json')) || existsSync(join(dir, 'tree.json')) || existsSync(join(dir, 'state.json'))) {
      return dir
    }
  }
  return candidates[0]
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

export function discoverTreeLocalBridge({ home, env = process.env } = {}) {
  const botHome = resolveLocalBotHome({ home, env })
  const file = join(botHome, 'tree-local.json')
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof parsed?.baseUrl !== 'string' || typeof parsed?.token !== 'string' || parsed.token === '') return null
    if (Number.isInteger(parsed.pid) && !isPidAlive(parsed.pid)) {
      try { rmSync(file, { force: true }) } catch {}
      return null
    }
    const u = new URL(parsed.baseUrl)
    if (u.protocol !== 'http:' || !isLoopbackHost(u.host)) return null
    return {
      baseUrl: parsed.baseUrl.replace(/\/+$/, ''),
      token: parsed.token,
      pid: parsed.pid,
      instanceId: parsed.instanceId,
      infoFile: file,
      botHome,
    }
  } catch {
    return null
  }
}

function isBridgeUnreachableError(error) {
  if (!error) return false
  if (error?.cause?.code === 'ECONNREFUSED' || error?.code === 'ECONNREFUSED') return true
  const msg = String(error?.message ?? '')
  return msg.includes('fetch failed') || msg.includes('ECONNREFUSED')
}

async function callTreeLocalBridge(bridge, endpoint, payload = {}) {
  let res
  try {
    res = await fetch(`${bridge.baseUrl}/v1/tree-local`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bridge.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ endpoint, payload }),
    })
  } catch (error) {
    if (isBridgeUnreachableError(error) && bridge.infoFile && (!Number.isInteger(bridge.pid) || !isPidAlive(bridge.pid))) {
      try { rmSync(bridge.infoFile, { force: true }) } catch {}
    }
    throw error
  }
  const parsed = await res.json()
  if (!res.ok || !parsed?.ok) {
    const err = new Error(parsed?.error?.message ?? `Tree local bridge HTTP ${res.status}`)
    err.code = parsed?.error?.code
    throw err
  }
  return parsed.value
}

async function resolveRemoteHostTarget(bridge, rawTarget) {
  const clean = String(rawTarget ?? '').trim().replace(/^\/+|\/+$/g, '')
  if (clean === '' || clean === 'root') return 'root'
  try {
    const topo = await callTreeLocalBridge(bridge, 'tree-topology', {})
    const hosts = Array.isArray(topo?.hosts) ? topo.hosts : []
    const exactPath = hosts.find(h => h.pathKey === clean || h.pathKey === `root/${clean}`)
    if (exactPath) return exactPath.pathKey
    const byRoute = hosts.find(h => h.routeId === clean)
    if (byRoute) return byRoute.pathKey
    const lower = clean.toLowerCase()
    const byName = hosts.find(h => typeof h.hostName === 'string' && h.hostName.toLowerCase() === lower)
    if (byName) return byName.pathKey
  } catch {
    // Fall through to normalized path so backend emits canonical error message.
  }
  return clean.startsWith('root/') ? clean : `root/${clean}`
}

export function discoverEndpoint({ endpoint, home } = {}) {
  const checked = value => {
    let url
    try { url = new URL(value) } catch { throw new Error('Invalid API endpoint URL') }
    const authority = /^http:\/\/([^/\\?#]+)/i.exec(value)?.[1]
    if (url.protocol !== 'http:' || !authority || !isLoopbackHost(authority) || url.username || url.password) {
      throw new Error('API endpoint must use HTTP on a loopback host')
    }
    return value.replace(/\/+$/, '')
  }
  const explicit = endpoint || process.env.DS_BOT_API_ENDPOINT?.trim()
  if (explicit) {
    const baseUrl = checked(explicit)
    return { baseUrl, mcpUrl: `${baseUrl}/mcp` }
  }
  const roots = []
  const explicitHome = home || process.env.DS_BOT_HOME?.trim()
  if (explicitHome) {
    roots.push(explicitHome, join(explicitHome, 'bot'))
  }
  if (process.env.DSH_HOME?.trim()) {
    roots.push(join(process.env.DSH_HOME.trim(), 'bot'))
  }
  const appData = desktopDataDir()
  if (appData) roots.push(join(appData, 'bot'))
  roots.push(join(homedir(), '.ds-bot', 'bot'), join(homedir(), '.dsh', 'bot'))

  for (const dir of roots) {
    const file = join(dir, 'api-endpoint.json')
    if (!existsSync(file)) continue
    let parsed
    try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { continue }
    const baseUrl = checked(parsed?.baseUrl)
    const mcpUrl = parsed.mcpUrl ? checked(parsed.mcpUrl) : `${baseUrl}/mcp`
    return { baseUrl, mcpUrl, file }
  }
  return null
}

export function resolveToken({ tokenFile } = {}) {
  if (tokenFile) {
    try {
      const text = readFileSync(tokenFile, 'utf8').trim()
      if (text !== '') return text
    } catch (error) {
      throw new Error(`Cannot read token file ${tokenFile}: ${error?.message ?? error}`)
    }
  }
  const envToken = process.env.DS_BOT_API_TOKEN?.trim()
  if (envToken) return envToken
  return ''
}

function parseFlags(argv) {
  const flags = {}
  const positional = []
  const setFlag = (name, value) => {
    if (MULTI_FLAGS.has(name)) {
      if (!Array.isArray(flags[name])) flags[name] = []
      flags[name].push(value)
    } else {
      flags[name] = value
    }
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h') {
      setFlag('help', true)
      continue
    }
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    if (eq > 2) {
      const name = arg.slice(2, eq)
      const val = arg.slice(eq + 1)
      if (BOOLEAN_FLAGS.has(name)) {
        setFlag(name, val !== 'false' && val !== '0')
      } else {
        setFlag(name, val)
      }
      continue
    }
    const name = arg.slice(2)
    if (BOOLEAN_FLAGS.has(name)) {
      setFlag(name, true)
      continue
    }
    const next = argv[i + 1]
    if (next === undefined || next === '-h' || next.startsWith('--')) {
      setFlag(name, true)
    } else {
      setFlag(name, next)
      i += 1
    }
  }
  return { flags, positional }
}

function validateValueFlags(flags, names, cmdLabel) {
  for (const name of names) {
    if (flags[name] === true || (typeof flags[name] === 'string' && flags[name].trim() === '')) {
      console.error(`ds-bot ${cmdLabel}: --${name} requires a value`)
      return false
    }
  }
  return true
}

function usage() {
  return [
    'Usage: ds-bot <command> [options]',
    '',
    'Commands:',
    '  serve [status|stop]     Run or manage the standalone DS Bot engine host (--ui web|none)',
    '  init                    Configure first-run API keys, secrets unlock, and optional ~/.dsh import',
    '  tree <subcommand>       Manage host tree membership (invite|join|list|remove|leave)',
    '  mcp                     Bridge stdio MCP to the local DS Bot API (/mcp)',
    '  send                    Send a message (with optional --attach <path>) to a Bot or group',
    '  bots                    List authorized Bots',
    '  groups                  List authorized group chats',
    '  run <runId>             Inspect or --cancel a Run',
    '  event                   Submit an external event to /v1/events',
    '  health                  Check local API server health',
    '  doctor [--fix]          Diagnose or repair stale DSH package pins',
    '  repair-session <log> <output>   Write a repaired copy of an offline v4 session log',
    '  repair-session --check <log>    Run fail-all diagnostics on a v4 session log',
    '  repair-session --in-place <log> Repair a v4 session log in place after verified backup',
    '',
    'Global options:',
    '  --endpoint <url>        Override base URL (default: auto-discover api-endpoint.json)',
    '  --home <dir>            Specify DS Bot data directory for endpoint discovery',
    '  --host <path>           Route command to a remote machine path in the root tree (e.g. root/r_leaf)',
    '  --token-file <path>     Read Bearer token from file (default: DS_BOT_API_TOKEN env)',
    '  --json                  Output raw JSON',
  ].join('\n')
}

function offlineRepairGuidance(error, args, positional) {
  const catalog = '@deepseek-ai/dsh-session-format-catalog'
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.startsWith(`Cannot find package '${catalog}' imported from `)) return undefined

  const docs = 'https://github.com/Fei-Craft/DS-Bot/blob/main/docs/known-issues.md#a-bot-session-will-not-open-toolresult-is-outside-an-open-turn-or-out-of-step-orphan-toolresult'
  const guidance = `Quit DS Bot and any DSH instances using the same data folder. With Node.js 24 or later, open a terminal in an empty directory outside DSH and any npm project, then follow the offline npm exec instructions: ${docs}`
  if (process.platform === 'win32') return guidance
  let cwd = ''
  if (!positional.every(isAbsolute)) {
    try {
      cwd = process.cwd().replace(/\/$/u, '')
    } catch {
      return guidance
    }
  }
  const paths = positional.map(path => isAbsolute(path) ? path : `${cwd}/${path}`)
  if (paths.some(path => /[\p{Cc}\p{Cf}]/u.test(path))) return guidance

  const dsh = '0.2.2-rc.5'
  const packages = ['ds-bot', '@deepseek-ai/cordis@4.1.0', ...[
    '@deepseek-ai/dsh-error', '@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-session', catalog,
  ].map(name => `${name}@${dsh}`)]
  const quotedPaths = paths.map(path => `'${path.replaceAll("'", "'\\''")}'`)
  const command = [
    'npm exec --legacy-peer-deps', ...packages.map(name => `--package=${name}`),
    '-- ds-bot repair-session', ...args, ...quotedPaths,
  ].join(' ')
  return `${guidance}\nIn a POSIX shell, run:\n  ${command}`
}

async function apiRequest({ endpoint, token, method = 'GET', path, body, headers = {} }) {
  const url = `${endpoint.baseUrl}${path}`
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let parsed = null
  try { parsed = text ? JSON.parse(text) : null } catch {}
  if (!res.ok) {
    const msg = parsed?.error?.message || text || `HTTP ${res.status}`
    const err = new Error(msg)
    err.status = res.status
    err.code = parsed?.error?.code
    throw err
  }
  return parsed
}

async function uploadAttachment({ endpoint, token, filePath }) {
  const bytes = readFileSync(filePath)
  const name = basename(filePath) || 'upload.bin'
  const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'upload.bin'
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/octet-stream',
    'X-Filename': asciiName,
    ...(asciiName !== name ? { 'X-Filename-Utf8': encodeURIComponent(name) } : {}),
  }
  const res = await fetch(`${endpoint.baseUrl}/v1/uploads`, {
    method: 'POST',
    headers,
    body: bytes,
  })
  const text = await res.text()
  let parsed = null
  try { parsed = text ? JSON.parse(text) : null } catch {}
  if (!res.ok) {
    const msg = parsed?.error?.message || text || `HTTP ${res.status}`
    const err = new Error(msg)
    err.status = res.status
    err.code = parsed?.error?.code
    throw err
  }
  return parsed
}

function parseSseBlock(block, onEvent) {
  let event = 'message'
  const dataLines = []
  for (const line of block.split(/\r?\n/u)) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /u, ''))
  }
  const payload = dataLines.join('\n').trim()
  if (payload === '' || payload === '[DONE]') return
  try { onEvent(event, JSON.parse(payload)) } catch {}
}

async function readSse(body, onEvent) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let match
    while ((match = /\r?\n\r?\n/u.exec(buffer)) !== null) {
      parseSseBlock(buffer.slice(0, match.index), onEvent)
      buffer = buffer.slice(match.index + match[0].length)
    }
  }
  buffer += decoder.decode()
  if (buffer.trim() !== '') parseSseBlock(buffer, onEvent)
}

async function runMcpBridge({ endpoint, token }) {
  const url = endpoint.mcpUrl
  const inFlight = new Set()
  const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
  const sendError = (id, code, message) => {
    if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code, message } })
  }

  async function forward(raw) {
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    const hasId = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id !== undefined
    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: raw,
      })
    } catch (error) {
      sendError(hasId ? parsed.id : undefined, -32603, error instanceof Error ? error.message : String(error))
      return
    }
    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel().catch(() => {})
      return
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).trim()
      sendError(hasId ? parsed.id : undefined, -32603, detail || `MCP HTTP ${response.status}`)
      return
    }
    const ct = response.headers.get('content-type') ?? ''
    if (ct.includes('text/event-stream') && response.body !== null) {
      await readSse(response.body, (_event, msg) => send(msg))
      return
    }
    const text = (await response.text()).trim()
    if (text === '') return
    try {
      const data = JSON.parse(text)
      if (Array.isArray(data)) for (const item of data) send(item)
      else send(data)
    } catch {
      if (hasId) sendError(parsed.id, -32603, 'Invalid MCP JSON response')
    }
  }

  return await new Promise((resolve) => {
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
    lines.on('line', (line) => {
      const trimmed = line.trim()
      if (trimmed === '') return
      const task = forward(trimmed).finally(() => inFlight.delete(task))
      inFlight.add(task)
    })
    lines.on('close', () => {
      void Promise.allSettled(inFlight).then(() => resolve(0))
    })
  })
}

export async function main(argv) {
  const [command, ...rest] = argv.slice(2)
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    console.log(usage())
    return command ? 0 : 2
  }
  if (command === 'doctor') {
    const result = spawnSync(process.execPath, [DOCTOR_BIN, 'doctor', ...rest], { stdio: 'inherit' })
    return result.status ?? 1
  }
  if (command === 'repair-session') {
    let checkOnly = false
    let inPlace = false
    let asJson = false
    const positional = []
    const repairUsage = [
      'Usage:',
      '  ds-bot repair-session <session.v4.jsonl.zstd> <new-output-file> [--json]',
      '  ds-bot repair-session --check <session.v4.jsonl.zstd> [--json]',
      '  ds-bot repair-session --in-place <session.v4.jsonl.zstd> [--json]',
    ].join('\n')
    for (const arg of rest) {
      if (arg === '--check' || arg === '--diagnose') checkOnly = true
      else if (arg === '--in-place') inPlace = true
      else if (arg === '--json') asJson = true
      else if (arg.startsWith('--')) {
        console.error(`Unknown option: ${arg}\n${repairUsage}`)
        return 2
      } else {
        positional.push(arg)
      }
    }
    if (checkOnly && inPlace) {
      console.error('Cannot combine --check and --in-place.\n' + repairUsage)
      return 2
    }
    if ((checkOnly || inPlace) ? positional.length !== 1 : positional.length !== 2) {
      console.error(repairUsage)
      return 2
    }
    try {
      const { checkSessionLog, repairSessionDetailed, summarizeViolations } = await import('./repair-session.mjs')
      if (checkOnly) {
        const report = checkSessionLog(positional[0])
        if (asJson) {
          console.log(JSON.stringify(report, null, 2))
        } else if (report.valid) {
          console.log(`Session is valid (${report.eventCount} event(s)).`)
        } else {
          console.error(`Session log has ${report.violations.length} violation(s): ${summarizeViolations(report.violations)}`)
          for (const v of report.violations) {
            const loc = v.seq >= 0 ? `seq ${v.seq} (${v.type})` : v.type
            console.error(`  - [${v.code}] ${loc}: ${v.message}`)
          }
          if (report.repairable) {
            const parts = []
            if (report.movedBlocks > 0) parts.push(`move ${report.movedBlocks} out-of-turn block(s)`)
            if (report.droppedOrphanToolResults > 0) parts.push(`drop ${report.droppedOrphanToolResults} orphan tool/result row(s)`)
            if (report.seqGapFixed) parts.push('renumber seq gaps')
            console.error(`Repairable (${report.strategy}): ${parts.join(', ') || report.strategy}.`)
          } else {
            console.error(`Not automatically repairable: ${report.reason ?? 'unknown reason'}`)
          }
        }
        return report.valid ? 0 : 1
      }
      const details = repairSessionDetailed(positional[0], positional[1], { inPlace })
      if (asJson) {
        console.log(JSON.stringify(details, null, 2))
      } else if (!details.repaired) {
        console.log('Session already loads. No file written.')
      } else {
        const actions = []
        if (details.movedBlocks > 0) actions.push(`Repaired ${details.movedBlocks} out-of-turn block(s)`)
        if (details.droppedOrphanToolResults > 0) {
          actions.push(`${actions.length > 0 ? 'and dropped' : 'Dropped'} ${details.droppedOrphanToolResults} orphan tool/result row(s) (${details.droppedCount} event(s) removed, renumbered ${details.eventCountAfter} event(s))`)
        }
        if (actions.length === 0) {
          actions.push(`Repaired session (${details.strategy}, ${details.eventCountAfter} event(s))`)
        }
        const suffix = inPlace
          ? `Original backup saved at ${details.backupPath}.`
          : 'Original log unchanged.'
        console.log(`${actions.join(' ')}. ${suffix}`)
      }
      return 0
    } catch (error) {
      const guidance = offlineRepairGuidance(error,
        [...(checkOnly ? ['--check'] : inPlace ? ['--in-place'] : []), ...(asJson ? ['--json'] : [])],
        positional)
      if (asJson) {
        console.log(JSON.stringify({
          repaired: false, error: error.message, violations: error.violations ?? [],
          ...(guidance === undefined ? {} : { guidance }),
        }, null, 2))
      } else {
        console.error(`Session repair refused: ${error.message}`)
        if (guidance !== undefined) console.error(guidance)
        if (Array.isArray(error.violations) && error.violations.length > 0) {
          for (const v of error.violations) {
            const loc = v.seq >= 0 ? `seq ${v.seq} (${v.type})` : v.type
            console.error(`  - [${v.code}] ${loc}: ${v.message}`)
          }
        }
      }
      return 1
    }
  }

  if (command === 'serve') {
    const { flags, positional } = parseFlags(rest)
    const sub = positional[0]
    if (flags.help === true) {
      console.log([
        'Usage:',
        '  ds-bot serve [--home <dir>] [--host <addr>] [--port <n>] [--ui none|web] [--link-listen <addr>] [--trusted-hosts <csv>]',
        '  ds-bot serve status [--home <dir>] [--json]',
        '  ds-bot serve stop [--home <dir>] [--timeout <ms>] [--json]',
      ].join('\n'))
      return 0
    }
    if (positional.length > 1 || (sub !== undefined && sub !== 'status' && sub !== 'stop')) {
      const bad = positional.length > 1 ? positional[1] : sub
      console.error(`ds-bot serve: unknown subcommand "${bad}" (expected "status" or "stop")`)
      return 2
    }
    if (!validateValueFlags(flags, ['home', 'host', 'port', 'ui', 'timeout', 'link-listen', 'trusted-hosts'], 'serve')) {
      return 2
    }
    if (Array.isArray(flags.patch) && flags.patch.some(item => typeof item !== 'string' || item.trim() === '')) {
      console.error('ds-bot serve: --patch requires a file path')
      return 2
    }
    if (flags.port !== undefined) {
      const portNum = Number(flags.port)
      if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
        console.error(`ds-bot serve: invalid --port "${flags.port}" (expected an integer between 0 and 65535)`)
        return 2
      }
    }
    if (flags.timeout !== undefined) {
      const timeoutNum = Number(flags.timeout)
      if (!Number.isSafeInteger(timeoutNum) || timeoutNum <= 0) {
        console.error(`ds-bot serve: invalid --timeout "${flags.timeout}" (expected a positive integer in milliseconds)`)
        return 2
      }
    }
    const ui = typeof flags.ui === 'string' ? flags.ui : undefined
    if (ui !== undefined && ui !== 'web' && ui !== 'none') {
      console.error(`ds-bot serve: invalid --ui "${ui}" (expected "web" or "none")`)
      return 2
    }
    try {
      const appDir = resolveEngineAppDir()
      const runnerMod = await import(pathToFileURL(join(appDir, 'src', 'serve-runner.mjs')).href)
      const home = typeof flags.home === 'string' ? flags.home : undefined
      const asJson = flags.json === true
      if (sub === 'status') {
        const status = runnerMod.serveStatus({ home })
        if (asJson) {
          console.log(JSON.stringify(status, null, 2))
        } else if (status.running) {
          console.log(`ds-bot serve: running (pid ${status.pid}, ${status.host}:${status.port}, ui=${status.ui}, home=${status.home})`)
        } else {
          console.log(`ds-bot serve: stopped (home=${status.home}${status.staleCleaned ? ', cleaned stale pidfile' : ''})`)
        }
        return status.running ? 0 : 1
      }
      if (sub === 'stop') {
        const timeoutMs = flags.timeout !== undefined ? Number(flags.timeout) : 10_000
        const stopped = await runnerMod.serveStop({ home, timeoutMs })
        if (asJson) {
          console.log(JSON.stringify(stopped, null, 2))
        } else if (stopped.alreadyStopped) {
          console.log(`ds-bot serve: already stopped (${stopped.home})`)
        } else {
          console.log(`ds-bot serve: stopped pid ${stopped.pid} (${stopped.home})`)
        }
        return 0
      }
      const code = await runnerMod.runServe({
        home,
        host: typeof flags.host === 'string' ? flags.host : undefined,
        port: flags.port !== undefined ? String(flags.port) : undefined,
        ...(ui !== undefined ? { ui } : {}),
        linkListen: typeof flags['link-listen'] === 'string' ? flags['link-listen'] : undefined,
        trustedHosts: typeof flags['trusted-hosts'] === 'string' ? flags['trusted-hosts'] : undefined,
        patchFiles: Array.isArray(flags.patch) ? flags.patch.filter(p => typeof p === 'string') : undefined,
      })
      return typeof code === 'number' ? code : 0
    } catch (error) {
      console.error(`ds-bot serve: ${error?.message ?? error}`)
      return 1
    }
  }

  if (command === 'init') {
    const { flags, positional } = parseFlags(rest)
    if (flags.help === true) {
      console.log([
        'Usage:',
        '  ds-bot init [--home <dir>] [--workspace <dir>] [--provider <id>] [--api-key <key>] [--base-url <url>]',
        '              [--import [<dsh-dir>]] [--no-import] [--passphrase-file <path>] [--non-interactive] [--json]',
      ].join('\n'))
      return 0
    }
    if (positional.length > 0) {
      console.error(`ds-bot init: unexpected positional argument "${positional[0]}"`)
      return 2
    }
    if (!validateValueFlags(flags, ['home', 'workspace', 'provider', 'api-key', 'base-url', 'passphrase-file'], 'init')) {
      return 2
    }
    if (typeof flags.import === 'string' && flags.import.trim() === '') {
      console.error('ds-bot init: --import path cannot be empty')
      return 2
    }
    try {
      const appDir = resolveEngineAppDir()
      const initMod = await import(pathToFileURL(join(appDir, 'src', 'init-cli.mjs')).href)
      const result = await initMod.runInit({
        home: typeof flags.home === 'string' ? flags.home : undefined,
        workspace: typeof flags.workspace === 'string' ? flags.workspace : undefined,
        ...(typeof flags.provider === 'string' ? { provider: flags.provider } : {}),
        apiKey: typeof flags['api-key'] === 'string' ? flags['api-key'] : undefined,
        baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : undefined,
        importFrom: flags.import === true ? true : (typeof flags.import === 'string' ? flags.import : undefined),
        skipImport: flags['no-import'] === true,
        passphraseFile: typeof flags['passphrase-file'] === 'string' ? flags['passphrase-file'] : undefined,
        nonInteractive: flags['non-interactive'] === true,
      })
      if (flags.json === true) {
        console.log(JSON.stringify(result, null, 2))
      } else {
        console.log(`Initialized DS Bot home at ${result.home}`)
        console.log(`  Profile:   ${result.profileDir}`)
        console.log(`  Workspace: ${result.workspace}`)
        console.log(`  ${result.keyEnvName}: ${result.keyConfigured ? 'configured' : 'not set (add later in .env or Settings)'}`)
        if (result.imported) console.log(`  Imported team (read-only copy) from ${result.importedFrom}`)
      }
      return 0
    } catch (error) {
      console.error(`ds-bot init: ${error?.message ?? error}`)
      return 1
    }
  }

  if (command === 'tree') {
    const { flags, positional } = parseFlags(rest)
    const sub = positional[0]
    const asJson = flags.json === true
    const home = typeof flags.home === 'string' ? flags.home : undefined
    if (!sub || flags.help === true || sub === 'help') {
      console.log([
        'Usage:',
        '  ds-bot tree init [--home <dir>] [--json]',
        '  ds-bot tree status [--home <dir>] [--json]',
        '  ds-bot tree invite [--parent <path>] [--endpoint <wsUrl>] [--ttl <ms>] [--home <dir>] [--json]',
        '  ds-bot tree join <code|uri> [--connect <wsUrl>] [--home <dir>] [--json]',
        '  ds-bot tree complete-join [--cert <json> | --invite-id <id> --public-key <k> --sign-key <k>] [--route <id>] [--label <name>] [--home <dir>] [--json]',
        '  ds-bot tree listen [--host <addr>] [--port <port>] [--home <dir>] [--json]',
        '  ds-bot tree connect <wsUrl> [--no-reconnect] [--home <dir>] [--json]',
        '  ds-bot tree listen-relay --relay <wsUrl> [--token <tok>] [--home <dir>] [--json]',
        '  ds-bot tree connect-relay --relay <wsUrl> --machine <id> --public-key <k> [--token <tok>] [--home <dir>] [--json]',
        '  ds-bot tree list|hosts [--home <dir>] [--json]',
        '  ds-bot tree remove <routeId> [--home <dir>] [--json]',
        '  ds-bot tree leave|unbind [--home <dir>] [--json]',
      ].join('\n'))
      return sub ? 0 : 2
    }
    try {
      let bridge = discoverTreeLocalBridge({ home })
      const botHome = bridge?.botHome ?? resolveLocalBotHome({ home })
      const getOfflineStore = async () => {
        const { createTreeStore } = await import('../src/host/tree-store.js')
        return createTreeStore({ home: botHome })
      }
      const runWithOfflineFallback = async (endpoint, payload, offlineFn) => {
        if (bridge) {
          try {
            return await callTreeLocalBridge(bridge, endpoint, payload)
          } catch (error) {
            if (!isBridgeUnreachableError(error)) throw error
            bridge = null
          }
        }
        return await offlineFn(await getOfflineStore())
      }

      if (sub === 'init') {
        const out = await runWithOfflineFallback('tree-init-root', {}, store => store.initRoot())
        if (asJson) console.log(JSON.stringify(out, null, 2))
        else console.log(`Initialized tree root ${out.rootId} (machineId=${out.machineId})`)
        return 0
      }

      if (sub === 'status') {
        const out = await runWithOfflineFallback('tree-status', {}, store => store.publicStatus())
        if (asJson) console.log(JSON.stringify(out, null, 2))
        else console.log(`${out.mode}	${out.hostName}	${out.machineId}	route=${out.routeId ?? '-'}`)
        return 0
      }

      if (sub === 'invite') {
        const parentPath = typeof flags.parent === 'string'
          ? flags.parent.split('/').filter(Boolean)
          : ['root']
        if (parentPath[0] !== 'root') parentPath.unshift('root')
        const ttlMs = flags.ttl !== undefined ? Number(flags.ttl) : undefined
        const parentEndpoint = typeof flags.endpoint === 'string' ? flags.endpoint : undefined
        const out = await runWithOfflineFallback(
          'tree-invite',
          { parentPath, parentEndpoint, ttlMs },
          store => store.createInvite({ parentPath, parentEndpoint, ttlMs }),
        )
        if (asJson) console.log(JSON.stringify(out, null, 2))
        else console.log(`${out.uri}\nCode: ${out.code}`)
        return 0
      }

      if (sub === 'join') {
        const code = positional[1] || (typeof flags.code === 'string' ? flags.code : '')
        if (!code) {
          console.error('ds-bot tree join: missing invitation <code|uri>')
          return 2
        }
        const connectUrl = typeof flags.connect === 'string' ? flags.connect.trim() : ''
        if (connectUrl !== '' && !bridge) {
          console.error('ds-bot tree join: --connect requires a running local host (`ds-bot serve`)')
          return 1
        }
        const joined = await runWithOfflineFallback(
          'tree-join',
          { code },
          store => store.joinWithInvite(code),
        )
        if (connectUrl !== '') {
          if (!bridge) {
            console.error('ds-bot tree join: local host disconnected before --connect could run')
            return 1
          }
          await callTreeLocalBridge(bridge, 'tree-connect', { url: connectUrl })
        }
        if (asJson) console.log(JSON.stringify(joined, null, 2))
        else console.log(`Joined root ${joined.status.rootId} (machineId=${joined.status.machineId})`)
        return 0
      }

      if (sub === 'complete-join') {
        if (typeof flags.cert === 'string' && flags.cert.trim() !== '') {
          let cert
          try {
            cert = JSON.parse(flags.cert)
          } catch {
            console.error('ds-bot tree complete-join: --cert must be valid JSON')
            return 2
          }
          const accepted = await runWithOfflineFallback(
            'tree-complete-join',
            { cert },
            store => store.acceptMemberCertificate(cert),
          )
          if (asJson) console.log(JSON.stringify(accepted, null, 2))
          else console.log(`Accepted member certificate route=${accepted.routeId}`)
          return 0
        }
        const inviteId = typeof flags['invite-id'] === 'string' ? flags['invite-id'].trim() : ''
        const machinePublicKey = typeof flags['public-key'] === 'string' ? flags['public-key'].trim() : ''
        const machineSignPublicKey = typeof flags['sign-key'] === 'string' ? flags['sign-key'].trim() : ''
        const routeId = typeof flags.route === 'string' ? flags.route.trim() : undefined
        const label = typeof flags.label === 'string' ? flags.label.trim() : undefined
        if (!inviteId || !machinePublicKey) {
          console.error('ds-bot tree complete-join: provide --cert <json> (on node) or --invite-id <id> --public-key <key> [--sign-key <key>] (on root)')
          return 2
        }
        const cert = await runWithOfflineFallback(
          'tree-complete-join',
          { inviteId, machinePublicKey, machineSignPublicKey, routeId, label },
          store => store.issueCertificateForJoin({ inviteId, machinePublicKey, machineSignPublicKey, routeId, label }),
        )
        if (asJson) console.log(JSON.stringify(cert, null, 2))
        else console.log(JSON.stringify(cert))
        return 0
      }

      if (sub === 'listen') {
        if (!bridge) {
          console.error('ds-bot tree listen: requires a running local host (`ds-bot serve`)')
          return 1
        }
        const listenHost = typeof flags.host === 'string' ? flags.host : '127.0.0.1'
        const listenPort = flags.port !== undefined ? Number(flags.port) : 0
        const info = await callTreeLocalBridge(bridge, 'tree-listen', { host: listenHost, port: listenPort })
        if (asJson) console.log(JSON.stringify(info, null, 2))
        else console.log(info.url)
        return 0
      }

      if (sub === 'connect') {
        const url = positional[1] || (typeof flags.url === 'string' ? flags.url : '')
        if (!url) {
          console.error('ds-bot tree connect: missing <wsUrl>')
          return 2
        }
        if (!bridge) {
          console.error('ds-bot tree connect: requires a running local host (`ds-bot serve`)')
          return 1
        }
        const out = await callTreeLocalBridge(bridge, 'tree-connect', {
          url: url.trim(),
          autoReconnect: flags['no-reconnect'] !== true,
        })
        if (asJson) console.log(JSON.stringify(out, null, 2))
        else console.log(`Connected (${out.logicalRole}: ${out.peerRouteId})`)
        return 0
      }

      if (sub === 'listen-relay') {
        const relayUrl = positional[1] || (typeof flags.relay === 'string' ? flags.relay : '')
        if (!relayUrl) {
          console.error('ds-bot tree listen-relay: missing --relay <wsUrl>')
          return 2
        }
        if (!bridge) {
          console.error('ds-bot tree listen-relay: requires a running local host (`ds-bot serve`)')
          return 1
        }
        const out = await callTreeLocalBridge(bridge, 'tree-listen-relay', {
          relayUrl,
          accessToken: typeof flags.token === 'string' ? flags.token : undefined,
        })
        if (asJson) console.log(JSON.stringify(out, null, 2))
        else console.log(`${out.relayUrl}	${out.hostDeviceId}	${out.hostPublicKey}`)
        return 0
      }

      if (sub === 'connect-relay') {
        const relayUrl = typeof flags.relay === 'string' ? flags.relay : ''
        const targetMachineId = typeof flags.machine === 'string' ? flags.machine : ''
        const targetPublicKey = typeof flags['public-key'] === 'string' ? flags['public-key'] : ''
        if (!relayUrl || !targetMachineId || !targetPublicKey) {
          console.error('ds-bot tree connect-relay: requires --relay <wsUrl> --machine <id> --public-key <key>')
          return 2
        }
        if (!bridge) {
          console.error('ds-bot tree connect-relay: requires a running local host (`ds-bot serve`)')
          return 1
        }
        const out = await callTreeLocalBridge(bridge, 'tree-connect-relay', {
          relayUrl,
          targetMachineId,
          targetPublicKey,
          accessToken: typeof flags.token === 'string' ? flags.token : undefined,
          autoReconnect: flags['no-reconnect'] !== true,
        })
        if (asJson) console.log(JSON.stringify(out, null, 2))
        else console.log(`Connected via relay (${out.logicalRole}: ${out.peerRouteId})`)
        return 0
      }

      if (sub === 'list' || sub === 'hosts') {
        if (bridge) {
          try {
            const [status, topo] = await Promise.all([
              callTreeLocalBridge(bridge, 'tree-status', {}),
              callTreeLocalBridge(bridge, 'tree-topology', {}),
            ])
            const combined = { ...status, topology: topo }
            if (asJson) console.log(JSON.stringify(combined, null, 2))
            else if (topo.mode === 'root') {
              console.log(`root	${status.hostName}	online	local`)
              for (const h of topo.hosts ?? []) {
                console.log(`${h.pathKey}	${h.hostName || h.routeId}	${h.online ? 'online' : 'offline'}	${h.transport || 'relay'}`)
              }
            } else {
              console.log(`${status.mode}	${status.hostName}	route=${status.routeId || '-'}`)
            }
            return 0
          } catch (error) {
            if (!isBridgeUnreachableError(error)) throw error
            bridge = null
          }
        }
        const status = (await getOfflineStore()).publicStatus()
        if (asJson) console.log(JSON.stringify(status, null, 2))
        else console.log(`${status.mode}	${status.hostName}	${status.machineId}`)
        return 0
      }

      if (sub === 'remove') {
        const routeId = positional[1] || (typeof flags.route === 'string' ? flags.route : '')
        if (!routeId) {
          console.error('ds-bot tree remove: missing <routeId>')
          return 2
        }
        const rev = await runWithOfflineFallback(
          'tree-revoke',
          { routeId },
          store => store.createRevocation({ routeId }),
        )
        if (asJson) console.log(JSON.stringify(rev, null, 2))
        else console.log(`Revoked ${rev.revokedRouteId} (seq=${rev.seq})`)
        return 0
      }

      if (sub === 'leave' || sub === 'unbind') {
        const left = await runWithOfflineFallback(
          sub === 'unbind' ? 'tree-unbind' : 'tree-leave',
          {},
          store => store.leaveLocal(),
        )
        if (asJson) console.log(JSON.stringify(left, null, 2))
        else console.log(`Unbound local host (${left.mode})`)
        return 0
      }

      console.error(`ds-bot tree: unknown subcommand "${sub}"`)
      return 2
    } catch (error) {
      console.error(`ds-bot tree ${sub}: ${error?.message ?? error}`)
      return 1
    }
  }

  const { flags, positional } = parseFlags(rest)
  const rawHostFlag = typeof flags.host === 'string' && flags.host.trim() !== '' && flags.host.trim() !== 'root'
    ? flags.host.trim()
    : null

  if (rawHostFlag !== null) {
    const asJson = flags.json === true
    const home = typeof flags.home === 'string' ? flags.home : undefined
    const bridge = discoverTreeLocalBridge({ home })
    if (!bridge) {
      console.error('ds-bot --host: local root host is not running (missing tree-local.json)')
      return 1
    }
    try {
      const targetHostPath = await resolveRemoteHostTarget(bridge, rawHostFlag)
      if (command === 'health') {
        const state = await callTreeLocalBridge(bridge, 'tree-rpc', { path: targetHostPath, endpoint: 'state', payload: {} })
        const out = { ok: true, host: targetHostPath, hostName: state.hostName ?? null, bots: (state.bots ?? []).length, rooms: (state.rooms ?? []).length }
        console.log(asJson ? JSON.stringify(out, null, 2) : `ok · ${targetHostPath} · ${out.bots} bots`)
        return 0
      }
      if (command === 'bots') {
        const state = await callTreeLocalBridge(bridge, 'tree-rpc', { path: targetHostPath, endpoint: 'state', payload: {} })
        const activeSessions = new Set(Object.keys(state.activity ?? {}))
        const bots = (state.bots ?? []).map(b => ({
          id: b.id,
          name: b.name,
          role: b.role ?? '',
          busy: Boolean(activeSessions.has(b.sessionId ?? b.id) || activeSessions.has(b.id)),
        }))
        if (asJson) console.log(JSON.stringify({ host: targetHostPath, bots }, null, 2))
        else for (const b of bots) console.log(`${targetHostPath}:${b.id}	${b.name}	${b.role || '-'}	${b.busy ? 'busy' : 'idle'}`)
        return 0
      }
      if (command === 'groups') {
        const state = await callTreeLocalBridge(bridge, 'tree-rpc', { path: targetHostPath, endpoint: 'state', payload: {} })
        const activeSessions = new Set(Object.keys(state.activity ?? {}))
        const groups = (state.rooms ?? [])
          .filter(r => r.named !== false)
          .map(r => ({
            id: r.id,
            name: r.name,
            members: r.members ?? [],
            busy: Boolean(activeSessions.has(r.sessionId ?? r.id) || activeSessions.has(r.id)),
          }))
        if (asJson) console.log(JSON.stringify({ host: targetHostPath, groups }, null, 2))
        else for (const g of groups) console.log(`${targetHostPath}:${g.id}	${g.name}	${g.members.length} members	${g.busy ? 'busy' : 'idle'}`)
        return 0
      }
      if (command === 'send') {
        const bot = typeof flags.bot === 'string' ? flags.bot : undefined
        const group = typeof flags.group === 'string' ? flags.group : undefined
        const text = typeof flags.text === 'string' ? flags.text : ''
        if ((!bot && !group) || (bot && group) || text.trim() === '') {
          console.error('ds-bot send --host: specify --bot <id> or --group <id>, and --text "..."')
          return 2
        }
        const rawTarget = bot ?? group
        const targetId = rawTarget.includes(':') ? rawTarget.slice(rawTarget.indexOf(':') + 1) : rawTarget
        const sent = await callTreeLocalBridge(bridge, 'tree-rpc', {
          path: targetHostPath,
          endpoint: 'send',
          payload: { sessionId: targetId, text },
        })
        console.log(asJson ? JSON.stringify({ ok: true, host: targetHostPath, sessionId: targetId, result: sent }, null, 2) : `sent -> ${targetHostPath}:${targetId}`)
        return 0
      }
      if (command === 'run') {
        const targetRef = positional[0]
        if (!targetRef) {
          console.error('ds-bot run --host: missing <sessionId|botId>')
          return 2
        }
        const bareId = targetRef.includes(':') ? targetRef.slice(targetRef.indexOf(':') + 1) : targetRef
        if (flags.cancel === true) {
          await callTreeLocalBridge(bridge, 'tree-rpc', {
            path: targetHostPath,
            endpoint: 'stop-chat',
            payload: { sessionId: bareId },
          })
          const out = { host: targetHostPath, runId: bareId, status: 'cancelled' }
          console.log(asJson ? JSON.stringify(out, null, 2) : `${bareId} · cancelled`)
          return 0
        }
        const stats = await callTreeLocalBridge(bridge, 'tree-rpc', {
          path: targetHostPath,
          endpoint: 'run-stats',
          payload: { sessionId: bareId },
        })
        const out = { host: targetHostPath, runId: bareId, status: 'ok', stats }
        console.log(asJson ? JSON.stringify(out, null, 2) : `${bareId} · ok`)
        return 0
      }
      if (command === 'event') {
        const bot = typeof flags.bot === 'string' ? flags.bot : undefined
        const group = typeof flags.group === 'string' ? flags.group : undefined
        const title = typeof flags.title === 'string' ? flags.title : ''
        const summary = typeof flags.summary === 'string' ? flags.summary : ''
        const rawTarget = bot ?? group ?? ''
        if (!rawTarget || (title.trim() === '' && summary.trim() === '')) {
          console.error('ds-bot event --host: specify --bot <id> or --group <id>, and --title/--summary')
          return 2
        }
        const targetId = rawTarget.includes(':') ? rawTarget.slice(rawTarget.indexOf(':') + 1) : rawTarget
        const text = [title, summary].filter(Boolean).join('\n')
        const sent = await callTreeLocalBridge(bridge, 'tree-rpc', {
          path: targetHostPath,
          endpoint: 'send',
          payload: { sessionId: targetId, text },
        })
        const out = { host: targetHostPath, targetId, status: 'delivered', result: sent }
        console.log(asJson ? JSON.stringify(out, null, 2) : `${targetHostPath}:${targetId} · delivered`)
        return 0
      }
      console.error(`ds-bot ${command}: --host is not supported for "${command}"`)
      return 2
    } catch (error) {
      console.error(`ds-bot ${command} --host ${rawHostFlag}: ${error?.message ?? error}`)
      return 1
    }
  }

  const endpoint = discoverEndpoint({
    endpoint: typeof flags.endpoint === 'string' ? flags.endpoint : undefined,
    home: typeof flags.home === 'string' ? flags.home : undefined,
  })
  if (endpoint === null) {
    console.error('ds-bot: local API endpoint not found. Enable Settings → API in DS Bot, or pass --endpoint <url>.')
    return 1
  }
  let token
  try {
    token = resolveToken({ tokenFile: typeof flags['token-file'] === 'string' ? flags['token-file'] : undefined })
  } catch (error) {
    console.error(`ds-bot: ${error.message}`)
    return 1
  }
  if (!token) {
    console.error('ds-bot: missing API token. Set DS_BOT_API_TOKEN or pass --token-file <path>.')
    return 1
  }

  const asJson = flags.json === true

  try {
    if (command === 'mcp') {
      return await runMcpBridge({ endpoint, token })
    }
    if (command === 'health') {
      const data = await apiRequest({ endpoint, token, path: '/v1/health' })
      console.log(asJson ? JSON.stringify(data, null, 2) : `ok · v${data.pluginVersion} · ${endpoint.baseUrl}`)
      return 0
    }
    if (command === 'bots') {
      const data = await apiRequest({ endpoint, token, path: '/v1/bots' })
      if (asJson) console.log(JSON.stringify(data, null, 2))
      else for (const b of data.bots ?? []) console.log(`${b.id}\t${b.name}\t${b.role || '-'}\t${b.busy ? 'busy' : 'idle'}`)
      return 0
    }
    if (command === 'groups') {
      const data = await apiRequest({ endpoint, token, path: '/v1/groups' })
      if (asJson) console.log(JSON.stringify(data, null, 2))
      else for (const g of data.groups ?? []) console.log(`${g.id}\t${g.name}\t${(g.members ?? []).length} members\t${g.busy ? 'busy' : 'idle'}`)
      return 0
    }
    if (command === 'run') {
      const runId = positional[0]
      if (!runId) {
        console.error('ds-bot run: missing <runId>')
        return 2
      }
      const data = flags.cancel === true
        ? await apiRequest({ endpoint, token, method: 'POST', path: `/v1/runs/${encodeURIComponent(runId)}/cancel` })
        : await apiRequest({ endpoint, token, path: `/v1/runs/${encodeURIComponent(runId)}` })
      if (asJson) console.log(JSON.stringify(data, null, 2))
      else {
        console.log(`${data.runId} · ${data.status}`)
        if (data.output?.text) console.log(data.output.text)
        if (data.pendingAction) console.log(`waiting_human (${data.pendingAction.kind}): ${data.pendingAction.summary}`)
      }
      return 0
    }
    if (command === 'send') {
      const bot = typeof flags.bot === 'string' ? flags.bot : undefined
      const group = typeof flags.group === 'string' ? flags.group : undefined
      const text = typeof flags.text === 'string' ? flags.text : ''
      const rawAttaches = Array.isArray(flags.attach) ? flags.attach : []
      if (rawAttaches.some(item => typeof item !== 'string' || item.trim() === '')) {
        console.error('ds-bot send: --attach requires a file path')
        return 2
      }
      const attachPaths = rawAttaches
      if (attachPaths.length > MAX_ATTACH_COUNT) {
        console.error(`ds-bot send: at most ${MAX_ATTACH_COUNT} attachments may be sent per message`)
        return 2
      }
      if ((!bot && !group) || (bot && group) || (text.trim() === '' && attachPaths.length === 0)) {
        console.error('ds-bot send: specify --bot <id|name> or --group <id|name>, and --text "..." or --attach <path>')
        return 2
      }
      let totalAttachBytes = 0
      for (const filePath of attachPaths) {
        let info
        try {
          info = statSync(filePath)
        } catch (error) {
          console.error(`ds-bot send: cannot read attachment "${filePath}": ${error?.message ?? error}`)
          return 1
        }
        if (!info.isFile()) {
          console.error(`ds-bot send: attachment "${filePath}" is not a regular file`)
          return 1
        }
        if (info.size === 0) {
          console.error(`ds-bot send: attachment "${filePath}" is empty`)
          return 1
        }
        totalAttachBytes += info.size
        if (totalAttachBytes > MAX_ATTACH_BYTES) {
          console.error('ds-bot send: attachments exceed the 32 MiB total limit')
          return 1
        }
      }
      const attachments = []
      for (const filePath of attachPaths) {
        const uploaded = await uploadAttachment({ endpoint, token, filePath })
        attachments.push({ uploadId: uploaded.uploadId })
      }
      const path = bot
        ? `/v1/bots/${encodeURIComponent(bot)}/messages`
        : `/v1/groups/${encodeURIComponent(group)}/messages`
      const headers = {}
      if (typeof flags['idempotency-key'] === 'string') headers['Idempotency-Key'] = flags['idempotency-key']
      const body = {
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(bot && flags.task === true ? { mode: 'task' } : {}),
        ...(typeof flags.title === 'string' ? { title: flags.title } : {}),
        ...(group && typeof flags.mentions === 'string' ? { mentions: flags.mentions.split(',').map(s => s.trim()).filter(Boolean) } : {}),
        ...(flags.wait !== undefined ? { wait: Number(flags.wait) || 0 } : {}),
        ...(flags.stream === true ? { stream: true } : {}),
      }
      if (flags.stream === true) {
        const res = await fetch(`${endpoint.baseUrl}${path}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream', ...headers },
          body: JSON.stringify(body),
        })
        if (!res.ok) {
          console.error(`ds-bot send: HTTP ${res.status} ${await res.text()}`)
          return 1
        }
        await readSse(res.body, (event, payload) => {
          if (asJson) console.log(JSON.stringify({ event, ...payload }))
          else if (event === 'delta' && payload.text) process.stdout.write(payload.text)
          else if (event === 'group.message' && payload.message) console.log(`${payload.message.name}: ${payload.message.text}`)
          else if (event === 'human.required') console.error(`\n[waiting_human: ${payload.pendingAction?.summary ?? ''}]`)
          else if (event === 'run.completed') console.log('')
        })
        return 0
      }
      const data = await apiRequest({ endpoint, token, method: 'POST', path, body, headers })
      if (asJson) console.log(JSON.stringify(data, null, 2))
      else {
        console.log(`${data.runId} · ${data.status}`)
        if (data.output?.text) console.log(data.output.text)
        if (data.pendingAction) console.log(`waiting_human (${data.pendingAction.kind}): ${data.pendingAction.summary}`)
      }
      return 0
    }
    if (command === 'event') {
      const source = typeof flags.source === 'string' ? flags.source : 'cli'
      const type = typeof flags.type === 'string' ? flags.type : 'external.event'
      let payload
      if (typeof flags.payload === 'string') {
        try { payload = JSON.parse(flags.payload) } catch { payload = flags.payload }
      }
      const body = {
        source,
        type,
        ...(typeof flags['event-id'] === 'string' ? { eventId: flags['event-id'] } : {}),
        ...(typeof flags['thread-key'] === 'string' ? { threadKey: flags['thread-key'] } : {}),
        ...(typeof flags.title === 'string' ? { title: flags.title } : {}),
        ...(typeof flags.summary === 'string' ? { summary: flags.summary } : {}),
        ...(payload !== undefined ? { payload } : {}),
        ...(typeof flags.bot === 'string' ? { target: { kind: 'bot', id: flags.bot } } : {}),
        ...(typeof flags.group === 'string' ? { target: { kind: 'group', id: flags.group } } : {}),
        dryRun: flags['dry-run'] === true,
      }
      const data = await apiRequest({ endpoint, token, method: 'POST', path: '/v1/events', body })
      console.log(asJson ? JSON.stringify(data, null, 2) : `${data.ledgerEventId} · ${data.status}`)
      return 0
    }
    console.error(`ds-bot: unknown command "${command}"\n\n${usage()}`)
    return 2
  } catch (error) {
    console.error(`ds-bot ${command}: ${error?.message ?? error}`)
    return 1
  }
}

function invokedDirectly() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  }
}

if (invokedDirectly()) {
  main(process.argv).then(code => process.exit(code))
}
