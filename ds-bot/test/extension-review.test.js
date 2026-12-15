import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { remoteAccessError } from '../src/host/phone.js'
import { extensionReviewRoutes } from '../src/host/extension-review.js'

const bundle = { kind: 'bundle', id: '@sensitive-org/sensitive-package' }
const plugin = { kind: 'plugin', id: 'include:private-local-plugin' }
const mcp = { kind: 'mcp', id: 'private-mcp-server' }
const verdict = {
  verdict: 'review-before-use',
  findings: [
    { dimension: 'safety', level: 'caution', evidence: ['kind'], advice: 'check-permissions' },
    { dimension: 'usability', level: 'observed', evidence: ['kind'], advice: 'check-setup' },
    { dimension: 'compatibility', level: 'unknown', evidence: [], advice: 'check-compatibility' },
    { dimension: 'maintenance', level: 'unknown', evidence: [], advice: 'check-maintenance' },
  ],
}
const answer = async function* (value = verdict) {
  yield { type: 'text-delta', index: 0, text: JSON.stringify(value) }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
function fixture() {
  const item = {
    name: bundle.id, version: '1.2.3-METADATA-SECRET', installed: true, enabled: true, official: false,
    source: '/private/private-path', description: 'raw-description', rows: [{ moduleName: 'private-row' }],
    meta: { sensitive: 'manifest-prose' }, update: 'registry',
  }
  const entry = { entryId: plugin.id, moduleName: '/abs/local', enabled: true, diagnostic: 'sensitive-diagnostic', fiberPhase: 'active' }
  const connector = {
    custom: {
      name: 'private-connector', url: 'https://private.example/api?q=ACCESS-KEY', oauth: true,
      headers: { Authorization: 'ACCESS-KEY' }, args: ['secret-arg'], env: { KEY: 'secret-env' },
    },
    account: 'secret-account', connectedAt: 5, readOnly: true,
  }
  const state = { prefs: { approvalModel: 'provider/approval' }, connectors: { [mcp.id]: connector }, exchanges: ['secret-chat'] }
  const sent = []
  let readOnly, stream = answer, saveError, persisted
  const rt = {
    state,
    ctx: {
      get: name => {
        assert.equal(name, 'pluginManager')
        return {
          listPlugins: async () => [entry],
          listBundles: async () => [item],
          install: () => assert.fail('review must never activate an extension'),
        }
      },
      llm: { stream(options) { sent.push(options); return stream() } },
    },
    readOnly: () => readOnly,
    defaultBotModel: async () => 'provider/default',
    isLocalAgentRef: ref => ref?.startsWith('local/'),
    save: async ({ required, stage, commit, beforeCommit }) => {
      assert.equal(required, true)
      const previous = state.extensionReviews
      const undo = stage()
      const snap = structuredClone(state.extensionReviews)
      undo()
      assert.equal(state.extensionReviews, previous)
      if (saveError) throw saveError
      beforeCommit?.()
      commit()
      persisted = snap
    },
    loadSecrets: () => assert.fail('review must not load secrets'),
    connectorEndpoint: () => assert.fail('review must not connect or run an MCP server'),
  }
  const routes = extensionReviewRoutes(rt)
  const call = (action, body, other) => routes[`extension-review-${action}`].handler({ body, ...other })
  return {
    item, connector, entry, call, state, sent, persisted: () => persisted,
    makeReadOnly: reason => { readOnly = reason },
    respond: fn => { stream = fn },
    failSave: err => { saveError = err },
  }
}

test('preview never calls the model; a run sends the exact sanitized preview with no tools or previous context', async () => {
  const f = fixture()
  const preview = await f.call('preview', bundle)
  assert.equal(f.sent.length, 0)
  assert.equal(preview.model, 'provider/approval')
  assert.deepEqual(JSON.parse(preview.payload), { facts: preview.facts, limits: preview.limits })
  assert.ok(preview.facts.find(({ id, value }) => id === 'release' && value === '1.2.3'))
  assert.ok(preview.facts.find(({ id, value }) => id === 'update-supported' && value === true))
  assert.deepEqual(preview.history, [])
  const { report } = await f.call('run', { ...bundle, fingerprint: preview.fingerprint })
  const request = f.sent[0]
  assert.deepEqual(request.tools, [])
  assert.equal(request.provider, 'provider')
  assert.equal(request.model, 'approval')
  assert.equal(request.system, preview.system)
  assert.equal(request.messages.length, 1)
  assert.deepEqual(request.messages[0].content, [{ type: 'text', text: preview.payload }])
  assert.doesNotMatch(JSON.stringify(request), /private|sensitive|raw-description|manifest-prose|SECRET|secret/)
  assert.equal(report.verdict, 'review-before-use')
  assert.equal(report.findings[0].adviceCode, 'check-permissions')
  assert.deepEqual(report.facts, preview.facts)
  assert.equal(f.persisted().length, 1)
  assert.equal(f.state.connectors[mcp.id], f.connector)
  assert.equal((await f.call('preview', bundle)).history[0].id, report.id)
})

test('detects safe facts, model and connector revision changes, and does not send from a stale preview', async () => {
  const f = fixture()
  const old = await f.call('preview', bundle)
  await f.call('run', { ...bundle, fingerprint: old.fingerprint })
  f.item.version = '1.2.4'
  await assert.rejects(f.call('run', { ...bundle, fingerprint: old.fingerprint }), { code: 'bot/stale' })
  assert.equal((await f.call('preview', bundle)).history[0].stale, true)
  assert.equal(f.sent.length, 1)

  const preview = await f.call('preview', mcp)
  assert.ok(preview.facts.some(({ id, value }) => id === 'auth-mode' && value === 'oauth'))
  assert.ok(preview.facts.some(({ id, value }) => id === 'transport' && value === 'http'))
  assert.doesNotMatch(preview.payload, /private|ACCESS-KEY|secret/)
  const { report } = await f.call('run', { ...mcp, fingerprint: preview.fingerprint })
  f.connector.connectedAt += 1
  assert.equal((await f.call('preview', mcp)).history.find(row => row.id === report.id).stale, true)
  const pluginPreview = await f.call('preview', plugin)
  assert.ok(pluginPreview.facts.some(({ id, value }) => id === 'host-status' && value === 'active'))
  assert.doesNotMatch(pluginPreview.payload, /diagnostic|\/abs\/local/)
  f.state.prefs.approvalModel = undefined
  assert.equal((await f.call('preview', plugin)).model, 'provider/default')
  await assert.rejects(f.call('run', { ...plugin, fingerprint: pluginPreview.fingerprint }), { code: 'bot/stale' })
  assert.equal(f.sent.length, 2)
  f.state.prefs.approvalModel = 'local/unsupported'
  const unavailable = await f.call('preview', plugin)
  assert.equal(unavailable.model, null)
  await assert.rejects(f.call('run', { ...plugin, fingerprint: unavailable.fingerprint }), { code: 'bot/unavailable' })
  assert.equal(f.sent.length, 2)
})

test('denies readonly and remote callers and excludes non-MCP catalog connectors', async () => {
  const f = fixture()
  assert.equal((await f.call('preview', { kind: 'mcp', id: 'github' })).facts[1].value, 'catalog')
  for (const id of ['mail', 'x', '__proto__', 'not-configured']) {
    await assert.rejects(f.call('preview', { kind: 'mcp', id }), { code: 'bot/not-found' })
  }
  for (const action of ['preview', 'run', 'delete']) {
    await assert.rejects(f.call(action, bundle, { remote: true }), { code: 'bot/refused' })
    await assert.rejects(f.call(action, bundle, { readOnly: 'takeover pending' }), { code: 'bot/read-only' })
  }
  f.makeReadOnly('takeover pending')
  await assert.rejects(f.call('preview', bundle), { code: 'bot/read-only' })
  assert.equal(f.sent.length, 0)
})

test('history retains five per target, persists deletes, and failed saves do not commit reports', async () => {
  const f = fixture()
  const preview = await f.call('preview', mcp)
  const pluginPreview = await f.call('preview', plugin)
  const reports = []
  for (let i = 0; i < 6; i += 1) reports.push((await f.call('run', { ...mcp, fingerprint: preview.fingerprint })).report)
  await f.call('run', { ...plugin, fingerprint: pluginPreview.fingerprint })
  const history = await f.call('preview', mcp)
  assert.deepEqual(history.history.map(report => report.id), reports.slice(1).reverse().map(report => report.id))
  assert.equal(f.persisted().length, 6)
  const { id } = history.history[1]
  assert.deepEqual(await f.call('delete', { ...plugin, reportId: id }), { deleted: false })
  assert.deepEqual(await f.call('delete', { ...mcp, reportId: id }), { deleted: true })
  assert.equal((await f.call('preview', mcp)).history.length, 4)
  assert.equal((await f.call('preview', plugin)).history.length, 1)
  f.failSave(new Error('/private/storage-path'))
  await assert.rejects(f.call('run', { ...mcp, fingerprint: preview.fingerprint }), {
    code: 'bot/save-failed', message: 'The extension review history could not be saved.',
  })
  assert.equal((await f.call('preview', mcp)).history.length, 4)
})

test('invalid evidence, unsafe arbitrary fields, tool responses, and provider failures cannot create a report', async () => {
  const f = fixture()
  const { fingerprint } = await f.call('preview', bundle)
  const input = { ...bundle, fingerprint }
  for (const override of [
    { verdict: 'safe' },
    { findings: verdict.findings.map(row => ({ ...row, explanation: 'arbitrary model text' })) },
    { findings: verdict.findings.map(row => ({ ...row, evidence: ['unseen-fact'] })) },
    { findings: verdict.findings.map(row => ({ ...row, advice: 'unlisted-advice' })) },
  ]) {
    f.respond(() => answer({ ...verdict, ...override }))
    await assert.rejects(f.call('run', input), { code: 'bot/invalid-response' })
  }
  f.respond(async function* () { yield { type: 'tool-call-delta', index: 0, name: 'tool', argumentsDelta: '{}' } })
  await assert.rejects(f.call('run', input), { code: 'bot/invalid-response' })
  f.respond(async function* () { yield { type: 'text-delta', index: 0, text: 'x'.repeat(10000) } })
  await assert.rejects(f.call('run', input), { code: 'bot/invalid-response' })
  f.respond(() => { throw new Error('PRIVATE PROVIDER ERROR') })
  await assert.rejects(f.call('run', input), { code: 'bot/model-failed', message: 'The approval model could not complete this review.' })
  assert.deepEqual((await f.call('preview', bundle)).history, [])
})

test('a changing inventory or an abort during review prevents storing the report', async () => {
  const f = fixture()
  const first = await f.call('preview', bundle)
  f.respond(async function* () {
    f.item.enabled = false
    yield* answer()
  })
  await assert.rejects(f.call('run', { ...bundle, fingerprint: first.fingerprint }), { code: 'bot/stale' })
  const next = await f.call('preview', bundle)
  const cancel = new AbortController()
  f.respond(async function* () {
    cancel.abort()
    yield* answer()
  })
  await assert.rejects(f.call('run', { ...bundle, fingerprint: next.fingerprint }, { signal: cancel.signal }), { code: 'bot/cancelled' })
  assert.deepEqual((await f.call('preview', bundle)).history, [])
})

test('reviews stored custom DS Bot plugin and MCP rows without hydrating offered entries', async () => {
  const f = fixture()
  const dshId = 'dsh:private-dsh'
  const mcpId = 'mcp:private-stdio'
  f.state.plugins = {
    custom: {
      [dshId]: { id: dshId, kind: 'dsh', execution: 'sandboxed-ui', install: { spec: '/private/dsh-path' } },
      [mcpId]: {
        id: mcpId, kind: 'mcp', execution: 'trusted-worker', slot: 'browser',
        install: { mcp: { transport: 'stdio', command: 'private-command', env: { TOKEN: 'private-secret' } } },
      },
    },
    enabled: { [dshId]: true },
    slots: { browser: mcpId },
    snapshots: { 'mcp:offered-only': { id: 'mcp:offered-only', kind: 'mcp' } },
  }
  const customPlugin = await f.call('preview', { kind: 'plugin', id: dshId })
  assert.ok(customPlugin.facts.some(({ id, value }) => id === 'declared-execution-tier' && value === 'sandboxed-ui'))
  assert.doesNotMatch(customPlugin.payload, /private/)
  const customMcp = await f.call('preview', { kind: 'mcp', id: mcpId })
  assert.ok(customMcp.facts.some(({ id, value }) => id === 'transport' && value === 'stdio'))
  assert.ok(customMcp.facts.some(({ id, value }) => id === 'selected' && value === true))
  assert.doesNotMatch(customMcp.payload, /private/)
  await f.call('run', { kind: 'mcp', id: mcpId, fingerprint: customMcp.fingerprint })
  assert.doesNotMatch(JSON.stringify(f.sent), /private/)
  await assert.rejects(f.call('preview', { kind: 'mcp', id: 'mcp:offered-only' }), { code: 'bot/not-found' })
})

test('accepts standalone fenced JSON, supports reasoning-model budgets, and reviews installed registry MCP snapshots', async () => {
  const f = fixture()
  const { fingerprint } = await f.call('preview', bundle)
  f.respond(async function* () {
    for (let i = 0; i < 4200; i++) yield { type: 'reasoning-delta', index: 0, text: 'a' }
    yield { type: 'text-delta', index: 1, text: '```json\n' + JSON.stringify(verdict) + '\n```' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const ran = await f.call('run', { ...bundle, fingerprint })
  assert.equal(ran.report.verdict, verdict.verdict)
  assert.ok(f.sent[0].maxTokens >= 4096, `expected reasoning-safe maxTokens >= 4096, got ${f.sent[0].maxTokens}`)

  f.respond(async function* () {
    yield { type: 'text-delta', index: 0, text: 'Here is the report:\n```json\n' + JSON.stringify(verdict) + '\n```' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await assert.rejects(f.call('run', { ...bundle, fingerprint }), { code: 'bot/invalid-response' })

  const regId = 'mcp:playwright-mcp'
  f.state.plugins = {
    custom: {},
    enabled: { [regId]: true },
    slots: { browser: regId },
    snapshots: {
      [regId]: {
        id: regId, kind: 'mcp', execution: 'trusted-worker', slot: 'browser',
        install: { mcp: { transport: 'stdio', command: 'npx', args: ['-y', '@private/secret-mcp'] } },
      },
    },
  }
  const regPreview = await f.call('preview', { kind: 'mcp', id: regId })
  assert.ok(regPreview.facts.some(({ id, value }) => id === 'source' && value === 'registry-plugin'))
  assert.ok(regPreview.facts.some(({ id, value }) => id === 'transport' && value === 'stdio'))
  assert.ok(regPreview.facts.some(({ id, value }) => id === 'selected' && value === true))
  assert.ok(regPreview.facts.some(({ id, value }) => id === 'unpinned-spec' && value === false))
  assert.doesNotMatch(regPreview.payload, /secret-mcp|npx/)
})

test('does not double-count block-end reasoning, invalidates fingerprints on in-place config edits, and persists adviceCode only', async () => {
  const f = fixture()
  const longReasoning = 'r'.repeat(20000)
  const { fingerprint } = await f.call('preview', bundle)
  f.respond(async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    for (let i = 0; i < 20; i++) yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(1000) }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: longReasoning } }
    yield { type: 'block-start', index: 1, blockType: 'text' }
    const text = JSON.stringify(verdict)
    yield { type: 'text-delta', index: 1, text }
    yield { type: 'block-end', index: 1, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const ran = await f.call('run', { ...bundle, fingerprint })
  assert.equal(ran.report.verdict, verdict.verdict)
  assert.equal(ran.report.findings[0].adviceCode, 'check-permissions')
  assert.ok(typeof ran.report.findings[0].advice === 'string' && ran.report.findings[0].advice.length > 0)
  // Persisted history keeps only adviceCode, not duplicated English advice prose.
  const storedFinding = f.state.extensionReviews[0].report.findings[0]
  assert.equal(storedFinding.adviceCode, 'check-permissions')
  assert.equal('advice' in storedFinding, false)

  // Editing custom MCP command/args/env or custom dsh install.spec invalidates fingerprint without leaking values.
  const mcpId = 'mcp:custom-edit'
  f.state.plugins = {
    custom: {
      [mcpId]: {
        id: mcpId, kind: 'mcp', execution: 'trusted-worker',
        install: { mcp: { transport: 'stdio', packageSpec: '@acme/mcp@latest', command: 'npx', args: ['-y', '@acme/mcp@latest'] } },
      },
      'dsh:custom-edit': {
        id: 'dsh:custom-edit', kind: 'dsh', execution: 'sandboxed-ui',
        install: { spec: '@acme/dsh-ext@latest' },
      },
    },
    enabled: { [mcpId]: true, 'dsh:custom-edit': true },
    slots: {},
  }
  const mcpBefore = await f.call('preview', { kind: 'mcp', id: mcpId })
  assert.ok(mcpBefore.facts.some(({ id, value }) => id === 'unpinned-spec' && value === true))
  f.respond(() => answer())
  await f.call('run', { kind: 'mcp', id: mcpId, fingerprint: mcpBefore.fingerprint })
  f.state.plugins.custom[mcpId].install.mcp.args = ['-y', '@acme/mcp@latest', '--extra-secret']
  const mcpAfter = await f.call('preview', { kind: 'mcp', id: mcpId })
  assert.notEqual(mcpAfter.fingerprint, mcpBefore.fingerprint)
  assert.equal(mcpAfter.history[0].stale, true)
  assert.doesNotMatch(mcpAfter.payload, /extra-secret|@acme/)

  const dshBefore = await f.call('preview', { kind: 'plugin', id: 'dsh:custom-edit' })
  assert.ok(dshBefore.facts.some(({ id, value }) => id === 'unpinned-spec' && value === true))
  f.state.plugins.custom['dsh:custom-edit'].install.spec = '@acme/dsh-ext@1.2.3'
  const dshAfter = await f.call('preview', { kind: 'plugin', id: 'dsh:custom-edit' })
  assert.notEqual(dshAfter.fingerprint, dshBefore.fingerprint)
  assert.ok(dshAfter.facts.some(({ id, value }) => id === 'unpinned-spec' && value === false))

  // In-place connector edit without connectedAt bump still invalidates fingerprint.
  const connBefore = await f.call('preview', mcp)
  f.state.connectors[mcp.id].custom.args = ['-y', 'different-server']
  const connAfter = await f.call('preview', mcp)
  assert.notEqual(connAfter.fingerprint, connBefore.fingerprint)
  assert.doesNotMatch(connAfter.payload, /different-server/)
})

test('the live desktop channel saves and deletes a report durably and paired devices cannot use it', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-extension-review-'))
  const stateFile = join(home, 'state.json')
  writeFileSync(stateFile, JSON.stringify({
    version: 1, revision: 1, mainBotIds: [], prefs: { approvalModel: 'provider/approval' },
  }))
  const ctx = fakeContext({ services: {
    pluginManager: {
      listBundles: async () => [{ name: bundle.id, enabled: true, installed: true, version: '1.2.3' }],
    },
  } })
  ctx.llm.stream = () => answer()
  const rt = apply(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  for (const action of ['preview', 'run', 'delete']) {
    const endpoint = `extension-review-${action}`
    for (const kind of ['phone', 'browser']) {
      assert.equal(remoteAccessError({ deviceId: 'paired-test-device', kind }, endpoint)?.code, 'bot/refused')
    }
  }
  const preview = await rt.channelCall('extension-review-preview', bundle)
  assert.equal(preview.ok, true, JSON.stringify(preview))
  const result = await rt.channelCall('extension-review-run', { ...bundle, fingerprint: preview.value.fingerprint })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).extensionReviews[0].report.id, result.value.report.id)
  assert.equal((await rt.channelCall('extension-review-preview', bundle)).value.history[0].id, result.value.report.id)
  const deleted = await rt.channelCall('extension-review-delete', { ...bundle, reportId: result.value.report.id })
  assert.deepEqual(deleted.value, { deleted: true })
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).extensionReviews, [])
})
