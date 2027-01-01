type Point = { x: number; y: number }
type Box = Point & { width: number; height: number }
type Shape = Box & { lines: string[] }
type Node = Shape & { id: string; label: string; detail?: string; tone: string; emphasis?: boolean }
type Edge = { id: string; source: string; target: string; label?: string; tone: string; width?: number; style?: string }
type Graph = { nodes: Node[]; edges: Edge[]; groups: (Box & { id: string; label: string })[] }
type Step = { node: Node; edge?: Edge }
export function flowGraph(node: unknown): Graph
export function flowSteps(graph: Graph): Step[] | null
export function preferDiagram(steps: Step[]): boolean
export function routeDiagram(graph: Graph): {
  nodes: Node[]
  edges: { edge: Edge; points: Point[]; path: string; label?: Shape }[]
  bounds: Box
}
