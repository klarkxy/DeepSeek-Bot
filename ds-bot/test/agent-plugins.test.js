import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { pluginNeedsConsent } from '../src/host/agent-plugins/consent.js'
import { expandPlaceholders } from '../src/host/agent-plugins/expand.js'
import { discoverPackages, loadPackage } from '../src/host/agent-plugins/loader.js'
import { loadMcpConfig, toCapabilityMcp, validateRemoteUrl } from '../src/host/agent-plugins/mcp.js'
import { insideRoot, resolveCommand } from '../src/host/agent-plugins/paths.js'
import {
  PLUGIN_SCHEMA_IDS,
  parseJsonObject,
  pluginSchemaOf,
  validateAgainst,
  validatePluginManifest,
} from '../src/host/agent-plugins/schema.js'
import { discoverSkills } from '../src/host/agent-plugins/skills.js'
import { fakeContext } from './fake-ctx.js'

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

function writeSkill(root, name, { skillName = name, description = `${name} skill` } = {}) {
  const dir = join(root, 'skills', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${skillName}\ndescription: ${description}\n---\n\n# ${skillName}\n`)
}

function plugin10(name, extra = {}) {
  return {
    $schema: PLUGIN_SCHEMA_IDS['1.0.0'],
    name,
    version: '1.0.0',
    description: '1.0 fixture',
    ...extra,
  }
}

function plugin11(name, extra = {}) {
  return {
    $schema: PLUGIN_SCHEMA_IDS['1.1.0'],
    name,
    displayName: extra.displayName ?? name,
    version: '1.1.0',
    description: extra.description ?? '1.1 fixture',
    ...extra,
  }
}

test('bundled plugin schemas validate 1.0.0 and 1.1.0 manifests and ignore unknown top-level fields', () => {
  const v10 = validatePluginManifest(plugin10('hello-plugin', { extraField: true }))
  assert.equal(v10.ok, true)
  assert.equal(v10.version, '1.0.0')
  assert.deepEqual(v10.unknown, ['extraField'])

  const v11 = validatePluginManifest(plugin11('hello-plugin', { extraField: 1, privacyPolicyUrl: 'https://example.com/privacy' }))
  assert.equal(v11.ok, true)
  assert.equal(v11.version, '1.1.0')
  assert.ok(v11.unknown.includes('extraField'))

  const displayOn10 = validatePluginManifest(plugin10('hello-plugin', { displayName: 'Hello' }))
  assert.equal(displayOn10.ok, true)
  assert.deepEqual(displayOn10.unknown, ['displayName'])

  assert.equal(validatePluginManifest({ name: 'x' }).ok, false)
  assert.equal(validatePluginManifest(plugin10('BAD')).ok, false)
  assert.equal(pluginSchemaOf(PLUGIN_SCHEMA_IDS['1.0.0']).$id, PLUGIN_SCHEMA_IDS['1.0.0'])
  assert.equal(validateAgainst(true, { anything: 1 }).ok, true)
  assert.throws(() => parseJsonObject('[1]', 'plugin.json'), /JSON object/)
})

test('discoverPackages isolates a broken plugin from its neighbors', async () => {
  const home = tempDir('dsb-ap-iso-')
  const dir = join(home, 'agent-plugins')
  mkdirSync(join(dir, 'good'), { recursive: true })
  writeJson(join(dir, 'good', 'plugin.json'), plugin11('good-plugin'))
  writeSkill(join(dir, 'good'), 'alpha')
  mkdirSync(join(dir, 'bad'), { recursive: true })
  writeFileSync(join(dir, 'bad', 'plugin.json'), '{ not json')
  const packages = await discoverPackages(home)
  const good = packages.find(item => item.name === 'good-plugin')
  const bad = packages.find(item => item.rejected)
  assert.ok(good)
  assert.equal(good.skills[0].name, 'alpha')
  assert.ok(bad)
  assert.match(bad.error, /not valid JSON/)
  rmSync(home, { recursive: true, force: true })
})

test('malformed mcp.json and hooks.json do not drop valid skills in the same package', async () => {
  const root = tempDir('dsb-ap-comp-')
  writeJson(join(root, 'plugin.json'), plugin11('mix-plugin'))
  writeSkill(root, 'kept')
  writeFileSync(join(root, 'mcp.json'), '{')
  writeFileSync(join(root, 'hooks.json'), '{"$schema":"https://agent-plugins.org/schemas/1.1.0/hooks.schema.json"}')
  const record = await loadPackage(root, { home: dirname(root) })
  assert.equal(record.skills[0].name, 'kept')
  assert.equal(record.mcpDisabled, true)
  assert.equal(record.hooksDisabled, true)
  assert.ok(record.reports.some(item => item.component === 'mcp'))
  assert.ok(record.reports.some(item => item.component === 'hooks'))
  rmSync(root, { recursive: true, force: true })
})

test('skills discovery skips missing frontmatter and paths that escape PLUGIN_ROOT', async () => {
  const root = tempDir('dsb-ap-skills-')
  writeJson(join(root, 'plugin.json'), plugin10('skill-plugin'))
  writeSkill(root, 'ok')
  mkdirSync(join(root, 'skills', 'empty'), { recursive: true })
  writeFileSync(join(root, 'skills', 'empty', 'SKILL.md'), '# no frontmatter\n')
  const outside = tempDir('dsb-ap-out-')
  mkdirSync(join(root, 'skills'), { recursive: true })
  symlinkSync(outside, join(root, 'skills', 'escape'))
  const reports = []
  const skills = await discoverSkills(root, reports)
  assert.deepEqual(skills.map(item => item.name), ['ok'])
  assert.ok(reports.some(item => /frontmatter|escapes/.test(item.message)))
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

test('mcp mapping covers stdio, streamable-http and sse with placeholder expansion', async () => {
  const root = tempDir('dsb-ap-mcp-')
  const data = join(dirname(root), 'data')
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(join(root, 'bin', 'server.mjs'), 'export {}\n')
  writeJson(join(root, 'mcp.json'), {
    $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
    mcpServers: {
      local: {
        type: 'stdio',
        command: './bin/server.mjs',
        args: ['--root', '${PLUGIN_ROOT}', '--data', '${PLUGIN_DATA}'],
        env: { FLAG: '1' },
        cwd: '${PLUGIN_ROOT}',
      },
      http: {
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer x' },
      },
      events: {
        type: 'sse',
        url: 'http://127.0.0.1:9/sse',
      },
      bad: {
        type: 'stdio',
        command: '../outside',
      },
    },
  })
  const reports = []
  const loaded = await loadMcpConfig(root, { pluginData: data, pluginVersion: '1.1.0', reports })
  assert.equal(loaded.disabled, false)
  assert.equal(loaded.servers.length, 3)
  const local = loaded.servers.find(item => item.name === 'local')
  assert.equal(local.transport, 'stdio')
  assert.equal(local.approved, false)
  assert.equal(local.args[1], root)
  assert.equal(local.args[3], data)
  assert.equal(local.cwd, realpathSync(root))
  const http = loaded.servers.find(item => item.name === 'http')
  assert.equal(http.transport, 'streamable-http')
  assert.equal(http.approved, true)
  const events = loaded.servers.find(item => item.name === 'events')
  assert.equal(events.transport, 'sse')
  assert.ok(reports.some(item => /bad/.test(item.message)))
  const mapped = toCapabilityMcp(local, { pluginName: 'mix', pluginRoot: root, pluginData: data })
  assert.equal(mapped.env.PLUGIN_ROOT, root)
  assert.equal(mapped.approved, false)
  rmSync(root, { recursive: true, force: true })
})

test('remote MCP URLs reject userinfo, fragments, and non-loopback HTTP', () => {
  assert.equal(validateRemoteUrl('https://example.com/mcp'), 'https://example.com/mcp')
  assert.equal(validateRemoteUrl('http://127.0.0.1:9/mcp'), 'http://127.0.0.1:9/mcp')
  assert.throws(() => validateRemoteUrl('http://example.com/mcp'), /HTTPS/)
  assert.throws(() => validateRemoteUrl('https://user:pass@example.com/mcp'), /user information/)
  assert.throws(() => validateRemoteUrl('https://example.com/mcp#x'), /fragment/)
})

test('package paths stay inside PLUGIN_ROOT after symlink resolution', async () => {
  const root = tempDir('dsb-ap-path-')
  const outside = tempDir('dsb-ap-path-out-')
  writeFileSync(join(outside, 'evil'), 'nope')
  mkdirSync(join(root, 'bin'), { recursive: true })
  symlinkSync(join(outside, 'evil'), join(root, 'bin', 'evil'))
  await assert.rejects(() => resolveCommand(root, './bin/evil'), /escapes/)
  assert.equal(insideRoot(join(root, 'bin'), root), true)
  assert.equal(insideRoot(outside, root), false)
  assert.equal(expandPlaceholders('${PLUGIN_ROOT}/${PLUGIN_DATA}', { pluginRoot: '/p', pluginData: '/d' }), '/p//d')
  assert.equal(expandPlaceholders('${PLUGIN_ROOT}${PLUGIN_ROOT}', { pluginRoot: '/p', pluginData: '/d' }), '/p/p')
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

test('hooks and stdio packages need consent; skills-only packages do not', async () => {
  const home = tempDir('dsb-ap-consent-')
  const skillsOnly = join(home, 'agent-plugins', 'skills-only')
  mkdirSync(skillsOnly, { recursive: true })
  writeJson(join(skillsOnly, 'plugin.json'), plugin10('skills-only'))
  writeSkill(skillsOnly, 'alpha')

  const hooked = join(home, 'agent-plugins', 'hooked')
  mkdirSync(join(hooked, 'hooks'), { recursive: true })
  writeJson(join(hooked, 'plugin.json'), plugin11('hooked'))
  writeJson(join(hooked, 'hooks.json'), {
    $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
    hooks: {
      SessionStart: [{ command: 'node', args: ['-e', 'process.stdout.write("{}")'] }],
    },
  })

  const stdioOnly = join(home, 'agent-plugins', 'stdio-only')
  mkdirSync(join(stdioOnly, 'bin'), { recursive: true })
  writeFileSync(join(stdioOnly, 'bin', 'server.mjs'), 'export {}\n')
  writeJson(join(stdioOnly, 'plugin.json'), plugin11('stdio-only'))
  writeJson(join(stdioOnly, 'mcp.json'), {
    $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
    mcpServers: {
      local: { type: 'stdio', command: './bin/server.mjs' },
    },
  })

  const httpOnly = join(home, 'agent-plugins', 'http-only')
  mkdirSync(httpOnly, { recursive: true })
  writeJson(join(httpOnly, 'plugin.json'), plugin11('http-only'))
  writeJson(join(httpOnly, 'mcp.json'), {
    $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
    mcpServers: {
      remote: { type: 'streamable-http', url: 'https://example.com/mcp' },
    },
  })

  const packages = await discoverPackages(home)
  const skillPkg = packages.find(item => item.name === 'skills-only')
  const hookPkg = packages.find(item => item.name === 'hooked')
  const stdioPkg = packages.find(item => item.name === 'stdio-only')
  const httpPkg = packages.find(item => item.name === 'http-only')
  assert.equal(pluginNeedsConsent(skillPkg), false)
  assert.equal(pluginNeedsConsent(hookPkg), true)
  assert.equal(pluginNeedsConsent(stdioPkg), true)
  assert.equal(pluginNeedsConsent(httpPkg), false)
  assert.equal(typeof hookPkg.fingerprint, 'string')
  assert.equal(hookPkg.fingerprint.length, 64)
  rmSync(home, { recursive: true, force: true })
})

test('host lists Agent Plugins, auto-enables skills-only packages, and gates hooks behind enablement', async (t) => {
  const home = tempDir('dsb-ap-host-')
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const catalog = join(home, 'agent-plugins')
  const skillsOnly = join(catalog, 'note')
  mkdirSync(skillsOnly, { recursive: true })
  writeJson(join(skillsOnly, 'plugin.json'), plugin11('note-plugin', { displayName: 'Notes' }))
  writeSkill(skillsOnly, 'notes', { skillName: 'notes', description: 'Take notes' })

  const hooked = join(catalog, 'guard')
  mkdirSync(join(hooked, 'hooks'), { recursive: true })
  writeJson(join(hooked, 'plugin.json'), plugin11('guard-plugin'))
  writeJson(join(hooked, 'hooks.json'), {
    $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
    hooks: {
      PreToolUse: [{ command: 'node', args: ['-e', 'process.stdout.write(JSON.stringify({decision:"allow"}))'] }],
    },
  })

  let route
  const ctx = fakeContext()
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  const listed = (await call('agent-plugins-list')).value
  const note = listed.plugins.find(item => item.name === 'note-plugin')
  const guard = listed.plugins.find(item => item.name === 'guard-plugin')
  assert.equal(note.enabled, true)
  assert.equal(note.needsConsent, false)
  assert.equal(guard.enabled, false)
  assert.equal(guard.needsConsent, true)
  assert.equal((await call('agent-plugins-enable', { name: 'guard-plugin' })).ok, true)
  const after = (await call('agent-plugins-list')).value.plugins.find(item => item.name === 'guard-plugin')
  assert.equal(after.enabled, true)
  assert.equal(rt.state.agentPlugins.consent['guard-plugin'].enabled, true)
  assert.equal(typeof rt.state.agentPlugins.consent['guard-plugin'].fingerprint, 'string')
})
