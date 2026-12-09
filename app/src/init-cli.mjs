// First-run headless initializer (`ds-bot init`): configures `<DSH_HOME>/.env` API keys,
// optional `DS_BOT_SECRETS_PASSPHRASE_FILE`, `ds-bot` profile bootstrap, and read-only `~/.dsh` team import.
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseEnv } from 'node:util'
import { modelChoices } from './import-flow.mjs'
import { findTeam, importTeam, teamInUse, userDshHome } from './import.mjs'
import { loadAppProfile } from './profile.mjs'
import { inspectServePid, resolveServePaths } from './serve-runner.mjs'

const KEY_LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/
const FORBIDDEN_PROVIDER_PREFIX_RE = /^(?:DSH|XDG|DYLD|BASH_FUNC)(?:_|$)/

function hardenDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    try { chmodSync(dir, 0o700) } catch {}
  }
}

export function normalizeProviderPrefix(provider = 'deepseek') {
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new Error('Provider name cannot be empty')
  }
  const clean = provider.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  if (!/^[A-Z][A-Z0-9_]*$/.test(clean)) {
    throw new Error(`Invalid provider name "${provider}": must start with an ASCII letter`)
  }
  if (FORBIDDEN_PROVIDER_PREFIX_RE.test(clean)) {
    throw new Error(`Provider name "${provider}" uses a reserved environment variable prefix`)
  }
  return clean
}

export function keyEnvNameForProvider(provider = 'deepseek') {
  return `${normalizeProviderPrefix(provider)}_API_KEY`
}

