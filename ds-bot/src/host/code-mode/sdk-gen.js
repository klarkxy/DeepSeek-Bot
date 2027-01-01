import { createHash } from 'node:crypto'
import { resolveRef } from './schema-helpers.js'
import {
  CONTROL_PLANE_TOOLS,
  HOT_DATA_PLANE_TOOLS,
  classifyToolTier,
} from './catalog-lock.js'

export { CONTROL_PLANE_TOOLS, HOT_DATA_PLANE_TOOLS, classifyToolTier }

const CORE_NAMESPACE_TOOLS = new Set([
  'bash',
  'pwsh',
  'vault_shell',
  'read',
  'read_image',
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'glob',
  'grep',
  'working_directory',
  'web_fetch',
  'web_search',
  'read_own_chat',
  'read_group_chat',
  'bot_remember',
  'bot_forget',
  'bot_recall',
  'user_profile',
])

export const ADAPTED_RETURN_TYPES = {
  read: 'string',
  read_image: "{ type: 'image'; path: string; attachment: { mediaType: string; width: number; height: number } }",
  write: '{ ok: boolean; path: string; operation?: string; summary: string }',
  edit: '{ ok: boolean; path: string; summary: string }',
  apply_patch: '{ ok: boolean; affectedPaths: string[]; summary: string }',
  glob: 'string[]',
  grep: 'Array<{ path: string; lineNumber: number; line: string }>',
  bash: '{ exitCode: number | null; output: string; stderr?: string; signal?: string | null; timedOut?: boolean; jobId?: string; cwd?: string }',
  pwsh: '{ exitCode: number | null; output: string; stderr?: string; signal?: string | null; timedOut?: boolean; jobId?: string; cwd?: string }',
  web_fetch: '{ url: string; statusCode: number; content: string; truncated: boolean }',
  web_search: '{ content?: string; sources: Array<{ url: string; title?: string; snippet?: string }>; truncated: boolean }',
}

const MAX_RETURN_TYPE_CHARS = 220

// Code Mode adapts `read` (raw string + 16 MiB auto-pagination) and `grep` (structured match array)
// whenever the upstream description still describes the pre-adapter text format.
function adaptedToolDescription(toolName, rawDesc) {
  const text = String(rawDesc ?? '').trim()
  if (toolName === 'read' && /line-numbered/i.test(text)) {
    return 'Read a UTF-8 text file as raw string (pass lineNumbers: true for numbered lines; omit offset and limit to auto-read the entire file up to 16 MiB).'
  }
  if (toolName === 'grep' && /grouped by file/i.test(text)) {
    return 'Search file contents with ripgrep regex (include: single glob like "*.ts"). Returns up to 250 { path, lineNumber, line } matches.'
  }
  return text
}

function adaptedParamDescription(toolName, propName, rawDesc) {
  const text = String(rawDesc ?? '').trim()
  if (toolName === 'read' && propName === 'limit' && /defaults to 2000/i.test(text)) {
    return 'Max lines when slicing; omit both offset and limit to auto-read the full file up to 16 MiB.'
  }
  if (toolName === 'read' && propName === 'lineNumbers' && !text) {
    return 'Prefix lines with 1-based line numbers (default false: raw text).'
  }
  return text
}

function isOpaqueObjectSchema(schema) {
  if (!schema || typeof schema !== 'object') return true
  if (schema.$ref || schema.const !== undefined || schema.enum || schema.anyOf || schema.oneOf || schema.allOf) return false
  if (schema.type === 'object' || schema.type === undefined) {
    const props = schema.properties && typeof schema.properties === 'object' ? Object.keys(schema.properties) : []
    if (props.length === 0 && (schema.additionalProperties === undefined || typeof schema.additionalProperties === 'boolean')) {
      return true
    }
  }
  return false
}

