// Discover Agent Skills from skills/<name>/SKILL.md. Invalid skills are skipped.
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { insideRoot } from './paths.js'

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u

function yamlScalar(raw) {
  const text = String(raw ?? '').trim()
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1)
  }
  return text
}

export function parseSkillMarkdown(raw) {
  const match = FRONTMATTER.exec(String(raw ?? ''))
  if (!match) return null
  const fields = {}
  for (const line of match[1].split(/\r?\n/)) {
    const sep = line.indexOf(':')
    if (sep <= 0) continue
    const key = line.slice(0, sep).trim()
    if (!key) continue
    fields[key] = yamlScalar(line.slice(sep + 1))
  }
  const name = fields.name?.trim()
  const description = fields.description?.trim()
  if (!name || !description) return null
  return { name, description, content: String(raw).slice(match[0].length).trim(), fields }
}

export async function discoverSkills(pluginRoot, reports = []) {
  const skillsDir = join(pluginRoot, 'skills')
  let stat
  try {
    stat = await lstat(skillsDir)
  } catch {
    return []
  }
  const resolvedDir = await realpath(skillsDir).catch(() => null)
  if (!stat.isDirectory() || !resolvedDir || !insideRoot(resolvedDir, pluginRoot)) {
    reports.push({ component: 'skills', message: 'skills is not a directory inside the plugin root.' })
    return []
  }
  let entries
  try {
    entries = await readdir(resolvedDir, { withFileTypes: true })
  } catch (error) {
    reports.push({ component: 'skills', message: `skills cannot be read: ${error.message}` })
    return []
  }
  const skills = []
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const skillDir = join(resolvedDir, entry.name)
    const skillReal = await realpath(skillDir).catch(() => null)
    if (!skillReal || !insideRoot(skillReal, pluginRoot)) {
      reports.push({ component: 'skills', skill: entry.name, message: 'skill directory escapes the plugin root.' })
      continue
    }
    const locator = join(skillReal, 'SKILL.md')
    const locatorReal = await realpath(locator).catch(() => null)
    if (!locatorReal || !insideRoot(locatorReal, pluginRoot)) {
      continue
    }
    const fileStat = await lstat(locator).catch(() => null)
    if (!fileStat?.isFile() && !fileStat?.isSymbolicLink()) continue
    let raw
    try {
      raw = await readFile(locatorReal, 'utf8')
    } catch (error) {
      reports.push({ component: 'skills', skill: entry.name, message: `SKILL.md cannot be read: ${error.message}` })
      continue
    }
    const parsed = parseSkillMarkdown(raw)
    if (!parsed) {
      reports.push({ component: 'skills', skill: entry.name, message: 'SKILL.md is missing name or description frontmatter.' })
      continue
    }
    skills.push({
      directoryName: entry.name,
      name: parsed.name,
      description: parsed.description,
      content: parsed.content,
      locator: locatorReal,
      directory: skillReal,
    })
  }
  return skills
}
