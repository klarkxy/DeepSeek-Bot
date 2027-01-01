// Adapted from @klarkxy/dsh-deep-view (Apache-2.0), dsh-plugins e8cff88.
import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { AskButton } from './ask.jsx'
import { flowGraph, routeDiagram, flowSteps, preferDiagram } from '../flow-diagram.js'
import { DvuiRoot, english, LineIcon } from './ui.jsx'

export function FlowView({ node, lookup, setInput, t = english, editable = true, ask, Dialog }) {
  const graph = useMemo(() => flowGraph(node), [node.nodes, node.edges, node.groups, node.direction])
  const steps = useMemo(() => flowSteps(graph), [graph])
  const [diagram, setDiagram] = useState()
  const showDiagram = !steps || (diagram ?? preferDiagram(steps))
  const graphLabel = typeof node.label === 'string' && node.label || t('Node graph')
  const marker = useId()
  const bind = node.id
  const value = (() => { try { return bind ? lookup(bind) : '' } catch { return '' } })()
  const external = typeof value === 'string' ? value : ''
  const [picked, setPicked] = useState(external)
  const [inspected, setInspected] = useState()
  const [hover, setHover] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [moved, setMoved] = useState(() => new Map())
  const fixed = useRef(undefined)
  const drag = useRef(null)
  const suppressClick = useRef(false)
  const select = (id) => {
    if (!editable) { setInspected(id); return }
    setPicked(id)
    if (bind) setInput(bind, id)
  }
  useEffect(() => {
    setPicked(external)
    setInspected(undefined)
  }, [external, bind, editable])
  const cancelDrag = () => {
    drag.current = null
    fixed.current = undefined
    // A patched graph can retain the captured node. Ignore the synthetic click
    // on release until the next pointerdown starts a new gesture.
  }
  // Recompiled fences can supply equivalent arrays on every input change.
  const graphKey = useMemo(() => JSON.stringify(graph), [graph])
  useEffect(() => {
    setMoved(prev => prev.size ? new Map() : prev)
    setHover('')
    setInspected(undefined)
    cancelDrag()
  }, [graphKey, bind])
  useEffect(() => {
    if (editable && picked && !graph.nodes.some(item => item.id === picked)) select('')
  }, [graph, picked, editable])
  useEffect(() => {
    if (expanded && !showDiagram) close()
  }, [expanded, showDiagram])
  const active = editable ? picked : inspected ?? picked
  const selected = graph.nodes.find(item => item.id === active)
  const focus = hover || selected?.id
  const related = new Set([focus])
  for (const edge of graph.edges) {
    if (focus === edge.source) related.add(edge.target)
    if (focus === edge.target) related.add(edge.source)
  }

  const layout = useMemo(() => showDiagram ? routeDiagram(graph, moved) : undefined, [graph, moved, showDiagram])
  const bounds = layout?.bounds
  const startDrag = (event, item) => {
    suppressClick.current = false
    if (drag.current || !editable || event.button !== 0 || event.pointerType === 'touch') return
    const scale = event.currentTarget.getScreenCTM?.()?.a
    if (!scale) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { id: item.id, pointer: event.pointerId, scale, origin: item,
      start: { x: event.clientX, y: event.clientY }, moved: false }
  }
  // Pointer capture keeps the drag local to this SVG. The viewport stays
  // fixed during the gesture so moving an outside node cannot chase the mouse.
  const move = (event) => {
    const d = drag.current
    if (!d || d.pointer !== event.pointerId || !bounds) return
    const dx = event.clientX - d.start.x, dy = event.clientY - d.start.y
    if (!d.moved && Math.hypot(dx, dy) < 4) return
    if (!d.moved) fixed.current = bounds
    d.moved = true
    suppressClick.current = true
    const position = { x: d.origin.x + dx / d.scale, y: d.origin.y + dy / d.scale }
    setMoved(previous => new Map(previous).set(d.id, position))
  }
  const stop = event => {
    if (event.pointerId !== drag.current?.pointer) return
    if (drag.current?.moved) setMoved(previous => new Map(previous))
    drag.current = null
    fixed.current = undefined
  }
  const changeMode = (next) => {
    cancelDrag()
    setDiagram(next)
    setHover('')
    setInspected(undefined)
  }
  function close() {
    cancelDrag()
    setExpanded(false)
    setZoom(1)
    setHover('')
  }
  const frame = drag.current?.moved && fixed.current ? fixed.current : bounds
  const drawing = layout && frame && <>
    <div className="dvui-flow-scroll">
      <svg className="dvui-flow-svg" role="group" aria-label={graphLabel}
        viewBox={[frame.x, frame.y, frame.width, frame.height].join(' ')}
        style={{ width: Math.min(16000, frame.width * zoom), maxWidth: expanded ? 'none' : '100%',
          minWidth: !expanded ? Math.min(6000, frame.width * .8) : undefined }}
        onClick={event => { if (event.target === event.currentTarget && active) select('') }}>
        {graph.groups.map(group => <g key={group.id} className="dvui-flow-group">
          <rect x={group.x - group.width / 2} y={group.y - group.height / 2} width={group.width} height={group.height} rx={16} />
          <text x={group.x - group.width / 2 + 14} y={group.y - group.height / 2 + 22}>{group.label}</text>
        </g>)}
        {layout.edges.map(({ edge, path, label }, index) => {
          const moving = edge.flow === 'forward' || edge.flow === 'reverse'
          const dash = edge.style === 'dotted' ? '2 5' : edge.style === 'dashed' || moving ? '6 5' : undefined
          const arrow = marker + '-' + index
          return <g key={edge.id} className="dvui-flow-edge" data-tone={edge.tone}
            data-dim={!!focus && focus !== edge.source && focus !== edge.target || undefined}>
            <defs><marker id={arrow} markerWidth="9" markerHeight="9" refX="8" refY="4.5"
              orient="auto" markerUnits="userSpaceOnUse">
              <path d="M1 1 L8 4.5 L1 8" stroke="currentColor" strokeWidth={1.4} fill="none" strokeLinecap="round" />
            </marker></defs>
            <path className="dvui-flow-link" data-motion={moving ? edge.flow : undefined} d={path}
              stroke="currentColor" strokeWidth={edge.width ?? 1.35} strokeDasharray={dash}
              strokeLinecap="round" fill="none" markerEnd={'url(#' + arrow + ')'} />
            {label && <g className="dvui-flow-edge-label">
              <title>{edge.label}</title>
              <rect x={label.x - label.width / 2} y={label.y - label.height / 2} width={label.width} height={label.height} rx={4} />
              <text textAnchor="middle">{label.lines.map((line, i) =>
                <tspan key={i} x={label.x} y={label.y + 4 + 16 * (i - (label.lines.length - 1) / 2)}>{line}</tspan>)}</text>
            </g>}
          </g>
        })}
        {layout.nodes.map(item => {
          const { id, x, y, width, height, lines, label } = item
          const toggle = () => select(id === active ? '' : id)
          return <g key={id} className="dvui-flow-node" data-id={id} data-tone={item.tone}
            transform={'translate(' + x + ' ' + y + ')'} role="button" tabIndex={0}
            aria-label={label} aria-pressed={id === active} data-emphasis={item.emphasis || undefined}
            data-dim={!!focus && !related.has(id) || undefined}
            onPointerEnter={event => { if (event.pointerType !== 'touch') setHover(id) }}
            onPointerLeave={() => setHover('')}
            onPointerDown={event => startDrag(event, item)} onPointerMove={move}
            onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={stop}
            onClick={() => { if (!suppressClick.current) toggle() }}
            onKeyDown={event => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                if (!event.repeat) toggle()
              }
            }}>
            <title>{label}</title>
            <rect x={-width / 2} y={-height / 2} width={width} height={height} rx={14} />
            <text textAnchor="middle">{lines.map((line, i) =>
              <tspan key={i} x={0} y={5 + 19 * (i - (lines.length - 1) / 2)}>{line}</tspan>)}</text>
          </g>
        })}
      </svg>
    </div>
    <div aria-live="polite">
      {selected && <div className="dvui-flow-selection">
        <span className="dvui-flow-detail" data-tone={selected.tone}>
          <strong className="dvui-flow-detail-label">{selected.label}</strong>
          {selected.detail && <span className="dvui-flow-detail-text">{selected.detail}</span>}
        </span>
        <AskButton ask={ask && expanded ? element => { close(); ask(element) } : ask}
          element={{ label: selected.label, detail: selected.detail ?? '' }} t={t} />
      </div>}
    </div>
  </>
  return <div className="dvui-flow" data-steps={!showDiagram || undefined}>
    <div className="dvui-flow-head">
      {steps && <button className="dvui-icon-action dvui-flow-mode" type="button"
        aria-label={t(showDiagram ? 'Steps' : 'Node graph')} title={t(showDiagram ? 'Steps' : 'Node graph')}
        onClick={() => changeMode(!showDiagram)}>
        <LineIcon paths={showDiagram
          ? ['M3 5h1m3 0h10M3 10h1m3 0h10M3 15h1m3 0h10']
          : ['M7 2h6v5H7zM10 7v3m-6 3v-3h12v3M1 13h6v5H1zM13 13h6v5h-6z']} />
      </button>}
      {showDiagram && Dialog && <button className="dvui-icon-action dvui-flow-expand" type="button" aria-label={t('Expand')} onClick={() => setExpanded(true)}>
        <LineIcon paths={['M3 8V3h5M12 3h5v5M17 12v5h-5M8 17H3v-5']} />
      </button>}
    </div>
    {!showDiagram && steps
      ? <FlowSteps key={bind} steps={steps} selected={active} onSelect={select} editable={editable} ask={ask} t={t} />
      : <div className="dvui-flow-canvas">
        {expanded ? <Dialog portal focusTrap size="xl" label={graphLabel} onClose={close}>
          <DvuiRoot className="dvui-flow-dialog">
            <div className="dvui-flow-head">
              <button type="button" className="dvui-icon-action" aria-label={t('Zoom out')} disabled={zoom <= .5} onClick={() => setZoom(zoom - .25)}>−</button>
              <span>{Math.round(zoom * 100)}%</span>
              <button type="button" className="dvui-icon-action" aria-label={t('Zoom in')} disabled={zoom >= 3} onClick={() => setZoom(zoom + .25)}>+</button>
              <button type="button" className="dvui-icon-action dvui-flow-expand" aria-label={t('Collapse')} onClick={close}>
                <LineIcon paths={['M5 5l10 10M5 15L15 5']} />
              </button>
            </div>
            {drawing}
          </DvuiRoot>
        </Dialog> : drawing}
      </div>}
    {typeof node.caption === 'string' && node.caption && <div className="dvui-caption">{node.caption}</div>}
  </div>
}