function renderReturnType(tool) {
  const toolName = toolNameOf(tool)
  if (Object.hasOwn(ADAPTED_RETURN_TYPES, toolName)) return ADAPTED_RETURN_TYPES[toolName]
  const outSchema = tool?.outputSchema ?? tool?.output?.schema
  if (!outSchema || typeof outSchema !== 'object') return 'unknown'
  if (
    toolName.startsWith('mcp__')
    && outSchema.properties?.structuredContent
    && outSchema.properties?.content
  ) {
    const structSchema = outSchema.properties.structuredContent
    if (isOpaqueObjectSchema(structSchema)) return 'unknown'
    const structTs = schemaToTs(structSchema, { mode: 'output', root: outSchema })
    if (!structTs || structTs === 'unknown' || structTs === 'Record<string, unknown>') return 'unknown'
    const envTs = `{ content: unknown[]; structuredContent?: ${structTs} }`
    const union = `${structTs} | ${envTs}`
    if (union.length <= MAX_RETURN_TYPE_CHARS * 2) return union
    return 'unknown'
  }
  if (isOpaqueObjectSchema(outSchema)) return 'unknown'
  const rendered = schemaToTs(outSchema, { mode: 'output', root: outSchema })
  if (!rendered || rendered === 'unknown' || rendered === 'Record<string, unknown>') return 'unknown'
  if (rendered.length <= MAX_RETURN_TYPE_CHARS) return rendered
  if (outSchema.properties && typeof outSchema.properties === 'object') {
    const required = new Set(Array.isArray(outSchema.required) ? outSchema.required : [])
    const entries = sortPropertyEntries(outSchema.properties, required)
    const shallow = entries.map(([key, prop]) => {
      const prim = prop?.type === 'array' ? 'unknown[]'
        : prop?.type === 'object' ? 'Record<string, unknown>'
          : typeof prop?.type === 'string' ? mapPrimitiveType(prop.type) : 'unknown'
      return `${formatPropKey(key)}${required.has(key) ? '' : '?'}: ${prim}`
    })
    const compact = `{ ${shallow.join('; ')} }`
    if (compact.length <= MAX_RETURN_TYPE_CHARS) return compact
  }
  return 'unknown'
}
const VALID_IDENT_RE = /^[A-Za-z_$][\w$]*$/
const MAX_DESC_CHARS = 220
const MAX_PARAM_DESC_CHARS = 120
const MAX_SCHEMA_DEPTH = 10

function toolNameOf(tool) {
  return typeof tool === 'string' ? tool : (typeof tool?.name === 'string' ? tool.name : '')
}

function cmpCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

export function safeIdent(raw) {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9_$]/g, '_')
  if (cleaned.length === 0) return '_'
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned
}

export function isProgramTool(tool) {
  const name = toolNameOf(tool)
  // Meta-tools are top-level entrypoints. `browser_exec` is intentionally suppressed under
  // Code Mode (both direct and nested) because `run_code` + `tools.browser_*` already provides
  // the scripted browser sandbox; `browser_exec` stays available directly when Code Mode is off.
  if (!name || name === 'run_code' || name === 'wait_for_script' || name === 'tool_search' || name === 'browser_exec') return false
  return !CONTROL_PLANE_TOOLS.has(name)
}

export function isDirectTool(tool) {
  const name = toolNameOf(tool)
  if (!name) return false
  if (name === 'run_code' || name === 'wait_for_script' || name === 'tool_search') return true
  return CONTROL_PLANE_TOOLS.has(name)
}

function rawPathForTool(toolName) {
  if (toolName.startsWith('mcp__')) {
    const rest = toolName.slice(5)
    const sep = rest.indexOf('__')
    if (sep > 0 && sep + 2 < rest.length) {
      return ['mcp', safeIdent(rest.slice(0, sep)), safeIdent(rest.slice(sep + 2))]
    }
    return ['mcp', safeIdent(rest)]
  }
  return [toolName]
}

export function dotPathForToolName(toolName) {
  return rawPathForTool(String(toolName ?? '')).join('.')
}

export function bindingAccessForToolName(toolName) {
  return formatBindingAccess({ path: rawPathForTool(String(toolName ?? '')) })
}

const NAMESPACE_TEAM_TOOLS = new Set([
  'delegate_work',
  'ask_back',
  'answer_work',
  'cancel_work',
  'note_bot',
  'post_to_group',
  'list_bots',
  'list_bot_models',
  'stop_bot',
  'create_bot',
  'update_bot',
  'create_group',
  'update_group',
  'delete_group',
  'delete_section',
  'group_goal',
  'group_task',
  'group_todo',
  'group_relay',
  'read_own_chat',
  'read_group_chat',
  'bot_remember',
  'bot_recall',
  'bot_forget',
  'user_profile',
  'use_pack',
  'drop_pack',
  'open_canvas',
  'open_reader',
  'approve_agent_action',
  'prepare_ds_bot_issue',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
  'list_agents',
  'send_message',
  'wait_agent',
  'interrupt_agent',
])
const NAMESPACE_CONNECTOR_TOOLS = new Set([
  'list_connectors',
  'request_connector',
  'retry_connector',
  'list_secrets',
  'request_secret',
  'vault_account',
])
const NAMESPACE_BROWSER_EXTRAS = new Set(['read_browser', 'open_browser'])
const NAMESPACE_OFFICE_EXTRAS = new Set(['read_document'])
const NAMESPACE_WATCH_TOOLS = new Set(['watch', 'unwatch', 'list_watches', 'read_event'])

