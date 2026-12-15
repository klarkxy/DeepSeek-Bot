import { createHash, randomUUID } from 'node:crypto'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { entryOf } from './connectors/catalog.js'
import { analyzePackageSpecPin } from './plugins/catalog.js'
import { REVIEW_TIMEOUT_MS, stripStandaloneFence } from './approval-review.js'
import { splitRef } from './text.js'

const HISTORY_PER_ITEM = 5
const HISTORY_TOTAL = 40
const MAX_OUTPUT = 4096
const MAX_CHUNKS = MAX_OUTPUT * 8
const KINDS = new Set(['bundle', 'plugin', 'mcp'])
const DIMENSIONS = ['safety', 'usability', 'compatibility', 'maintenance']
const LEVELS = new Set(['caution', 'observed', 'unknown'])
const VERDICTS = new Set(['review-before-use', 'limited-observations', 'insufficient-evidence'])
const LIMITS = Object.freeze([
  'This review uses only configured inventory facts. No extension source code or external sources are examined.',
  'It does not launch extensions, connect to MCP servers, or verify their tools, side effects, security, or maintenance.',
  'A change that does not affect the listed facts is not detected by this review.',
  'This report cannot approve an extension or change any permission.',
])
const ADVICE = Object.freeze({
  'verify-publisher': 'Verify the publisher and extension source before granting access.',
  'check-permissions': 'Review the intended access manually and grant only what you need.',
  'check-setup': 'Check the setup and current status in the extension’s settings.',
  'check-compatibility': 'Check the extension’s requirements against your host and profile.',
  'check-maintenance': 'Verify the installed release and project maintenance independently.',
  'not-enough-information': 'The supplied inventory facts do not answer this question.',
})
const SYSTEM = [
  'Return a conservative defensive assessment of one extension using only the supplied static facts.',
  'Never infer safety, actual behavior, access, availability, compatibility, or maintenance from an inventory label.',
  'Return JSON only with exactly { "verdict": string, "findings": [{ "dimension": string, "level": string, "evidence": string[], "advice": string }] }.',
  'Verdict: review-before-use, limited-observations, or insufficient-evidence, never an approval.',
  'Return exactly one finding per dimension: safety, usability, compatibility, maintenance.',
  'Levels: caution, observed, unknown. Evidence entries must cite only supplied fact IDs; an unknown finding may cite none.',
  `Allowed advice codes: ${Object.keys(ADVICE).join(', ')}. Do not include any other text, instructions, links, or keys.`,
].join('\n')

