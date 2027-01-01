// Adapted from @klarkxy/dsh-deep-view (Apache-2.0), dsh-plugins e8cff88.
const tones = new Set(['accent', 'success', 'warn', 'bad'])
const toneOf = (tone) => tone && tones.has(tone) ? tone : 'neutral'
const coordinate = (n) => n !== undefined && Number.isFinite(n) ? Math.min(16000, Math.max(-16000, n)) : 0

// Deterministic across server rendering and the browser. Keep long labels
// available in the accessible name, SVG title and selected-node details.
function textBox(text, size, limit) {
  const lines = []
  let line = ''
  let width = 0
  let widest = 0
  for (const char of text) {
    const advance = size * (char.codePointAt(0) > 255 ? 1.04 : /[il .,:|]/.test(char) ? .36 : /[MW@]/.test(char) ? .94 : .59)
    if (width + advance > limit || char === '\n') {
      if (lines.length) {
        if (width + size > limit) line = [...line].slice(0, -1).join('')
        line += '…'
        widest = limit
        break
      }
      lines.push(line.trim())
      widest = width
      line = ''
      width = 0
      if (char === '\n') continue
    }
    width += advance
    line += char
  }
  lines.push(line.trim())
  return { lines, width: Math.ceil(Math.max(widest, width)) }
}

export function flowGraph(view) {
  const ids = new Set()
  const nodes = []
  for (const item of Array.isArray(view.nodes) ? view.nodes : []) {
    if (!item?.id || typeof item.label !== 'string' || ids.has(item.id)) continue
    ids.add(item.id)
    const { lines, width } = textBox(item.label, 14, 156)
    // Coordinates refer to the top left of the 180 × 64 Dagre slot.
    nodes.push({ ...item, tone: toneOf(item.tone), lines, width: Math.min(180, Math.max(112, width + 36)),
      height: lines.length === 1 ? 50 : 62, x: coordinate(item.x) + 90, y: coordinate(item.y) + 32 })
  }
  const edges = []
  const edgeIds = new Set()
  let nextId = 0
  for (const item of Array.isArray(view.edges) ? view.edges : []) {
    if (!item || item.source === item.target || !ids.has(item.source) || !ids.has(item.target)) continue
    let id = item.id
    while (!id || edgeIds.has(id)) id = 'edge-' + nextId++
    edgeIds.add(id)
    edges.push({ ...item, id, tone: toneOf(item.tone),
      width: item.width && Number.isFinite(item.width) ? Math.min(6, Math.max(1, item.width)) : undefined })
  }
  const groups = (Array.isArray(view.groups) ? view.groups : []).flatMap(group => {
    const width = coordinate(group?.width)
    const height = coordinate(group?.height)
    return width > 0 && height > 0 ? [{ ...group, x: coordinate(group.x) + width / 2, y: coordinate(group.y) + height / 2, width, height }] : []
  })
  return { nodes, edges, groups, direction: view.direction ?? 'TB' }
}

const overlap = (a, b, margin) =>
  Math.abs(a.x - b.x) < (a.width + b.width) / 2 + margin && Math.abs(a.y - b.y) < (a.height + b.height) / 2 + margin
const segment = (a, b) => ({
  x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y),
})
const swap = (p) => ({ x: p.y, y: p.x })
const transpose = (b) => ({ ...swap(b), width: b.height, height: b.width })

// Work in the vertical direction, transposing horizontal connections. Try
// the central elbow first, then route around intervening ranks via a free lane.
function elbows(start, end, obstacles) {
  const turn = (start.y + end.y) / 2
  const simple = [start, { x: start.x, y: turn }, { x: end.x, y: turn }, end]
  const clear = (path) => path.every((p, i) =>
    i === 0 || !obstacles.some(box => overlap(segment(path[i - 1], p), box, 7)))
  if (clear(simple)) return simple
  const lead = Math.sign(end.y - start.y) * Math.min(18, Math.abs(end.y - start.y) / 3)
  const lanes = [start.x, end.x, ...obstacles.flatMap(b => [b.x - b.width / 2 - 16, b.x + b.width / 2 + 16])]
  const cost = (x) => Math.abs(x - start.x) + Math.abs(x - end.x)
  for (const x of lanes.sort((a, b) => cost(a) - cost(b))) {
    const path = [start, { x: start.x, y: start.y + lead }, { x, y: start.y + lead },
      { x, y: end.y - lead }, { x: end.x, y: end.y - lead }, end]
    if (clear(path)) return path
  }
  return simple
}

function simplify(points) {
  const out = []
  for (const p of points) {
    const a = out.at(-2)
    const b = out.at(-1)
    if (b && b.x === p.x && b.y === p.y) continue
    if (a && b && ((a.x === b.x && b.x === p.x) || (a.y === b.y && b.y === p.y))) out.pop()
    out.push(p)
  }
  return out
}

