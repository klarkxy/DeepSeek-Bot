import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { createTeamPull } from '../../ds-bot/src/client/team-core/pull.js'
import { createTeamStore } from '../../ds-bot/src/client/team-core/store.js'
import { importTeam } from '../src/import.mjs'
import { createHttpHostTransport } from '../ui/src/api.js'
import {
  createHostRegistry,
  formatCompositeHostId,
  parseCompositeHostId,
  stripHostPrefixFromPayload,
} from '../ui/src/host-registry.js'

describe('HostRegistry unified root terminal & composite ID routing', () => {
  test('formats, parses, strips <hostPath>:<id> across scalar/array fields, and rejects cross-host payloads', () => {
    assert.equal(formatCompositeHostId('root', 'chief'), 'chief')
    assert.equal(formatCompositeHostId('root/r_mid/r_leaf', 'chief'), 'root/r_mid/r_leaf:chief')

    assert.deepEqual(parseCompositeHostId('chief'), {
      hostPath: 'root',
      isRemote: false,
      bareId: 'chief',
      compositeId: 'chief',
    })
    assert.deepEqual(parseCompositeHostId('root/r_mid/r_leaf:chief'), {
      hostPath: 'root/r_mid/r_leaf',
      isRemote: true,
      bareId: 'chief',
      compositeId: 'root/r_mid/r_leaf:chief',
    })

    const stripped = stripHostPrefixFromPayload({
      id: 'root/r_leaf:ops-room',
      members: ['root/r_leaf:ops-bot', 'root/r_leaf:qa-bot'],
      add: ['root/r_leaf:extra-bot'],
      remove: ['root/r_leaf:old-bot'],
      text: 'Status report',
    })
    assert.equal(stripped.hostPath, 'root/r_leaf')
    assert.deepEqual(stripped.strippedPayload, {
      id: 'ops-room',
      members: ['ops-bot', 'qa-bot'],
      add: ['extra-bot'],
      remove: ['old-bot'],
      text: 'Status report',
    })

    const exchangeStripped = stripHostPrefixFromPayload({
      a: 'root/r_leaf:bot1',
      b: 'root/r_leaf:bot2',
      parentSessionId: 'root/r_leaf:sess1',
    })
    assert.equal(exchangeStripped.hostPath, 'root/r_leaf')
    assert.deepEqual(exchangeStripped.strippedPayload, {
      a: 'bot1',
      b: 'bot2',
      parentSessionId: 'sess1',
    })

    assert.throws(
      () => stripHostPrefixFromPayload({
        id: 'root/r_hostA:room1',
        members: ['root/r_hostA:bot1', 'root/r_hostB:bot2'],
      }),
      /Cross-host payload targets multiple machines/,
    )
  })

  test('renders multi-host grouped sidebar ONLY on root hosts, folds virtual sections locally, and falls back only on transport errors', async () => {
    const calls = []
    let mockTopology = { mode: 'adopted', routeId: 'r_leaf', hosts: [] }
    const localState = {
      revision: 1,
      hostName: 'MacStudio',
      bots: [{ id: 'chief', sessionId: 'chief', name: 'Chief' }],
      rooms: [{ id: 'hq', name: 'HQ', named: true, members: ['chief'] }],
      sections: [],
    }

    const localTransport = createHttpHostTransport({
      callFn: async (endpoint, payload) => {
        calls.push({ endpoint, payload })
        if (endpoint === 'state') return localState
        if (endpoint === 'tree-topology') return mockTopology
        if (endpoint === 'tree-rpc') return { routedTo: payload.path, remoteEndpoint: payload.endpoint, remotePayload: payload.payload }
        if (endpoint === 'section-save') throw new Error('Unknown section')
        return { localEndpoint: endpoint, localPayload: payload }
      },
    })
    const registry = createHostRegistry({ localTransport })

    // 1. Non-root (adopted/standalone) terminals show ONLY their own local team!
    const nonRootState = await registry.call('state', {})
    assert.equal(nonRootState.bots.length, 1)
    assert.equal(nonRootState.sections.length, 0)

    // 2. Root host merges local + remote machines into host-grouped sections with online & ◌ relay / ● direct badges
    mockTopology = {
      mode: 'root',
      routeId: 'root',
      hosts: [
        {
          routeId: 'r_leaf',
          path: ['root', 'r_leaf'],
          pathKey: 'root/r_leaf',
          hostName: 'TokyoVPS',
          online: true,
          transport: 'relay',
          bots: [{ id: 'worker', sessionId: 'worker-s1', name: 'Worker' }],
          rooms: [{ id: 'ops', name: 'OpsRoom', named: true, members: ['worker'] }],
        },
      ],
    }

    const rootMerged = await registry.call('state', {})
    assert.equal(rootMerged.bots.length, 2)
    assert.equal(rootMerged.bots[1].id, 'root/r_leaf:worker')
    assert.equal(rootMerged.rooms[1].id, 'root/r_leaf:ops')
    assert.deepEqual(rootMerged.rooms[1].members, ['root/r_leaf:worker'])
    assert.equal(rootMerged.sections.some(s => s.id === 'tree-host:root' && s.name === 'MacStudio · ● local'), true)
    assert.equal(rootMerged.sections.some(s => s.id === 'tree-host:root/r_leaf' && s.name.includes('◌ relay')), true)

    // Virtual `tree-host:*` section fold stays client-side without hitting local `Unknown section`
    const folded = await registry.call('section-save', { id: 'tree-host:root/r_leaf', collapsed: true })
    assert.deepEqual(folded, { id: 'tree-host:root/r_leaf', collapsed: true })
    const afterFoldState = await registry.call('state', {})
    assert.equal(afterFoldState.sections.find(s => s.id === 'tree-host:root/r_leaf')?.collapsed, true)

    // 3. Action on composite ID strips `<hostPath>:` and routes via `tree-rpc`
    const relayCall = await registry.call('send', { sessionId: 'root/r_leaf:worker', text: 'deploy' })
    assert.deepEqual(relayCall, {
      routedTo: 'root/r_leaf',
      remoteEndpoint: 'send',
      remotePayload: { sessionId: 'worker', text: 'deploy' },
    })

    // 4. Direct upgraded transport propagates business errors without duplicate send, and falls back to relay on transport drop
    let directMode = 'ok'
    registry.registerDirectHostTransport('root/r_leaf', {
      call: async (ep, pl) => {
        if (directMode === 'business_error') {
          throw Object.assign(new Error('Bot name already exists'), { code: 'bot/invalid' })
        }
        if (directMode === 'drop') {
          throw Object.assign(new Error('Direct socket dropped'), { code: 'TRANSPORT_CLOSED' })
        }
        return { via: 'direct', ep, pl }
      },
    })
    const upgradedState = await registry.call('state', {})
    assert.equal(upgradedState.sections.some(s => s.id === 'tree-host:root/r_leaf' && s.name.includes('● direct')), true)

    const directRes = await registry.call('update-bot', { id: 'root/r_leaf:worker', name: 'FastWorker' })
    assert.deepEqual(directRes, { via: 'direct', ep: 'update-bot', pl: { id: 'worker', name: 'FastWorker' } })

    directMode = 'business_error'
    await assert.rejects(
      () => registry.call('update-bot', { id: 'root/r_leaf:worker', name: 'BadName' }),
      err => err?.code === 'bot/invalid',
    )

    directMode = 'drop'
    const fallbackRes = await registry.call('update-bot', { id: 'root/r_leaf:worker', name: 'FallbackWorker' })
    assert.equal(fallbackRes.routedTo, 'root/r_leaf')
    assert.equal(fallbackRes.remotePayload.id, 'worker')
  })

  test('propagates remote topology & direct-upgrade updates through createTeamPull even when local state returns unchanged: true', async () => {
    let hosts = [
      {
        pathKey: 'root/r_leaf',
        routeId: 'r_leaf',
        hostName: 'TokyoVPS',
        online: true,
        transport: 'relay',
        bots: [{ id: 'worker', name: 'Worker' }],
        rooms: [],
      },
    ]
    const rawCall = async (ep, body = {}) => {
      if (ep === 'tree-topology') return { mode: 'root', routeId: 'root', hosts }
      if (body.since === 1) return { revision: 1, unchanged: true, liveKey: 'v1' }
      return {
        revision: 1,
        hostName: 'RootBox',
        modelsKey: 'm1',
        liveKey: 'v1',
        mainBotId: 'main',
        bots: [{ id: 'main', name: 'Main', main: true }],
        rooms: [],
        sections: [],
      }
    }
    const reg = createHostRegistry({ localTransport: { call: rawCall } })
    const store = createTeamStore({ storage: null })
    const tp = createTeamPull({ store, storage: null, call: (ep, b, s) => reg.call(ep, b, s) })

    await tp.pull()
    assert.deepEqual(store.roster.getSnapshot().sections.map(s => s.name), ['RootBox · ● local', 'TokyoVPS · ◌ relay'])
    assert.deepEqual(store.roster.getSnapshot().bots.map(b => b.id), ['main', 'root/r_leaf:worker'])

    // Subsequent pull with NO changes returns false cleanly
    assert.equal(await tp.pull(), false)

    // Remote topology changes (relay -> direct + new Bot + second machine) while local revision stays 1 (`unchanged: true`)
    hosts = [
      {
        pathKey: 'root/r_leaf',
        routeId: 'r_leaf',
        hostName: 'TokyoVPS',
        online: true,
        transport: 'direct',
        bots: [{ id: 'worker', name: 'Worker' }, { id: 'coder', name: 'Coder' }],
        rooms: [],
      },
      {
        pathKey: 'root/r_nas',
        routeId: 'r_nas',
        hostName: 'HomeNAS',
        online: true,
        transport: 'direct',
        bots: [{ id: 'backup', name: 'Backup' }],
        rooms: [],
      },
    ]
    const changed = await tp.pull()
    assert.equal(changed, true)
    assert.deepEqual(
      store.roster.getSnapshot().sections.map(s => s.name),
      ['RootBox · ● local', 'TokyoVPS · ● direct', 'HomeNAS · ● direct'],
    )
    assert.deepEqual(
      store.roster.getSnapshot().bots.map(b => b.id),
      ['main', 'root/r_leaf:worker', 'root/r_leaf:coder', 'root/r_nas:backup'],
    )
  })

  test('importTeam leaves tree.json, tree-root.key, and tree-local.json behind so unique root keys are never cloned across DSH_HOME', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dsb-import-tree-exclude-'))
    try {
      const fromHome = join(tmp, 'from')
      const toHome = join(tmp, 'to')
      const wsDir = join(tmp, 'ws')
      mkdirSync(join(fromHome, 'bot'), { recursive: true })
      mkdirSync(join(fromHome, 'profiles', 'web'), { recursive: true })
      writeFileSync(join(fromHome, 'profiles', 'web', 'package.json'), '{"name":"web"}')
      writeFileSync(join(fromHome, 'bot', 'state.json'), JSON.stringify({
        version: 1,
        mainBotIds: ['chief'],
        bots: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief', createdAt: 1 } },
        rooms: {},
      }))
      writeFileSync(join(fromHome, 'bot', 'tree.json'), '{"mode":"root","rootVault":{"nonExportable":true}}')
      writeFileSync(join(fromHome, 'bot', 'tree-root.key'), 'super-secret-wrapping-key-0123456789')
      writeFileSync(join(fromHome, 'bot', 'tree-local.json'), '{"token":"ephemeral"}')

      await importTeam({ from: fromHome, to: toHome, workspace: wsDir, skipWork: true })
      assert.equal(existsSync(join(toHome, 'bot', 'state.json')), true)
      assert.equal(existsSync(join(toHome, 'bot', 'tree.json')), false, 'tree.json must never be cloned during team import')
      assert.equal(existsSync(join(toHome, 'bot', 'tree-root.key')), false, 'tree-root.key must never be cloned during team import')
      assert.equal(existsSync(join(toHome, 'bot', 'tree-local.json')), false, 'tree-local.json must never be cloned during team import')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
