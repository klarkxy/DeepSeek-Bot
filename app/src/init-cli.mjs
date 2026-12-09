// First-run headless initializer (`ds-bot init`): configures `<DSH_HOME>/.env` API keys,
// optional `DS_BOT_SECRETS_PASSPHRASE_FILE`, `ds-bot` profile bootstrap, and read-only `~/.dsh` team import.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { findTeam, importTeam, userDshHome } from './import.mjs'
import { PROFILE, loadAppProfile } from './profile.mjs'

const KEY_LINE_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=/

export function keyEnvNameForProvider(provider = 'deepseek') {
  const clean = String(provider || 'deepseek').trim()
  if (clean === '') throw new Error('Provider name cannot be empty')
  return `${clean.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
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

export function upsertDotEnvFile(envFile, updates) {
  const entries = Object.entries(updates).filter(([, val]) => typeof val === 'string' && val !== '')
  if (entries.length === 0 && existsSync(envFile)) return
  mkdirSync(dirname(envFile), { recursive: true, mode: 0o700 })
  const existingLines = existsSync(envFile)
    ? readFileSync(envFile, 'utf8').split(/\r?\n/)
    : []
  const updateMap = new Map(entries)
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
  for (const [k, v] of updateMap.entries()) {
    if (!seen.has(k)) outLines.push(`${k}=${v}`)
  }

  const tmp = `${envFile}.tmp-${process.pid}-${Date.now()}`
  const body = outLines.length > 0 ? `${outLines.join('\n')}\n` : ''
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
  const map = {}
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq > 0) {
      map[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
    }
  }
  return map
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
  const resolvedWorkspace = resolve(
    (typeof workspace === 'string' && workspace.trim() !== '')
      ? workspace.trim()
      : (env?.DS_BOT_WORKSPACE?.trim() || (customHome ? join(dshHome, 'workspace') : join(homedir(), 'DS Bot'))),
  )

  mkdirSync(dshHome, { recursive: true, mode: 0o700 })
  mkdirSync(resolvedWorkspace, { recursive: true })

  // Initialize the `ds-bot` profile FIRST so `initProfile` materializes `cordis.yml` and `package.json`
  // before any `.env` or `importTeam` writes touch `profiles/ds-bot`.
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
  const existingEnv = readExistingEnvKeys(envFile)
  const keyEnvName = keyEnvNameForProvider(provider)
  const interactive = Boolean(stdin?.isTTY && stdout?.isTTY) && !nonInteractive

  let resolvedKey = typeof apiKey === 'string' && apiKey.trim() !== ''
    ? validateApiKeyValue(apiKey)
    : (typeof env?.[keyEnvName] === 'string' && env[keyEnvName].trim() !== ''
      ? validateApiKeyValue(env[keyEnvName])
      : undefined)

  let rl = null
  const getPrompt = () => {
    if (!rl) rl = createInterface({ input: stdin, output: stdout })
    return rl
  }

  try {
    if (!resolvedKey && !existingEnv[keyEnvName] && interactive) {
      const answer = (await getPrompt().question(`Enter ${keyEnvName} (press Enter to skip for now): `)).trim()
      if (answer !== '') resolvedKey = validateApiKeyValue(answer)
    }

    let resolvedPassphraseFile = typeof passphraseFile === 'string' && passphraseFile.trim() !== ''
      ? resolve(passphraseFile.trim())
      : (typeof env?.DS_BOT_SECRETS_PASSPHRASE_FILE === 'string' && env.DS_BOT_SECRETS_PASSPHRASE_FILE.trim() !== ''
        ? resolve(env.DS_BOT_SECRETS_PASSPHRASE_FILE.trim())
        : undefined)

    if (resolvedPassphraseFile !== undefined) {
      if (!existsSync(resolvedPassphraseFile) || readFileSync(resolvedPassphraseFile, 'utf8').trim() === '') {
        throw new Error(`Passphrase file ${resolvedPassphraseFile} does not exist or is empty`)
      }
    }

    const resolvedBaseUrl = typeof baseUrl === 'string' && baseUrl.trim() !== ''
      ? baseUrl.trim()
      : (provider.toLowerCase() === 'deepseek' && typeof env?.DEEPSEEK_BASE_URL === 'string' && env.DEEPSEEK_BASE_URL.trim() !== ''
        ? env.DEEPSEEK_BASE_URL.trim()
        : undefined)
    if (resolvedBaseUrl !== undefined) {
      let parsedUrl
      try { parsedUrl = new URL(resolvedBaseUrl) } catch { throw new Error('Invalid --base-url: expected an http or https URL') }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Invalid --base-url: expected an http or https URL')
      }
    }

    const envUpdates = {}
    if (resolvedKey) envUpdates[keyEnvName] = resolvedKey
    if (resolvedBaseUrl && provider.toLowerCase() === 'deepseek') envUpdates.DEEPSEEK_BASE_URL = resolvedBaseUrl
    if (resolvedPassphraseFile) envUpdates.DS_BOT_SECRETS_PASSPHRASE_FILE = resolvedPassphraseFile
    upsertDotEnvFile(envFile, envUpdates)

    let imported = false
    let importedFrom = null
    if (!skipImport && !hasExistingTeam(dshHome)) {
      const explicitImportSource = typeof importFrom === 'string' && importFrom.trim() !== ''
        ? resolve(importFrom.trim())
        : (importFrom === true ? resolve(userDshHome(env)) : undefined)
      const candidateSource = explicitImportSource ?? resolve(userDshHome(env))

      if (candidateSource !== dshHome && findTeam(candidateSource) !== undefined) {
        let shouldImport = explicitImportSource !== undefined
        if (!shouldImport && interactive) {
          const yn = (await getPrompt().question(`Import existing team (read-only copy) from ${candidateSource}? [Y/n]: `)).trim().toLowerCase()
          shouldImport = yn === '' || yn === 'y' || yn === 'yes'
        }
        if (shouldImport) {
          await importTeam({
            from: candidateSource,
            to: dshHome,
            workspace: resolvedWorkspace,
            profile: PROFILE,
          })
          imported = true
          importedFrom = candidateSource
        }
      } else if (typeof importFrom === 'string' && importFrom.trim() !== '') {
        throw new Error(`No DS Bot team found to import in ${candidateSource}`)
      }
    }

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
