import type { Ref } from 'react';
import type { Bit, Circuit, CircuitEdge, CircuitNode } from '../api/types';
import { GateGraphic } from './GateGraphic';
import { elbow, routeWires, type Pt, type WireInput } from '../utils/wire-routing';

export const COL_W = 150;
export const ROW_H = 76;
export const MARGIN_X = 55;
export const MARGIN_Y = 55;
const WAYPOINT_HALF = 22;

export function circuitSize(circuit: Circuit): { width: number; height: number } {
  return {
    width: Math.max(560, MARGIN_X * 2 + (circuit.cols - 1) * COL_W + 100),
    height: Math.max(180, MARGIN_Y * 2 + (circuit.rows - 1) * ROW_H + 50),
  };
}

const nodeX = (col: number) => MARGIN_X + col * COL_W;
const nodeY = (row: number) => MARGIN_Y + row * ROW_H;

/** The polyline of one wire: out of the source, through the free lane of every column it skips, into the target port. */
export function edgePoints(edge: CircuitEdge, source: CircuitNode, target: CircuitNode): Pt[] {
  const sx = nodeX(source.col) + (source.kind === 'input' || source.kind === 'const' ? 14 : 34);
  const sy = nodeY(source.row);
  const tx = nodeX(target.col) - 34;
  const ty = nodeY(target.row) + (edge.ports > 1 ? ((edge.port / Math.max(1, edge.ports - 1)) - 0.5) * 28 : 0);
  const stops = [
    { enter: sx, exit: sx, y: sy },
    ...(edge.route ?? []).map((w) => ({ enter: nodeX(w.col) - WAYPOINT_HALF, exit: nodeX(w.col) + WAYPOINT_HALF, y: nodeY(w.row) })),
    { enter: tx, exit: tx, y: ty },
  ];
  const points: Pt[] = [{ x: sx, y: sy }];
  for (let i = 0; i < stops.length - 1; i += 1) {
    const from = stops[i]!; const to = stops[i + 1]!;
    if (Math.abs(from.y - to.y) < 0.01) {
      points.push({ x: to.enter, y: from.y }, { x: to.exit, y: to.y });
    } else {
      const channel = from.exit + (to.enter - from.exit) / 2;
      points.push(...elbow({ x: from.exit, y: from.y }, { x: to.enter, y: to.y }, channel), { x: to.exit, y: to.y });
    }
  }
  return points;
}

const WIRE_PALETTE = ['#DCEBFF', '#B9E7FF', '#D9D0FF', '#F2D6B3', '#BFE9D2', '#E8C8DF', '#C8D9A9', '#F0E5A8'];

export function CircuitSvg({ circuit, variables, values, cone, onHover, svgRef }: {
  circuit: Circuit;
  variables: string[];
  values: Map<string, Bit>;
  cone: Set<string> | null;
  onHover: (id: string | null) => void;
  svgRef?: Ref<SVGSVGElement>;
}) {
  const { width, height } = circuitSize(circuit);
  const nodes = new Map(circuit.nodes.map((node) => [node.id, node]));

  const sourceVariable = (id: string, visited = new Set<string>()): string => {
    if (visited.has(id)) return '';
    visited.add(id);
    const current = nodes.get(id);
    if (!current) return '';
    if (current.kind === 'input') return current.label;
    for (const inputId of current.inputs) {
      const found = sourceVariable(inputId, visited);
      if (found) return found;
    }
    return '';
  };
  const wireColor = (id: string) => WIRE_PALETTE[Math.max(0, variables.indexOf(sourceVariable(id))) % WIRE_PALETTE.length];

  const drawn = circuit.edges.flatMap((edge) => {
    const source = nodes.get(edge.source);
    const target = nodes.get(edge.target);
    return source && target ? [{ edge, source, target }] : [];
  });
  const inputs: WireInput[] = drawn.map(({ edge, source, target }, i) => ({
    id: String(i), net: edge.source, points: edgePoints(edge, source, target),
  }));
  const routed = routeWires(inputs);

  return <svg ref={svgRef} className="circuit-svg" viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label="Interactive logic circuit">
    <defs><pattern id="circuit-grid" width="20" height="20" patternUnits="userSpaceOnUse"><path d="M20 0H0V20" fill="none" stroke="rgba(255,255,255,.10)" strokeWidth=".6" /></pattern></defs>
    <rect width={width} height={height} fill="url(#circuit-grid)" />
    {drawn.map(({ edge, source, target }, i) => {
      const sourceValue = values.get(source.id) ?? 0;
      const highlighted = !cone || (cone.has(source.id) && cone.has(target.id));
      return <g key={`${edge.source}-${edge.target}-${edge.port}`} opacity={highlighted ? 1 : 0.18}>
        <path d={routed.wires[i]!.d} className={`wire ${sourceValue ? 'wire-one' : ''}`} style={{ stroke: sourceValue ? undefined : wireColor(source.id) }} />
      </g>;
    })}
    {routed.dots.map((dot) => <circle key={`${dot.x}-${dot.y}`} cx={dot.x} cy={dot.y} r="3.2" className="junction" />)}
    {circuit.nodes.map((node) => {
      const x = nodeX(node.col); const y = nodeY(node.row);
      const value = values.get(node.id) ?? 0;
      const isGate = node.kind === 'gate';
      const active = !cone || cone.has(node.id);
      return <g key={node.id} transform={`translate(${x},${y})`} opacity={active ? 1 : 0.25}
        onMouseEnter={() => isGate && onHover(node.id)} onMouseLeave={() => onHover(null)}
        onFocus={() => isGate && onHover(node.id)} onBlur={() => onHover(null)} tabIndex={isGate ? 0 : undefined}
        className={isGate ? 'gate-node' : ''}>
        {node.kind === 'input' || node.kind === 'const' ? <>
          <circle r="13" className={`terminal ${value ? 'terminal-one' : ''}`} />
          <text y="4" textAnchor="middle" className="terminal-text">{node.label}</text>
          <text x="-19" y="-19" textAnchor="end" className="node-caption">{node.label}</text>
        </> : node.kind === 'output' ? <>
          <path d="M-26 0 H25 M14 -8 L26 0 L14 8" className={`output-arrow ${value ? 'wire-one' : ''}`} />
          <text x="34" y="5" className="output-label">F = {value}</text>
        </> : <GateGraphic node={node} value={value} />}
      </g>;
    })}
  </svg>;
}
