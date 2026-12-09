// One-time idempotent Docker volume migration from legacy `/data/profiles/web`
// to `/data/profiles/ds-bot`, creating `/data/profiles/web.bak-<timestamp>` before touching data.
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { dump, load } from 'js-yaml'
import { MODEL_ROWS } from './import.mjs'
import { PROFILE, loadAppProfile } from './profile.mjs'

const MIGRATABLE_ROW_IDS = new Set([
  ...MODEL_ROWS,
  'permission',
  'web-search',
  'web-search-auto',
  'web-fetch-auto',
  'bot',
])

function ensureMode0600(file) {
  if (process.platform === 'win32' || !existsSync(file)) return
  try { chmodSync(file, 0o600) } catch {}
}

function initDsBotProfile(dataDir) {
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dataDir
  try {
    const profile = loadAppProfile()
    ensureMode0600(join(profile.dir, 'package.json'))
    return profile.dir
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
  }
}

function readPatchRows(file) {
  if (!existsSync(file)) return []
  try {
    const parsed = load(readFileSync(file, 'utf8'), { schema: entryListSchema })
    return Array.isArray(parsed) ? parsed.filter(row => row && typeof row === 'object') : []
  } catch {
    return []
  }
}

export function migrateWebProfile({ dataDir = '/data', now = Date.now } = {}) {
  const resolvedData = resolve(dataDir)
  const profilesDir = join(resolvedData, 'profiles')
  mkdirSync(profilesDir, { recursive: true })

  // Clean up any leftover temp directories from an interrupted earlier run.
  for (const entry of readdirSync(profilesDir)) {
    if (entry.startsWith('.web-bak-tmp-') || entry.startsWith('.migrating-ds-bot-')) {
      rmSync(join(profilesDir, entry), { recursive: true, force: true })
    }
  }

  const targetDir = join(profilesDir, PROFILE)
  const targetManifest = join(targetDir, 'package.json')
  if (existsSync(targetManifest)) {
    ensureMode0600(targetManifest)
    return { action: 'already-migrated', profileDir: targetDir, backupDir: null, migratedRows: [] }
  }

  // If an empty or broken `profiles/ds-bot` directory exists without `package.json`, remove it
  // before `initProfile` runs so `initProfile` writes `package.json` and `cordis.patch.yml`.
  if (existsSync(targetDir)) {
    rmSync(targetDir, { recursive: true, force: true })
  }

  const legacyWebDir = join(profilesDir, 'web')
  if (!existsSync(legacyWebDir)) {
    const profileDir = initDsBotProfile(resolvedData)
    return { action: 'initialized', profileDir, backupDir: null, migratedRows: [] }
  }

  // Find an existing backup from a previous interrupted attempt, or create one atomically first.
  const existingBackups = readdirSync(profilesDir)
    .filter(name => /^web\.bak-\d+$/.test(name))
    .sort()
  let backupDir
  if (existingBackups.length > 0) {
    backupDir = join(profilesDir, existingBackups[0])
  } else {
    const stamp = String(now())
    const tempBackup = join(profilesDir, `.web-bak-tmp-${stamp}`)
    backupDir = join(profilesDir, `web.bak-${stamp}`)
    rmSync(tempBackup, { recursive: true, force: true })
    cpSync(legacyWebDir, tempBackup, { recursive: true, verbatimSymlinks: true })
    renameSync(tempBackup, backupDir)
  }

  const profileDir = initDsBotProfile(resolvedData)
  const legacyRows = readPatchRows(join(legacyWebDir, 'cordis.patch.yml'))
    .filter(row => typeof row.id === 'string' && MIGRATABLE_ROW_IDS.has(row.id))

  const migratedRows = []
  if (legacyRows.length > 0) {
    const targetPatchFile = join(profileDir, 'cordis.patch.yml')
    const currentRows = readPatchRows(targetPatchFile)
    const incomingIds = new Set(legacyRows.map(row => row.id))
    const merged = [
      ...currentRows.filter(row => !incomingIds.has(row.id)),
      ...legacyRows,
    ]
    writeFileSync(targetPatchFile, dump(merged, { schema: entryListSchema }), { mode: 0o600 })
    ensureMode0600(targetPatchFile)
    for (const row of legacyRows) migratedRows.push(row.id)
  }

  return {
    action: 'migrated',
    profileDir,
    backupDir,
    migratedRows,
  }
}
