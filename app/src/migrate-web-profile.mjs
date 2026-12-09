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

const MIGRATION_MARKER_FILE = '.migrated-from-web'

function ensureMode0600(file) {
  if (process.platform === 'win32' || !existsSync(file)) return
  try { chmodSync(file, 0o600) } catch {}
}

function writeAtomic0600(file, content) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, content, { mode: 0o600 })
  ensureMode0600(tmp)
  renameSync(tmp, file)
  ensureMode0600(file)
}

function initDsBotProfile(dataDir) {
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dataDir
  try {
    const profile = loadAppProfile()
    const pkg = JSON.parse(readFileSync(join(profile.dir, 'package.json'), 'utf8'))
    if (!pkg.dependencies || typeof pkg.dependencies !== 'object') {
      pkg.dependencies = {}
      writeAtomic0600(join(profile.dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
    } else {
      ensureMode0600(join(profile.dir, 'package.json'))
    }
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

function createFreshWebBackup(profilesDir, legacyWebDir, now) {
  let stamp = Number(now())
  if (!Number.isFinite(stamp) || stamp <= 0) stamp = Date.now()
  while (existsSync(join(profilesDir, `web.bak-${stamp}`))) {
    stamp += 1
  }
  const tempBackup = join(profilesDir, `.web-bak-tmp-${stamp}-${process.pid}`)
  const backupDir = join(profilesDir, `web.bak-${stamp}`)
  rmSync(tempBackup, { recursive: true, force: true })
  cpSync(legacyWebDir, tempBackup, { recursive: true, verbatimSymlinks: true })
  renameSync(tempBackup, backupDir)
  return backupDir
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
  const markerFile = join(targetDir, MIGRATION_MARKER_FILE)
  const legacyWebDir = join(profilesDir, 'web')
  const hasLegacyWeb = existsSync(legacyWebDir)

  if (existsSync(targetManifest)) {
    ensureMode0600(targetManifest)
    if (!hasLegacyWeb || existsSync(markerFile)) {
      return { action: 'already-migrated', profileDir: targetDir, backupDir: null, migratedRows: [] }
    }
  } else if (existsSync(targetDir)) {
    // Empty or half-created `profiles/ds-bot` directory without `package.json`: clean before init.
    rmSync(targetDir, { recursive: true, force: true })
  }

  if (!hasLegacyWeb) {
    const profileDir = initDsBotProfile(resolvedData)
    return { action: 'initialized', profileDir, backupDir: null, migratedRows: [] }
  }

  // Always create a fresh atomic backup before migrating an unmigrated `profiles/web` directory
  // (even if historical `web.bak-*` directories exist from an earlier rollback).
  const backupDir = createFreshWebBackup(profilesDir, legacyWebDir, now)

  // Stage or reconcile the target profile atomically so an interrupted run between `package.json`
  // creation and `cordis.patch.yml` merge never drops legacy model/permission rows on retry.
  let profileDir = targetDir
  if (!existsSync(targetManifest)) {
    const stagingBase = join(profilesDir, `.migrating-ds-bot-${Date.now()}-${process.pid}`)
    mkdirSync(join(stagingBase, 'profiles'), { recursive: true })
    const stagedProfileDir = initDsBotProfile(stagingBase)
    const legacyRows = readPatchRows(join(legacyWebDir, 'cordis.patch.yml'))
      .filter(row => typeof row.id === 'string' && MIGRATABLE_ROW_IDS.has(row.id))
    const migratedRows = []
    if (legacyRows.length > 0) {
      const stagedPatchFile = join(stagedProfileDir, 'cordis.patch.yml')
      const currentRows = readPatchRows(stagedPatchFile)
      const incomingIds = new Set(legacyRows.map(row => row.id))
      const merged = [
        ...currentRows.filter(row => !incomingIds.has(row.id)),
        ...legacyRows,
      ]
      writeAtomic0600(stagedPatchFile, dump(merged, { schema: entryListSchema }))
      for (const row of legacyRows) migratedRows.push(row.id)
    }
    writeAtomic0600(join(stagedProfileDir, MIGRATION_MARKER_FILE), `${JSON.stringify({ backupDir, migratedAt: Number(now()) })}\n`)
    renameSync(stagedProfileDir, targetDir)
    rmSync(stagingBase, { recursive: true, force: true })
    return {
      action: 'migrated',
      profileDir: targetDir,
      backupDir,
      migratedRows,
    }
  }

  // Crash-recovery path: `targetManifest` existed from an interrupted run before `.migrated-from-web` was written.
  profileDir = initDsBotProfile(resolvedData)
  const legacyRows = readPatchRows(join(legacyWebDir, 'cordis.patch.yml'))
    .filter(row => typeof row.id === 'string' && MIGRATABLE_ROW_IDS.has(row.id))
  const migratedRows = []
  if (legacyRows.length > 0) {
    const targetPatchFile = join(profileDir, 'cordis.patch.yml')
    const currentRows = readPatchRows(targetPatchFile)
    const existingIds = new Set(currentRows.map(row => row.id))
    const missingLegacyRows = legacyRows.filter(row => !existingIds.has(row.id))
    if (missingLegacyRows.length > 0) {
      const merged = [...currentRows, ...missingLegacyRows]
      writeAtomic0600(targetPatchFile, dump(merged, { schema: entryListSchema }))
    }
    for (const row of legacyRows) migratedRows.push(row.id)
  }
  writeAtomic0600(markerFile, `${JSON.stringify({ backupDir, migratedAt: Number(now()) })}\n`)

  return {
    action: 'migrated',
    profileDir,
    backupDir,
    migratedRows,
  }
}
