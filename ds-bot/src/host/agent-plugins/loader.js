// Discover Agent Plugins packages from a DS Bot-managed directory.
import { lstat, mkdir, readdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { hashAndFingerprint, pluginNeedsConsent } from './consent.js'
import { loadHooksConfig } from './hooks-config.js'
import { loadMcpConfig } from './mcp.js'
import { insideRoot } from './paths.js'
import { parseJsonObject, validatePluginManifest } from './schema.js'
import { discoverSkills } from './skills.js'

export const DEFAULT_DIR_NAME = 'agent-plugins'
export const DEFAULT_DATA_DIR_NAME = 'agent-plugin-data'

export function agentPluginsDirOf(home, config = {}) {
  return config.agentPluginsDir ?? join(home, DEFAULT_DIR_NAME)
}

export function pluginDataDirOf(home, pluginName, config = {}) {
  return join(config.agentPluginDataDir ?? join(home, DEFAULT_DATA_DIR_NAME), pluginName)
}

async function loadManifest(root, reports) {
  const location = join(root, 'plugin.json')
  const resolved = await realpath(location).catch(() => null)
  if (!resolved || !insideRoot(resolved, root)) {
    throw Object.assign(new Error('plugin.json does not resolve inside the plugin root.'), { code: 'path-escape' })
  }
  const stat = await lstat(location)
  if (!stat.isFile() && !stat.isSymbolicLink()) {
    throw Object.assign(new Error('plugin.json is not a regular file.'), { code: 'invalid-manifest' })
  }
  const raw = parseJsonObject(await readFile(resolved, 'utf8'), 'plugin.json')
  const validated = validatePluginManifest(raw)
  if (validated.unknown?.length) {
    reports.push({
      component: 'manifest',
      message: `ignored unknown plugin.json fields: ${validated.unknown.join(', ')}`,
    })
  }
  if (!validated.ok) {
    throw Object.assign(new Error(`plugin.json is invalid: ${validated.message}`), { code: 'invalid-manifest' })
  }
  return { manifest: raw, version: validated.version, schemaId: validated.schemaId }
}

export async function loadPackage(root, { home, config = {}, reports = [] } = {}) {
  const pluginRoot = await realpath(root)
  const { manifest, version, schemaId } = await loadManifest(pluginRoot, reports)
  const pluginData = pluginDataDirOf(home ?? pluginRoot, manifest.name, config)
  await mkdir(pluginData, { recursive: true })
  const skills = await discoverSkills(pluginRoot, reports)
  const mcp = await loadMcpConfig(pluginRoot, { pluginData, pluginVersion: version, reports })
  const hooks = await loadHooksConfig(pluginRoot, { pluginData, pluginVersion: version, reports })
  const record = {
    name: manifest.name,
    displayName: manifest.displayName || manifest.name,
    root: pluginRoot,
    pluginData,
    manifest,
    schemaId,
    version,
    skills,
    mcpServers: mcp.servers,
    mcpDisabled: mcp.disabled,
    hooks: hooks.hooks,
    hooksDisabled: hooks.disabled,
    reports,
  }
  record.needsConsent = pluginNeedsConsent(record)
  return hashAndFingerprint(record)
}

export async function discoverPackages(home, config = {}) {
  const dir = agentPluginsDirOf(home, config)
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const packages = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const candidate = join(dir, entry.name)
    const stat = await lstat(candidate).catch(() => null)
    if (!stat?.isDirectory() && !stat?.isSymbolicLink()) continue
    const reports = []
    try {
      packages.push(await loadPackage(candidate, { home, config, reports }))
    } catch (error) {
      packages.push({
        name: entry.name,
        root: candidate,
        rejected: true,
        error: error.message,
        reports: [{ component: 'plugin', message: error.message }],
        skills: [],
        mcpServers: [],
        hooks: {},
        needsConsent: true,
      })
    }
  }
  return packages
}
