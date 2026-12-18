// Bundled Agent Plugins JSON Schema validation. Schemas are loaded from disk
// next to this file and are never fetched at runtime.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

export const PLUGIN_SCHEMA_IDS = Object.freeze({
  '1.0.0': 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
  '1.1.0': 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
})
export const MCP_SCHEMA_IDS = Object.freeze({
  '1.0.0': 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
  '1.1.0': 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
})
export const HOOKS_SCHEMA_IDS = Object.freeze({
  '1.1.0': 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
})

const PLUGIN_FILES = {
  [PLUGIN_SCHEMA_IDS['1.0.0']]: join(HERE, 'schemas', '1.0.0', 'plugin.schema.json'),
  [PLUGIN_SCHEMA_IDS['1.1.0']]: join(HERE, 'schemas', '1.1.0', 'plugin.schema.json'),
}
const MCP_FILES = {
  // 1.0.0 MCP uses the 1.1.0 schema document under an explicit compatibility mapping.
  [MCP_SCHEMA_IDS['1.0.0']]: join(HERE, 'schemas', '1.1.0', 'mcp.schema.json'),
  [MCP_SCHEMA_IDS['1.1.0']]: join(HERE, 'schemas', '1.1.0', 'mcp.schema.json'),
}
const HOOKS_FILES = {
  [HOOKS_SCHEMA_IDS['1.1.0']]: join(HERE, 'schemas', '1.1.0', 'hooks.schema.json'),
}

const cache = new Map()

function loadJson(path) {
  const hit = cache.get(path)
  if (hit) return hit
  const value = JSON.parse(readFileSync(path, 'utf8'))
  cache.set(path, value)
  return value
}

export function schemaVersionOf(schemaId) {
  const match = /\/schemas\/(\d+\.\d+\.\d+)\//.exec(String(schemaId ?? ''))
  return match?.[1] ?? null
}

export function pluginSchemaOf(schemaId) {
  const path = PLUGIN_FILES[schemaId]
  return path ? loadJson(path) : null
}

export function mcpSchemaOf(schemaId) {
  const path = MCP_FILES[schemaId]
  return path ? loadJson(path) : null
}

export function hooksSchemaOf(schemaId) {
  const path = HOOKS_FILES[schemaId]
  return path ? loadJson(path) : null
}

function unescapePointer(part) {
  return part.replace(/~1/g, '/').replace(/~0/g, '~')
}

export function resolvePointer(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined
  let current = root
  for (const part of ref.slice(2).split('/')) {
    if (current == null || typeof current !== 'object') return undefined
    current = current[unescapePointer(part)]
  }
  return current
}

function typeOf(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function fail(path, message) {
  return { ok: false, path, message }
}

function ok() {
  return { ok: true }
}

function firstError(errors) {
  return errors.find(result => !result.ok) ?? ok()
}

function validateConst(schema, value, path) {
  if (!Object.is(schema.const, value) && JSON.stringify(schema.const) !== JSON.stringify(value)) {
    return fail(path, `expected ${JSON.stringify(schema.const)}`)
  }
  return ok()
}

function validateType(schema, value, path) {
  const expected = schema.type
  if (expected === undefined) return ok()
  const types = Array.isArray(expected) ? expected : [expected]
  const actual = typeOf(value)
  if (types.includes(actual)) return ok()
  if (types.includes('integer') && actual === 'number' && Number.isInteger(value)) return ok()
  return fail(path, `expected type ${types.join('|')}, got ${actual}`)
}

function validateString(schema, value, path) {
  if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
    return fail(path, `shorter than ${schema.minLength}`)
  }
  if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
    return fail(path, `longer than ${schema.maxLength}`)
  }
  if (typeof schema.pattern === 'string') {
    if (!new RegExp(schema.pattern, 'u').test(value)) return fail(path, 'does not match pattern')
  }
  return ok()
}

function validateNumber(schema, value, path) {
  if (typeof schema.minimum === 'number' && value < schema.minimum) return fail(path, `below ${schema.minimum}`)
  if (typeof schema.maximum === 'number' && value > schema.maximum) return fail(path, `above ${schema.maximum}`)
  return ok()
}

function validateEnum(schema, value, path) {
  if (!Array.isArray(schema.enum)) return ok()
  const match = schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))
  return match ? ok() : fail(path, 'not in enum')
}

