import type { Bit, BuilderGate, BuilderNodePayload, GateShape } from '../api/types';
import { elbow, type Pt } from './wire-routing';

export type BKind = 'input' | 'const' | 'gate' | 'output';
export interface BNode {
  id: string;
  kind: BKind;
  x: number;
  y: number;
  /** input: a letter. const: "0" or "1". output: its name. */
  label: string;
  gate?: BuilderGate;
  /** One entry per input port: the id of the node that feeds it, or null. */
  inputs: (string | null)[];
}

export const GRID = 10;
export const MIN_GATE_INPUTS = 2;
export const MAX_GATE_INPUTS = 4;
export const GATES: BuilderGate[] = ['NOT', 'AND', 'OR', 'NAND', 'NOR', 'XOR', 'XNOR'];
export const SHAPES: Record<BuilderGate, GateShape> = {
  AND: 'and', OR: 'or', NOT: 'not', NAND: 'nand', NOR: 'nor', XOR: 'xor', XNOR: 'xnor',
};

export const snap = (value: number) => Math.round(value / GRID) * GRID;

// -- geometry -------------------------------------------------------------------------------------
export function portCount(node: BNode): number {
  return node.kind === 'gate' || node.kind === 'output' ? node.inputs.length : 0;
}

export function inPos(node: BNode, port: number): Pt {
  const k = portCount(node);
  const spread = k <= 1 ? 0 : k === 2 ? 24 : 36;
  const dy = k <= 1 ? 0 : (port / (k - 1) - 0.5) * spread;
  return { x: node.x - 38, y: node.y + dy };
}

export function outPos(node: BNode): Pt {
  if (node.kind === 'input' || node.kind === 'const') return { x: node.x + 18, y: node.y };
  const dx: Record<BuilderGate, number> = { AND: 36, OR: 36, XOR: 36, NOT: 38, NAND: 46, NOR: 47, XNOR: 47 };
  return { x: node.x + dx[node.gate ?? 'AND'], y: node.y };
}

/** Where a wire goes from a source's output port to a target's input port. */
export function wirePoints(a: Pt, b: Pt): Pt[] {
  if (b.x - a.x >= 30) return elbow(a, b, a.x + (b.x - a.x) / 2);
  // The target is level with, or to the left of, the source: leave to the right, go round, enter from the left.
  const outX = a.x + 14;
  const inX = b.x - 14;
  const midY = Math.abs(a.y - b.y) < 50 ? Math.max(a.y, b.y) + 50 : (a.y + b.y) / 2;
  return [a, { x: outX, y: a.y }, { x: outX, y: midY }, { x: inX, y: midY }, { x: inX, y: b.y }, b];
}

// -- evaluation -----------------------------------------------------------------------------------
export function evaluateGate(gate: BuilderGate, args: Bit[]): Bit {
  const all = args.every((v) => v === 1) ? 1 : 0;
  const any = args.some((v) => v === 1) ? 1 : 0;
  const parity = (args.reduce<number>((sum, v) => sum + v, 0) % 2) as Bit;
  switch (gate) {
    case 'NOT': return (args[0] ? 0 : 1) as Bit;
    case 'AND': return all as Bit;
    case 'OR': return any as Bit;
    case 'XOR': return parity;
    case 'NAND': return (all ? 0 : 1) as Bit;
    case 'NOR': return (any ? 0 : 1) as Bit;
    case 'XNOR': return (parity ? 0 : 1) as Bit;
  }
}

/** Live values for the test switches. Unconnected ports read as 0; loops cannot exist (they are refused), but are guarded anyway. */
export function evaluateNodes(nodes: BNode[], inputValues: Record<string, Bit>): Map<string, Bit> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const values = new Map<string, Bit>();
  const visiting = new Set<string>();
  const valueOf = (id: string | null): Bit => {
    if (!id) return 0;
    const known = values.get(id);
    if (known !== undefined) return known;
    const node = byId.get(id);
    if (!node || visiting.has(id)) return 0;
    visiting.add(id);
    let result: Bit;
    if (node.kind === 'input') result = inputValues[node.label] ?? 0;
    else if (node.kind === 'const') result = node.label === '1' ? 1 : 0;
    else if (node.kind === 'gate') result = evaluateGate(node.gate ?? 'AND', node.inputs.map(valueOf));
    else result = valueOf(node.inputs[0] ?? null);
    visiting.delete(id);
    values.set(id, result);
    return result;
  };
  nodes.forEach((n) => valueOf(n.id));
  return values;
}

/** Everything upstream of `id` (including itself). */
export function upstream(nodes: BNode[], id: string): Set<string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const current = stack.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    byId.get(current)?.inputs.forEach((source) => { if (source) stack.push(source); });
  }
  return seen;
}

/** Would wiring `source` into `target` make a loop? (Only when `target` already feeds `source`.) */
export function wouldLoop(nodes: BNode[], source: string, target: string): boolean {
  return source === target || upstream(nodes, source).has(target);
}

// -- checking the drawing -------------------------------------------------------------------------
export interface Problem { message: string; badPorts: string[] }

