// Load mcp.json, validate per-server, expand placeholders, and map to DS Bot MCP configs.
import { isIP } from 'node:net'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { expandList, expandMap, expandPlaceholders } from './expand.js'
import { dataRelativeOf, insideRoot, isBareCommand, isPluginRelativePath, resolveCommand, resolveInside, rootPlaceholderOf } from './paths.js'
import { defOf, mcpSchemaOf, parseJsonObject, schemaVersionOf, validateAgainst, validateWithSchema } from './schema.js'

function report(reports, message, extra = {}) {
  reports.push({ component: 'mcp', message, ...extra })
}

function isLoopbackHost(host) {
  const name = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  if (name === 'localhost' || name === '::1') return true
  if (isIP(name) === 4) {
    const parts = name.split('.').map(Number)
    return parts[0] === 127
  }
  if (isIP(name) === 6) return name === '::1' || name.endsWith('::1')
  return false
}

export function validateRemoteUrl(raw) {
  let parsed
  try {
    parsed = new URL(String(raw ?? ''))
  } catch {
    throw new Error('MCP URL must be an absolute HTTP or HTTPS URL.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('MCP URL must use HTTP or HTTPS.')
  }
  if (parsed.username || parsed.password) throw new Error('MCP URL must not contain user information.')
  if (parsed.hash) throw new Error('MCP URL must not contain a fragment.')
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error('Non-loopback MCP URLs must use HTTPS.')
  }
  return parsed.toString()
}

export function canonicalHeaders(headers) {
  const out = {}
  const seen = new Map()
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (typeof value !== 'string') throw new Error('Header values must be text.')
    const folded = key.toLowerCase()
    if (seen.has(folded)) throw new Error(`Header "${key}" is duplicated under different casing.`)
    seen.set(folded, key)
    out[key] = value
  }
  return out
}

async function resolveStdioCwd(server, { pluginRoot, pluginData }) {
  if (server.cwd === undefined) return pluginRoot
  const expanded = expandPlaceholders(server.cwd, { pluginRoot, pluginData })
  if (isPluginRelativePath(server.cwd) || rootPlaceholderOf(pluginRoot, server.cwd) !== null) {
    const resolved = await resolveInside(pluginRoot, isPluginRelativePath(server.cwd) ? join(pluginRoot, server.cwd) : expanded)
    if (!insideRoot(resolved, pluginRoot)) throw new Error('stdio cwd escapes the plugin root.')
    return resolved
  }
  const dataPath = dataRelativeOf(pluginData, server.cwd)
  if (dataPath) {
    const resolved = await realpath(dataPath).catch(() => dataPath)
    if (!insideRoot(resolved, pluginData)) throw new Error('stdio cwd escapes PLUGIN_DATA.')
    return resolved
  }
  throw new Error('stdio cwd must be plugin-relative, ${PLUGIN_ROOT}-rooted, or ${PLUGIN_DATA}-rooted.')
}

async function mapStdioServer(name, server, ctx) {
  const command = await resolveCommand(ctx.pluginRoot, server.command)
  const args = expandList(server.args ?? [], ctx)
  const env = expandMap(server.env ?? {}, ctx)
  if (Object.keys(env).some(key => key === 'PLUGIN_ROOT' || key === 'PLUGIN_DATA')) {
    throw new Error('stdio env must not set PLUGIN_ROOT or PLUGIN_DATA.')
  }
  const cwd = await resolveStdioCwd(server, ctx)
  return {
    name,
    transport: 'stdio',
    command: command.command,
    commandKind: command.kind,
    args,
    env,
    cwd,
    approved: false,
  }
}

function mapRemoteServer(name, server) {
  const url = validateRemoteUrl(server.url)
  const headers = canonicalHeaders(server.headers ?? {})
  return {
    name,
    transport: server.type,
    url,
    headers,
    approved: true,
  }
}

export async function loadMcpConfig(pluginRoot, { pluginData, pluginVersion, reports = [] } = {}) {
  const location = join(pluginRoot, 'mcp.json')
  let stat
  try {
    stat = await lstat(location)
  } catch {
    return { servers: [], disabled: false }
  }
  const resolved = await realpath(location).catch(() => null)
  if (!stat.isFile() || !resolved || !insideRoot(resolved, pluginRoot)) {
    report(reports, 'mcp.json is not a regular file inside the plugin root.')
    return { servers: [], disabled: true }
  }
  let raw
  try {
    raw = parseJsonObject(await readFile(resolved, 'utf8'), 'mcp.json')
  } catch (error) {
    report(reports, error.message)
    return { servers: [], disabled: true }
  }
  const schemaId = raw.$schema
  const schema = mcpSchemaOf(schemaId)
  const version = schemaVersionOf(schemaId)
  if (!schema) {
    report(reports, `unsupported mcp.json schema ${schemaId ?? '(missing)'}`)
    return { servers: [], disabled: true }
  }
  if (pluginVersion && version !== pluginVersion) {
    report(reports, `mcp.json schema version ${version} does not match plugin.json version ${pluginVersion}.`)
    return { servers: [], disabled: true }
  }
  const top = validateWithSchema(schema, { $schema: raw.$schema, mcpServers: raw.mcpServers ?? {} })
  if (!top.ok && (raw.mcpServers === undefined || typeof raw.mcpServers !== 'object' || Array.isArray(raw.mcpServers))) {
    report(reports, top.message ?? 'mcp.json is invalid.')
    return { servers: [], disabled: true }
  }
  if (Object.keys(raw).some(key => key !== '$schema' && key !== 'mcpServers')) {
    report(reports, 'mcp.json has unknown top-level fields.')
    return { servers: [], disabled: true }
  }
  const servers = []
  const serverSchema = defOf(schema, 'server')
  const ctx = { pluginRoot, pluginData }
  for (const [name, entry] of Object.entries(raw.mcpServers ?? {})) {
    if (!isBareCommand(name) && !/^[A-Za-z0-9._-]+$/.test(name)) {
      report(reports, `skipping MCP server "${name}": invalid name.`, { server: name })
      continue
    }
    if (serverSchema && !validateAgainst(serverSchema, entry, { root: schema }).ok) {
      report(reports, `skipping MCP server "${name}": invalid configuration.`, { server: name })
      continue
    }
    try {
      if (entry?.type === 'stdio') servers.push(await mapStdioServer(name, entry, ctx))
      else if (entry?.type === 'streamable-http' || entry?.type === 'sse') servers.push(mapRemoteServer(name, entry))
      else report(reports, `skipping MCP server "${name}": unsupported transport.`, { server: name })
    } catch (error) {
      report(reports, `skipping MCP server "${name}": ${error.message}`, { server: name })
    }
  }
  return { servers, disabled: false, schemaId, version }
}

export function toCapabilityMcp(server, { pluginName, pluginRoot, pluginData, serverName } = {}) {
  const name = serverName ?? `${pluginName}-${server.name}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32)
  if (server.transport === 'stdio') {
    return {
      kind: 'mcp',
      name,
      transport: 'stdio',
      command: server.command,
      args: server.args,
      env: { ...server.env, PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: pluginData },
      cwd: server.cwd,
      approved: false,
    }
  }
  return {
    kind: 'mcp',
    name,
    transport: server.transport === 'sse' ? 'sse' : 'streamable-http',
    url: server.url,
    headers: server.headers,
    approved: true,
  }
}
