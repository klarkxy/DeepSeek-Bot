// Portable hooks on DSH extension points for model Bots. Local CLI/ACP Bots are
// out of scope: their tool loops run inside the CLI, so host hooks cannot see them.
import { mkdir } from 'node:fs/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { combineHookResults } from './combine.js'
import { invokeHook } from './spawn.js'
import { toolProfileAfter, toolProfileFor } from './tool-profile.js'

export const STOP_CONTINUATION_CAP = 5
const CONTEXT_SOURCE = 'ds-bot-agent-plugin'

export function isModelBotSession(rt, sessionId) {
  if (!rt.isBotSession?.(sessionId)) return false
  return rt.isLocalAgentSession?.(sessionId) !== true
}

function agentCwd(rt, sessionId) {
  try {
    return rt.workDirOf?.({ botId: rt.selfOf?.(sessionId) }) || rt.teamFolder?.() || process.cwd()
  } catch {
    return process.cwd()
  }
}

function promptText(messages) {
  const last = [...(messages ?? [])].reverse().find(message => message?.source?.kind === 'user')
  if (!last) return ''
  const content = last.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text').map(part => part.text ?? '').join('\n')
}

function latestUserId(messages) {
  const last = [...(messages ?? [])].reverse().find(message => message?.source?.kind === 'user' && message.source.kind !== CONTEXT_SOURCE)
  return last?.id ?? null
}

