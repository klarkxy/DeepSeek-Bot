import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createHttpHostTransport } from '../ui/src/api.js'
import {
  createHostRegistry,
  formatCompositeHostId,
  parseCompositeHostId,
  stripHostPrefixFromPayload,
} from '../ui/src/host-registry.js'

describe('HostRegistry unified root terminal & composite ID routing', () => {
  test('formats, parses, and strips <hostPath>:<id> composite IDs so remote hosts stay unaware', () => {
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
      id: 'root/r_leaf:ops-bot',
      members: ['root/r_leaf:ops-bot', 'root/r_leaf:qa-bot'],
      text: 'Status report',
    })
    assert.equal(stripped.hostPath, 'root/r_leaf')
    assert.deepEqual(stripped.strippedPayload, {
      id: 'ops-bot',
      members: ['ops-bot', 'qa-bot'],
      text: 'Status report',
    })
  })

  test('renders multi-host grouped sidebar ONLY on root hosts and routes remote calls via tree-rpc or direct upgrade', async () => {
    const calls = []
    let mockTopology = { mode: 'adopted', routeId: 'r_leaf', hosts: [] }
    const localState = {
      hostName: 'MacStudio',
      bots: [{ id: 'chief', sessionId: 'chief', name: 'Chief' }],
      rooms: [{ id: 'hq', name: 'HQ', members: ['chief'] }],
      sections: [],
    }

    const localTransport = createHttpHostTransport({
      callFn: async (endpoint, payload) => {
        calls.push({ endpoint, payload })
        if (endpoint === 'state') return localState
        if (endpoint === 'tree-topology') return mockTopology
        if (endpoint === 'tree-rpc') return { routedTo: payload.path, remoteEndpoint: payload.endpoint, remotePayload: payload.payload }
        return { localEndpoint: endpoint, localPayload: payload }
      },
    })
    const registry = createHostRegistry({ localTransport })

    // 1. Non-root (adopted/standalone) terminals show ONLY their own local team!
    const nonRootState = await registry.call('state', {})
    assert.equal(nonRootState.bots.length, 1)
    assert.equal(nonRootState.sections.length, 0)

    // 2. Root host merges local + remote machines into host-grouped sections with online & relay/direct badges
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
          rooms: [{ id: 'ops', name: 'OpsRoom', members: ['worker'] }],
        },
      ],
    }

    const rootMerged = await registry.call('state', {})
    assert.equal(rootMerged.bots.length, 2)
    assert.equal(rootMerged.bots[1].id, 'root/r_leaf:worker')
    assert.equal(rootMerged.rooms[1].id, 'root/r_leaf:ops')
    assert.deepEqual(rootMerged.rooms[1].members, ['root/r_leaf:worker'])
    assert.equal(rootMerged.sections.some(s => s.id === 'tree-host:root/r_leaf' && s.name.includes('● relay')), true)

    // 3. Action on composite ID strips `<hostPath>:` and routes via `tree-rpc`
    const relayCall = await registry.call('send', { id: 'root/r_leaf:worker', text: 'deploy' })
    assert.deepEqual(relayCall, {
      routedTo: 'root/r_leaf',
      remoteEndpoint: 'send',
      remotePayload: { id: 'worker', text: 'deploy' },
    })

    // 4. Direct upgraded transport hot-swaps transparently and falls back seamlessly to relay on error!
    let failDirect = false
    registry.registerDirectHostTransport('root/r_leaf', {
      call: async (ep, pl) => {
        if (failDirect) throw new Error('direct socket dropped')
        return { via: 'direct', ep, pl }
      },
    })
    const upgradedState = await registry.call('state', {})
    assert.equal(upgradedState.sections.some(s => s.id === 'tree-host:root/r_leaf' && s.name.includes('● direct')), true)

    const directRes = await registry.call('update-bot', { id: 'root/r_leaf:worker', name: 'FastWorker' })
    assert.deepEqual(directRes, { via: 'direct', ep: 'update-bot', pl: { id: 'worker', name: 'FastWorker' } })

    failDirect = true
    const fallbackRes = await registry.call('update-bot', { id: 'root/r_leaf:worker', name: 'FallbackWorker' })
    assert.equal(fallbackRes.routedTo, 'root/r_leaf')
    assert.equal(fallbackRes.remotePayload.id, 'worker')
  })
})
