// Load hooks.json, skip invalid events/handlers, resolve commands inside PLUGIN_ROOT.
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { expandList } from './expand.js'
import { insideRoot, resolveCommand } from './paths.js'
import { defOf, hooksSchemaOf, parseJsonObject, schemaVersionOf, validateAgainst } from './schema.js'

export const HOOK_EVENTS = Object.freeze([
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
])

function report(reports, message, extra = {}) {
  reports.push({ component: 'hooks', message, ...extra })
}

export async function loadHooksConfig(pluginRoot, { pluginData, pluginVersion, reports = [] } = {}) {
  const location = join(pluginRoot, 'hooks.json')
  let stat
  try {
    stat = await lstat(location)
  } catch {
    return { hooks: {}, disabled: false }
  }
  const resolved = await realpath(location).catch(() => null)
  if (!stat.isFile() || !resolved || !insideRoot(resolved, pluginRoot)) {
    report(reports, 'hooks.json is not a regular file inside the plugin root.')
    return { hooks: {}, disabled: true }
  }
  let raw
  try {
    raw = parseJsonObject(await readFile(resolved, 'utf8'), 'hooks.json')
  } catch (error) {
    report(reports, error.message)
    return { hooks: {}, disabled: true }
  }
  const schemaId = raw.$schema
  const schema = hooksSchemaOf(schemaId)
  const version = schemaVersionOf(schemaId)
  if (!schema) {
    report(reports, `unsupported hooks.json schema ${schemaId ?? '(missing)'}`)
    return { hooks: {}, disabled: true }
  }
  if (pluginVersion && version !== pluginVersion) {
    report(reports, `hooks.json schema version ${version} does not match plugin.json version ${pluginVersion}.`)
    return { hooks: {}, disabled: true }
  }
  if (Object.keys(raw).some(key => key !== '$schema' && key !== 'hooks')
    || raw.hooks === null || typeof raw.hooks !== 'object' || Array.isArray(raw.hooks)) {
    report(reports, 'hooks.json is invalid at the top level.')
    return { hooks: {}, disabled: true }
  }
  const handlerSchema = defOf(schema, 'handler')
  const hooks = {}
  const ctx = { pluginRoot, pluginData }
  for (const [event, handlers] of Object.entries(raw.hooks)) {
    if (!HOOK_EVENTS.includes(event) || !Array.isArray(handlers) || handlers.length === 0) {
      report(reports, `skipping hooks event "${event}".`, { event })
      continue
    }
    const kept = []
    for (const [index, handler] of handlers.entries()) {
      if (handlerSchema && !validateAgainst(handlerSchema, handler, { root: schema }).ok) {
        report(reports, `skipping ${event} handler ${index}: invalid configuration.`, { event, index })
        continue
      }
      try {
        const command = await resolveCommand(pluginRoot, handler.command)
        kept.push({
          event,
          command: command.command,
          commandKind: command.kind,
          args: expandList(handler.args ?? [], ctx),
        })
      } catch (error) {
        report(reports, `skipping ${event} handler ${index}: ${error.message}`, { event, index })
      }
    }
    if (kept.length > 0) hooks[event] = kept
  }
  return { hooks, disabled: false, schemaId, version }
}
