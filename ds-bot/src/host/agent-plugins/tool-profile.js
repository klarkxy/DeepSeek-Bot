// Portable tool_profile projection for DS Bot / DSH tools. Profiles follow the
// tool's defined operation, not a guess from similarly named input fields.
import { isAbsolute, resolve } from 'node:path'
import { VAULT_SHELL_TOOL } from '../constants.js'

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'terminal_open', 'terminal_send', VAULT_SHELL_TOOL])
const FILE_READ_TOOLS = new Set(['read', 'read_image', 'read_document'])
const FILE_WRITE_TOOLS = new Set(['write'])
const FILE_EDIT_TOOLS = new Set(['edit', 'str_replace_editor'])
const FILE_DELETE_TOOLS = new Set(['delete'])
const WEB_FETCH_TOOLS = new Set(['web_fetch'])
const WEB_SEARCH_TOOLS = new Set(['web_search'])

function absolutePath(value, cwd) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const path = isAbsolute(value) ? value : (typeof cwd === 'string' && cwd ? resolve(cwd, value) : null)
  return path
}

function shellCommand(args) {
  for (const key of ['command', 'cmd', 'script', 'text', 'input']) {
    if (typeof args?.[key] === 'string') return args[key]
  }
  return null
}

function mcpCall(name, args) {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return null
  const parts = name.split('__')
  const toolName = parts.length >= 3 ? parts.slice(2).join('__') : name
  const argumentsObject = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  return { name: 'mcp', input: { name: toolName, arguments: argumentsObject } }
}

export function toolProfileFor(name, args, { cwd } = {}) {
  const mcp = mcpCall(name, args)
  if (mcp) return mcp
  if (SHELL_TOOLS.has(name)) {
    const command = shellCommand(args)
    if (typeof command !== 'string') return undefined
    return { name: 'shell', input: { command } }
  }
  if (FILE_READ_TOOLS.has(name)) {
    const path = absolutePath(args?.file_path ?? args?.path, cwd)
    if (!path) return undefined
    return { name: 'file.read', input: { path } }
  }
  if (FILE_WRITE_TOOLS.has(name)) {
    const path = absolutePath(args?.file_path ?? args?.path, cwd)
    if (!path) return undefined
    return { name: 'file.modify', input: { operations: [{ kind: 'write', path }] } }
  }
  if (FILE_EDIT_TOOLS.has(name)) {
    const path = absolutePath(args?.file_path ?? args?.path, cwd)
    if (!path) return undefined
    return { name: 'file.modify', input: { operations: [{ kind: 'edit', path }] } }
  }
  if (FILE_DELETE_TOOLS.has(name)) {
    const path = absolutePath(args?.file_path ?? args?.path, cwd)
    if (!path) return undefined
    return { name: 'file.modify', input: { operations: [{ kind: 'delete', path }] } }
  }
  if (name === 'apply_patch') return undefined
  if (WEB_FETCH_TOOLS.has(name)) {
    const url = args?.url
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return undefined
    return { name: 'web.fetch', input: { url } }
  }
  if (WEB_SEARCH_TOOLS.has(name)) {
    const queries = Array.isArray(args?.queries)
      ? args.queries.filter(item => typeof item === 'string')
      : typeof args?.query === 'string' ? [args.query] : []
    if (queries.length === 0) return undefined
    return { name: 'web.search', input: { queries } }
  }
  return undefined
}

function textBlocks(value) {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (typeof item === 'string') return [{ type: 'text', text: item }]
      if (item?.type === 'text' && typeof item.text === 'string') return [item]
      if (typeof item?.text === 'string') return [{ type: 'text', text: item.text }]
      return []
    })
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return [{ type: 'text', text: value.text }]
    if (typeof value.content === 'string') return [{ type: 'text', text: value.content }]
    if (Array.isArray(value.content)) return textBlocks(value.content)
    if (Array.isArray(value.lines)) return [{ type: 'text', text: value.lines.map(line => line.text ?? String(line)).join('\n') }]
  }
  if (value == null) return [{ type: 'text', text: '' }]
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
}

function toolError(value) {
  if (value && typeof value === 'object' && typeof value.error === 'string') return { error: value.error }
  if (typeof value === 'string' && /not found|failed|error/i.test(value) && value.length < 400) {
    return { error: value }
  }
  return null
}

export function toolProfileAfter(name, args, result, { cwd } = {}) {
  const inputProfile = toolProfileFor(name, args, { cwd })
  if (!inputProfile) return undefined
  if (inputProfile.name === 'mcp') {
    const payload = result && typeof result === 'object' ? result : { content: textBlocks(result) }
    return { name: 'mcp', input: inputProfile.input, result: payload }
  }
  if (inputProfile.name === 'shell') {
    const output = typeof result === 'string'
      ? result
      : typeof result?.output === 'string' ? result.output : textBlocks(result).map(block => block.text).join('')
    const exitCode = Number.isInteger(result?.exit_code) ? result.exit_code
      : Number.isInteger(result?.exitCode) ? result.exitCode
        : 0
    return { name: 'shell', input: inputProfile.input, result: { output, exit_code: exitCode } }
  }
  if (inputProfile.name === 'file.read') {
    const error = result && typeof result === 'object' && result.error ? toolError(result) : null
    if (error) return { name: 'file.read', input: inputProfile.input, result: error }
    return { name: 'file.read', input: inputProfile.input, result: { content: textBlocks(result) } }
  }
  if (inputProfile.name === 'file.modify') {
    const error = result && typeof result === 'object' && result.error ? toolError(result) : null
    return { name: 'file.modify', input: inputProfile.input, result: error ?? {} }
  }
  if (inputProfile.name === 'web.fetch') {
    const status = Number.isInteger(result?.status_code) ? result.status_code
      : Number.isInteger(result?.statusCode) ? result.statusCode
        : 200
    return {
      name: 'web.fetch',
      input: inputProfile.input,
      result: { status_code: status, content: textBlocks(result?.content ?? result) },
    }
  }
  if (inputProfile.name === 'web.search') {
    const error = result && typeof result === 'object' && result.error ? toolError(result) : null
    if (error) return { name: 'web.search', input: inputProfile.input, result: error }
    const items = Array.isArray(result?.items)
      ? result.items.filter(item => item && typeof item.url === 'string' && typeof item.title === 'string')
        .map(item => ({ url: item.url, title: item.title, ...(typeof item.snippet === 'string' ? { snippet: item.snippet } : {}) }))
      : []
    return { name: 'web.search', input: inputProfile.input, result: { items } }
  }
  return undefined
}