export function validateApiKeyValue(raw) {
  const key = typeof raw === 'string' ? raw.trim() : ''
  if (key === '') throw new Error('API key cannot be empty')
  if (/^[A-Za-z_][A-Za-z0-9_]*=[^=]/.test(key)) {
    throw new Error('Provide only the raw API key value, not a NAME=value assignment')
  }
  if (/^(["']).*\1$/.test(key)) {
    throw new Error('Provide the API key without surrounding quotes')
  }
  if (!/^[\x21-\x7E]+$/.test(key)) {
    throw new Error('API key must not contain whitespace or control characters')
  }
  return key
}

export function formatDotEnvValue(raw) {
  if (typeof raw !== 'string') throw new Error('Environment value must be a string')
  if (/[\0\r\n]/.test(raw)) {
    throw new Error('Environment value must not contain NUL or newline characters')
  }
  if (/[\s#"']/u.test(raw)) {
    return `"${raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  }
  return raw
}

export function upsertDotEnvFile(envFile, updates) {
  const entries = Object.entries(updates).filter(([, val]) => typeof val === 'string' && val !== '')
  if (entries.length === 0) {
    if (existsSync(envFile) && process.platform !== 'win32') {
      try { chmodSync(envFile, 0o600) } catch {}
    }
    return
  }
  for (const [k] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`Invalid environment variable name "${k}"`)
    }
  }
  hardenDir(dirname(envFile))
  const existingLines = existsSync(envFile)
    ? readFileSync(envFile, 'utf8').split(/\r?\n/)
    : []
  const updateMap = new Map(entries.map(([k, v]) => [k, formatDotEnvValue(v)]))
  const seen = new Set()
  const outLines = []

  for (const line of existingLines) {
    const match = KEY_LINE_RE.exec(line)
    if (match && updateMap.has(match[1])) {
      const k = match[1]
      if (!seen.has(k)) {
        outLines.push(`${k}=${updateMap.get(k)}`)
        seen.add(k)
      }
      continue
    }
    outLines.push(line)
  }
  while (outLines.length > 0 && outLines[outLines.length - 1] === '') {
    outLines.pop()
  }
  for (const [k, formatted] of updateMap.entries()) {
    if (!seen.has(k)) outLines.push(`${k}=${formatted}`)
  }

  const tmp = `${envFile}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`
  const body = `${outLines.join('\n')}\n`
  writeFileSync(tmp, body, { mode: 0o600 })
  if (process.platform !== 'win32') {
    try { chmodSync(tmp, 0o600) } catch {}
  }
  renameSync(tmp, envFile)
  if (process.platform !== 'win32') {
    try { chmodSync(envFile, 0o600) } catch {}
  }
}

function readExistingEnvKeys(envFile) {
  if (!existsSync(envFile)) return {}
  try {
    return parseEnv(readFileSync(envFile, 'utf8'))
  } catch {
    return {}
  }
}

function hasExistingTeam(dshHome) {
  const statePath = join(dshHome, 'bot', 'state.json')
  if (!existsSync(statePath)) return false
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    return Object.keys(parsed?.bots ?? {}).length > 0
  } catch {
    return false
  }
}

export async function runInit({
  home,
  workspace,
  provider = 'deepseek',
  apiKey,
  baseUrl,
  importFrom,
  skipImport = false,
  passphraseFile,
  nonInteractive = false,
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
} = {}) {
  const customHome = typeof home === 'string' && home.trim() !== ''
    ? home.trim()
    : (env?.DS_BOT_HOME?.trim() || env?.DSH_HOME?.trim())
  const dshHome = resolve(customHome || join(homedir(), '.ds-bot'))
  const explicitWorkspace = typeof workspace === 'string' && workspace.trim() !== ''
    ? workspace.trim()
    : undefined

  const providerPrefix = normalizeProviderPrefix(provider)
  const keyEnvName = `${providerPrefix}_API_KEY`
  const baseUrlEnvName = `${providerPrefix}_BASE_URL`

  // Parse and validate all boundary inputs BEFORE mutating disk or creating profile directories.
  let resolvedKey = typeof apiKey === 'string' && apiKey.trim() !== ''
    ? validateApiKeyValue(apiKey)
    : (typeof env?.[keyEnvName] === 'string' && env[keyEnvName].trim() !== ''
      ? validateApiKeyValue(env[keyEnvName])
      : undefined)

  let resolvedPassphraseFile = typeof passphraseFile === 'string' && passphraseFile.trim() !== ''
    ? resolve(passphraseFile.trim())
    : (typeof env?.DS_BOT_SECRETS_PASSPHRASE_FILE === 'string' && env.DS_BOT_SECRETS_PASSPHRASE_FILE.trim() !== ''
      ? resolve(env.DS_BOT_SECRETS_PASSPHRASE_FILE.trim())
      : undefined)

  if (resolvedPassphraseFile !== undefined) {
    if (/[\0\r\n]/.test(resolvedPassphraseFile)) {
      throw new Error('Passphrase file path must not contain control characters')
    }
    if (!existsSync(resolvedPassphraseFile) || readFileSync(resolvedPassphraseFile, 'utf8').trim() === '') {
      throw new Error(`Passphrase file ${resolvedPassphraseFile} does not exist or is empty`)
    }
  }

  if (typeof baseUrl === 'string' && /[\0\r\n]/.test(baseUrl)) {
    throw new Error('Invalid --base-url: must not contain newline or control characters')
  }
  const resolvedBaseUrl = typeof baseUrl === 'string' && baseUrl.trim() !== ''
    ? baseUrl.trim()
    : (typeof env?.[baseUrlEnvName] === 'string' && env[baseUrlEnvName].trim() !== ''
      ? env[baseUrlEnvName].trim()
      : undefined)
  if (resolvedBaseUrl !== undefined) {
    if (/[\0\r\n]/.test(resolvedBaseUrl)) {
      throw new Error('Invalid --base-url: must not contain newline or control characters')
    }
    let parsedUrl
    try { parsedUrl = new URL(resolvedBaseUrl) } catch { throw new Error('Invalid --base-url: expected an http or https URL') }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('Invalid --base-url: expected an http or https URL')
    }
  }

  if (teamInUse(dshHome) || inspectServePid(resolveServePaths({ home: dshHome }), { cleanStale: false }).running) {
    throw new Error(`Target DS Bot home ${dshHome} is currently in use; stop DS Bot before running init`)
  }

  const preExistingEnv = readExistingEnvKeys(join(dshHome, '.env'))
  const resolvedWorkspace = resolve(
    explicitWorkspace
      || env?.DS_BOT_WORKSPACE?.trim()
      || (typeof preExistingEnv.DS_BOT_WORKSPACE === 'string' && preExistingEnv.DS_BOT_WORKSPACE.trim() !== ''
        ? preExistingEnv.DS_BOT_WORKSPACE.trim()
        : undefined)
      || (customHome ? join(dshHome, 'workspace') : join(homedir(), 'DS Bot')),
  )
  if (/[\0\r\n]/.test(resolvedWorkspace)) {
    throw new Error('Workspace path must not contain control characters')
  }

  hardenDir(dshHome)
  mkdirSync(resolvedWorkspace, { recursive: true })

  // Initialize the `ds-bot` profile FIRST so `initProfile` materializes `cordis.yml` and `package.json`
  // before `importTeam` merges model rows into `profiles/ds-bot/cordis.patch.yml`.
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  let profile
  try {
    profile = loadAppProfile()
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
  }

  const envFile = join(dshHome, '.env')
  const interactive = Boolean(stdin?.isTTY && stdout?.isTTY) && !nonInteractive

  let rl = null
  const getPrompt = () => {
    if (!rl) rl = createInterface({ input: stdin, output: stdout })
    return rl
  }

  try {
    // Run read-only `~/.dsh` team import BEFORE `.env` upsert so `importTeam` can bring over
    // source `.credentials.yaml`, `.env`, and `desktop`/`web` model rows first, while explicit
    // `ds-bot init` flags layer cleanly on top.
    let imported = false
    let importedFrom = null
    if (!skipImport && !hasExistingTeam(dshHome)) {
      const explicitImportSource = typeof importFrom === 'string' && importFrom.trim() !== ''
        ? resolve(importFrom.trim())
        : (importFrom === true ? resolve(userDshHome(env)) : undefined)
      const candidateSource = explicitImportSource ?? resolve(userDshHome(env))
      const found = candidateSource !== dshHome ? findTeam(candidateSource) : undefined

      if (found !== undefined) {
        let shouldImport = explicitImportSource !== undefined
        if (!shouldImport && interactive) {
          const yn = (await getPrompt().question(`Import existing team (read-only copy) from ${candidateSource}? [Y/n]: `)).trim().toLowerCase()
          shouldImport = yn === '' || yn === 'y' || yn === 'yes'
        }
        if (shouldImport) {
          if (teamInUse(candidateSource)) {
            throw new Error(`Source DSH home ${candidateSource} is currently in use; quit DSH before importing`)
          }
          const bestModelProfile = modelChoices(found.profiles)[0]?.id
          await importTeam({
            from: candidateSource,
            to: dshHome,
            workspace: resolvedWorkspace,
            profile: bestModelProfile,
          })
          imported = true
          importedFrom = candidateSource
        }
      } else if (typeof importFrom === 'string' && importFrom.trim() !== '') {
        throw new Error(`No DS Bot team found to import in ${candidateSource}`)
      }
    }

    if (existsSync(join(dshHome, 'bot'))) {
      hardenDir(join(dshHome, 'bot'))
    }

    const existingEnv = readExistingEnvKeys(envFile)
    if (!resolvedKey && !existingEnv[keyEnvName] && interactive) {
      const answer = (await getPrompt().question(`Enter ${keyEnvName} (press Enter to skip for now): `)).trim()
      if (answer !== '') resolvedKey = validateApiKeyValue(answer)
    }

    const envUpdates = {}
    if (explicitWorkspace !== undefined || !existingEnv.DS_BOT_WORKSPACE) {
      envUpdates.DS_BOT_WORKSPACE = resolvedWorkspace
    }
    if (resolvedKey) envUpdates[keyEnvName] = resolvedKey
    if (resolvedBaseUrl) envUpdates[baseUrlEnvName] = resolvedBaseUrl
    if (resolvedPassphraseFile) envUpdates.DS_BOT_SECRETS_PASSPHRASE_FILE = resolvedPassphraseFile
    upsertDotEnvFile(envFile, envUpdates)

    const afterEnv = readExistingEnvKeys(envFile)
    const passphraseConfigured = Boolean(
      afterEnv.DS_BOT_SECRETS_PASSPHRASE_FILE
      || (typeof env?.DS_BOT_SECRETS_PASSPHRASE === 'string' && env.DS_BOT_SECRETS_PASSPHRASE.trim() !== ''),
    )

    return {
      ok: true,
      home: dshHome,
      workspace: resolvedWorkspace,
      profileDir: profile.dir,
      envFile,
      keyEnvName,
      keyConfigured: Boolean(afterEnv[keyEnvName]),
      imported,
      importedFrom,
      secretsPassphraseConfigured: passphraseConfigured,
    }
  } finally {
    rl?.close()
  }
}
