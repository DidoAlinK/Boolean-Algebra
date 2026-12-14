import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, ChevronDown, Loader2, Trash2 } from 'lucide-react';
import type { AnalyzeResponse, Bit, BuilderGate, CircuitAnalyzeResponse, CircuitMode } from '../api/types';
import { api, ApiClientError } from '../api/client';
import { GateGraphic } from './GateGraphic';
import {
  EXAMPLES, GATES, GRID, MAX_GATE_INPUTS, MIN_GATE_INPUTS, SHAPES, check, evaluateNodes, inPos, loadDrawing,
  newNode, nextLetter, outPos, portCount, saveDrawing, snap, toPayload, wirePoints, wouldLoop, type BKind, type BNode,
} from '../utils/builder-model';
import { routeWires, type Pt } from '../utils/wire-routing';

const MODES: { value: CircuitMode; label: string }[] = [
  { value: 'expression', label: 'AS DRAWN' },
  { value: 'sop', label: 'SUM OF PRODUCTS' },
  { value: 'pos', label: 'PRODUCT OF SUMS' },
];
const LETTERS = Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i));
const PORT_HIT = 13;

type PortRef = { id: string; kind: 'out' } | { id: string; kind: 'in'; port: number };
type Selection = { type: 'node'; id: string } | { type: 'wire'; id: string; port: number } | null;
type Gesture =
  | { type: 'node'; id: string; sx: number; sy: number; ox: number; oy: number; moved: boolean }
  | { type: 'wire'; from: PortRef; sx: number; sy: number; moved: boolean; detach: { id: string; port: number } | null };
interface Preview { from: Pt; to: Pt; snap: PortRef | null }

function DrawerIcon({ gate, label }: { gate?: BuilderGate; label: string }) {
  return <svg viewBox="-44 -26 96 52" width="44" height="24" aria-hidden="true">
    {gate
      ? <GateGraphic node={{ shape: SHAPES[gate], gate: gate ?? null, label }} value={0} />
      : <><circle r="13" className="terminal" /><text y="4" textAnchor="middle" className="terminal-text">{label.slice(0, 3)}</text></>}
  </svg>;
}

function MultiTruthTable({ table }: { table: CircuitAnalyzeResponse['truth_table'] }) {
  const [scrollTop, setScrollTop] = useState(0);
  const rowHeight = 35;
  const viewport = 420;
  const total = table.rows.length;
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - 6);
  const end = Math.min(total, start + Math.ceil(viewport / rowHeight) + 12);
  const columns = table.variables.length + table.output_labels.length + 1;
  return <div className="reverse-table-wrap drafted-box" style={{ maxHeight: viewport }} onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}>
    <table className="truth-table reverse-table">
      <thead><tr><th>#</th>{table.variables.map((v) => <th key={v}>{v}</th>)}{table.output_labels.map((l) => <th key={l} className="output-col">{l}</th>)}</tr></thead>
      <tbody>
        {start > 0 && <tr style={{ height: start * rowHeight }}><td colSpan={columns} /></tr>}
        {table.rows.slice(start, end).map((row) => <tr key={row.index} style={{ height: rowHeight }}>
          <td>{row.index}</td>
          {row.inputs.map((bit, i) => <td key={i}>{bit}</td>)}
          {row.outputs.map((bit, i) => <td key={i} className={bit ? 'output-one' : ''}><b>{bit}</b></td>)}
        </tr>)}
        {end < total && <tr style={{ height: (total - end) * rowHeight }}><td colSpan={columns} /></tr>}
      </tbody>
    </table>
  </div>;
}

