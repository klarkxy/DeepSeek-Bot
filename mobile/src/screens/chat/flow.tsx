import { Fragment, useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import Svg, { Path, Rect, Text as SvgText } from 'react-native-svg'
import { flowGraph, flowSteps, preferDiagram, routeDiagram } from '../../../../ds-bot/src/deep-view/flow-diagram.js'
import { DeepViewButton } from '../../ui/DeepViewCard.tsx'
import { t } from '../../ui/i18n.ts'
import { type as typeScale, type Palette } from '../../ui/tokens.ts'

type Props = {
  node: Record<string, unknown>
  p: Palette
  selected: unknown
  onSelect?: (id: string) => void
}

// Native hit targets keep the full label available to screen readers even when
// the visual label wraps. Only the connectors and group outlines need SVG.
export function FlowNode({ node, p, selected, onSelect }: Props) {
  const graph = useMemo(() => flowGraph(node), [node])
  const steps = useMemo(() => flowSteps(graph), [graph])
  const [diagram, setDiagram] = useState<boolean>()
  const showGraph = !steps || (diagram ?? preferDiagram(steps))
  const layout = useMemo(() => showGraph ? routeDiagram(graph) : null, [graph, showGraph])
  const [inspected, setInspected] = useState<string>()
  const editable = onSelect !== undefined
  const graphKey = useMemo(() => JSON.stringify(graph), [graph])
  useEffect(() => { setInspected(undefined) }, [graphKey, node.id, selected, editable])
  const active = editable ? selected : inspected ?? selected
  const picked = graph.nodes.find(item => item.id === active)
  const toggle = (id: string) => (onSelect ?? setInspected)(active === id ? '' : id)
  const tone = (key: string, fallback: string) => {
    switch (key) {
      case 'accent': return p.accent
      case 'success': return p.green
      case 'bad': return p.danger
      case 'warn': return p.star
      default: return fallback
    }
  }
  return (
    <View style={{ minWidth: 0, gap: 6 }}>
      {steps && <View style={{ alignSelf: 'flex-end' }}>
        <DeepViewButton p={p} flex={false} label={showGraph ? t('Show steps') : t('Show diagram')} onPress={() => setDiagram(!showGraph)} />
      </View>}
      {!showGraph && steps?.map(({ node: item, edge }, index) => (
        <Pressable key={item.id} accessibilityRole="button" accessibilityState={{ selected: active === item.id }}
          onPress={() => toggle(item.id)} style={{ flexDirection: 'row', minHeight: 44, gap: 10, alignItems: 'flex-start', paddingVertical: 7 }}>
          <View style={{ width: 30, aspectRatio: 1, borderRadius: 15, alignItems: 'center', justifyContent: 'center', backgroundColor: active === item.id ? p.ink : p.hover }}>
            <Text style={[typeScale.small, { color: active === item.id ? p.main : tone(item.tone, p.ink) }]}>{index + 1}</Text>
          </View>
          <View style={{ flex: 1, gap: 4, paddingTop: 4 }}>
            <Text style={[typeScale.rowPreview, { fontWeight: '500', color: p.ink }]}>{item.label}</Text>
            {item.detail && active === item.id ? <Text style={[typeScale.small, { color: p.ink2 }]}>{item.detail}</Text> : null}
            {edge?.label ? <Text style={[typeScale.caption, { color: p.ink2 }]}>{edge.label}</Text> : null}
          </View>
        </Pressable>
      ))}
      {layout && <ScrollView horizontal nestedScrollEnabled directionalLockEnabled style={{ flexGrow: 0 }} contentContainerStyle={{ flexGrow: 1, justifyContent: 'center' }}>
        <View style={{ width: layout.bounds.width, height: layout.bounds.height, flexShrink: 0 }}>
          <Svg width={layout.bounds.width} height={layout.bounds.height}
            viewBox={[layout.bounds.x, layout.bounds.y, layout.bounds.width, layout.bounds.height].join(' ')}>
            {graph.groups.map(group => <Rect key={group.id} x={group.x - group.width / 2} y={group.y - group.height / 2}
              width={group.width} height={group.height} rx={12} fill="none" stroke={p.ink3} strokeDasharray="5 4" />)}
            {graph.groups.map(group => <SvgText key={'label-' + group.id} x={group.x - group.width / 2 + 12}
              y={group.y - group.height / 2 + 20} fill={p.ink2} fontSize={12}>{group.label}</SvgText>)}
            {layout.edges.map(({ edge, path, points }) => {
              const end = points.at(-1), prev = points.at(-2)
              if (!end || !prev) return null
              const dx = Math.sign(end.x - prev.x), dy = Math.sign(end.y - prev.y)
              const x = end.x - dx * 7, y = end.y - dy * 7
              const arrow = ' M' + (x - dy * 4) + ',' + (y + dx * 4) + ' L' + end.x + ',' + end.y + ' L' + (x + dy * 4) + ',' + (y - dx * 4)
              const color = tone(edge.tone, p.ink2)
              return (
                <Fragment key={edge.id}>
                  <Path d={path} fill="none" stroke={color} strokeWidth={edge.width ?? 1.4}
                    strokeDasharray={edge.style === 'dashed' ? '6 5' : edge.style === 'dotted' ? '2 5' : undefined} />
                  <Path d={arrow} fill="none" stroke={color} strokeWidth={1.4} />
                </Fragment>
              )
            })}
          </Svg>
          {layout.edges.map(({ edge, label }) => label && <Text key={edge.id} style={[typeScale.caption, {
            position: 'absolute', left: label.x - label.width / 2 - layout.bounds.x, top: label.y - label.height / 2 - layout.bounds.y,
            width: label.width, textAlign: 'center', color: p.ink2, backgroundColor: p.card,
          }]}>{label.lines.join('\n')}</Text>)}
          {layout.nodes.map(item => (
            <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={item.label} accessibilityState={{ selected: active === item.id }}
              onPress={() => toggle(item.id)} style={{
                position: 'absolute', left: item.x - item.width / 2 - layout.bounds.x, top: item.y - item.height / 2 - layout.bounds.y,
                width: item.width, height: item.height, alignItems: 'center', justifyContent: 'center', borderRadius: 12,
                borderWidth: active === item.id || item.emphasis ? 2 : 1,
                borderColor: active === item.id ? p.ink : tone(item.tone, p.line2), backgroundColor: p.hover,
              }}>
              <Text numberOfLines={2} style={[typeScale.rowPreview, { color: p.ink, textAlign: 'center', fontWeight: '500' }]}>{item.lines.join('\n')}</Text>
            </Pressable>
          ))}
        </View>
      </ScrollView>}
      {showGraph && picked && <Text style={[typeScale.small, { color: p.ink }]}>{[picked.label, picked.detail].filter(Boolean).join(' · ')}</Text>}
      {typeof node.caption === 'string' && <Text style={[typeScale.caption, { color: p.ink2 }]}>{node.caption}</Text>}
    </View>
  )
}
