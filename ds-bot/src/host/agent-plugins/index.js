// Agent Plugins 1.0 / 1.1 packages: skills, MCP servers, and portable hooks.
import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { sep } from 'node:path'
import { envNullificationOverlay, sanitizePluginEnv } from '../plugins/env.js'
import { childPathEntry, transportPathEnv } from '../plugins/user-path.js'
import { consentState, pluginNeedsConsent } from './consent.js'
import { discoverPackages } from './loader.js'
import { createHookRuntime, isModelBotSession } from './runtime.js'

const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const SKILL_PROVIDER = 'ds-bot-agent-plugins'

function mcpServerNameOf(pluginId) {
  const slug = String(pluginId ?? '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'plugin'
  const candidate = `ap-${slug}`
  if (candidate.length <= 32) return candidate
  const hash = createHash('sha256').update(String(pluginId)).digest('hex').slice(0, 6)
  return `ap-${slug.slice(0, 23)}-${hash}`.slice(0, 32)
}

function storeOf(state) {
  if (!state.agentPlugins || typeof state.agentPlugins !== 'object' || Array.isArray(state.agentPlugins)) {
    state.agentPlugins = { consent: {}, offFor: {} }
  }
  if (state.agentPlugins.consent === null || typeof state.agentPlugins.consent !== 'object' || Array.isArray(state.agentPlugins.consent)) {
    state.agentPlugins.consent = {}
  }
  if (state.agentPlugins.offFor === null || typeof state.agentPlugins.offFor !== 'object' || Array.isArray(state.agentPlugins.offFor)) {
    state.agentPlugins.offFor = {}
  }
  return state.agentPlugins
}

function skillPath(dir) {
  return String(dir ?? '').replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`).split(sep).join('/')
}

export function agentPluginRoutes(rt) {
  const requireWritable = () => {
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
  }
  return {
    'agent-plugins-list': {
      readOnly: true,
      handler: async () => {
        await rt.load()
        return rt.agentPluginsView()
      },
    },
    'agent-plugins-enable': {
      handler: async ({ body }) => {
        requireWritable()
        await rt.load()
        return rt.enableAgentPlugin(body?.name)
      },
    },
    'agent-plugins-disable': {
      handler: async ({ body }) => {
        requireWritable()
        await rt.load()
        return rt.disableAgentPlugin(body?.name)
      },
    },
    'agent-plugins-bot-toggle': {
      handler: async ({ body }) => {
        requireWritable()
        await rt.load()
        return rt.setAgentPluginBot(body?.name, body?.botId, body?.enabled !== false)
      },
    },
  }
}

export function install(rt) {
  const { ctx, state } = rt
  let packages = []
  let mcpPlugin
  const mounts = new Map()
  let skillGeneration = 0

  const packagesOf = () => packages.filter(record => !record.rejected)
  const saved = () => storeOf(state)
  const enabledOf = (record, botId) => {
    if (record?.rejected) return false
    const stored = saved().consent[record.name]
    const consent = consentState(record, stored)
    if (pluginNeedsConsent(record)) {
      if (consent.required) return false
    } else if (stored?.enabled === false) {
      return false
    }
    if (botId && Array.isArray(saved().offFor[record.name]) && saved().offFor[record.name].includes(botId)) return false
    return true
  }

  const refresh = async () => {
    packages = await discoverPackages(rt.home, rt.config)
    skillGeneration += 1
    return packages
  }

  const viewOf = record => ({
    name: record.name,
    displayName: record.displayName || record.manifest?.displayName || record.name,
    version: record.manifest?.version || record.version,
    description: record.manifest?.description || '',
    schemaVersion: record.version,
    root: record.root,
    rejected: record.rejected === true,
    error: record.error,
    needsConsent: record.needsConsent === true,
    enabled: enabledOf(record),
    offFor: saved().offFor[record.name] ?? [],
    consent: consentState(record, saved().consent[record.name]),
    skills: (record.skills ?? []).map(skill => ({ name: skill.name, description: skill.description })),
    mcp: (record.mcpServers ?? []).map(server => ({
      name: server.name,
      transport: server.transport,
      approved: server.approved === true,
    })),
    hooks: Object.fromEntries(Object.entries(record.hooks ?? {}).map(([event, handlers]) => [event, handlers.length])),
    reports: record.reports ?? [],
    author: record.manifest?.author ?? null,
    homepage: record.manifest?.homepage ?? null,
    license: record.manifest?.license ?? null,
    privacyPolicyUrl: record.manifest?.privacyPolicyUrl ?? null,
    termsOfServiceUrl: record.manifest?.termsOfServiceUrl ?? null,
  })

  rt.agentPluginsView = async () => {
    await refresh()
    return { dir: rt.config.agentPluginsDir ?? `${rt.home}/agent-plugins`, plugins: packages.map(viewOf) }
  }

  const persistConsent = async (name, record, enabled) => {
    saved().consent[name] = {
      fingerprint: record.fingerprint,
      grantedAt: Date.now(),
      enabled,
    }
    await rt.save()
    skillGeneration += 1
    await reconcileMcp()
    return viewOf(record)
  }

  rt.enableAgentPlugin = async (name) => {
    const record = packagesOf().find(item => item.name === name) ?? (await refresh(), packagesOf().find(item => item.name === name))
    if (!record) throw Object.assign(new Error(`No Agent Plugin named ${name}.`), { code: 'bot/not-found' })
    return persistConsent(record.name, record, true)
  }

  rt.disableAgentPlugin = async (name) => {
    const record = packagesOf().find(item => item.name === name)
    if (!record) throw Object.assign(new Error(`No Agent Plugin named ${name}.`), { code: 'bot/not-found' })
    return persistConsent(record.name, record, false)
  }

  rt.setAgentPluginBot = async (name, botId, enabled) => {
    const record = packagesOf().find(item => item.name === name)
    if (!record) throw Object.assign(new Error(`No Agent Plugin named ${name}.`), { code: 'bot/not-found' })
    if (!rt.botOf(botId)) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })
    const list = new Set(saved().offFor[name] ?? [])
    if (enabled) list.delete(botId)
    else list.add(botId)
    saved().offFor[name] = [...list]
    await rt.save()
    await reconcileMcp()
    return viewOf(record)
  }

  const skillsProvider = () => ({
    name: SKILL_PROVIDER,
    list: async () => {
      const items = []
      for (const record of packagesOf()) {
        if (!enabledOf(record)) continue
        for (const skill of record.skills ?? []) {
          items.push({
            name: skill.name,
            description: skill.description,
            invocation: { modelInvocable: true, userInvocable: true },
            provider: SKILL_PROVIDER,
            source: 'runtime',
            rank: 540,
            resourceBase: { kind: 'directory', path: skillPath(skill.directory) },
            locator: skill.locator,
            plugin: record.name,
            generation: skillGeneration,
          })
        }
      }
      return items
    },
    async get(candidate) {
      const record = packagesOf().find(item => item.name === candidate.plugin)
      const skill = record?.skills?.find(item => item.locator === candidate.locator || item.name === candidate.name)
      if (!skill) return candidate
      return { ...candidate, description: skill.description, content: skill.content }
    },
  })

  ctx.inject?.({ skills: null }, sub => sub.skills.registerProvider(() => skillsProvider()))

  async function loadMcpPlugin() {
    if (!mcpPlugin) {
      const loader = ctx.get?.('loader')
      if (typeof loader?.import !== 'function') throw new Error('This DSH cannot load MCP servers.')
      const exports = await loader.import(MCP_CLIENT)
      mcpPlugin = loader.unwrapExports?.(exports) ?? exports?.default ?? exports
    }
    return mcpPlugin
  }

  function mcpConfig(record, server) {
    const serverName = mcpServerNameOf(`ap:${record.name}:${server.name}`)
    if (server.transport === 'stdio') {
      const pathEntry = childPathEntry(process.env)
      const env = transportPathEnv({
        ...envNullificationOverlay(),
        ...sanitizePluginEnv(process.env, {
          [pathEntry.key]: pathEntry.value,
          ...server.env,
          PLUGIN_ROOT: record.root,
          PLUGIN_DATA: record.pluginData,
        }),
      })
      return {
        transport: 'stdio',
        serverName,
        command: server.command,
        args: server.args ?? [],
        env,
        cwd: server.cwd,
        failOnStartupError: true,
      }
    }
    return {
      transport: server.transport === 'sse' ? 'sse' : 'streamable-http',
      serverName,
      url: server.url,
      headers: server.headers ?? {},
      failOnStartupError: true,
    }
  }

  async function disposeMount(mount) {
    if (mount?.fiber) await Promise.resolve().then(() => mount.fiber.dispose()).catch(() => {})
  }

  async function mountAgent(agent) {
    const sessionId = agent?.session?.id
    if (!sessionId || !isModelBotSession(rt, sessionId)) return
    const botId = rt.selfOf(sessionId)
    const desired = []
    for (const record of packagesOf()) {
      if (!enabledOf(record, botId)) continue
      for (const server of record.mcpServers ?? []) {
        desired.push({ record, server, key: `${record.name}:${server.name}` })
      }
    }
    const agentMounts = mounts.get(agent) ?? new Map()
    mounts.set(agent, agentMounts)
    for (const [key, mount] of agentMounts) {
      if (desired.some(item => item.key === key)) continue
      await disposeMount(mount)
      agentMounts.delete(key)
    }
    for (const item of desired) {
      const config = mcpConfig(item.record, item.server)
      const hash = createHash('sha256').update(JSON.stringify(config)).digest('hex')
      if (agentMounts.get(item.key)?.hash === hash) continue
      await disposeMount(agentMounts.get(item.key))
      try {
        await mkdir(item.record.pluginData, { recursive: true })
        const plugin = await loadMcpPlugin()
        const fiber = agent.ctx.plugin(plugin, config)
        agentMounts.set(item.key, { hash, fiber })
        await fiber.await()
      } catch (error) {
        agentMounts.delete(item.key)
        rt.warn?.('ds-bot: Agent Plugin MCP %s failed: %s', item.key, error)
      }
    }
    if (agentMounts.size === 0) mounts.delete(agent)
  }

  async function reconcileMcp() {
    const live = []
    for (const agent of mounts.keys()) live.push(mountAgent(agent))
    await Promise.all(live)
  }

  const hooks = createHookRuntime({ packagesOf, enabledOf })

  ctx.on('agent/created', async ({ agent }) => {
    try {
      await rt.load()
      if (packages.length === 0) await refresh()
      await hooks.onCreated({ agent, rt })
      await mountAgent(agent)
    } catch (error) {
      rt.warn?.('ds-bot: Agent Plugin prepare failed: %s', error)
    }
  })
  ctx.on('agent/pre-step', async (payload, next) => hooks.onPreStep({ ...payload, next, rt }))
  ctx.on('tools/pre-execute', async (exec, next) => hooks.onPreToolUse({ exec, next, rt }))
  ctx.on('tools/post-execute', async (exec, result, next) => hooks.onPostToolUse({ exec, result, next, rt }))
  ctx.on('agent/turn-stopping', async ({ agent } = {}) => {
    try { await hooks.onTurnStopping({ agent, rt }) } catch (error) { rt.warn?.('ds-bot: Agent Plugin Stop hook failed: %s', error) }
  })

  ctx.effect(() => {
    void rt.load().then(refresh).catch(error => rt.warn?.('ds-bot: Agent Plugin discovery failed: %s', error))
    return async () => {
      const live = [...mounts.values()]
      mounts.clear()
      await Promise.all(live.flatMap(agentMounts => [...agentMounts.values()].map(disposeMount)))
    }
  }, 'ds-bot: agent-plugins')

  Object.assign(rt, {
    refreshAgentPlugins: refresh,
    agentPluginPackages: packagesOf,
    agentPluginEnabled: enabledOf,
    agentPluginHooks: hooks,
  })
}