export function createHookRuntime({
  packagesOf,
  enabledOf,
  invoke = invokeHook,
  continuationCap = STOP_CONTINUATION_CAP,
} = {}) {
  const sessionStartDone = new Set()
  const sessionStartContext = new Map()
  const pendingContext = new Map()
  const lastUser = new Map()
  const stopCounts = new Map()
  const continuationActive = new Set()

  const handlersFor = (event, botId) => {
    const out = []
    for (const record of packagesOf() ?? []) {
      if (!enabledOf(record, botId)) continue
      for (const handler of record.hooks?.[event] ?? []) {
        out.push({ record, handler })
      }
    }
    return out
  }

  const runEvent = async (event, input, botId) => {
    const targets = handlersFor(event, botId)
    if (targets.length === 0) return { results: [], combined: combineHookResults(event, []) }
    const results = await Promise.all(targets.map(async ({ record, handler }) => {
      try {
        await mkdir(record.pluginData, { recursive: true })
        return await invoke(handler, input, {
          pluginRoot: record.root,
          pluginData: record.pluginData,
        })
      } catch {
        return { kind: 'failure' }
      }
    }))
    return { results, combined: combineHookResults(event, results) }
  }

  const takeContext = (sessionId) => {
    const chunks = [
      ...(sessionStartContext.get(sessionId) ?? []),
      ...(pendingContext.get(sessionId) ?? []),
    ]
    pendingContext.delete(sessionId)
    return chunks
  }

  const appendContext = (sessionId, chunks) => {
    if (!chunks?.length) return
    const current = pendingContext.get(sessionId) ?? []
    pendingContext.set(sessionId, [...current, ...chunks])
  }

  const contextMessages = (chunks) => chunks.filter(Boolean).map(text => createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: CONTEXT_SOURCE, form: 'snapshot', sections: [{ name: CONTEXT_SOURCE, text }] },
  }))

  return {
    sessionStartDone,
    pendingContext,
    stopCounts,
    async onCreated({ agent, rt }) {
      const sessionId = agent?.session?.id
      if (!sessionId || !isModelBotSession(rt, sessionId)) return
      if (sessionStartDone.has(sessionId)) return
      sessionStartDone.add(sessionId)
      const botId = rt.selfOf?.(sessionId)
      const { combined } = await runEvent('SessionStart', {
        hook_event_name: 'SessionStart',
        session_id: sessionId,
        cwd: agentCwd(rt, sessionId),
      }, botId)
      if (combined.additional_context?.length) sessionStartContext.set(sessionId, combined.additional_context)
    },
    async onPreStep({ agent, messages, next, rt }) {
      const sessionId = agent?.session?.id ?? agent?.id
      if (!sessionId || !isModelBotSession(rt, sessionId)) return next()
      const cwd = agentCwd(rt, sessionId)
      if (!sessionStartDone.has(sessionId)) {
        await this.onCreated({ agent, rt })
      }
      const userId = latestUserId(messages)
      if (userId && lastUser.get(sessionId) !== userId) {
        lastUser.set(sessionId, userId)
        stopCounts.delete(sessionId)
        continuationActive.delete(sessionId)
        const botId = rt.selfOf?.(sessionId)
        const { combined } = await runEvent('UserPromptSubmit', {
          hook_event_name: 'UserPromptSubmit',
          session_id: sessionId,
          cwd,
          prompt: promptText(messages),
        }, botId)
        if (combined.decision === 'deny') {
          return { kind: 'reject', reason: combined.reason }
        }
        appendContext(sessionId, combined.additional_context)
      }
      const decision = await next()
      if (decision?.kind === 'reject') return decision
      const extra = [
        ...(sessionStartContext.get(sessionId) ?? []),
        ...(pendingContext.get(sessionId) ?? []),
      ]
      sessionStartContext.delete(sessionId)
      pendingContext.delete(sessionId)
      if (extra.length === 0) return decision
      return {
        ...decision,
        messages: [...(decision.messages ?? messages ?? []), ...contextMessages(extra)],
      }
    },
    async onPreToolUse({ exec, next, rt }) {
      const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id
      if (!sessionId || !isModelBotSession(rt, sessionId)) return next()
      const cwd = agentCwd(rt, sessionId)
      const profile = toolProfileFor(exec.name, exec.arguments ?? {}, { cwd })
      const input = {
        hook_event_name: 'PreToolUse',
        session_id: sessionId,
        cwd,
        tool_use_id: String(exec.callId ?? exec.id ?? exec.name),
        tool_name: String(exec.name ?? ''),
        tool_input: exec.arguments ?? {},
        ...(profile ? { tool_profile: profile } : {}),
      }
      const { combined } = await runEvent('PreToolUse', input, rt.selfOf?.(sessionId))
      if (combined.decision === 'deny') {
        return { kind: 'deny', reason: combined.reason }
      }
      // allow never bypasses DS Bot approval, privacy, or sandbox checks.
      return next()
    },
    async onPostToolUse({ exec, result, next, rt }) {
      const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id
      const proceed = () => (typeof next === 'function' ? next() : result)
      if (!sessionId || !isModelBotSession(rt, sessionId)) return proceed()
      const cwd = agentCwd(rt, sessionId)
      const profile = toolProfileAfter(exec.name, exec.arguments ?? {}, result, { cwd })
      const input = {
        hook_event_name: 'PostToolUse',
        session_id: sessionId,
        cwd,
        tool_use_id: String(exec.callId ?? exec.id ?? exec.name),
        tool_name: String(exec.name ?? ''),
        tool_input: exec.arguments ?? {},
        tool_result: result ?? null,
        ...(profile ? { tool_profile: profile } : {}),
      }
      const { combined } = await runEvent('PostToolUse', input, rt.selfOf?.(sessionId))
      appendContext(sessionId, combined.additional_context)
      return proceed()
    },
    async onTurnStopping({ agent, rt }) {
      const sessionId = agent?.session?.id ?? agent?.id
      if (!sessionId || !isModelBotSession(rt, sessionId)) return
      const count = stopCounts.get(sessionId) ?? 0
      if (count >= continuationCap) {
        continuationActive.delete(sessionId)
        return
      }
      const { combined } = await runEvent('Stop', {
        hook_event_name: 'Stop',
        session_id: sessionId,
        cwd: agentCwd(rt, sessionId),
        continuation_active: continuationActive.has(sessionId),
      }, rt.selfOf?.(sessionId))
      if (combined.decision !== 'continue') {
        continuationActive.delete(sessionId)
        stopCounts.delete(sessionId)
        return
      }
      stopCounts.set(sessionId, count + 1)
      continuationActive.add(sessionId)
      const text = combined.reasons.join('\n')
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: CONTEXT_SOURCE, form: 'continuation', sections: [{ name: CONTEXT_SOURCE, text }] },
      })
      try {
        agent.followup?.(message)
      } catch {
        continuationActive.delete(sessionId)
      }
    },
    takeContext,
  }
}