export function check(nodes: BNode[]): Problem[] {
  const problems: Problem[] = [];
  const outputs = nodes.filter((n) => n.kind === 'output');
  if (!outputs.length) problems.push({ message: 'Add at least one output.', badPorts: [] });
  const seen = new Set<string>();
  for (const n of nodes.filter((x) => x.kind === 'input')) {
    if (seen.has(n.label)) problems.push({ message: `Two inputs are both called "${n.label}".`, badPorts: [] });
    seen.add(n.label);
  }
  const names = new Set<string>();
  for (const n of outputs) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,7}$/.test(n.label)) {
      problems.push({ message: 'Output names start with a letter and use at most 8 letters, digits or _.', badPorts: [] });
    }
    if (names.has(n.label.toLowerCase())) problems.push({ message: `Two outputs are both called "${n.label}".`, badPorts: [] });
    names.add(n.label.toLowerCase());
  }
  const names2 = (n: BNode) => (n.kind === 'output' ? `output ${n.label}` : `${n.gate} gate`);
  for (const n of nodes) {
    n.inputs.forEach((source, port) => {
      if (!source) problems.push({ message: `The ${names2(n)} has an input with no wire.`, badPorts: [`${n.id}:${port}`] });
    });
  }
  return problems;
}

export function toPayload(nodes: BNode[]): BuilderNodePayload[] {
  return nodes.map((n) => ({
    id: n.id,
    kind: n.kind,
    label: n.label,
    ...(n.kind === 'gate' ? { gate: n.gate } : {}),
    inputs: n.inputs,
  }));
}

// -- making and loading drawings ------------------------------------------------------------------
export function nextLetter(nodes: BNode[]): string {
  const used = new Set(nodes.filter((n) => n.kind === 'input').map((n) => n.label));
  for (let code = 97; code <= 122; code += 1) if (!used.has(String.fromCharCode(code))) return String.fromCharCode(code);
  return 'z';
}

export function nextOutputName(nodes: BNode[]): string {
  const used = new Set(nodes.filter((n) => n.kind === 'output').map((n) => n.label.toLowerCase()));
  for (let i = 1; i < 100; i += 1) if (!used.has(`f${i}`)) return `F${i}`;
  return 'F';
}

export function freeSpot(nodes: BNode[], kind: BKind): Pt {
  const start = kind === 'input' || kind === 'const' ? { x: 60, y: 50 } : kind === 'output' ? { x: 640, y: 60 } : { x: 250, y: 60 };
  const free = (p: Pt) => nodes.every((n) => Math.abs(n.x - p.x) > 70 || Math.abs(n.y - p.y) > 50);
  const columns = kind === 'gate' ? 8 : 1;
  for (let col = 0; col < columns; col += 1) {
    for (let row = 0; row < 12; row += 1) {
      const p = { x: start.x + col * 110, y: start.y + row * 70 };
      if (free(p)) return p;
    }
  }
  return { x: start.x + nodes.length * 10, y: start.y + nodes.length * 10 };
}

export function newNode(nodes: BNode[], kind: BKind, extra: { gate?: BuilderGate; label?: string } = {}): BNode {
  let n = nodes.length + 1;
  while (nodes.some((x) => x.id === `n${n}`)) n += 1;
  const spot = freeSpot(nodes, kind);
  const label = extra.label ?? (kind === 'input' ? nextLetter(nodes) : kind === 'output' ? nextOutputName(nodes) : '');
  const inputs: (string | null)[] = kind === 'gate' ? Array(extra.gate === 'NOT' ? 1 : 2).fill(null) : kind === 'output' ? [null] : [];
  return { id: `n${n}`, kind, x: spot.x, y: spot.y, label, gate: extra.gate, inputs };
}

export interface Example { name: string; nodes: BNode[] }

const node = (id: string, kind: BKind, x: number, y: number, label: string, inputs: (string | null)[] = [], gate?: BuilderGate): BNode =>
  ({ id, kind, x, y, label, inputs, gate });

export const EXAMPLES: Example[] = [
  {
    name: 'HALF ADDER',
    nodes: [
      node('a', 'input', 60, 80, 'a'), node('b', 'input', 60, 190, 'b'),
      node('x', 'gate', 280, 80, '', ['a', 'b'], 'XOR'), node('n', 'gate', 280, 190, '', ['a', 'b'], 'AND'),
      node('s', 'output', 520, 80, 'SUM', ['x']), node('c', 'output', 520, 190, 'CARRY', ['n']),
    ],
  },
  {
    name: 'FULL ADDER',
    nodes: [
      node('a', 'input', 60, 60, 'a'), node('b', 'input', 60, 150, 'b'), node('c', 'input', 60, 240, 'c'),
      node('x1', 'gate', 250, 90, '', ['a', 'b'], 'XOR'), node('a1', 'gate', 250, 200, '', ['a', 'b'], 'AND'),
      node('x2', 'gate', 440, 90, '', ['x1', 'c'], 'XOR'), node('a2', 'gate', 440, 220, '', ['x1', 'c'], 'AND'),
      node('o1', 'gate', 630, 220, '', ['a1', 'a2'], 'OR'),
      node('s', 'output', 800, 90, 'SUM', ['x2']), node('co', 'output', 800, 220, 'COUT', ['o1']),
    ],
  },
];

// -- saving between visits ------------------------------------------------------------------------
const STORAGE_KEY = 'boolean-lab-builder-v1';

export function loadDrawing(): BNode[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const data = JSON.parse(raw) as unknown;
    if (!Array.isArray(data)) return [];
    return data.filter((n): n is BNode => Boolean(n) && typeof n === 'object'
      && typeof (n as BNode).id === 'string' && ['input', 'const', 'gate', 'output'].includes((n as BNode).kind)
      && typeof (n as BNode).x === 'number' && typeof (n as BNode).y === 'number'
      && Array.isArray((n as BNode).inputs)).slice(0, 80);
  } catch { return []; }
}

export function saveDrawing(nodes: BNode[]): void {
  try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(nodes)); } catch { /* storage may be unavailable */ }
}
