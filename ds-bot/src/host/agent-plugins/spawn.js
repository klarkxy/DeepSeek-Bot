// Fresh-process hook invocation: one JSON object on stdin, empty or one JSON object
// on stdout, exit 0. Nonzero exit is a failure, not a decision.
import { spawn } from 'node:child_process'
import { envNullificationOverlay, sanitizePluginEnv } from '../plugins/env.js'
import { childPathEntry, transportPathEnv } from '../plugins/user-path.js'

export const HOOK_TIMEOUT_MS = 10_000
export const HOOK_STDOUT_MAX = 64 * 1024
export const HOOK_STDERR_MAX = 16 * 1024

function pluginEnv({ pluginRoot, pluginData, extra = {} }) {
  const pathEntry = childPathEntry(process.env)
  const base = sanitizePluginEnv(process.env, {
    [pathEntry.key]: pathEntry.value,
    ...envNullificationOverlay(),
    ...extra,
    PLUGIN_ROOT: pluginRoot,
    PLUGIN_DATA: pluginData,
  })
  return transportPathEnv(base)
}

export function parseHookStdout(text) {
  if (typeof text !== 'string' || text.trim() === '') return { kind: 'empty' }
  if (!/^\s*\{[\s\S]*\}\s*$/.test(text)) {
    throw Object.assign(new Error('Hook stdout must be empty or exactly one JSON object.'), { code: 'invalid-output' })
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw Object.assign(new Error('Hook stdout is not a JSON object.'), { code: 'invalid-output' })
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('Hook stdout is not a JSON object.'), { code: 'invalid-output' })
  }
  return { kind: 'object', value }
}

export function invokeHook(handler, input, {
  pluginRoot,
  pluginData,
  timeoutMs = HOOK_TIMEOUT_MS,
  stdoutMax = HOOK_STDOUT_MAX,
  spawnImpl = spawn,
  envExtra = {},
} = {}) {
  return new Promise((resolvePromise, reject) => {
    let child
    try {
      child = spawnImpl(handler.command, handler.args ?? [], {
        cwd: pluginRoot,
        env: pluginEnv({ pluginRoot, pluginData, extra: envExtra }),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      reject(Object.assign(error, { code: error.code ?? 'spawn-failed' }))
      return
    }
    let stdout = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    let settled = false
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolvePromise(result)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(Object.assign(new Error('Hook timed out.'), { code: 'timeout' }))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    child.stdout.on('data', (chunk) => {
      stdout = Buffer.concat([stdout, chunk])
      if (stdout.length > stdoutMax) {
        child.kill('SIGKILL')
        finish(Object.assign(new Error('Hook stdout exceeded the size limit.'), { code: 'output-limit' }))
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr = Buffer.concat([stderr, chunk]).subarray(0, HOOK_STDERR_MAX)
    })
    child.on('error', error => finish(Object.assign(error, { code: error.code ?? 'spawn-failed' })))
    child.on('close', (code, signal) => {
      if (settled) return
      if (signal) {
        finish(Object.assign(new Error(`Hook terminated by ${signal}.`), { code: 'signal' }))
        return
      }
      if (code !== 0) {
        finish(Object.assign(new Error(`Hook exited with status ${code}.`), {
          code: 'nonzero-exit',
          exitCode: code,
          stderr: stderr.toString('utf8'),
        }))
        return
      }
      try {
        finish(null, parseHookStdout(stdout.toString('utf8')))
      } catch (error) {
        finish(error)
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(input))
  })
}