export function BuilderView({ renderResult }: { renderResult: (analysis: AnalyzeResponse) => ReactNode }) {
  const [nodes, setNodes] = useState<BNode[]>(() => loadDrawing());
  const [selection, setSelection] = useState<Selection>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [testInputs, setTestInputs] = useState<Record<string, Bit>>({});
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [mode, setMode] = useState<CircuitMode>('expression');
  const [result, setResult] = useState<CircuitAnalyzeResponse | null>(null);
  const [stale, setStale] = useState(false);
  const [tab, setTab] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  useEffect(() => { saveDrawing(nodes); }, [nodes]);
  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const edit = useCallback((update: (current: BNode[]) => BNode[]) => {
    setNodes(update);
    setStale(true);
  }, []);

  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const problems = useMemo(() => check(nodes), [nodes]);
  const badPorts = useMemo(() => new Set(problems.flatMap((p) => p.badPorts)), [problems]);
  const inputLetters = useMemo(() => [...new Set(nodes.filter((n) => n.kind === 'input').map((n) => n.label))], [nodes]);
  const values = useMemo(() => evaluateNodes(nodes, testInputs), [nodes, testInputs]);
  const outputs = nodes.filter((n) => n.kind === 'output');
  const gateCount = nodes.filter((n) => n.kind === 'gate').length;

  const width = Math.max(760, ...nodes.map((n) => n.x + 190));
  const height = Math.max(420, ...nodes.map((n) => n.y + 110));

  // -- wires, routed so that different signals never share a line --------------------------------
  const routed = useMemo(() => {
    const wires = nodes.flatMap((target) => target.inputs.map((source, port) => {
      const from = source ? byId.get(source) : undefined;
      return from ? [{ id: `${target.id}:${port}`, net: from.id, points: wirePoints(outPos(from), inPos(target, port)) }] : [];
    }).flat());
    return routeWires(wires);
  }, [nodes, byId]);

  // -- editing -----------------------------------------------------------------------------------
  const add = (kind: BKind, extra: { gate?: BuilderGate; label?: string } = {}) => {
    const made = newNode(nodesRef.current, kind, extra);
    edit((current) => [...current, made]);
    setSelection({ type: 'node', id: made.id });
  };

  const connect = useCallback((sourceId: string, targetId: string, port: number) => {
    const current = nodesRef.current;
    const source = current.find((n) => n.id === sourceId);
    const target = current.find((n) => n.id === targetId);
    if (!source || !target || source.kind === 'output') return;
    if (wouldLoop(current, sourceId, targetId)) { setNotice('THAT WIRE WOULD MAKE A LOOP: A GATE CANNOT FEED ITSELF.'); return; }
    edit((list) => list.map((n) => (n.id === targetId ? { ...n, inputs: n.inputs.map((s, i) => (i === port ? sourceId : s)) } : n)));
  }, [edit]);

  const disconnect = (targetId: string, port: number) =>
    edit((list) => list.map((n) => (n.id === targetId ? { ...n, inputs: n.inputs.map((s, i) => (i === port ? null : s)) } : n)));

  const remove = (id: string) => {
    edit((list) => list.filter((n) => n.id !== id).map((n) => ({ ...n, inputs: n.inputs.map((s) => (s === id ? null : s)) })));
    setSelection(null);
  };

  const update = (id: string, change: Partial<BNode>) => edit((list) => list.map((n) => (n.id === id ? { ...n, ...change } : n)));

  const setArity = (node: BNode, delta: number) => {
    const next = Math.max(MIN_GATE_INPUTS, Math.min(MAX_GATE_INPUTS, node.inputs.length + delta));
    if (next === node.inputs.length) return;
    update(node.id, { inputs: next > node.inputs.length ? [...node.inputs, null] : node.inputs.slice(0, next) });
  };

  const loadExample = (index: number) => {
    const example = EXAMPLES[index];
    if (!example) return;
    setNodes(example.nodes.map((n) => ({ ...n, inputs: [...n.inputs] })));
    setSelection(null); setArmed(null); setResult(null); setStale(false); setError(null); setTestInputs({});
  };

  const clearAll = () => {
    setNodes([]); setSelection(null); setArmed(null); setResult(null); setStale(false); setError(null);
  };

  // -- pointer handling --------------------------------------------------------------------------
  const toSvg = (event: { clientX: number; clientY: number }): Pt => {
    const rect = svgRef.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  /** The nearest port a wire that starts at `from` could end on. */
  const portNear = (point: Pt, from: PortRef): PortRef | null => {
    let best: PortRef | null = null;
    let bestDistance = PORT_HIT * 1.6;
    for (const n of nodesRef.current) {
      if (n.id === from.id) continue;
      if (from.kind === 'out') {
        for (let port = 0; port < portCount(n); port += 1) {
          const p = inPos(n, port);
          const d = Math.hypot(p.x - point.x, p.y - point.y);
          if (d < bestDistance) { best = { id: n.id, kind: 'in', port }; bestDistance = d; }
        }
      } else if (n.kind === 'input' || n.kind === 'const' || n.kind === 'gate') {
        const p = outPos(n);
        const d = Math.hypot(p.x - point.x, p.y - point.y);
        if (d < bestDistance) { best = { id: n.id, kind: 'out' }; bestDistance = d; }
      }
    }
    return best;
  };

  const portPosition = (ref: PortRef): Pt => {
    const n = nodesRef.current.find((x) => x.id === ref.id)!;
    return ref.kind === 'out' ? outPos(n) : inPos(n, ref.port);
  };

  const beginNode = (event: React.PointerEvent, node: BNode) => {
    if (event.button !== 0) return;
    const p = toSvg(event);
    gesture.current = { type: 'node', id: node.id, sx: p.x, sy: p.y, ox: node.x, oy: node.y, moved: false };
    svgRef.current?.setPointerCapture(event.pointerId);
    setSelection({ type: 'node', id: node.id });
  };

  const beginPort = (event: React.PointerEvent, ref: PortRef) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const p = toSvg(event);
    const node = nodesRef.current.find((n) => n.id === ref.id)!;
    const existing = ref.kind === 'in' ? node.inputs[ref.port] ?? null : null;
    gesture.current = {
      type: 'wire', from: ref, sx: p.x, sy: p.y, moved: false,
      detach: existing && ref.kind === 'in' ? { id: ref.id, port: ref.port } : null,
    };
    svgRef.current?.setPointerCapture(event.pointerId);
  };

  const onMove = (event: React.PointerEvent) => {
    const g = gesture.current;
    if (!g) return;
    const p = toSvg(event);
    const moved = g.moved || Math.hypot(p.x - g.sx, p.y - g.sy) > 4;
    if (g.type === 'node') {
      g.moved = moved;
      if (!moved) return;
      const x = Math.max(40, snap(g.ox + p.x - g.sx));
      const y = Math.max(30, snap(g.oy + p.y - g.sy));
      setNodes((list) => list.map((n) => (n.id === g.id ? { ...n, x, y } : n)));
      setStale(true);
      return;
    }
    g.moved = moved;
    if (!moved) return;
    let from = g.from;
    if (g.detach) {
      // Dragging a wire that is already plugged in picks it up from its source.
      const target = nodesRef.current.find((n) => n.id === g.detach!.id)!;
      const sourceId = target.inputs[g.detach.port];
      if (sourceId) { from = { id: sourceId, kind: 'out' }; g.from = from; disconnect(g.detach.id, g.detach.port); }
      g.detach = null;
    }
    const target = portNear(p, from);
    setPreview({ from: portPosition(from), to: p, snap: target });
  };

  const onUp = (event: React.PointerEvent) => {
    const g = gesture.current;
    gesture.current = null;
    setPreview(null);
    if (svgRef.current?.hasPointerCapture(event.pointerId)) svgRef.current.releasePointerCapture(event.pointerId);
    if (!g || g.type === 'node') return;
    const p = toSvg(event);
    if (g.moved) {
      const target = portNear(p, g.from);
      if (!target) return;
      if (g.from.kind === 'out' && target.kind === 'in') connect(g.from.id, target.id, target.port);
      if (g.from.kind === 'in' && target.kind === 'out') connect(target.id, g.from.id, g.from.port);
      setArmed(null);
      return;
    }
    // A plain tap: tap an output dot, then an input dot.
    if (g.from.kind === 'out') {
      setArmed((current) => (current === g.from.id ? null : g.from.id));
    } else if (armed) {
      connect(armed, g.from.id, g.from.port);
      setArmed(null);
    } else if (nodesRef.current.find((n) => n.id === g.from.id)?.inputs[g.from.port]) {
      setSelection({ type: 'wire', id: g.from.id, port: g.from.kind === 'in' ? g.from.port : 0 });
    }
  };

  const onKey = (event: React.KeyboardEvent) => {
    if (event.key !== 'Delete' && event.key !== 'Backspace') return;
    const target = event.target as HTMLElement;
    if (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA') return;
    if (selection?.type === 'node') { event.preventDefault(); remove(selection.id); }
    if (selection?.type === 'wire') { event.preventDefault(); disconnect(selection.id, selection.port); setSelection(null); }
  };

  // -- analysis ----------------------------------------------------------------------------------
  const analyze = async () => {
    if (problems.length) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true); setError(null);
    try {
      const data = await api.analyzeCircuit({ nodes: toPayload(nodes), circuit_mode: mode }, controller.signal);
      if (controller.signal.aborted) return;
      setResult(data); setStale(false); setTab(0);
    } catch (caught) {
      if (controller.signal.aborted) return;
      setError(caught instanceof ApiClientError ? caught.message : 'NO CONNECTION TO DRAFTING SERVER');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  const selectedNode = selection?.type === 'node' ? byId.get(selection.id) : undefined;
  const selectedWire = selection?.type === 'wire' ? byId.get(selection.id) : undefined;
  const wireSource = selectedWire && selection?.type === 'wire' ? byId.get(selectedWire.inputs[selection.port] ?? '') : undefined;

  return <section className="builder-view drafted-box">
    <div className="section-heading"><span>B1</span><h2>BUILD A CIRCUIT</h2><i /></div>
    <p className="guide-lead">
      Open the drawer and tap a part to add it. Drag parts to move them. To wire, drag from an output dot (right side of a part)
      to an input dot (left side), or tap one dot and then the other. Add as many outputs as you like, then ANALYZE to get the
      truth table, forms, K-map and circuit of every output.
    </p>

    <div className="builder-layout">
      <aside className="builder-drawer drafted-box">
        <button className="drawer-toggle" onClick={() => setDrawerOpen((open) => !open)} aria-expanded={drawerOpen}>
          THE DRAWER <ChevronDown size={13} style={{ transform: drawerOpen ? 'rotate(180deg)' : undefined }} />
        </button>
        {drawerOpen && <div className="drawer-body">
          <span className="micro-label">TERMINALS</span>
          <div className="drawer-grid">
            <button onClick={() => add('input')} title="An input you can switch on and off"><DrawerIcon label={nextLetter(nodes)} /><span>INPUT</span></button>
            <button onClick={() => add('output')} title="An output. Add one per function."><svg viewBox="-44 -26 96 52" width="44" height="24" aria-hidden="true"><path d="M-26 0 H25 M14 -8 L26 0 L14 8" className="output-arrow" /></svg><span>OUTPUT</span></button>
            <button onClick={() => add('const', { label: '0' })}><DrawerIcon label="0" /><span>CONST 0</span></button>
            <button onClick={() => add('const', { label: '1' })}><DrawerIcon label="1" /><span>CONST 1</span></button>
          </div>
          <span className="micro-label">GATES</span>
          <div className="drawer-grid">
            {GATES.map((gate) => <button key={gate} onClick={() => add('gate', { gate })}><DrawerIcon gate={gate} label={gate} /><span>{gate}</span></button>)}
          </div>
          <span className="micro-label">EXAMPLES</span>
          <div className="drawer-grid drawer-examples">
            {EXAMPLES.map((example, index) => <button key={example.name} onClick={() => loadExample(index)}><span>{example.name}</span></button>)}
          </div>
        </div>}
      </aside>

      <div className="builder-main">
        <div className="builder-stats">
          <span>{inputLetters.length} INPUTS</span><span>{gateCount} GATES</span><span>{outputs.length} OUTPUTS</span>
          <button className="text-button" onClick={clearAll} disabled={!nodes.length}><Trash2 size={13} /> CLEAR ALL</button>
        </div>
        <div className="builder-canvas drafted-box" tabIndex={0} onKeyDown={onKey} aria-label="Circuit drawing area">
          {!nodes.length && <div className="builder-empty">THE SHEET IS EMPTY.<br />OPEN THE DRAWER AND TAP AN INPUT, A GATE AND AN OUTPUT.</div>}
          <svg
            ref={svgRef} className="builder-svg" width={width} height={height} viewBox={`0 0 ${width} ${height}`}
            onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
            onPointerDown={(event) => { if (event.target === event.currentTarget || (event.target as Element).classList.contains('builder-bg')) { setSelection(null); setArmed(null); } }}
          >
            <defs><pattern id="builder-grid" width={GRID * 2} height={GRID * 2} patternUnits="userSpaceOnUse"><path d={`M${GRID * 2} 0H0V${GRID * 2}`} fill="none" stroke="rgba(255,255,255,.10)" strokeWidth=".6" /></pattern></defs>
            <rect className="builder-bg" width={width} height={height} fill="url(#builder-grid)" />

            {routed.wires.map((wire) => {
              const [targetId, portText] = wire.id.split(':');
              const sourceValue = values.get(wire.net) ?? 0;
              const isSelected = selection?.type === 'wire' && selection.id === targetId && String(selection.port) === portText;
              return <g key={wire.id}>
                <path d={wire.d} className={`wire ${sourceValue ? 'wire-one' : ''} ${isSelected ? 'wire-selected' : ''}`} />
                <path d={wire.d} className="wire-hit" onPointerDown={(event) => { event.stopPropagation(); setSelection({ type: 'wire', id: targetId!, port: Number(portText) }); }} />
              </g>;
            })}
            {routed.dots.map((dot) => <circle key={`${dot.x}-${dot.y}`} cx={dot.x} cy={dot.y} r="3.2" className="junction" />)}
            {preview && <>
              <path d={`M ${preview.from.x} ${preview.from.y} L ${preview.to.x} ${preview.to.y}`} className="wire wire-preview" />
              {preview.snap && <circle cx={portPosition(preview.snap).x} cy={portPosition(preview.snap).y} r="9" className="port-snap" />}
            </>}

            {nodes.map((node) => {
              const value = values.get(node.id) ?? 0;
              const isSelected = selection?.type === 'node' && selection.id === node.id;
              const portsIn = portCount(node);
              return <g key={node.id} transform={`translate(${node.x},${node.y})`} className={`builder-node ${isSelected ? 'selected' : ''}`}
                style={{ touchAction: 'none' }} onPointerDown={(event) => beginNode(event, node)}>
                {node.kind === 'gate' && Array.from({ length: portsIn }, (_, port) => {
                  const p = inPos(node, port);
                  return <path key={port} d={`M ${p.x - node.x} ${p.y - node.y} H -26`} className="gate-outline" style={{ fill: 'none' }} />;
                })}
                {(node.kind === 'input' || node.kind === 'const') && <>
                  <circle r="14" className={`terminal ${value ? 'terminal-one' : ''}`} />
                  <text y="4" textAnchor="middle" className="terminal-text">{node.label}</text>
                  <path d="M14 0 H18" className="gate-outline" style={{ fill: 'none' }} />
                </>}
                {node.kind === 'gate' && <GateGraphic node={{ shape: SHAPES[node.gate ?? 'AND'], gate: node.gate ?? null, label: node.gate ?? '' }} value={value} />}
                {node.kind === 'output' && <>
                  <path d="M-38 0 H-22" className="gate-outline" style={{ fill: 'none' }} />
                  <rect x="-22" y="-14" width="86" height="28" className={`output-box ${value ? 'output-box-one' : ''}`} />
                  <text x="-14" y="4" className="output-text">{node.label}</text>
                  <text x="56" y="4" textAnchor="end" className="output-text output-value">{value}</text>
                </>}
                <rect x="-34" y="-24" width="70" height="48" fill="none" pointerEvents="all" className="node-hit" />
                {isSelected && <rect x="-44" y="-30" width="96" height="60" className="selection-box" />}

                {Array.from({ length: portsIn }, (_, port) => {
                  const p = inPos(node, port);
                  const ref: PortRef = { id: node.id, kind: 'in', port };
                  const bad = badPorts.has(`${node.id}:${port}`);
                  return <g key={port} style={{ touchAction: 'none' }} onPointerDown={(event) => beginPort(event, ref)}>
                    <circle cx={p.x - node.x} cy={p.y - node.y} r="5" className={`port ${node.inputs[port] ? 'port-used' : ''} ${bad ? 'port-bad' : ''}`} />
                    <circle cx={p.x - node.x} cy={p.y - node.y} r={PORT_HIT} fill="none" pointerEvents="all" className="port-hit" />
                  </g>;
                })}
                {node.kind !== 'output' && (() => {
                  const p = outPos(node);
                  const ref: PortRef = { id: node.id, kind: 'out' };
                  return <g style={{ touchAction: 'none' }} onPointerDown={(event) => beginPort(event, ref)}>
                    <circle cx={p.x - node.x} cy={p.y - node.y} r="5" className={`port port-out ${armed === node.id ? 'port-armed' : ''}`} />
                    <circle cx={p.x - node.x} cy={p.y - node.y} r={PORT_HIT} fill="none" pointerEvents="all" className="port-hit" />
                  </g>;
                })()}
              </g>;
            })}
          </svg>
        </div>

        {armed && <div className="note drafted-box">OUTPUT DOT SELECTED. NOW TAP AN INPUT DOT TO WIRE IT.</div>}
        {notice && <div className="note drafted-box hazard"><AlertTriangle size={14} /> {notice}</div>}

        {(selectedNode || (selectedWire && wireSource)) && <div className="builder-inspector drafted-box">
          {selectedNode && <>
            <b>{selectedNode.kind === 'gate' ? `${selectedNode.gate} GATE` : selectedNode.kind.toUpperCase()}</b>
            {selectedNode.kind === 'input' && <label>NAME <select value={selectedNode.label} onChange={(event) => update(selectedNode.id, { label: event.target.value })}>
              {LETTERS.map((letter) => <option key={letter} value={letter} disabled={letter !== selectedNode.label && inputLetters.includes(letter)}>{letter}</option>)}
            </select></label>}
            {selectedNode.kind === 'output' && <label>NAME <input value={selectedNode.label} maxLength={8} spellCheck={false}
              onChange={(event) => update(selectedNode.id, { label: event.target.value.replace(/[^A-Za-z0-9_]/g, '').slice(0, 8) })} /></label>}
            {selectedNode.kind === 'const' && <button className="outline-button" onClick={() => update(selectedNode.id, { label: selectedNode.label === '1' ? '0' : '1' })}>SWITCH TO {selectedNode.label === '1' ? '0' : '1'}</button>}
            {selectedNode.kind === 'gate' && selectedNode.gate !== 'NOT' && <span className="arity">INPUTS
              <button className="outline-button" onClick={() => setArity(selectedNode, -1)} disabled={selectedNode.inputs.length <= MIN_GATE_INPUTS} aria-label="Remove an input">−</button>
              <b>{selectedNode.inputs.length}</b>
              <button className="outline-button" onClick={() => setArity(selectedNode, 1)} disabled={selectedNode.inputs.length >= MAX_GATE_INPUTS} aria-label="Add an input">+</button>
            </span>}
            <button className="outline-button" onClick={() => remove(selectedNode.id)}><Trash2 size={13} /> DELETE</button>
          </>}
          {selectedWire && wireSource && selection?.type === 'wire' && <>
            <b>WIRE</b><span>{wireSource.kind === 'gate' ? wireSource.gate : wireSource.label} → {selectedWire.kind === 'gate' ? selectedWire.gate : selectedWire.label}</span>
            <button className="outline-button" onClick={() => { disconnect(selectedWire.id, selection.port); setSelection(null); }}><Trash2 size={13} /> DELETE WIRE</button>
          </>}
        </div>}

        {inputLetters.length > 0 && <div className="switch-panel">
          <div className="switch-title">TEST INPUTS <span>LIVE: YELLOW MEANS 1</span></div>
          <div className="switches">{inputLetters.map((letter) => <button key={letter} className={`switch ${testInputs[letter] ? 'switch-on' : ''}`}
            onClick={() => setTestInputs((current) => ({ ...current, [letter]: current[letter] ? 0 : 1 }))} aria-pressed={Boolean(testInputs[letter])}>
            <span className="switch-track"><i /></span><b>{letter}</b><small>{testInputs[letter] ?? 0}</small>
          </button>)}</div>
        </div>}

        <div className="builder-run drafted-box">
          <div className="control-block"><span className="micro-label">RESULT CIRCUIT TYPE</span><div className="segmented">
            {MODES.map((item) => <button key={item.value} className={mode === item.value ? 'selected' : ''} onClick={() => { setMode(item.value); if (result) setStale(true); }}>{item.label}</button>)}
          </div></div>
          <button className="primary-button" onClick={() => void analyze()} disabled={loading || problems.length > 0}>
            {loading ? <><Loader2 size={13} className="spin" /> ANALYZING...</> : 'ANALYZE CIRCUIT'} <span>↗</span>
          </button>
        </div>
        {problems.length > 0 && nodes.length > 0 && <div className="note drafted-box hazard">
          <div className="error-title"><AlertTriangle size={16} /> FIX THESE BEFORE ANALYZING</div>
          <ul className="problem-list">{problems.slice(0, 6).map((problem, index) => <li key={index}>{problem.message}</li>)}</ul>
        </div>}
        {error && <div className="note drafted-box hazard"><div className="error-title"><AlertTriangle size={16} /> REVISION REQUIRED</div><p>{error}</p></div>}
      </div>
    </div>

    {result && <div className={stale ? 'results stale' : 'results'}>
      {stale && <div className="note drafted-box">THE DRAWING CHANGED. PRESS ANALYZE CIRCUIT TO REFRESH THE RESULTS.</div>}
      {result.warnings.map((warning) => <div key={warning} className="note drafted-box"><AlertTriangle size={14} /> {warning}</div>)}
      <section className="result-section drafted-box">
        <div className="section-heading"><span>B2</span><h2>ALL OUTPUTS · {result.variables.length ? result.variables.join(' ') : 'NO INPUTS'}</h2><i /></div>
        <MultiTruthTable table={result.truth_table} />
      </section>
      <div className="output-tabs" role="tablist" aria-label="Outputs">
        {result.outputs.map((output, index) => <button key={output.label} role="tab" aria-selected={tab === index}
          className={tab === index ? 'selected' : ''} onClick={() => setTab(index)}>{output.label}</button>)}
      </div>
      {result.outputs[tab] && renderResult(result.outputs[tab]!.analysis)}
    </div>}
  </section>;
}