export function validateAgainst(schema, value, { root = schema, path = '$' } = {}) {
  if (schema === true) return ok()
  if (schema === false) return fail(path, 'schema is false')
  if (!schema || typeof schema !== 'object') return fail(path, 'invalid schema')
  if (schema.$ref) {
    const resolved = resolvePointer(root, schema.$ref)
    if (resolved === undefined) return fail(path, `unresolved $ref ${schema.$ref}`)
    return validateAgainst(resolved, value, { root, path })
  }
  if (schema.oneOf) {
    const matches = schema.oneOf.map(branch => validateAgainst(branch, value, { root, path })).filter(result => result.ok)
    return matches.length === 1 ? ok() : fail(path, 'did not match exactly one oneOf branch')
  }
  if (schema.anyOf) {
    const match = schema.anyOf.some(branch => validateAgainst(branch, value, { root, path }).ok)
    return match ? ok() : fail(path, 'did not match anyOf')
  }
  if (schema.allOf) {
    return firstError(schema.allOf.map(branch => validateAgainst(branch, value, { root, path })))
  }
  if (schema.not) {
    if (validateAgainst(schema.not, value, { root, path }).ok) return fail(path, 'matched a forbidden schema')
  }
  if (Object.hasOwn(schema, 'const')) {
    const result = validateConst(schema, value, path)
    if (!result.ok) return result
  }
  const typed = validateType(schema, value, path)
  if (!typed.ok) return typed
  const enumerated = validateEnum(schema, value, path)
  if (!enumerated.ok) return enumerated
  const kind = typeOf(value)
  if (kind === 'string') return validateString(schema, value, path)
  if (kind === 'number') return validateNumber(schema, value, path)
  if (kind === 'array') {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return fail(path, `fewer than ${schema.minItems} items`)
    }
    if (schema.items !== undefined) {
      return firstError(value.map((item, index) => validateAgainst(schema.items, item, { root, path: `${path}/${index}` })))
    }
    return ok()
  }
  if (kind !== 'object') return ok()
  const properties = schema.properties ?? {}
  const required = schema.required ?? []
  for (const key of required) {
    if (!Object.hasOwn(value, key)) return fail(`${path}/${key}`, 'required')
  }
  if (schema.propertyNames) {
    for (const key of Object.keys(value)) {
      const result = validateAgainst(schema.propertyNames, key, { root, path: `${path}/${key}` })
      if (!result.ok) return result
    }
  }
  const additional = schema.additionalProperties
  for (const [key, child] of Object.entries(value)) {
    if (Object.hasOwn(properties, key)) {
      const result = validateAgainst(properties[key], child, { root, path: `${path}/${key}` })
      if (!result.ok) return result
      continue
    }
    if (additional === false) return fail(`${path}/${key}`, 'unknown field')
    if (additional && additional !== true) {
      const result = validateAgainst(additional, child, { root, path: `${path}/${key}` })
      if (!result.ok) return result
    }
  }
  return ok()
}

export function parseJsonObject(text, label) {
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw Object.assign(new Error(`${label} is not valid JSON.`), { cause: error, code: 'invalid-json' })
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error(`${label} must be a JSON object.`), { code: 'invalid-json' })
  }
  return value
}

export function stripUnknownPluginFields(manifest, schema) {
  const known = new Set(Object.keys(schema?.properties ?? {}))
  const unknown = []
  const kept = {}
  for (const [key, value] of Object.entries(manifest)) {
    if (known.has(key)) kept[key] = value
    else unknown.push(key)
  }
  return { manifest: kept, unknown }
}

export function validatePluginManifest(manifest) {
  const schemaId = manifest?.$schema
  const schema = pluginSchemaOf(schemaId)
  if (!schema) {
    return { ok: false, path: '$/$schema', message: `unsupported plugin schema ${schemaId ?? '(missing)'}` }
  }
  const { manifest: closed, unknown } = stripUnknownPluginFields(manifest, schema)
  const result = validateAgainst(schema, closed)
  return { ...result, unknown, version: schemaVersionOf(schemaId), schemaId }
}

export function validateWithSchema(schema, value) {
  return validateAgainst(schema, value, { root: schema })
}

export function defOf(schema, name) {
  return schema?.$defs?.[name]
}