export function classifyToolNamespace(toolName) {
  const name = String(toolName ?? '')
  if (name.startsWith('mcp__')) {
    const rest = name.slice(5)
    const sep = rest.indexOf('__')
    if (sep > 0) return `mcp.${safeIdent(rest.slice(0, sep))}`
    return 'mcp'
  }
  if (name.startsWith('browser_') || NAMESPACE_BROWSER_EXTRAS.has(name)) return 'browser'
  if (name.startsWith('office_') || name.startsWith('document_') || NAMESPACE_OFFICE_EXTRAS.has(name)) return 'office'
  if (name.startsWith('computer_') || name === 'cua' || name.startsWith('cua_')) return 'computer'
  if (name.startsWith('mail_')) return 'mail'
  if (name.startsWith('x_')) return 'x'
  if (name.startsWith('terminal_') || name.startsWith('user_terminal_')) return 'terminal'
  if (name.startsWith('session_')) return 'session'
  if (name.startsWith('schedule_') || name === 'group_schedule_create') return 'schedule'
  if (NAMESPACE_WATCH_TOOLS.has(name)) return 'watches'
  if (name.startsWith('job_')) return 'jobs'
  if (name.startsWith('plugin_')) return 'plugins'
  if (name.startsWith('cordis_')) return 'cordis'
  if (name.endsWith('_capability') || name === 'list_capabilities') return 'capabilities'
  if (NAMESPACE_CONNECTOR_TOOLS.has(name)) return 'connectors'
  if (NAMESPACE_TEAM_TOOLS.has(name)) return 'team'
  if (CORE_NAMESPACE_TOOLS.has(name)) return 'core'
  return 'other'
}

const isExternalNamespace = ns => ns === 'mcp' || ns.startsWith('mcp.') || ns === 'other' || ns === 'plugins'

function renderCompactNamespaceIndex(tools, maxSamplesPerNamespace = 16) {
  const groups = new Map()
  const sorted = (Array.isArray(tools) ? tools : [])
    .map(tool => toolNameOf(tool))
    .filter(Boolean)
    .sort(cmpCodeUnit)
  for (const name of sorted) {
    const ns = classifyToolNamespace(name)
    let list = groups.get(ns)
    if (!list) groups.set(ns, list = [])
    const leaf = name.startsWith('mcp__')
      ? safeIdent(name.slice(5).includes('__') ? name.slice(5).slice(name.slice(5).indexOf('__') + 2) : name.slice(5))
      : name
    list.push(leaf)
  }
  const lines = []
  for (const ns of [...groups.keys()].sort(cmpCodeUnit)) {
    const leaves = groups.get(ns)
    // The rest of the prompt names built-in tools, so the index lists them all.
    const limit = isExternalNamespace(ns) ? maxSamplesPerNamespace : leaves.length
    const sample = leaves.slice(0, limit).join(', ')
    const more = leaves.length > limit ? ', ...' : ''
    lines.push(`- ${ns} (${leaves.length} ${leaves.length === 1 ? 'tool' : 'tools'}): ${sample}${more}`)
  }
  return lines.join('\n')
}

export function buildBindings(tools) {
  const selected = (Array.isArray(tools) ? tools : [])
    .filter(tool => isProgramTool(tool))
    .slice()
    .sort((a, b) => cmpCodeUnit(toolNameOf(a), toolNameOf(b)))

  // Reserve all namespace prefixes (e.g. "mcp", "mcp.github") so a custom/plugin
  // tool literally named "mcp" cannot collide with nested `tools.mcp.<server>.<tool>`.
  const reservedNamespaces = new Set()
  for (const tool of selected) {
    const basePath = rawPathForTool(toolNameOf(tool))
    for (let i = 1; i < basePath.length; i++) {
      reservedNamespaces.add(basePath.slice(0, i).join('.'))
    }
  }

  const usedDotPaths = new Set()
  const bindings = []

  for (const tool of selected) {
    const toolName = toolNameOf(tool)
    const basePath = rawPathForTool(toolName)
    let path = basePath.slice()
    let dotPath = path.join('.')
    if (usedDotPaths.has(dotPath) || reservedNamespaces.has(dotPath)) {
      let suffix = 2
      const stem = path[path.length - 1]
      while (usedDotPaths.has(dotPath) || reservedNamespaces.has(dotPath)) {
        path = [...basePath.slice(0, -1), `${stem}_${suffix}`]
        dotPath = path.join('.')
        suffix++
      }
    }
    usedDotPaths.add(dotPath)
    bindings.push({ path, toolName, dotPath })
  }

  bindings.sort((a, b) => cmpCodeUnit(a.dotPath, b.dotPath))
  return bindings
}