function FlowSteps({ steps, selected, onSelect, editable, ask, t }) {
  const compact = steps.length <= 4 && steps.every(({ node, edge }) =>
    !edge?.label && !node.detail && [...node.label].length <= 12)
  return <ol className="dvui-flow-steps" data-compact={compact || undefined} aria-label={t('Steps')}>
    {steps.map(({ node, edge }, index) => {
      const { id, label, detail = '', tone, emphasis } = node
      const expanded = selected === id
      const canExpand = !!(detail || ask)
      const next = expanded ? '' : id
      const content = <>
        <span className="dvui-flow-number" aria-hidden="true">{index + 1}</span>
        <span className="dvui-flow-heading">
          <span className="dvui-flow-name">{label}</span>
          {edge?.label ? <span className="dvui-flow-transition" data-tone={edge.tone}>{edge.label}</span> : null}
        </span>
        {canExpand && !compact ? <span className="dvui-flow-chevron" aria-hidden="true" /> : null}
      </>
      return <li key={id} data-tone={tone} data-emphasis={emphasis || undefined} data-selected={expanded || undefined}>
        {canExpand || editable
          ? <button type="button" className="dvui-flow-step" aria-expanded={canExpand ? expanded : undefined}
              aria-pressed={editable ? expanded : undefined} onClick={() => onSelect(next)}>
              {content}
            </button>
          : <div className="dvui-flow-step">{content}</div>}
        {expanded && canExpand ? <div className="dvui-flow-note">
          {detail && <span>{detail}</span>}
          <AskButton ask={ask} element={{ label, detail }} t={t} />
        </div> : null}
      </li>
    })}
  </ol>
}
