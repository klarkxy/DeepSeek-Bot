#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const candidates = [
  process.env.DS_BOT_ENGINE_ROOT ? resolve(process.env.DS_BOT_ENGINE_ROOT) : null,
  resolve(here, 'app'),
  resolve(here, '..', 'app'),
].filter(Boolean)

const appDir = candidates.find(dir => existsSync(join(dir, 'src', 'migrate-web-profile.mjs')))
if (!appDir) {
  console.error('migrate-web-profile: cannot locate app/src/migrate-web-profile.mjs')
  process.exit(1)
}

const { migrateWebProfile } = await import(pathToFileURL(join(appDir, 'src', 'migrate-web-profile.mjs')).href)
const dataDir = process.argv[2] || process.env.DSH_HOME || '/data'
const result = migrateWebProfile({ dataDir })
if (result.action === 'migrated') {
  console.log(`ds-bot: migrated legacy /profiles/web to /profiles/ds-bot (backup: ${result.backupDir})`)
}
