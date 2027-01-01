import test from 'node:test'
import assert from 'node:assert/strict'
import { checkShownView, validateViewAnswer } from '../src/deep-view/core.js'
import { flowGraph, flowSteps, preferDiagram, routeDiagram } from '../src/deep-view/flow-diagram.js'

const nodes = ['a', 'b', 'c', 'd'].map(id => ({ id, label: id.toUpperCase() }))
const edges = ['ab', 'bc', 'cd'].map(([from, to]) => ({ from, to }))
test('flow graph preserves duplicate connections and a short second line before truncation', () => {
  const graph = flowGraph({
    nodes: [{ id: 'a', label: 'First\nLast\nMore' }, ...nodes],
    edges: ['edge-0', 'edge-0', undefined].map(id => ({ id, source: 'a', target: 'b' })),
  })
  assert.deepEqual(graph.nodes[0].lines, ['First', 'Last…'])
  assert.equal(new Set(graph.edges.map(edge => edge.id)).size, 3)
})

function flow(extra = {}) {
  const result = checkShownView('Flow', { type: 'flow', id: 'stage', nodes, edges, ...extra })
  assert.equal(result.error, undefined)
  return result.view
}

test('a linear flow follows edges instead of declaration order and defaults to vertical layout', () => {
  const view = flow({ nodes: nodes.toReversed() })
  const graph = flowGraph(view)
  const steps = flowSteps(graph)
  assert.deepEqual(steps.map(step => step.node.id), ['a', 'b', 'c', 'd'])
  assert.equal(preferDiagram(steps), false)
  assert.equal(new Set(graph.nodes.map(node => node.x)).size, 1)
  assert.ok(steps[0].node.y < steps[1].node.y)
  const horizontal = flow({ direction: 'LR' })
  assert.equal(new Set(horizontal.nodes.map(node => node.y)).size, 1)
  assert.ok(horizontal.nodes[0].x < horizontal.nodes[1].x)
  const explicit = flow({ nodes: nodes.map((n, i) => ({ ...n, x: 50 * i, y: 120 * i })) })
  assert.equal(explicit.nodes[2].x, 100)
  assert.equal(preferDiagram(flowSteps(flowGraph(explicit))), true)
  const styled = flow({ edges: edges.map(edge => ({ ...edge, style: 'dashed' })) })
  assert.equal(preferDiagram(flowSteps(flowGraph(styled))), true)
})

test('forks, joins, cycles, disconnected components and groups stay diagrams', () => {
  for (const links of [['ab', 'ac', 'bd'], ['ab', 'bc', 'dc'], ['ab', 'cd', 'dc'], ['ab', 'bc', 'ca'], ['ab', 'cd']]) {
    const view = flow({ edges: links.map(([from, to]) => ({ from, to })) })
    assert.equal(flowSteps(flowGraph(view)), null)
  }
  const graph = flowGraph(flow({ groups: [{ id: 'pair', label: 'Pair', nodes: ['a', 'b'] }] }))
  assert.equal(flowSteps(graph), null)
  assert.equal(graph.groups[0].label, 'Pair')
})

test('SVG paths route around intervening nodes, respond to drags and keep the original view intact', () => {
  const view = flow({ nodes: nodes.map((n, i) => ({ ...n, x: 0, y: 124 * i })),
    edges: [{ from: 'a', to: 'd', label: 'jump' }] })
  const graph = flowGraph(view)
  const original = structuredClone(graph)
  const { bounds, edges: [link] } = routeDiagram(graph)
  assert.ok(link.points.some(p => Math.abs(p.x - graph.nodes[1].x) > graph.nodes[1].width / 2))
  assert.deepEqual(link.label.lines, ['jump'])
  assert.ok(link.points.every(p => p.x >= bounds.x && p.x <= bounds.x + bounds.width))
  const moved = routeDiagram(graph, new Map([['a', { x: -220, y: 20 }]]))
  assert.notEqual(moved.edges[0].path, link.path)
  assert.doesNotMatch(moved.edges[0].path, /NaN|Infinity/)
  assert.deepEqual(graph, original)
})

test('selection remains a node id for submit and replay', () => {
  const view = { type: 'stack', children: [flow(), { type: 'submit', id: 'send', label: 'Send' }] }
  const result = validateViewAnswer(view, 'send', { inputs: { stage: 'c' } })
  assert.equal(result.inputs.stage, 'c')
  assert.match(validateViewAnswer(view, 'send', { inputs: { stage: 'missing' } }).error, /stage/)
})