const fail = (code, message) => Object.assign(new Error(message), { code: `bot/${code}` })
const notFound = () => fail('not-found', 'This extension is not available in the current inventory.')
const stale = () => fail('stale', 'The extension facts or review model changed. Preview the data again.')
const invalidResponse = () => fail('invalid-response', 'The approval model did not return a valid extension report.')
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const own = (object, key) => record(object) && Object.hasOwn(object, key) ? object[key] : undefined
const allow = (value, values) => values.includes(value) ? value : 'unknown'
const field = (id, value) => ({ id, value })
const count = rows => Array.isArray(rows) ? Math.min(rows.length, 100) : 'unknown'
const bool = value => typeof value === 'boolean' ? value : 'unknown'
const TIERS = ['data', 'declarative', 'sandboxed-ui', 'trusted-worker']

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (!record(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
}

const revisionOf = value => createHash('sha256').update(JSON.stringify(canonical(value) ?? null)).digest('hex')
const unpinnedSpec = spec => typeof spec === 'string' && spec.trim() !== '' && analyzePackageSpecPin(spec).floating

function savedPlugin(rt, kind, id, { includeSnapshots = false } = {}) {
  const store = rt.state.plugins
  const custom = own(store?.custom, id)
  if (custom?.kind === kind && custom.id === id) {
    return {
      row: custom,
      source: 'custom-plugin',
      selected: custom.slot ? own(store.slots, custom.slot) === id : own(store.enabled, id) === true,
    }
  }
  if (!includeSnapshots) return undefined
  const snapshot = own(store?.snapshots, id)
  if (snapshot?.kind !== kind || snapshot.id !== id) return undefined
  return {
    row: snapshot,
    source: 'registry-plugin',
    selected: snapshot.slot ? own(store.slots, snapshot.slot) === id : own(store.enabled, id) === true,
  }
}

function subject(body) {
  const { kind, id } = body ?? {}
  if (!KINDS.has(kind) || typeof id !== 'string' || id.length === 0 || id.length > 512 || [...id].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw fail('invalid', 'Choose a single extension from the settings inventory.')
  }
  return { kind, id }
}

async function pluginFacts(rt, kind, id) {
  const custom = kind === 'plugin' && id.startsWith('dsh:') && savedPlugin(rt, 'dsh', id)
  if (custom) return {
    facts: [
      field('kind', 'plugin-entry'), field('source', 'custom'),
      field('selected', custom.selected),
      field('declared-execution-tier', allow(custom.row.execution, TIERS)),
      field('unpinned-spec', unpinnedSpec(custom.row.install?.spec)),
    ],
    revision: revisionOf(custom.row),
  }
  let rows
  try {
    const manager = typeof rt.ctx.get === 'function' ? rt.ctx.get('pluginManager') : rt.ctx.pluginManager
    rows = kind === 'bundle' ? await manager?.listBundles?.() : await manager?.listPlugins?.()
  } catch {
    throw fail('unavailable', 'The plugin inventory could not be read.')
  }
  const item = Array.isArray(rows) && rows.find(row => kind === 'bundle' ? row?.name === id : (row?.entryId ?? row?.id) === id)
  if (!item) throw notFound()
  if (kind === 'bundle') {
    // Numeric release components only. Version suffixes, names/descriptions,
    // installation paths, manifests, settings, and diagnostics never travel.
    const version = typeof item.version === 'string' ? /^(\d{1,5}\.\d{1,5}\.\d{1,5})(?:[-+]|$)/.exec(item.version)?.[1] : undefined
    return {
      facts: [
        field('kind', 'plugin-bundle'), field('catalog', item.official === true ? 'official' : 'not-labeled-official'),
        field('installed', bool(item.installed)), field('enabled', bool(item.enabled)),
        field('update-supported', typeof item.updatable === 'boolean' ? item.updatable : ['registry', 'git'].includes(item.update)),
        field('component-count-capped-at-100', count(item.rows)),
        ...(version ? [field('release', version)] : []),
      ],
    }
  }
  return { facts: [
    field('kind', 'plugin-entry'), field('enabled', item.enabled !== false),
    field('host-status', allow(item.status ?? item.fiberPhase, [
      'pending', 'loading', 'active', 'inactive', 'disabled', 'failed', 'error', 'unloading',
    ])),
  ] }
}

function mcpFacts(rt, id) {
  // DS Bot plugin slots can use separately configured MCP servers. Read only
  // saved local custom or installed snapshot rows, never the plugin catalog/hydrator or its runtime.
  const plugin = savedPlugin(rt, 'mcp', id, { includeSnapshots: true })
  if (plugin) {
    const mcp = plugin.row.install?.mcp
    const transport = allow(mcp?.transport, ['stdio', 'streamable-http'])
    if (transport === 'unknown') throw notFound()
    const floating = transport !== 'streamable-http' && unpinnedSpec(mcp?.packageSpec)
    return {
      facts: [
        field('kind', 'mcp-server'), field('source', plugin.source),
        field('transport', transport), field('selected', plugin.selected),
        field('declared-execution-tier', allow(plugin.row.execution, TIERS)),
        field('unpinned-spec', floating),
      ],
      revision: revisionOf(plugin.row),
    }
  }
  // Using the connector inventory directly avoids loading credentials or kicking
  // off a connection. Mail and REST-only catalog entries are not MCP servers.
  const saved = own(rt.state.connectors, id)
  const custom = saved?.custom
  const catalog = entryOf(id)
  const local = record(custom) && typeof custom.command === 'string'
  const remote = record(custom) && typeof custom.url === 'string'
  if (!local && !remote && !catalog?.remote) throw notFound()
  const auth = local ? 'local-process' : remote
    ? (custom.oauth === true ? 'oauth' : 'not-inspected')
    : allow(catalog.auth?.kind, ['oauth', 'key', 'none'])
  return {
    facts: [
      field('kind', 'mcp-server'), field('source', local || remote ? 'custom' : 'catalog'),
      field('transport', local ? 'stdio' : 'http'), field('auth-mode', auth),
      field('read-only-mode-configured', saved?.readOnly === true),
    ],
    // Local-only digest so in-place edits (command, args, url, env, readOnly, or reconnect)
    // invalidate prior previews/reports without exposing any configuration values.
    revision: revisionOf({
      connectedAt: Number.isSafeInteger(saved?.connectedAt) ? saved.connectedAt : null,
      custom: record(custom) ? custom : null,
      readOnly: saved?.readOnly === true,
    }),
  }
}

function parseReport(output, facts) {
  let value
  try { value = JSON.parse(stripStandaloneFence(output)) } catch { throw invalidResponse() }
  if (!record(value) || Object.keys(value).length !== 2 || !VERDICTS.has(value.verdict)
      || !Array.isArray(value.findings) || value.findings.length !== DIMENSIONS.length) throw invalidResponse()
  const refs = new Set(facts.map(({ id }) => id))
  const seen = new Set()
  const findings = value.findings.map(finding => {
    if (!record(finding) || Object.keys(finding).length !== 4) throw invalidResponse()
    const { dimension, level, evidence, advice } = finding
    if (!DIMENSIONS.includes(dimension) || seen.has(dimension) || !LEVELS.has(level)
        || !Array.isArray(evidence) || evidence.length > refs.size
        || new Set(evidence).size !== evidence.length || !evidence.every(ref => refs.has(ref))
        || (level !== 'unknown' && evidence.length === 0)
        || typeof advice !== 'string' || !Object.hasOwn(ADVICE, advice)) throw invalidResponse()
    seen.add(dimension)
    return { dimension, level, evidence, adviceCode: advice }
  })
  return { verdict: value.verdict, findings }
}

function hydrateReport(report, isStale) {
  return {
    ...report,
    findings: (report.findings ?? []).map(finding => {
      const advice = Object.hasOwn(ADVICE, finding.adviceCode) ? ADVICE[finding.adviceCode] : finding.advice
      return { ...finding, advice }
    }),
    stale: isStale,
  }
}

export function extensionReviewRoutes(rt) {
  const running = new Set()
  const history = () => Array.isArray(rt.state.extensionReviews) ? rt.state.extensionReviews : []
  const isItem = (row, { kind, id }) => row?.kind === kind && row?.itemId === id

  const writable = ({ remote, readOnly } = {}) => {
    if (remote) throw fail('refused', 'Extension reviews are available only in the computer window.')
    if (readOnly !== undefined || rt.readOnly() !== undefined) throw fail('read-only', 'This team is read-only.')
  }
  const modelOf = async () => {
    try {
      const ref = rt.state.prefs?.approvalModel || await rt.defaultBotModel()
      return !rt.isLocalAgentRef?.(ref) && splitRef(ref)?.model ? ref : null
    } catch { return null }
  }
  const snapshot = async ({ kind, id }) => {
    const { facts, revision = null } = kind === 'mcp' ? mcpFacts(rt, id) : await pluginFacts(rt, kind, id)
    const model = await modelOf()
    const payload = JSON.stringify({ facts, limits: LIMITS }, null, 2)
    const fingerprint = createHash('sha256').update(JSON.stringify([kind, id, revision, model, SYSTEM, payload])).digest('hex')
    return { fingerprint, facts, limits: LIMITS, model, payload, system: SYSTEM }
  }
  const saveHistory = async (change, options = {}) => {
    let next
    try {
      await rt.save({
        ...options,
        required: true,
        syncRename: true,
        stage: () => {
          const previous = rt.state.extensionReviews
          next = change(history())
          rt.state.extensionReviews = next
          return () => {
            if (previous === undefined) delete rt.state.extensionReviews
            else rt.state.extensionReviews = previous
          }
        },
        commit: () => { rt.state.extensionReviews = next },
      })
    } catch (error) {
      if (error?.code?.startsWith?.('bot/')) throw error
      throw fail('save-failed', 'The extension review history could not be saved.')
    }
  }

  const actions = {
    'extension-review-preview': async (request) => {
      writable(request)
      const item = subject(request.body)
      const view = await snapshot(item)
      return {
        ...view,
        history: history().filter(row => isItem(row, item) && typeof row.report?.id === 'string').slice(0, HISTORY_PER_ITEM)
          .map(row => hydrateReport(row.report, row.report.fingerprint !== view.fingerprint)),
      }
    },
    'extension-review-run': async (request) => {
      writable(request)
      const item = subject(request.body)
      const { fingerprint } = request.body
      if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) throw stale()
      const key = JSON.stringify([item.kind, item.id])
      if (running.has(key)) throw fail('busy', 'A review for this extension is already running.')
      if (running.size >= 4) throw fail('busy', 'Too many extension reviews are running.')
      running.add(key)
      try {
        const view = await snapshot(item)
        if (view.fingerprint !== fingerprint) throw stale()
        if (view.model === null || typeof rt.ctx.llm?.stream !== 'function') throw fail('unavailable', 'Choose an API approval model in Settings first.')
        const route = splitRef(view.model)
        let modelInfo = null
        try {
          modelInfo = await rt.ctx.llm.resolveModelInfo?.(route.provider, route.model)
        } catch {}
        const maxTokens = Math.min(modelInfo?.defaultMaxTokens ?? 8000, 8000)
        const signal = AbortSignal.any([AbortSignal.timeout(REVIEW_TIMEOUT_MS), ...(request.signal ? [request.signal] : [])])
        const check = () => {
          writable(request)
          if (signal.aborted) throw fail('cancelled', 'The extension review was cancelled or timed out.')
          // A newly explicit approval model invalidates the preview right away;
          // asynchronous default-route and inventory checks also run below.
          if (rt.state.prefs?.approvalModel && rt.state.prefs.approvalModel !== view.model) throw stale()
        }
        check()
        const lease = rt.teamWriteLease?.()
        const assembler = new BlockAssembler()
        const textSizes = new Map()
        const reasoningSizes = new Map()
        const bump = (map, index, next) => {
          const prev = map.get(index) ?? 0
          map.set(index, next)
          return next - prev
        }
        let outputSize = 0
        let reasoningSize = 0
        let chunks = 0
        const messages = [createUserMessage({ content: [{ type: 'text', text: view.payload }], source: { kind: 'user' } })]
        rt.tagUsage?.(messages, { kind: 'approval' })
        try {
          for await (const chunk of rt.ctx.llm.stream({
            ...route, system: view.system, messages,
            tools: [], sessionId: `extension-review-${randomUUID()}`, maxTokens, signal,
          })) {
            if (signal.aborted) throw fail('cancelled', 'The extension review was cancelled or timed out.')
            if (++chunks > MAX_CHUNKS || chunk.type === 'tool-call-delta'
                || (chunk.type === 'block-start' && !['text', 'reasoning'].includes(chunk.blockType))) throw invalidResponse()
            const index = chunk.index ?? 0
            if (chunk.type === 'text-delta') {
              outputSize += bump(textSizes, index, (textSizes.get(index) ?? 0) + chunk.text.length)
            }
            if (chunk.type === 'reasoning-delta') {
              reasoningSize += bump(reasoningSizes, index, (reasoningSizes.get(index) ?? 0) + chunk.text.length)
            }
            if (chunk.type === 'block-end') {
              if (chunk.block.type === 'text') {
                outputSize += bump(textSizes, index, Math.max(textSizes.get(index) ?? 0, chunk.block.text?.length ?? 0))
              } else if (chunk.block.type === 'reasoning') {
                reasoningSize += bump(reasoningSizes, index, Math.max(reasoningSizes.get(index) ?? 0, chunk.block.text?.length ?? 0))
              } else {
                throw invalidResponse()
              }
            }
            if (outputSize > MAX_OUTPUT || reasoningSize > MAX_OUTPUT * 8) throw invalidResponse()
            assembler.push(chunk)
          }
        } catch (error) {
          check()
          if (error?.code === 'bot/invalid-response') throw invalidResponse()
          // Provider diagnostics can include private request/endpoint details.
          throw fail('model-failed', 'The approval model could not complete this review.')
        }
        check()
        const blocks = assembler.blocks()
        if (assembler.finish?.kind !== 'stop' || blocks.some(block => !['text', 'reasoning'].includes(block.type))) throw invalidResponse()
        const output = blocks.filter(block => block.type === 'text').map(block => block.text).join('')
        if (output.length > MAX_OUTPUT) throw invalidResponse()
        const result = parseReport(output, view.facts)
        if ((await snapshot(item)).fingerprint !== fingerprint) throw stale()
        check()
        const report = { id: randomUUID(), at: Date.now(), fingerprint, model: view.model, facts: view.facts, ...result }
        await saveHistory(rows => {
          let kept = 1
          return [{ kind: item.kind, itemId: item.id, report },
            ...rows.filter(row => !isItem(row, item) || kept++ < HISTORY_PER_ITEM)].slice(0, HISTORY_TOTAL)
        }, { lease, beforeCommit: check })
        return { report: hydrateReport(report, false) }
      } finally {
        running.delete(key)
      }
    },
    'extension-review-delete': async (request) => {
      writable(request)
      const item = subject(request.body)
      const { reportId } = request.body
      if (typeof reportId !== 'string' || !/^[a-f0-9-]{36}$/.test(reportId)) throw fail('invalid', 'Choose a report to delete.')
      let deleted = false
      // This works even if an extension has since been removed from inventory.
      await saveHistory(rows => rows.filter(row => {
        if (!isItem(row, item) || row?.report?.id !== reportId) return true
        deleted = true
        return false
      }), { beforeCommit: () => writable(request) })
      return { deleted }
    },
  }
  return Object.fromEntries(Object.entries(actions).map(([endpoint, handler]) => [endpoint, { handler, readOnly: false }]))
}
