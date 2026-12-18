// Plugin-root path containment. Package paths must stay inside PLUGIN_ROOT after
// filesystem resolution; PLUGIN_DATA-rooted cwd values stay inside PLUGIN_DATA.
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export function insideRoot(target, root) {
  const inner = relative(root, target)
  return inner === '' || (!isAbsolute(inner) && inner !== '..' && !inner.startsWith(`..${sep}`))
}

export async function resolveInside(root, candidate) {
  const resolved = resolve(candidate)
  const canonical = await realpath(resolved).catch(() => resolved)
  if (!insideRoot(canonical, root)) {
    throw Object.assign(new Error(`Path "${candidate}" escapes the plugin root.`), { code: 'path-escape' })
  }
  return canonical
}

export function isPluginRelativePath(value) {
  return typeof value === 'string' && value.startsWith('./')
}

export function isBareCommand(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  const text = value.trim()
  if (text.includes('/') || text.includes('\\') || text.includes('\0')) return false
  if (text === '.' || text === '..') return false
  return true
}

export function pluginRelativeOf(root, value) {
  if (!isPluginRelativePath(value)) {
    throw Object.assign(new Error('Plugin-relative paths must begin with "./".'), { code: 'path-escape' })
  }
  return resolve(root, value)
}

export async function resolveCommand(root, command) {
  const text = String(command ?? '').trim()
  if (text === '') throw Object.assign(new Error('Command is required.'), { code: 'invalid-command' })
  if (isBareCommand(text)) return { kind: 'bare', command: text }
  if (!isPluginRelativePath(text)) {
    throw Object.assign(new Error('Command must be a bare executable name or a plugin-relative path beginning with "./".'), { code: 'invalid-command' })
  }
  const resolved = await resolveInside(root, pluginRelativeOf(root, text))
  const stat = await lstat(resolved).catch(() => null)
  if (stat?.isSymbolicLink()) {
    const target = await realpath(resolved)
    if (!insideRoot(target, root)) {
      throw Object.assign(new Error(`Command "${text}" escapes the plugin root.`), { code: 'path-escape' })
    }
  }
  return { kind: 'path', command: resolved }
}

export async function resolveContainedPath(root, value, { label = 'path' } = {}) {
  if (!isPluginRelativePath(value)) {
    throw Object.assign(new Error(`${label} must begin with "./".`), { code: 'path-escape' })
  }
  return resolveInside(root, pluginRelativeOf(root, value))
}

export function dataRelativeOf(pluginData, value) {
  if (value === '${PLUGIN_DATA}') return pluginData
  if (typeof value === 'string' && value.startsWith('${PLUGIN_DATA}/')) {
    return join(pluginData, value.slice('${PLUGIN_DATA}/'.length))
  }
  return null
}

export function rootPlaceholderOf(pluginRoot, value) {
  if (value === '${PLUGIN_ROOT}') return pluginRoot
  if (typeof value === 'string' && value.startsWith('${PLUGIN_ROOT}/')) {
    return join(pluginRoot, value.slice('${PLUGIN_ROOT}/'.length))
  }
  return null
}