export function formatBindingAccess({ path }) {
  return 'tools' + path.map(key => VALID_IDENT_RE.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`).join('')
}

function formatPropKey(key) {
  return VALID_IDENT_RE.test(key) ? key : JSON.stringify(key)
}

function formatLiteral(value) {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(formatLiteral).join(', ')}]`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value).map(([k, v]) => `${formatPropKey(k)}: ${formatLiteral(v)}`)
    return entries.length === 0 ? '{}' : `{ ${entries.join('; ')} }`
  }
  return 'unknown'
}

function dedupeTypes(list) {
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (!item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function needsParensForArray(typeStr) {
  return typeStr.includes(' | ') || typeStr.includes(' & ')
}

function mapPrimitiveType(name) {
  if (name === 'integer') return 'number'
  if (name === 'string' || name === 'number' || name === 'boolean' || name === 'null') return name
  if (name === 'array') return 'unknown[]'
  if (name === 'object') return 'Record<string, unknown>'
  return 'unknown'
}

function convertSchema(schema, { mode, root, seen, stripNull, depth }) {
  if (depth > MAX_SCHEMA_DEPTH || !schema || typeof schema !== 'object') return 'unknown'
  if (seen.has(schema)) return 'unknown'

  const nextSeen = new Set(seen)
  nextSeen.add(schema)

  if (typeof schema.$ref === 'string') {
    const refKey = `$ref:${schema.$ref}`
    if (seen.has(refKey)) return 'unknown'
    const target = resolveRef(schema.$ref, root)
    if (!target) return 'unknown'
    nextSeen.add(refKey)
    return convertSchema(target, { mode, root, seen: nextSeen, stripNull, depth: depth + 1 })
  }

  if (Object.hasOwn(schema, 'const')) {
    return formatLiteral(schema.const)
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    let values = schema.enum
    if (stripNull) {
      const nonNull = values.filter(v => v !== null)
      if (nonNull.length > 0) values = nonNull
    }
    return dedupeTypes(values.map(formatLiteral)).join(' | ') || 'unknown'
  }

  const unionBranches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : (Array.isArray(schema.oneOf) ? schema.oneOf : null)
  if (unionBranches && unionBranches.length > 0) {
    let rendered = unionBranches.map(branch =>
      convertSchema(branch, { mode, root, seen: nextSeen, stripNull: false, depth: depth + 1 }),
    )
    if (stripNull) {
      const nonNull = rendered.filter(t => t !== 'null')
      if (nonNull.length > 0) rendered = nonNull
    }
    return dedupeTypes(rendered).join(' | ') || 'unknown'
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const resolved = schema.allOf.map(branch =>
      typeof branch?.$ref === 'string' ? (resolveRef(branch.$ref, root) ?? branch) : branch,
    )
    const allObjects = resolved.every(b => b && typeof b === 'object' && (b.type === 'object' || b.properties))
    if (allObjects) {
      const mergedProps = {}
      const mergedRequired = new Set()
      for (const b of resolved) {
        if (b.properties && typeof b.properties === 'object') {
          Object.assign(mergedProps, b.properties)
        }
        if (Array.isArray(b.required)) {
          for (const req of b.required) mergedRequired.add(req)
        }
      }
      return convertObject(
        { type: 'object', properties: mergedProps, required: [...mergedRequired] },
        { mode, root, seen: nextSeen, depth: depth + 1 },
      )
    }
    const rendered = dedupeTypes(
      schema.allOf.map(branch =>
        convertSchema(branch, { mode, root, seen: nextSeen, stripNull: false, depth: depth + 1 }),
      ),
    )
    return rendered.join(' & ') || 'unknown'
  }

  if (Array.isArray(schema.type)) {
    let types = schema.type
    if (stripNull) {
      const nonNull = types.filter(t => t !== 'null')
      if (nonNull.length > 0) types = nonNull
    }
    const rendered = dedupeTypes(types.map(t => {
      if (t === 'object') return convertObject(schema, { mode, root, seen: nextSeen, depth: depth + 1 })
      if (t === 'array') return convertArray(schema, { mode, root, seen: nextSeen, depth: depth + 1 })
      return mapPrimitiveType(t)
    }))
    return rendered.join(' | ') || 'unknown'
  }

  if (schema.type === 'object' || (schema.type === undefined && schema.properties && typeof schema.properties === 'object')) {
    return convertObject(schema, { mode, root, seen: nextSeen, depth: depth + 1 })
  }

  if (schema.type === 'array' || (schema.type === undefined && (schema.items !== undefined || Array.isArray(schema.prefixItems)))) {
    return convertArray(schema, { mode, root, seen: nextSeen, depth: depth + 1 })
  }

  if (typeof schema.type === 'string') {
    return mapPrimitiveType(schema.type)
  }

  return 'unknown'
}

function convertArray(schema, { mode, root, seen, depth }) {
  if (Array.isArray(schema.prefixItems) && schema.prefixItems.length > 0) {
    const elems = schema.prefixItems.map(item =>
      convertSchema(item, { mode, root, seen, stripNull: false, depth: depth + 1 }),
    )
    return `[${elems.join(', ')}]`
  }
  if (Array.isArray(schema.items) && schema.items.length > 0) {
    const elems = schema.items.map(item =>
      convertSchema(item, { mode, root, seen, stripNull: false, depth: depth + 1 }),
    )
    return `[${elems.join(', ')}]`
  }
  if (schema.items && typeof schema.items === 'object') {
    const itemType = convertSchema(schema.items, { mode, root, seen, stripNull: false, depth: depth + 1 })
    return needsParensForArray(itemType) ? `Array<${itemType}>` : `${itemType}[]`
  }
  return 'unknown[]'
}

function sortPropertyEntries(props, required) {
  return Object.entries(props).sort(([a], [b]) => {
    const aReq = required.has(a) ? 0 : 1
    const bReq = required.has(b) ? 0 : 1
    return (aReq - bReq) || cmpCodeUnit(a, b)
  })
}

function convertObject(schema, { mode, root, seen, depth }) {
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const entries = props ? sortPropertyEntries(props, required) : []

  if (entries.length === 0) {
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      const valType = convertSchema(schema.additionalProperties, { mode, root, seen, stripNull: false, depth: depth + 1 })
      return `Record<string, ${valType}>`
    }
    if (schema.additionalProperties === false) return '{}'
    return 'Record<string, unknown>'
  }

  const fields = entries.map(([key, propSchema]) => {
    const isRequired = required.has(key)
    const stripNull = mode === 'input' && !isRequired
    const propType = convertSchema(propSchema, { mode, root, seen, stripNull, depth: depth + 1 })
    return `${formatPropKey(key)}${isRequired ? '' : '?'}: ${propType}`
  })

  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
    const valType = convertSchema(schema.additionalProperties, { mode, root, seen, stripNull: false, depth: depth + 1 })
    fields.push(`[key: string]: ${valType}`)
  }

  return `{ ${fields.join('; ')} }`
}