export function roundedPath(points) {
  const first = points[0]
  let d = 'M' + first.x + ',' + first.y
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1], b = points[i], c = points[i + 1]
    const r = Math.min(7, Math.hypot(a.x - b.x, a.y - b.y) / 2, Math.hypot(c.x - b.x, c.y - b.y) / 2)
    const toward = (p) => (b.x + Math.sign(p.x - b.x) * r) + ',' + (b.y + Math.sign(p.y - b.y) * r)
    d += ' L' + toward(a) + ' Q' + b.x + ',' + b.y + ' ' + toward(c)
  }
  return d + ' L' + points.at(-1).x + ',' + points.at(-1).y
}

function placeLabel(label, points, occupied) {
  const { width, lines } = textBox(label, 12, 134)
  const sections = points.slice(1).map((p, i) => segment(points[i], p))
  sections.sort((a, b) => b.width + b.height - a.width - a.height)
  const box = { width: width + 10, height: lines.length * 16 + 4, lines }
  for (const { x, y, width: w } of sections) {
    const offset = w ? box.height / 2 + 4 : box.width / 2 + 6
    for (const shift of [offset, -offset, 0]) {
      const candidate = { ...box, x: w ? x : x + shift, y: w ? y - shift : y }
      if (!occupied.some(b => overlap(candidate, b, 3))) return candidate
    }
  }
  return { ...box, x: sections[0].x, y: sections[0].y }
}

export function routeDiagram(graph, moved = new Map()) {
  const nodes = graph.nodes.map(node => ({ ...node, ...moved.get(node.id) }))
  const byId = new Map(nodes.map(node => [node.id, node]))
  const occupied = [...nodes]
  const ports = new Map()
  const connections = graph.edges.map(edge => {
    const a = byId.get(edge.source), b = byId.get(edge.target)
    const across = Math.abs(a.x - b.x) >= (a.width + b.width) / 2 + 12
    const horizontal = (across && graph.direction === 'LR') || Math.abs(a.y - b.y) < (a.height + b.height) / 2 + 12
    const start = horizontal ? transpose(a) : a
    const end = horizontal ? transpose(b) : b
    const sign = end.y >= start.y ? 1 : -1
    const port = (id, side, cross) => {
      const key = id + (horizontal ? ':x' : ':y') + side
      const list = ports.get(key) ?? []
      list.push({ edge, cross })
      ports.set(key, list)
      return list
    }
    return { edge, a, b, start, end, sign, horizontal, from: port(a.id, sign, end.x), to: port(b.id, -sign, start.x) }
  })
  for (const list of ports.values()) list.sort((a, b) => a.cross - b.cross)
  const edges = connections.map(({ edge, a, b, start, end, sign, horizontal, from, to }) => {
    const anchor = (node, side, list) => ({
      x: node.x + node.width * ((list.findIndex(entry => entry.edge === edge) + 1) / (list.length + 1) - .5),
      y: node.y + side * (node.height / 2 + 1),
    })
    const obstacles = nodes.filter(node => node !== a && node !== b)
    const route = elbows(anchor(start, sign, from), anchor(end, -sign, to), horizontal ? obstacles.map(transpose) : obstacles)
    const points = simplify(horizontal ? route.map(swap) : route)
    if (points.length < 2) return { edge, points, path: '' }
    const label = typeof edge.label === 'string' && edge.label ? placeLabel(edge.label, points, occupied) : undefined
    if (label) occupied.push(label)
    return { edge, points, path: roundedPath(points), label }
  })
  const boxes = [...occupied, ...graph.groups, ...edges.flatMap(link => link.points.map(p => ({ ...p, width: 0, height: 0 })))]
  const bounds = (axis, size) => {
    if (!boxes.length) return [0, 1]
    const low = Math.min(...boxes.map(b => b[axis] - b[size] / 2)) - 14
    return [low, Math.max(...boxes.map(b => b[axis] + b[size] / 2)) + 14 - low]
  }
  const [x, width] = bounds('x', 'width')
  const [y, height] = bounds('y', 'height')
  return { nodes, edges, bounds: { x, y, width, height } }
}

// A list is lossless only for a single directed path. Model array order can
// differ from traversal order, and a separate cycle can have just one root.
export function flowSteps({ nodes, edges, groups }) {
  if (groups.length || nodes.length < 2 || edges.length !== nodes.length - 1) return null
  const byId = new Map(nodes.map(node => [node.id, node]))
  const incoming = new Set()
  const outgoing = new Map()
  for (const edge of edges) {
    if (incoming.has(edge.target) || outgoing.has(edge.source)) return null
    incoming.add(edge.target)
    outgoing.set(edge.source, edge)
  }
  const steps = []
  let node = nodes.find(item => !incoming.has(item.id))
  while (node) {
    const edge = outgoing.get(node.id)
    steps.push({ node, edge })
    node = edge ? byId.get(edge.target) : undefined
  }
  return steps.length === nodes.length ? steps : null
}

// Keep spatial layouts and explicitly styled connections visible initially.
export function preferDiagram(steps) {
  const first = steps[0].node
  return (!steps.every(({ node }) => node.x === first.x)
    && !steps.every(({ node }) => node.y === first.y))
    || steps.some(({ edge }) => edge && ((edge.flow ?? 'none') !== 'none' || (edge.style ?? 'solid') !== 'solid' || (edge.width ?? 2) !== 2))
}