export function schemaToTs(schema, { mode = 'input', root = schema, seen = new Set() } = {}) {
  return convertSchema(schema, { mode, root, seen, stripNull: false, depth: 0 })
}

function truncateDescription(raw, maxChars = MAX_DESC_CHARS) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= maxChars) return text

  const window = text.slice(0, maxChars)
  const minCut = Math.floor(maxChars * 0.45)

  // Prefer ending at a natural sentence boundary within the budget.
  let bestSentenceEnd = -1
  for (let i = window.length - 1; i >= minCut; i--) {
    const ch = window[i]
    if (ch === '。' || ch === '！' || ch === '？') {
      bestSentenceEnd = i + 1
      break
    }
    if ((ch === '.' || ch === '!' || ch === '?') && (i === window.length - 1 || window[i + 1] === ' ')) {
      bestSentenceEnd = i + 1
      break
    }
  }
  if (bestSentenceEnd > 0) return window.slice(0, bestSentenceEnd).trim()

  const lastSpace = window.lastIndexOf(' ', maxChars - 1)
  if (lastSpace >= minCut) return `${window.slice(0, lastSpace).trim()}…`
  return `${window.slice(0, maxChars - 1).trim()}…`
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort(cmpCodeUnit)
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

export function toolFingerprint(tool) {
  const canonical = stableStringify({
    name: toolNameOf(tool),
    description: typeof tool?.description === 'string' ? tool.description : '',
    parameters: tool?.parameters ?? null,
  })
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

function buildBindingTree(bindings, toolMap) {
  const makeNode = () => ({ children: new Map(), leaf: null })
  const root = makeNode()
  for (const binding of bindings) {
    let cursor = root
    for (let i = 0; i < binding.path.length - 1; i++) {
      const seg = binding.path[i]
      let child = cursor.children.get(seg)
      if (!child) {
        child = makeNode()
        cursor.children.set(seg, child)
      }
      cursor = child
    }
    const leafName = binding.path[binding.path.length - 1]
    let leafNode = cursor.children.get(leafName)
    if (!leafNode) {
      leafNode = makeNode()
      cursor.children.set(leafName, leafNode)
    }
    leafNode.leaf = { binding, tool: toolMap.get(binding.toolName) }
  }
  return root
}

const READ_LINE_NUMBERS_PROP = { type: 'boolean' }

export function adaptToolInputSchema(toolName, schema) {
  if (toolName !== 'read' || !schema || typeof schema !== 'object') return schema
  const hasProps = schema.properties && typeof schema.properties === 'object'
  const hasAllOf = Array.isArray(schema.allOf) && schema.allOf.length > 0
  if (!hasProps && !hasAllOf && schema.type !== 'object') return schema
  if (hasAllOf && !hasProps) {
    return {
      ...schema,
      allOf: [...schema.allOf, { type: 'object', properties: { lineNumbers: READ_LINE_NUMBERS_PROP } }],
    }
  }
  const props = hasProps ? schema.properties : {}
  if (Object.hasOwn(props, 'lineNumbers')) return schema
  return {
    ...schema,
    properties: {
      ...props,
      lineNumbers: READ_LINE_NUMBERS_PROP,
    },
  }
}

function renderMethodLines(leafName, tool, {
  indent,
  includeParamDocs,
  includeSummaryDoc = false,
  fingerprint,
  maxDescChars = MAX_DESC_CHARS,
  maxParamDescChars = MAX_PARAM_DESC_CHARS,
  accessPrefix = '',
}) {
  const lines = []
  const toolName = toolNameOf(tool)
  const params = adaptToolInputSchema(toolName, tool?.parameters)
  const returnType = renderReturnType(tool)

  if (includeParamDocs || includeSummaryDoc) {
    const rawDesc = adaptedToolDescription(toolName, tool?.description)
    const desc = truncateDescription(rawDesc, maxDescChars)
    const fpTag = fingerprint ? ` [sha256:${fingerprint}]` : ''
    if (desc || fpTag) {
      lines.push(`${indent}// ${desc}${fpTag}`.trimEnd())
    }
    if (includeParamDocs && params?.properties && typeof params.properties === 'object') {
      const required = new Set(Array.isArray(params.required) ? params.required : [])
      for (const [propName, propSchema] of sortPropertyEntries(params.properties, required)) {
        if (!propSchema || typeof propSchema !== 'object') continue
        const rawPropDesc = adaptedParamDescription(toolName, propName, propSchema.description)
        const propDesc = truncateDescription(rawPropDesc, maxParamDescChars)
        if (propDesc) {
          lines.push(`${indent}// - ${propName}: ${propDesc}`)
        }
      }
    }
  } else if (fingerprint) {
    lines.push(`${indent}// [sha256:${fingerprint}]`)
  }

  const key = accessPrefix ? accessPrefix : formatPropKey(leafName)
  const hasRequired = Array.isArray(params?.required) && params.required.length > 0
  let argType = params ? schemaToTs(params, { mode: 'input', root: params }) : 'Record<string, unknown>'

  if (toolName === 'apply_patch') {
    const objSide = argType === 'unknown' || argType === 'Record<string, unknown>'
      ? '{ input: string }'
      : argType
    lines.push(`${indent}${key}(input: string | ${objSide}): Promise<${returnType}>;`)
  } else {
    if (argType === 'unknown') argType = 'Record<string, unknown>'
    const optMark = hasRequired ? '' : '?'
    lines.push(`${indent}${key}(input${optMark}: ${argType}): Promise<${returnType}>;`)
  }

  return lines
}

function renderTreeNodes(node, { indent, includeFingerprint, compactStatic = false }) {
  const entries = node instanceof Map ? node.entries() : node.children.entries()
  const lines = []
  const effectiveMaxDesc = compactStatic ? 165 : MAX_DESC_CHARS
  for (const [key, entry] of entries) {
    const hasChildren = entry?.children instanceof Map && entry.children.size > 0
    const hasLeaf = Boolean(entry?.leaf)
    if (hasChildren) {
      lines.push(`${indent}${formatPropKey(key)}: {`)
      if (hasLeaf) {
        const { tool } = entry.leaf
        const fingerprint = includeFingerprint ? toolFingerprint(tool) : undefined
        const leafLines = renderMethodLines('__call__', tool, {
          indent: `${indent}  `,
          includeParamDocs: !compactStatic,
          includeSummaryDoc: compactStatic,
          fingerprint,
          maxDescChars: effectiveMaxDesc,
        })
        lines.push(...leafLines.map(line => line.replace(/^(\s*)__call__\(/, '$1(')))
      }
      lines.push(
        ...renderTreeNodes(entry, {
          indent: `${indent}  `,
          includeFingerprint,
          compactStatic,
        }),
      )
      lines.push(`${indent}};`)
    } else if (hasLeaf) {
      const { tool } = entry.leaf
      const fingerprint = includeFingerprint ? toolFingerprint(tool) : undefined
      lines.push(...renderMethodLines(key, tool, {
        indent,
        includeParamDocs: !compactStatic,
        includeSummaryDoc: compactStatic,
        fingerprint,
        maxDescChars: effectiveMaxDesc,
      }))
    }
  }
  return lines
}

const PREFERRED_CONTROL_EXAMPLES = [
  'ask_user',
  'show_view',
  'delegate_work',
  'ask_back',
  'post_to_group',
  'todo_write',
  'schedule_create',
  'tool_search',
]

function buildGuidance(visibleTools = []) {
  const visibleNames = new Set(
    (Array.isArray(visibleTools) ? visibleTools : [])
      .map(toolNameOf)
      .filter(Boolean),
  )
  const examples = visibleNames.size > 0
    ? PREFERRED_CONTROL_EXAMPLES.filter(name => name === 'tool_search' || visibleNames.has(name))
    : ['ask_user', 'show_view', 'delegate_work', 'post_to_group', 'tool_search']
  const shownExamples = examples.length > 0 ? examples.slice(0, 8) : ['tool_search']
  const exampleText = shownExamples.map(name => `\`${name}\``).join(', ')
  const hasFileBatch = visibleNames.has('glob') && visibleNames.has('read')
  const hasBash = visibleNames.has('bash')
  const fileTools = ['read', 'glob', 'grep', 'edit', 'write'].filter(n => visibleNames.has(n))
  return [
    `Call control-plane tools (${exampleText}) directly. Never call them via \`tools.*\`.`,
    'Use `run_code` for core file, search, shell, web, memory, and long-tail tools.',
    '- Batch related work into ONE script: chain discovery, reads, filtering, edits, and verification in JS (`Promise.all` for independent read-only calls; `try/catch` or `Promise.allSettled` for partial failures) instead of one small script per step. Emit compact summaries and avoid redundant re-reads or re-checks.',
    '```js',
    '// Inspect namespaces or tools once (plain text, do NOT JSON.stringify):',
    'console.log(await api("mcp.<server>", "<tool_name>"));',
    ...(hasFileBatch ? [
      '// Chain glob -> parallel read -> filter/edit -> return compact summary in ONE script:',
      'const paths = await tools.glob({ pattern: "src/**/*.ts" });',
      'const bodies = await Promise.all(paths.map(f => tools.read({ file_path: f })));',
    ] : []),
    '```',
    fileTools.length > 0 && hasBash
      ? `- Sandbox: QuickJS ES2023 + top-level \`await\` (no \`fs\`/\`require\`/\`fetch\`/\`process\`). Prefer JS + \`tools.${fileTools.join('/')}\` over shelling out to \`python3\`/\`node\` via \`tools.bash\` for workspace file and text processing.`
      : '- Sandbox: QuickJS ES2023 + top-level `await` (no `fs`/`require`/`fetch`/`process`). Process and filter tool results directly in JS.',
    '- Helpers: `await api(...namesOrNamespacesOrQueries)` (plus `ALL_TOOLS`, `searchTools(query)`, `describeTool(name)`); `store(key, value, desc?)` / `load(key)` / `storeKeys()` for cross-turn state; `inputs.<name>` or `// @input: <name> <<\'TAG\'` heredocs; `// @script: {"startInBackground": true}` + `wait_for_script`; output via `return`, `console.log()`, `text()`, `image()`, `notify()` (64 KiB budget; overflow saved to log file).',
  ].join('\n')
}

export function renderScriptSdk(tools, { includeGuidance = true, storeSummary = '' } = {}) {
  const list = Array.isArray(tools) ? tools : []
  const toolMap = new Map(list.map(tool => [toolNameOf(tool), tool]))

  const parts = []
  if (includeGuidance) parts.push(buildGuidance(list))

  const hotDataTools = []
  const longTailTools = []
  for (const tool of list) {
    if (!isProgramTool(tool)) continue
    const tier = classifyToolTier(tool)
    if (tier === 'hot-data') hotDataTools.push(tool)
    else if (tier === 'long-tail') longTailTools.push(tool)
  }

  const hotBindings = buildBindings(hotDataTools)
  if (hotBindings.length > 0) {
    const tree = buildBindingTree(hotBindings, toolMap)
    const bodyLines = renderTreeNodes(tree, {
      indent: '  ',
      includeFingerprint: false,
      compactStatic: true,
    })
    parts.push(`\`\`\`ts\ndeclare const tools: {\n${bodyLines.join('\n')}\n};\n\`\`\``)
  }

  if (longTailTools.length > 0) {
    const indexText = renderCompactNamespaceIndex(longTailTools)
    if (indexText) {
      parts.push(
        [
          'More tools, listed by name only. Inspect signatures in one call with in-script `await api("tool_or_ns", ...)` (or top-level `tool_search`). Call them inside `run_code` as `tools.<name>(args)` or `tools.mcp.<server>.<tool>(args)` (MCP tools return parsed JSON or text directly, without a `content` wrapper):',
          indexText,
        ].join('\n'),
      )
    }
  }

  if (typeof storeSummary === 'string' && storeSummary.trim().length > 0) {
    parts.push(storeSummary.trim())
  }

  return parts.join('\n\n')
}

// The locked prompt keeps its first tool list, so tools that arrive later are listed apart.
export function renderAddedTools(tools) {
  const indexText = renderCompactNamespaceIndex((Array.isArray(tools) ? tools : []).filter(tool => isProgramTool(tool) && classifyToolTier(tool) === 'long-tail'))
  return indexText ? `More tools are now available inside \`run_code\`. Get their parameters with \`tool_search\`:\n${indexText}` : ''
}

/** What the locked index still lists and `present` no longer has. */
export function renderRemovedTools(names, present) {
  const groups = new Map()
  for (const name of [...names].sort(cmpCodeUnit)) {
    if (!isProgramTool(name) || classifyToolTier(name) !== 'long-tail') continue
    const ns = classifyToolNamespace(name)
    groups.set(ns, [...(groups.get(ns) ?? []), name])
  }
  if (groups.size === 0) return ''
  const left = new Set(present.map(tool => classifyToolNamespace(toolNameOf(tool))))
  const lines = [...groups].sort(([a], [b]) => cmpCodeUnit(a, b))
    .map(([ns, gone]) => `- ${ns}: ${left.has(ns) ? gone.join(', ') : 'all of them'}`)
  return `These tools are not available at the moment, so do not call them:\n${lines.join('\n')}`
}

export function renderDeltaBindings(newTools, explicitBindings, options = {}) {
  const list = Array.isArray(newTools) ? newTools : []
  const bindings = Array.isArray(explicitBindings) ? explicitBindings : buildBindings(list)
  if (bindings.length === 0) return ''

  const includeFingerprint = options.includeFingerprint !== false
  const maxDescChars = options.maxDescChars ?? MAX_DESC_CHARS
  const maxParamDescChars = options.maxParamDescChars ?? MAX_PARAM_DESC_CHARS
  const toolMap = new Map(list.map(tool => [toolNameOf(tool), tool]))

  if (options.compact) {
    const blocks = []
    for (const binding of bindings) {
      const tool = toolMap.get(binding.toolName)
      const fingerprint = includeFingerprint ? toolFingerprint(tool) : undefined
      const accessPrefix = formatBindingAccess(binding)
      const leafName = binding.path[binding.path.length - 1]
      const lines = renderMethodLines(leafName, tool, {
        indent: '',
        includeParamDocs: true,
        fingerprint,
        maxDescChars,
        maxParamDescChars,
        accessPrefix,
      })
      blocks.push(lines.join('\n'))
    }
    return blocks.join('\n')
  }

  const tree = buildBindingTree(bindings, toolMap)
  const bodyLines = renderTreeNodes(tree, {
    indent: '  ',
    includeFingerprint,
    compactStatic: false,
  })
  return `Script tools loaded:\n\`\`\`ts\ndeclare const tools: {\n${bodyLines.join('\n')}\n};\n\`\`\``
}
